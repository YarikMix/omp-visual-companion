import { expect, test } from "bun:test";
import { createPlacement, target } from "../src/placement";
import { cliCommand, createRunner } from "../src/orca";

const env = { ORCA_TERMINAL_HANDLE: "terminal-one", ORCA_TAB_ID: "tab-one" };
const diagram = "http://127.0.0.1:43123/c/diagrams/#launch-one";
const brainstorm = "http://127.0.0.1:43123/c/brainstorming/#launch-two";
const ok = (result: unknown) => ({ exitCode: 0, stdout: JSON.stringify({ result }), stderr: "" });
function runtime() {
  const calls: { file: string; args: string[] }[] = [];
  const tabs: { browserPageId: string; worktreeId: string; url: string }[] = [];
  let terminals = [{ handle: "terminal-one", tabId: "tab-one", worktreeId: "workspace-one" }];
  let listFails = false;
  let lostReply = false;
  let returnedId: string | undefined;
  let pause: Promise<void> | undefined;
  const creating = Promise.withResolvers<void>();
  let listFailures = 0;
  const run = async (file: string, args: string[]) => {
    calls.push({ file, args });
    if (args[0] === "terminal") return ok({ terminals });
    if (args[2] === "list") {
      if (listFails || listFailures-- > 0) throw new Error("transport unavailable");
      return ok({ tabs });
    }
    if (args[2] !== "create") throw new Error("unexpected command");
    creating.resolve();
    await pause;
    const tab = { browserPageId: `page-${tabs.length + 1}`, worktreeId: args[args.indexOf("--worktree") + 1]!.slice(3), url: args[args.indexOf("--url") + 1]!.split("#")[0]! };
    tabs.push(tab);
    if (lostReply) throw new Error("reply lost");
    return ok({ browserPageId: returnedId ?? tab.browserPageId });
  };
  return {
    calls, tabs, run, creating: creating.promise,
    failNextList() { listFailures = 1; },
    setTerminals(value: typeof terminals) { terminals = value; },
    failList(value: boolean) { listFails = value; },
    loseReply() { lostReply = true; },
    returnId(value: string) { returnedId = value; },
    pauseCreate(value: Promise<void>) { pause = value; },
  };
}

test("SSH takes precedence and local delivery never launches a browser", async () => {
  expect(target({ ...env, SSH_CONNECTION: "remote" })).toBe("ssh");
  expect(target(env)).toBe("orca");
  expect(target({})).toBe("local");
  const r = runtime();
  expect(await createPlacement({}, r.run).present("diagrams", diagram, true)).toBe("link");
  expect(await createPlacement({ ...env, SSH_TTY: "remote" }, r.run).present("diagrams", diagram, false)).toBe("link");
  expect(r.calls).toEqual([]);
});

test("CLI selection respects override, development and Linux naming", () => {
  expect(cliCommand({ ORCA_CLI_COMMAND: "/opt/bin/custom" }, "linux")).toBe("/opt/bin/custom");
  expect(cliCommand({ ORCA_DEV_REPO_ROOT: "/project" }, "darwin")).toBe("orca-dev");
  expect(cliCommand({}, "linux")).toBe("orca-ide");
  expect(cliCommand({}, "darwin")).toBe("orca");
});

test("runner does not invoke a shell or forward secrets", async () => {
  const run = createRunner({ PATH: process.env.PATH, PLACEMENT_SECRET: "not-for-child" });
  const result = await run(process.execPath, ["-e", "console.log(JSON.stringify([process.env.PLACEMENT_SECRET ?? null, process.argv[1]]))", "$(echo unsafe)"]);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([null, "$(echo unsafe)"]);
});

test("parallel same-channel requests create one pinned background pane", async () => {
  const r = runtime();
  const p = createPlacement(env, r.run, { ready: () => true });
  const results = await Promise.all([p.present("diagrams", diagram, false), p.present("diagrams", diagram, false)]);
  expect(results).toEqual(["opened", "updated"]);
  expect(r.tabs).toHaveLength(1);
  const create = r.calls.find(call => call.args[2] === "create")!;
  expect(create.args).toEqual(["browser", "tab", "create", "--url", diagram, "--worktree", "id:workspace-one", "--split", "right", "--json"]);
  expect(r.calls.some(call => call.args.includes("--focus"))).toBe(false);
});

test("CLI success without a rendered client stays loading", async () => {
  const r = runtime();
  let ready = false;
  const p = createPlacement(env, r.run, { ready: () => ready });
  expect(await p.present("diagrams", diagram, false)).toBe("loading");
  ready = true;
  expect(await p.present("diagrams", diagram, false)).toBe("updated");
  expect(r.tabs).toHaveLength(1);
});

test("only the exact launch fragment is accepted while an owned tab bootstraps", async () => {
  const r = runtime();
  const run = async (file: string, args: string[]) => {
    const result = await r.run(file, args);
    if (args[2] === "create") r.tabs[0]!.url = diagram;
    return result;
  };
  const p = createPlacement(env, run);
  expect(await p.present("diagrams", diagram, false)).toBe("loading");
  expect(await p.present("diagrams", diagram, false)).toBe("loading");
  r.tabs[0]!.url = diagram.replace("launch-one", "foreign");
  expect(await p.present("diagrams", diagram, false)).toBe("link");
});

test("second channel remains pending automatically and opens only explicitly", async () => {
  const r = runtime();
  const p = createPlacement(env, r.run, { ready: () => true });
  expect(await p.present("brainstorming", brainstorm, true)).toBe("opened");
  expect(await p.present("diagrams", diagram, false)).toBe("pending");
  expect(r.tabs).toHaveLength(1);
  expect(await p.present("diagrams", diagram, true)).toBe("opened");
  expect(await p.present("brainstorming", brainstorm, false)).toBe("updated");
  expect(r.tabs).toHaveLength(2);
});

test("simultaneous channels cannot replace an existing layout automatically", async () => {
  const r = runtime();
  const p = createPlacement(env, r.run, { ready: () => true });
  expect(await Promise.all([p.present("brainstorming", brainstorm, false), p.present("diagrams", diagram, false)])).toEqual(["opened", "pending"]);
  expect(r.tabs).toHaveLength(1);
});

test("foreign panes are not stolen by automatic split creation", async () => {
  const r = runtime();
  r.tabs.push({ browserPageId: "foreign", worktreeId: "workspace-one", url: "about:blank" });
  const p = createPlacement(env, r.run);
  expect(await p.present("diagrams", diagram, false)).toBe("pending");
  expect(await p.present("diagrams", diagram, true)).toBe("link");
  expect(r.tabs).toHaveLength(1);
});

test("terminal ownership mismatch and subsequent workspace movement fail closed", async () => {
  const r = runtime();
  const p = createPlacement(env, r.run, { ready: () => true });
  await p.present("diagrams", diagram, false);
  r.setTerminals([{ handle: "terminal-one", tabId: "tab-one", worktreeId: "workspace-two" }]);
  expect(await p.present("diagrams", diagram, true)).toBe("link");
  expect(r.tabs).toHaveLength(1);
  const other = runtime();
  other.setTerminals([{ handle: "terminal-one", tabId: "different", worktreeId: "workspace-one" }]);
  expect(await createPlacement(env, other.run).present("diagrams", diagram, true)).toBe("link");
  expect(other.tabs).toHaveLength(0);
});

test("manual close suppresses automatic reopening until explicit presentation", async () => {
  const r = runtime();
  const p = createPlacement(env, r.run, { ready: () => true });
  await p.present("diagrams", diagram, false);
  r.tabs.length = 0;
  expect(await p.present("diagrams", diagram, false)).toBe("closed");
  expect(await p.present("diagrams", diagram, false)).toBe("closed");
  expect(r.tabs).toHaveLength(0);
  expect(await p.present("diagrams", diagram, true)).toBe("opened");
});

test("listing failure is not a confirmed close and never creates a duplicate", async () => {
  const r = runtime();
  const p = createPlacement(env, r.run, { ready: () => true });
  await p.present("diagrams", diagram, false);
  r.failList(true);
  expect(await p.present("diagrams", diagram, false)).toBe("link");
  r.failList(false);
  expect(await p.present("diagrams", diagram, false)).toBe("updated");
  expect(r.tabs).toHaveLength(1);
});

for (const change of ["navigation", "owner", "fragment"] as const) {
  test(`existing page ${change} is not overwritten or adopted`, async () => {
    const r = runtime();
    const p = createPlacement(env, r.run, { ready: () => true });
    await p.present("diagrams", diagram, false);
    if (change === "navigation") r.tabs[0]!.url = "https://example.invalid/";
    if (change === "owner") r.tabs[0]!.worktreeId = "workspace-two";
    if (change === "fragment") r.tabs[0]!.url = diagram;
    expect(await p.present("diagrams", diagram, true)).toBe("link");
    expect(r.tabs).toHaveLength(1);
    expect(r.calls.filter(call => call.args[2] === "create")).toHaveLength(1);
  });
}

test("lost create response never retries an unknown write or adopts an unproven page", async () => {
  const r = runtime();
  r.loseReply();
  const p = createPlacement(env, r.run, { ready: () => true });
  expect(await p.present("diagrams", diagram, true)).toBe("link");
  expect(await p.present("diagrams", diagram, true)).toBe("link");
  expect(r.tabs).toHaveLength(1);
});

test("foreign returned ID is rejected and cannot authorize another create", async () => {
  const r = runtime();
  r.returnId("foreign-page");
  const p = createPlacement(env, r.run, { ready: () => true });
  expect(await p.present("diagrams", diagram, false)).toBe("link");
  expect(await p.present("diagrams", diagram, true)).toBe("link");
  expect(r.tabs).toHaveLength(1);
});

test("forget fences a delayed create and suppresses queued automatic work", async () => {
  const r = runtime();
  const { promise, resolve: release } = Promise.withResolvers<void>();
  r.pauseCreate(promise);
  const p = createPlacement(env, r.run, { ready: () => true });
  const first = p.present("diagrams", diagram, false);
  await r.creating;
  p.forget("diagrams");
  const second = p.present("diagrams", diagram, false);
  release();
  expect(await first).toBe("closed");
  expect(await second).toBe("closed");
  expect(r.tabs).toHaveLength(1);
});

test("known create ID survives a lost verification response without duplication", async () => {
  const r = runtime();
  const original = r.run;
  const run = async (file: string, args: string[]) => {
    const result = await original(file, args);
    if (args[2] === "create") r.failNextList();
    return result;
  };
  const recovering = createPlacement(env, run, { ready: () => true });
  expect(await recovering.present("diagrams", diagram, false)).toBe("link");
  expect(await recovering.present("diagrams", diagram, false)).toBe("updated");
  expect(r.tabs).toHaveLength(1);
});

test("another active workspace does not redirect the originating terminal", async () => {
  const r = runtime();
  r.tabs.push({ browserPageId: "other-active", worktreeId: "workspace-two", url: "about:blank" });
  const p = createPlacement(env, r.run, { ready: () => true });
  expect(await p.present("diagrams", diagram, false)).toBe("opened");
  expect(r.tabs[1]!.worktreeId).toBe("workspace-one");
});

test("untrusted URLs and a changed server cannot direct the CLI", async () => {
  const r = runtime();
  const p = createPlacement(env, r.run, { ready: () => true });
  for (const url of ["https://example.invalid/", "http://localhost:43123/c/diagrams/#key", brainstorm, "http://127.0.0.1:43123/c/diagrams/?key=x#y"]) {
    expect(await p.present("diagrams", url, true)).toBe("link");
  }
  expect(r.calls).toHaveLength(0);
  await p.present("diagrams", diagram, true);
  expect(await p.present("diagrams", "http://127.0.0.1:43124/c/diagrams/#other", true)).toBe("link");
  expect(r.tabs).toHaveLength(1);
});
