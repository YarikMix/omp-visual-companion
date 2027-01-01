import { afterEach, expect, spyOn, test } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { createController } from "../src/controller";
import type { SessionMode } from "../src/extension";
import type { Run } from "../src/orca";
import type { ViewFrame } from "../src/wire";
import { startSession } from "../src/session";
import { CONSENT_FORMS } from "../src/consent";

function offer(h: ReturnType<typeof host>, id: string) {
  const event = { type: "tool_call" as const, toolName: "ask", toolCallId: id, input: { html: CONSENT_FORMS.en.html } };
  h.controller.askCall(h.ctx, event, true);
  return (outcome = "yes") => h.controller.askResult(h.ctx, {
    ...event, type: "tool_result", content: [], isError: outcome === "cancel",
    parentToolCallId: outcome === "parent" ? "forged" : undefined,
    details: { timedOut: outcome === "timeout", answers: [{ name: "visual_companion", question: CONSENT_FORMS.en.question, answer: outcome === "no" ? CONSENT_FORMS.en.no : CONSENT_FORMS.en.yes }] },
  }, true);
}

const reopenInputs = [
  { title: "Same", html: "same" },
  { title: "Same", variants: [{ id: "a", title: "A", html: "a" }, { id: "b", title: "B", html: "b" }] },
];

test("manual close accepts a fresh ask before or after detection", async () => {
  for (const input of reopenInputs) for (const detect of [false, true]) {
    const h = host(); await h.controller.lifecycle(h.ctx, "start");
    offer(h, "initial")();
    const first = await h.controller.show(h.ctx, input);
    h.tabs.splice(0);
    if (detect) await expect(h.controller.show(h.ctx, input)).rejects.toThrow();
    const approve = offer(h, "renewed");
    await expect(h.controller.show(h.ctx, input)).rejects.toThrow();
    approve();
    expect(h.openCount).toBe(1);
    const next = await h.controller.show(h.ctx, input);
    expect(h.openCount).toBe(2); expect(h.confirms).toBe(0);
    expect(next.screenId).not.toBe(first.screenId);
    await expect(h.controller.events(h.ctx, first.screenId)).rejects.toThrow();
    expect(await h.controller.events(h.ctx, next.screenId)).toBeNull();
  }
});

test("live panel updates and new discussions reuse the tab", async () => {
  for (const input of reopenInputs) {
    const h = host(); await h.controller.lifecycle(h.ctx, "start"); offer(h, "initial")();
    const first = await h.controller.show(h.ctx, input);
    const viewer = await client(await authenticate(h.launch("brainstorming")));
    const frame = await viewer.next(); await viewer.ready(frame);
    const choice = "variants" in input ? "b" : "selected";
    viewer.ws.send(JSON.stringify({ type: "selection", epoch: frame.epoch, sequence: frame.sequence, screenId: first.screenId, selectedChoices: [choice] }));
    await viewer.next();
    expect(await h.controller.events(h.ctx, first.screenId)).toEqual({ screenId: first.screenId, selectedChoices: [choice] });
    const update = await h.controller.show(h.ctx, input);
    expect(update.screenId).toBe(first.screenId);
    offer(h, "renewed")();
    const renewed = await h.controller.show(h.ctx, input);
    expect(renewed.screenId).not.toBe(first.screenId);
    expect(await h.controller.events(h.ctx, renewed.screenId)).toBeNull();
    await expect(h.controller.events(h.ctx, first.screenId)).rejects.toThrow();
    expect(h.openCount).toBe(1);
    h.tabs.splice(0);
    await expect(h.controller.show(h.ctx, input)).rejects.toThrow();
    await expect(h.controller.show(h.ctx, input)).rejects.toThrow();
    expect(h.openCount).toBe(1); expect(h.confirms).toBe(0);
  }
});

test("renewal cannot override refusal or replay an old result", async () => {
  for (const outcome of ["no", "cancel", "timeout", "parent"]) {
    const h = host(); await h.controller.lifecycle(h.ctx, "start");
    const replay = offer(h, "initial"); replay();
    await h.controller.show(h.ctx, reopenInputs[0]!);
    offer(h, "refused")(outcome);
    replay();
    await expect(h.controller.show(h.ctx, reopenInputs[0]!)).rejects.toThrow();
    await h.controller.close(h.ctx); offer(h, "too-late")();
    await expect(h.controller.show(h.ctx, reopenInputs[0]!)).rejects.toThrow();
    expect(h.openCount).toBe(1); expect(h.confirms).toBe(0);
  }
});

test("delayed list cannot open after a new unanswered or denied offer", async () => {
  for (const stage of ["terminal", "browser"] as const) for (const denied of [false, true]) {
    const h = host(); await h.controller.lifecycle(h.ctx, "start"); offer(h, "initial")();
    const gate = Promise.withResolvers<void>(); h.pauseList(stage, gate.promise);
    const old = h.controller.show(h.ctx, { title: "Old", html: "old" });
    const settled = Promise.allSettled([old]);
    await h.listing;
    const respond = offer(h, "renewed");
    if (denied) respond("no");
    gate.resolve(); await settled;
    await expect(old).rejects.toThrow();
    expect(h.openCount).toBe(0);
    expect(h.tabs).toEqual([]);
    expect(h.confirms).toBe(0);
    expect(h.widgets.size).toBe(0);
  }
});

test("delayed health cannot let an old show adopt renewed consent", async () => {
  for (const fails of [false, true]) {
    const h = host(); await h.controller.lifecycle(h.ctx, "start"); offer(h, "initial")();
    await h.controller.show(h.ctx, { title: "Initial", html: "initial" });
    h.tabs.splice(0);
    const probing = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const nativeFetch = globalThis.fetch;
    let delayed = false;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (!delayed && url.pathname === "/health") {
        delayed = true;
        probing.resolve();
        await gate.promise;
        if (fails) throw new Error("Delayed health failure");
      }
      return nativeFetch(input, init);
    });
    let settled: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      const old = h.controller.show(h.ctx, { title: "Old", html: "old" });
      settled = Promise.allSettled([old]);
      await probing.promise;
      offer(h, "renewed")();
      gate.resolve(); await settled;
      await expect(old).rejects.toThrow();
      expect(h.openCount).toBe(1); expect(h.confirms).toBe(0);
      expect(h.tabs).toEqual([]);
      const next = await h.controller.show(h.ctx, { title: "New", html: "new" });
      expect(h.openCount).toBe(2); expect(h.confirms).toBe(0);
      const current = await snapshot(await authenticate(h.launch("brainstorming")));
      expect(activeScreen(current)?.id).toBe(next.screenId);
      expect(activeScreen(current)?.title).toBe("New");
    } finally {
      gate.resolve(); await settled;
      fetchSpy.mockRestore();
    }
  }
});

test("late presentation cannot invalidate renewal", async () => {
  for (const abortOld of [false, true]) {
    const h = host(); await h.controller.lifecycle(h.ctx, "start"); offer(h, "initial")();
    const gate = Promise.withResolvers<void>(); h.pauseCreate(gate.promise);
    const cancel = new AbortController();
    const old = h.controller.show(h.ctx, { title: "Old", html: "old" }, cancel.signal); await h.creating;
    const queued = h.controller.show(h.ctx, { title: "Queued", html: "queued" });
    const settled = Promise.allSettled([old, queued]);
    offer(h, "renewed")();
    if (abortOld) cancel.abort();
    const next = h.controller.show(h.ctx, { title: "New", html: "new" });
    gate.resolve(); await Promise.all([settled, next]);
    await expect(old).rejects.toThrow();
    await expect(queued).rejects.toThrow();
    const current = await next;
    expect(activeScreen(await snapshot(await authenticate(h.launch("brainstorming"))))?.id).toBe(current.screenId);
    expect(await h.controller.events(h.ctx, current.screenId)).toBeNull();
    expect(h.openCount).toBe(1); expect(h.confirms).toBe(0);
  }
});

export function diagramItems(frame: ViewFrame) {
  if (frame.view.channel !== "diagrams") throw new Error("Expected diagrams channel");
  return frame.view.items;
}
export function activeScreen(frame: ViewFrame) {
  if (frame.view.channel !== "brainstorming") throw new Error("Expected brainstorming channel");
  return frame.view.screen;
}

export const diagram = "```mermaid\nflowchart LR\nA --> B\n```";
export function answer(id: string, text = diagram, stopReason = "stop"): SessionEntry {
  return { type: "message", id, parentId: null, timestamp: "2026-12-27T00:00:00Z", message: {
    role: "assistant", content: [{ type: "text", text }], stopReason, timestamp: Number(id.replace(/\D/g, "")) || 1,
    api: "anthropic-messages", provider: "anthropic", model: "fixture",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  } } as SessionEntry;
}
test("compare identity includes ordered variants, titles, bytes and sorted assets", async () => {
  const h = host({ local: true }); await h.controller.lifecycle(h.ctx, "start");
  const input = { title: "Set", variants: [{ id: "a", title: "A", html: "same" }, { id: "b", title: "B", html: "same" }], assets: { z: "AQ==", a: "Ag==" } };
  const [first, concurrent] = await Promise.all([h.controller.show(h.ctx, input), h.controller.show(h.ctx, input)]);
  expect(concurrent.screenId).toBe(first!.screenId);
  const auth = await authenticate(h.launch("brainstorming"));
  const initial = await snapshot(auth);
  const c = await client(auth); await c.next(); await c.ready(initial);
  c.ws.send(JSON.stringify({ type: "selection", epoch: initial.epoch, sequence: initial.sequence, screenId: first!.screenId, selectedChoices: ["b"] }));
  expect((await c.next()).type).toBe("selection");
  expect(await h.controller.events(h.ctx, first!.screenId)).toEqual({ screenId: first!.screenId, selectedChoices: ["b"] });
  expect(activeScreen(initial)).toMatchObject({ variants: input.variants });
  expect(activeScreen(initial)).not.toHaveProperty("html");
  expect(JSON.stringify(initial)).not.toContain("AQ==");
  const repeated = await h.controller.show(h.ctx, { ...input, assets: { a: "Ag==", z: "AQ==" } });
  expect(repeated.screenId).toBe(first!.screenId); expect((await snapshot(auth)).sequence).toBe(initial.sequence);
  expect(await h.controller.events(h.ctx, repeated.screenId)).toEqual({ screenId: repeated.screenId, selectedChoices: ["b"] });
  for (const value of [
    { ...input, title: "Changed" },
    { ...input, variants: [...input.variants].reverse() },
    { ...input, variants: [input.variants[0]!, { ...input.variants[1]!, id: "c" }] },
    { ...input, variants: [input.variants[0]!, { ...input.variants[1]!, title: "Changed" }] },
    { ...input, variants: [input.variants[0]!, { ...input.variants[1]!, html: "different" }] },
    { ...input, assets: { a: "Aw==", z: "AQ==" } },
  ]) {
    const baseline = await h.controller.show(h.ctx, input);
    const shown = await h.controller.show(h.ctx, value);
    expect(shown.screenId).not.toBe(baseline.screenId);
    expect(await h.controller.events(h.ctx, shown.screenId)).toBeNull();
    await expect(h.controller.events(h.ctx, baseline.screenId)).rejects.toThrow();
  }
  const before = await snapshot(auth);
  await expect(h.controller.show(h.ctx, { ...input, variants: [{ ...input.variants[0]!, html: " " }, input.variants[1]!] })).rejects.toThrow();
  expect((await snapshot(auth)).sequence).toBe(before.sequence); expect(h.confirms).toBe(1);
  await h.controller.close(h.ctx); expect(activeScreen(await snapshot(auth))).toBeNull();
});

test("compare mode transitions replace the screen and clear selection feedback", async () => {
  const h = host({ local: true }); await h.controller.lifecycle(h.ctx, "start");
  const input = { title: "Set", variants: [{ id: "a", title: "A", html: "same" }, { id: "b", title: "B", html: "same" }] };
  const compare = await h.controller.show(h.ctx, input);
  const c = await client(await authenticate(h.launch("brainstorming")));
  async function vote(screenId: string, id: string) {
    const frame = await c.next(); await c.ready(frame);
    c.ws.send(JSON.stringify({ type: "selection", epoch: frame.epoch, sequence: frame.sequence, screenId, selectedChoices: [id] }));
    expect((await c.next()).type).toBe("selection");
    expect(await h.controller.events(h.ctx, screenId)).toEqual({ screenId, selectedChoices: [id] });
  }
  await vote(compare.screenId, "b");
  const single = await h.controller.show(h.ctx, { title: "Set", html: "same" });
  expect(single.screenId).not.toBe(compare.screenId);
  expect(await h.controller.events(h.ctx, single.screenId)).toBeNull();
  await expect(h.controller.events(h.ctx, compare.screenId)).rejects.toThrow();
  await vote(single.screenId, "single-choice");
  const restored = await h.controller.show(h.ctx, input);
  expect(restored.screenId).not.toBe(single.screenId);
  expect(restored.screenId).not.toBe(compare.screenId);
  expect(await h.controller.events(h.ctx, restored.screenId)).toBeNull();
  await expect(h.controller.events(h.ctx, single.screenId)).rejects.toThrow();
  expect(h.confirms).toBe(1);
});

test("comparison broadcasts vote and clear to loading viewers and close revokes their old screen", async () => {
  const h = host({ local: true }); await h.controller.lifecycle(h.ctx, "start");
  const input = { title: "Comparison lifecycle", variants: [{ id: "a", title: "A", html: "A" }, { id: "b", title: "B", html: "B" }] };
  const shown = await h.controller.show(h.ctx, input);
  const auth = await authenticate(h.launch("brainstorming"));
  const readyViewer = await client(auth); const initial = await readyViewer.next(); await readyViewer.ready(initial);
  const loadingViewer = await client(auth); const loading = await loadingViewer.next();
  expect(activeScreen(loading)).toMatchObject({ id: shown.screenId, variants: input.variants });
  expect(loading.selectedChoices).toEqual([]);
  for (const selectedChoices of [["b"], []]) {
    readyViewer.ws.send(JSON.stringify({ type: "selection", epoch: initial.epoch, sequence: initial.sequence, screenId: shown.screenId, selectedChoices }));
    const expected = { type: "selection", screenId: shown.screenId, selectedChoices };
    expect(await readyViewer.next()).toMatchObject(expected);
    expect(await loadingViewer.next()).toMatchObject(expected);
    expect(await h.controller.events(h.ctx, shown.screenId)).toEqual({ screenId: shown.screenId, selectedChoices });
  }
  expect((await loadingViewer.ready(loading)).type).toBe("ready");
  expect((await snapshot(auth)).selectedChoices).toEqual([]);
  await h.controller.close(h.ctx);
  expect(activeScreen(await readyViewer.next())).toBeNull();
  expect(activeScreen(await loadingViewer.next())).toBeNull();
  await expect(h.controller.events(h.ctx, shown.screenId)).rejects.toThrow();
  readyViewer.ws.send(JSON.stringify({ type: "selection", epoch: initial.epoch, sequence: initial.sequence, screenId: shown.screenId, selectedChoices: ["a"] }));
  expect((await readyViewer.next()).type).toBe("error");
  const next = await h.controller.show(h.ctx, input);
  expect(next.screenId).not.toBe(shown.screenId);
  expect(activeScreen(await readyViewer.next())?.id).toBe(next.screenId);
  expect((await snapshot(auth)).selectedChoices).toEqual([]);
  expect(await h.controller.events(h.ctx, next.screenId)).toBeNull();
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

export function host(options: { remote?: boolean; local?: boolean; ui?: boolean; cliFails?: boolean; confirm?: () => Promise<boolean>; now?: () => number } = {}) {
  let id = "session-a";
  let branch: SessionEntry[] = [];
  let mode: SessionMode = { mode: options.remote ? "manual" : "auto", muted: false };
  let confirms = 0;
  let creates = 0;
  let pause: Promise<void> | undefined;
  const creating = Promise.withResolvers<void>();
  const listing = Promise.withResolvers<void>();
  let listPause: { stage: "terminal" | "browser"; promise: Promise<void> } | undefined;
  const failing = Promise.withResolvers<void>();
  let failurePause: Promise<void> | undefined;
  const tabs: { browserPageId: string; worktreeId: string; url: string }[] = [];
  const widgets = new Map<string, string[]>();
  const notices: string[] = [];
  const calls: string[][] = [];
  const run: Run = async (_file, args) => {
    calls.push(args);
    if (listPause && args[0] === listPause.stage && args.includes("list")) {
      listing.resolve();
      await listPause.promise;
    }
    if (options.cliFails) {
      failing.resolve();
      await failurePause;
      return { exitCode: 1, stdout: "", stderr: "Unavailable" };
    }
    let result: unknown;
    if (args[0] === "terminal") result = { terminals: [{ handle: "terminal-one", tabId: "tab-one", worktreeId: "workspace-one" }] };
    else if (args[2] === "list") result = { tabs };
    else {
      creates++;
      creating.resolve();
      await pause;
      const url = new URL(args[args.indexOf("--url") + 1]!); url.hash = "";
      const browserPageId = "page-" + creates;
      tabs.push({ browserPageId, worktreeId: "workspace-one", url: url.href });
      result = { browserPageId };
    }
    return { exitCode: 0, stdout: JSON.stringify({ result }), stderr: "" };
  };
  const ctx = {
    agent: { kind: "main" }, hasUI: options.ui !== false, mode: "tui",
    sessionManager: { getSessionId: () => id, getLeafId: () => branch.at(-1)?.id ?? null, getBranch: () => [...branch] },
    ui: {
      confirm: async () => { confirms++; return options.confirm ? options.confirm() : true; },
      notify: (text: string) => { notices.push(text); },
      setWidget: (key: string, lines: string[] | undefined) => { if (lines) widgets.set(key, lines); else widgets.delete(key); },
    },
  } as unknown as ExtensionContext;
  let env: Record<string, string> = {};
  if (options.remote) env = { SSH_CONNECTION: "remote" };
  else if (!options.local) env = { ORCA_TERMINAL_HANDLE: "terminal-one", ORCA_TAB_ID: "tab-one" };
  const controller = createController(() => mode, { env, run, now: options.now });
  cleanups.push(() => controller.lifecycle(ctx, "shutdown"));
  return {
    ctx, controller, mode, tabs, widgets, notices, calls, creating: creating.promise,
    get confirms() { return confirms; }, get openCount() { return creates; },
    setBranch(value: SessionEntry[]) { branch = value; },
    setSession(value: string) { id = value; },
    pauseCreate(value: Promise<void>) { pause = value; },
    listing: listing.promise,
    pauseList(stage: "terminal" | "browser", promise: Promise<void>) { listPause = { stage, promise }; },
    failing: failing.promise,
    failCLI(pause?: Promise<void>) { options.cliFails = true; failurePause = pause; },
    onCleanup(cleanup: () => Promise<unknown>) { cleanups.push(cleanup); },
    add(entry: SessionEntry) { branch.push(entry); },
    launch(channel: string): string {
      const link = [...widgets.values()].flat().find(line => line.startsWith("http://127.0.0.1:") && line.includes(`/c/${channel}/`));
      if (link) return link;
      const create = calls.findLast(args => args[2] === "create" && args[args.indexOf("--url") + 1]?.includes(`/c/${channel}/`));
      if (!create) throw new Error("Private preview launch missing");
      return create[create.indexOf("--url") + 1]!;
    },
    link(channel: string) {
      const text = [...widgets.values()].flat().find(line => line.startsWith("http://127.0.0.1:") && line.includes(`/c/${channel}/`));
      if (!text) throw new Error("Private preview link missing");
      return text;
    },
  };
}

async function client(auth: AuthenticatedPreview) {
  const ws = new WebSocket(new URL("ws", auth.base).href.replace("http:", "ws:"), { headers: { Cookie: auth.cookie, Origin: auth.base.origin } });
  cleanups.push(async () => { ws.close(); });
  type Message = Omit<ViewFrame, "type"> & { type: string };
  const frames: Message[] = [];
  const waiting: ((frame: Message) => void)[] = [];
  ws.addEventListener("message", event => {
    const frame = JSON.parse(String(event.data));
    const resolve = waiting.shift();
    if (resolve) resolve(frame); else frames.push(frame);
  });
  const next = () => {
    if (frames.length) return Promise.resolve(frames.shift()!);
    const pending = Promise.withResolvers<Message>(); waiting.push(pending.resolve); return pending.promise;
  };
  const ready = async (frame: { epoch: string; sequence: number }) => {
    ws.send(JSON.stringify({ type: "ready", epoch: frame.epoch, sequence: frame.sequence }));
    return await next();
  };
  return { next, ready, ws };
}

function fallbackClock() {
  const callbacks: (() => void)[] = [];
  const original = globalThis.setTimeout;
  const handles: Timer[] = [];
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 5000) {
      callbacks.push(fn);
      const handle = original(() => {}, 60_000);
      handles.push(handle);
      return handle;
    }
    return original(fn, ms, ...args);
  }) as typeof setTimeout);
  cleanups.push(async () => { timer.mockRestore(); for (const handle of handles) clearTimeout(handle); });
  return { fire() { for (const callback of callbacks.splice(0)) callback(); } };
}

test("lateReadyClearsOnlyCurrentWidget without false deferred prompts", async () => {
  const clock = fallbackClock();
  const h = host(); await h.controller.lifecycle(h.ctx, "start");
  h.add(answer("m1")); await h.controller.reconcile(h.ctx);
  expect(h.widgets.has("visual-companion-diagrams")).toBe(false);
  expect(h.notices.some(text => text.includes("/diagram"))).toBe(false);
  const auth = await authenticate(h.launch("diagrams")); const c = await client(auth);
  const first = await c.next();
  expect((await c.ready(first)).type).toBe("ready");
  expect(h.widgets.has("visual-companion-diagrams")).toBe(false);
  clock.fire(); expect(h.widgets.has("visual-companion-diagrams")).toBe(false);
  h.add(answer("m2")); await h.controller.reconcile(h.ctx);
  const second = await c.next();
  clock.fire(); expect(h.widgets.has("visual-companion-diagrams")).toBe(true);
  expect((await c.ready(first)).type).toBe("error");
  expect(h.widgets.has("visual-companion-diagrams")).toBe(true);
  expect((await c.ready(second)).type).toBe("ready");
  expect(h.widgets.has("visual-companion-diagrams")).toBe(false);
  expect(h.notices.some(text => text.includes("/diagram"))).toBe(false);
});

test("loading timeout offers a fresh unused link and late ready clears it independently", async () => {
  const clock = fallbackClock(); let now = 0;
  const h = host({ now: () => now }); await h.controller.lifecycle(h.ctx, "start");
  const shown = await h.controller.show(h.ctx, { title: "Loading", html: "Loading" });
  expect(shown.status).toBe("pending");
  expect(JSON.stringify(shown)).not.toMatch(/127\.0\.0\.1|http:|#/);
  const auth = await authenticate(h.launch("brainstorming"));
  now = 60_001; clock.fire();
  expect(h.widgets.has("visual-companion-brainstorming")).toBe(true);
  await authenticate(h.link("brainstorming"));
  const c = await client(auth); const frame = await c.next(); await c.ready(frame);
  expect(h.widgets.has("visual-companion-brainstorming")).toBe(false);
});

test("ready clears only its channel and close cancels the remaining fallback", async () => {
  const clock = fallbackClock(); const h = host(); await h.controller.lifecycle(h.ctx, "start");
  h.add(answer("m1")); await h.controller.reconcile(h.ctx);
  const diagrams = await client(await authenticate(h.launch("diagrams"))); const frame = await diagrams.next();
  await h.controller.show(h.ctx, { title: "Other channel", html: "Other channel" });
  clock.fire();
  expect(h.widgets.has("visual-companion-diagrams")).toBe(true);
  expect(h.widgets.has("visual-companion-brainstorming")).toBe(true);
  await diagrams.ready(frame);
  expect(h.widgets.has("visual-companion-diagrams")).toBe(false);
  expect(h.widgets.has("visual-companion-brainstorming")).toBe(true);
  await h.controller.close(h.ctx); clock.fire();
  expect(h.widgets.size).toBe(0);
});

for (const beforeTimeout of [true, false]) {
  test(`closing brainstorming preserves diagrams readiness ${beforeTimeout ? "before" : "after"} fallback`, async () => {
    const clock = fallbackClock(); const h = host(); await h.controller.lifecycle(h.ctx, "start");
    h.add(answer("m1")); await h.controller.reconcile(h.ctx);
    const diagrams = await client(await authenticate(h.launch("diagrams"))); const frame = await diagrams.next();
    await h.controller.show(h.ctx, { title: "Close only this", html: "Close only this" });
    if (!beforeTimeout) clock.fire();
    await h.controller.close(h.ctx);
    if (beforeTimeout) clock.fire();
    expect(h.widgets.has("visual-companion-diagrams")).toBe(true);
    expect(h.widgets.has("visual-companion-brainstorming")).toBe(false);
    await diagrams.ready(frame);
    expect(h.widgets.has("visual-companion-diagrams")).toBe(false);
  });
}

test("closing brainstorming during diagrams CLI creation preserves fallback and late ready", async () => {
  const clock = fallbackClock(); const h = host(); await h.controller.lifecycle(h.ctx, "start");
  const gate = Promise.withResolvers<void>(); h.pauseCreate(gate.promise);
  h.add(answer("m1")); const pending = h.controller.reconcile(h.ctx); await h.creating;
  const diagrams = await client(await authenticate(h.launch("diagrams"))); const frame = await diagrams.next();
  await h.controller.close(h.ctx);
  gate.resolve(); await pending;
  expect(h.widgets.has("visual-companion-diagrams")).toBe(false);
  clock.fire();
  expect(h.widgets.has("visual-companion-diagrams")).toBe(true);
  expect(h.widgets.has("visual-companion-brainstorming")).toBe(false);
  await diagrams.ready(frame);
  expect(h.widgets.has("visual-companion-diagrams")).toBe(false);
  expect(h.notices.some(text => text.includes("unavailable"))).toBe(false);
});

test("closing brainstorming still cancels its in-flight HTML presentation", async () => {
  const clock = fallbackClock(); const h = host(); await h.controller.lifecycle(h.ctx, "start");
  const gate = Promise.withResolvers<void>(); h.pauseCreate(gate.promise);
  const pending = h.controller.show(h.ctx, { title: "Old", html: "Old" }); await h.creating;
  const brain = await authenticate(h.launch("brainstorming"));
  await h.controller.close(h.ctx);
  expect(activeScreen(await snapshot(brain))).toBeNull();
  gate.resolve(); await expect(pending).rejects.toThrow("Visual operation cancelled");
  clock.fire(); expect(h.widgets.size).toBe(0);
  await h.controller.show(h.ctx, { title: "New", html: "New" });
  expect(h.confirms).toBe(2);
});

for (const early of [false, true]) {
  test(`ready ${early ? "before" : "after"} CLI failure clears an updated Orca fallback`, async () => {
    const h = host(); await h.controller.lifecycle(h.ctx, "start");
    h.add(answer("m1")); await h.controller.reconcile(h.ctx);
    const diagrams = await client(await authenticate(h.launch("diagrams")));
    await diagrams.ready(await diagrams.next());
    const gate = Promise.withResolvers<void>(); h.failCLI(gate.promise);
    h.add(answer("m2")); const updating = h.controller.reconcile(h.ctx);
    const frame = await diagrams.next(); await h.failing;
    if (early) await diagrams.ready(frame);
    gate.resolve(); await updating;
    if (!early) {
      expect(h.widgets.has("visual-companion-diagrams")).toBe(true);
      await diagrams.ready(frame);
    }
    expect(h.widgets.has("visual-companion-diagrams")).toBe(false);
    expect(h.notices.some(text => text.includes("/diagram"))).toBe(false);
  });
}

test("CLI refusal keeps a real fallback without pretending the panel was deferred", async () => {
  const h = host({ cliFails: true }); await h.controller.lifecycle(h.ctx, "start");
  h.add(answer("m1")); await h.controller.reconcile(h.ctx);
  const auth = await authenticate(h.link("diagrams"));
  expect(diagramItems(await snapshot(auth)).map(item => item.id)).toEqual(["m1:0"]);
  expect(h.notices.some(text => text.includes("/diagram"))).toBe(false);
});

test("local and SSH preserve working visible links and tunnel instructions", async () => {
  for (const options of [{ local: true }, { remote: true }]) {
    const h = host(options); await h.controller.lifecycle(h.ctx, "start");
    await h.controller.show(h.ctx, { title: "Fallback", html: "Fallback" });
    const auth = await authenticate(h.link("brainstorming"));
    expect(activeScreen(await snapshot(auth))?.title).toBe("Fallback");
    expect([...h.widgets.values()].flat().some(line => line.includes("through SSH"))).toBe(Boolean("remote" in options));
  }
});

for (const reason of ["branch", "clear", "switch", "shutdown"] as const) {
  test(`loading fallback is cancelled by ${reason}`, async () => {
    const clock = fallbackClock(); const h = host(); await h.controller.lifecycle(h.ctx, "start");
    h.add(answer("m1")); await h.controller.reconcile(h.ctx);
    await h.controller.lifecycle(h.ctx, reason); clock.fire();
    expect(h.widgets.size).toBe(0);
  });
}

test("ready before CLI completion never flashes a link or deferred prompt", async () => {
  const clock = fallbackClock(); const h = host(); await h.controller.lifecycle(h.ctx, "start");
  const gate = Promise.withResolvers<void>(); h.pauseCreate(gate.promise);
  h.add(answer("m1")); const pending = h.controller.reconcile(h.ctx); await h.creating;
  expect(h.widgets.size).toBe(0);
  const c = await client(await authenticate(h.launch("diagrams"))); await c.ready(await c.next());
  gate.resolve(); await pending; clock.fire();
  expect(h.widgets.size).toBe(0); expect(h.notices.some(text => text.includes("/diagram"))).toBe(false);
});

export async function authenticate(link: string): Promise<AuthenticatedPreview> {
  const url = new URL(link);
  const response = await fetch(new URL("exchange", url), { method: "POST", headers: { Origin: url.origin, "Content-Type": "application/json" }, body: JSON.stringify({ token: url.hash.slice(1) }) });
  expect(response.status).toBe(200);
  return { base: new URL(".", url), cookie: response.headers.get("set-cookie")!.split(";")[0]!, config: await response.json() as { epoch: string; entry: string } };
}
export interface AuthenticatedPreview { base: URL; cookie: string; config: { epoch: string; entry: string } }
export async function snapshot(auth: AuthenticatedPreview): Promise<ViewFrame> {
  return await (await fetch(new URL("state", auth.base), { headers: { Cookie: auth.cookie } })).json() as ViewFrame;
}

test("startup, cancelled answers, empty commands, remote and subagents never open", async () => {
  const h = host(); h.setBranch([answer("old1")]);
  await h.controller.lifecycle(h.ctx, "start");
  await h.controller.reconcile(h.ctx);
  h.add(answer("cancel2", diagram, "aborted")); await h.controller.reconcile(h.ctx);
  expect(h.openCount).toBe(0);
  const empty = host(); await empty.controller.lifecycle(empty.ctx, "start"); await empty.controller.diagrams(empty.ctx);
  expect(empty.openCount).toBe(0);
  const remote = host({ remote: true }); await remote.controller.lifecycle(remote.ctx, "start");
  remote.mode.mode = "auto"; remote.add(answer("ssh1")); await remote.controller.reconcile(remote.ctx);
  expect(remote.openCount).toBe(0); expect(remote.widgets.size).toBe(0);
  const sub = host(); sub.ctx.agent = { kind: "subagent", id: "child" } as never;
  await sub.controller.lifecycle(sub.ctx, "start"); sub.add(answer("sub1")); await sub.controller.reconcile(sub.ctx);
  expect(sub.openCount).toBe(0);
});

test("first successful main diagram opens once and duplicate delivery does not publish again", async () => {
  const h = host(); await h.controller.lifecycle(h.ctx, "start");
  h.add(answer("m1")); await Promise.all([h.controller.reconcile(h.ctx), h.controller.reconcile(h.ctx)]);
  expect(h.openCount).toBe(1);
  const auth = await authenticate(h.launch("diagrams"));
  const first = await snapshot(auth);
  expect(diagramItems(first).map(item => item.id)).toEqual(["m1:0"]);
  await h.controller.reconcile(h.ctx);
  expect((await snapshot(auth)).sequence).toBe(first.sequence);
  expect(h.openCount).toBe(1);
});

test("manual close suppresses automatic reopening until explicit diagram resume without changing mode", async () => {
  const h = host(); await h.controller.lifecycle(h.ctx, "start"); h.add(answer("m1")); await h.controller.reconcile(h.ctx);
  expect(h.openCount).toBe(1); h.tabs.splice(0);
  h.add(answer("m2")); await h.controller.reconcile(h.ctx);
  expect(h.openCount).toBe(1); expect(h.mode.muted).toBe(true); expect(h.mode.mode).toBe("auto");
  h.add(answer("m3")); await h.controller.reconcile(h.ctx); expect(h.openCount).toBe(1);
  await h.controller.diagrams(h.ctx); expect(h.openCount).toBe(2); expect(h.mode.muted).toBe(false);
});

test("parallel shows keep the already-created page launch usable before delayed bootstrap", async () => {
  const h = host(); await h.controller.lifecycle(h.ctx, "start");
  const input = { title: "Delayed", html: "<button>Delayed</button>" };
  const results = await Promise.all([h.controller.show(h.ctx, input), h.controller.show(h.ctx, input)]);
  expect(results[0]?.screenId).toBe(results[1]?.screenId);
  const create = h.calls.find(args => args[2] === "create")!;
  const original = create[create.indexOf("--url") + 1]!;
  const auth = await authenticate(original);
  expect(activeScreen(await snapshot(auth))?.title).toBe("Delayed");
  expect(h.openCount).toBe(1);
});

test("manual and unmeasured smart modes retain diagrams without guessing terminal overflow", async () => {
  const h = host(); await h.controller.lifecycle(h.ctx, "start"); h.mode.mode = "manual";
  h.add(answer("m1")); await h.controller.reconcile(h.ctx); expect(h.openCount).toBe(0);
  h.mode.mode = "smart"; h.add(answer("m2")); await h.controller.reconcile(h.ctx); expect(h.openCount).toBe(0);
  expect(h.notices.some(text => text.includes("/diagram"))).toBe(true);
  await h.controller.diagrams(h.ctx); expect(h.openCount).toBe(1);
  const auth = await authenticate(h.launch("diagrams")); expect(diagramItems(await snapshot(auth))).toHaveLength(2);
});

test("HTML and diagrams use one listener and automatic diagrams do not displace the mockup", async () => {
  const h = host(); await h.controller.lifecycle(h.ctx, "start");
  await h.controller.show(h.ctx, { title: "Options", html: "<button data-choice='a'>A</button>" });
  expect(h.openCount).toBe(1);
  const brain = await authenticate(h.launch("brainstorming"));
  h.add(answer("m1")); await h.controller.reconcile(h.ctx);
  expect(h.openCount).toBe(1);
  expect(h.widgets.has("visual-companion-diagrams")).toBe(false);
  expect(h.notices.some(text => text.includes("/diagram"))).toBe(true);
  await h.controller.diagrams(h.ctx);
  const diagrams = await authenticate(h.launch("diagrams")); expect(diagrams.base.origin).toBe(brain.base.origin);
  expect(activeScreen(await snapshot(brain))?.title).toBe("Options");
  expect(diagramItems(await snapshot(diagrams)).map(item => item.id)).toEqual(["m1:0"]);
  await h.controller.diagrams(h.ctx); expect(h.openCount).toBe(2);
});

test("branch/reset changes immediately clear old HTML and show only the actual branch without auto-opening", async () => {
  const h = host(); await h.controller.lifecycle(h.ctx, "start"); h.add(answer("m1")); await h.controller.reconcile(h.ctx);
  const diagrams = await authenticate(h.launch("diagrams"));
  await h.controller.show(h.ctx, { title: "Old", html: "Old" }); const brain = await authenticate(h.launch("brainstorming"));
  h.setBranch([answer("other2")]); await h.controller.lifecycle(h.ctx, "branch");
  expect(diagramItems(await snapshot(diagrams)).map(item => item.id)).toEqual(["other2:0"]);
  expect((await snapshot(diagrams)).view).toMatchObject({ selection: "restore" });
  await h.controller.diagrams(h.ctx);
  expect((await snapshot(diagrams)).view).toMatchObject({ selection: "latest" });
  expect(activeScreen(await snapshot(brain))).toBeNull(); expect(h.openCount).toBe(2);
  await h.controller.reconcile(h.ctx); expect(h.openCount).toBe(2);
  h.setBranch([answer("other2"), { type: "reset_boundary", id: "reset", parentId: null, timestamp: "2026-12-27T00:00:00Z" }]);
  await h.controller.lifecycle(h.ctx, "clear"); expect(diagramItems(await snapshot(diagrams))).toEqual([]);
  expect(activeScreen(await snapshot(brain))).toBeNull(); expect(h.mode.mode).toBe("auto");
  await h.controller.show(h.ctx, { title: "New", html: "New" }); expect(h.confirms).toBe(2);
});

test("silent rewind is reconciled before output and old event IDs are revoked", async () => {
  const h = host(); await h.controller.lifecycle(h.ctx, "start");
  const old = await h.controller.show(h.ctx, { title: "Old", html: "Old" });
  h.add(answer("m1")); await h.controller.reconcile(h.ctx);
  await h.controller.diagrams(h.ctx);
  const auth = await authenticate(h.launch("diagrams"));
  h.setBranch([answer("new2")]); await h.controller.reconcile(h.ctx);
  await expect(h.controller.events(h.ctx, old.screenId)).rejects.toThrow();
  expect(h.openCount).toBe(2);
  expect(diagramItems(await snapshot(auth)).map(item => item.id)).toEqual(["new2:0"]);
});

test("late CLI completion after branch/reset/shutdown cannot publish or return a stale screen", async () => {
  for (const reason of ["branch", "clear", "shutdown"] as const) {
    const h = host(); await h.controller.lifecycle(h.ctx, "start");
    const gate = Promise.withResolvers<void>(); h.pauseCreate(gate.promise);
    const pending = h.controller.show(h.ctx, { title: "Old", html: "Old" });
    await h.creating; const auth = await authenticate(h.launch("brainstorming"));
    h.setBranch([answer("next2")]); await h.controller.lifecycle(h.ctx, reason);
    if (reason !== "shutdown") expect(activeScreen(await snapshot(auth))).toBeNull();
    gate.resolve(); await expect(pending).rejects.toThrow();
    expect(h.widgets.size).toBe(0);
  }
});

test("session switch and restart revoke old HTTP access without replaying stored diagrams", async () => {
  const h = host(); await h.controller.lifecycle(h.ctx, "start"); h.add(answer("m1")); await h.controller.reconcile(h.ctx);
  const auth = await authenticate(h.launch("diagrams")); h.setSession("session-b"); h.setBranch([answer("old2")]);
  await h.controller.lifecycle(h.ctx, "switch");
  await expect(fetch(new URL("state", auth.base), { headers: { Cookie: auth.cookie } })).rejects.toThrow();
  await h.controller.reconcile(h.ctx); expect(h.openCount).toBe(1);
  await h.controller.lifecycle(h.ctx, "start"); await h.controller.reconcile(h.ctx); expect(h.openCount).toBe(1);
});

test("four-hour expiry recovers only on the next permitted explicit action", async () => {
  let now = 0; const h = host({ local: true, now: () => now }); await h.controller.lifecycle(h.ctx, "start");
  await h.controller.show(h.ctx, { title: "First", html: "First" }); const old = await authenticate(h.launch("brainstorming"));
  now = 4 * 60 * 60 * 1000; await fetch(new URL("state", old.base), { headers: { Cookie: old.cookie } }).catch(() => {});
  const next = await h.controller.show(h.ctx, { title: "Second", html: "Second" });
  const current = await authenticate(h.launch("brainstorming")); expect(current.config.epoch).not.toBe(old.config.epoch);
  expect(activeScreen(await snapshot(current))?.id).toBe(next.screenId); expect(h.calls).toEqual([]);
});

test("production registry serves the complete local worker/WASM graph through authenticated routes", async () => {
  const h = host({ local: true }); await h.controller.lifecycle(h.ctx, "start");
  await h.controller.show(h.ctx, { title: "Local", html: "<output id='x'></output><script>ui.text('x',42)</script>" });
  const auth = await authenticate(h.launch("brainstorming")); expect(auth.config.entry).toBe("app/brainstorming.js");
  const ids = ["brainstorming.js", "brainstorming.html", "brainstorming.css", "channel.js", "comparison.js", "sandbox.js", "markup.js", "runtime.worker.js", "purify.es.mjs", "module-ES6BEMUI.mjs", "chunk-V2S4ZYJR.mjs", "quickjs-ffi-types.mjs", "ffi.mjs", "emscripten-module.browser.mjs", "emscripten-module.wasm"];
  for (const id of ids) {
    const response = await fetch(new URL("app/" + id, auth.base), { headers: { Cookie: auth.cookie } });
    expect(response.status).toBe(200);
    if (id === "comparison.js") {
      expect(response.headers.get("Content-Type")).toContain("javascript");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(await Bun.file(new URL("../web/comparison.js", import.meta.url)).bytes());
    }
    if (id.endsWith(".wasm")) {
      expect(response.headers.get("Content-Type")).toBe("application/wasm");
      expect(WebAssembly.validate(await response.arrayBuffer())).toBe(true);
    }
  }
  expect((await fetch(new URL("app/package.json", auth.base), { headers: { Cookie: auth.cookie } })).status).toBe(404);
  h.add(answer("m1")); await h.controller.reconcile(h.ctx);
  const diagrams = await authenticate(h.launch("diagrams"));
  expect(diagrams.config.entry).toBe("app/diagrams.js");
  for (const id of ["diagrams.js", "diagrams.html", "diagrams.css", "channel.js", "mermaid.min.js", "purify.min.js"]) {
    expect((await fetch(new URL("app/" + id, diagrams.base), { headers: { Cookie: diagrams.cookie } })).status).toBe(200);
  }
});

test("live instances sharing a session ID have disjoint servers, screen IDs and access", async () => {
  const one = host({ local: true }); const two = host({ local: true });
  await one.controller.lifecycle(one.ctx, "start"); await two.controller.lifecycle(two.ctx, "start");
  const first = await one.controller.show(one.ctx, { title: "One", html: "One" });
  const second = await two.controller.show(two.ctx, { title: "Two", html: "Two" });
  const a = await authenticate(one.link("brainstorming")); const b = await authenticate(two.link("brainstorming"));
  expect(a.base.origin).not.toBe(b.base.origin); expect(first.screenId).not.toBe(second.screenId);
  expect((await fetch(new URL("state", a.base), { headers: { Cookie: b.cookie } })).status).toBe(403);
  await expect(one.controller.events(one.ctx, second.screenId)).rejects.toThrow();
  expect(activeScreen(await snapshot(a))?.title).toBe("One"); expect(activeScreen(await snapshot(b))?.title).toBe("Two");
});

test("branch changes preserve manual-close muting until diagram resume or explicit session clear", async () => {
  const h = host(); await h.controller.lifecycle(h.ctx, "start"); h.add(answer("m1")); await h.controller.reconcile(h.ctx);
  h.tabs.splice(0); h.add(answer("m2")); await h.controller.reconcile(h.ctx); expect(h.mode.muted).toBe(true);
  h.setBranch([answer("branch3")]); await h.controller.lifecycle(h.ctx, "branch");
  h.add(answer("branch4")); await h.controller.reconcile(h.ctx);
  expect(h.openCount).toBe(1); expect(h.mode.muted).toBe(true);
  await h.controller.lifecycle(h.ctx, "clear"); expect(h.mode.muted).toBe(false);
  h.add(answer("m5")); await h.controller.reconcile(h.ctx); expect(h.openCount).toBe(2);
});

test("actual idle stop clears host feedback and private links without a second timer", async () => {
  let now = 0; const h = host({ remote: true, now: () => now }); await h.controller.lifecycle(h.ctx, "start");
  const first = await h.controller.show(h.ctx, { title: "Expired", html: "Expired" });
  const auth = await authenticate(h.launch("brainstorming"));
  now = 4 * 60 * 60 * 1000; await fetch(new URL("state", auth.base), { headers: { Cookie: auth.cookie } }).catch(() => {});
  expect(h.widgets.size).toBe(0);
  await expect(h.controller.events(h.ctx, first.screenId)).rejects.toThrow();
  h.mode.mode = "auto"; h.add(answer("ssh2")); await h.controller.reconcile(h.ctx);
  expect(h.openCount).toBe(0); expect(h.widgets.size).toBe(0);
  await h.controller.show(h.ctx, { title: "Allowed", html: "Allowed" });
  const current = await authenticate(h.launch("brainstorming")); expect(current.config.epoch).not.toBe(auth.config.epoch);
  expect(h.confirms).toBe(2);
});

test("stop notification is exactly once even when its observer stops reentrantly", async () => {
  let now = 0; let stops = 0;
  const session = await startSession(crypto.randomUUID(), () => {}, { now: () => now, onStop: () => { stops++; void session.stop(); } });
  try {
    expect(await session.healthy()).toBe(true);
    now = 4 * 60 * 60 * 1000; expect(await session.healthy()).toBe(false);
    await session.stop(); await session.stop(); expect(stops).toBe(1);
  } finally { await session.stop(); }
});

test("a branch change at the first async boundary cannot authorize old HTML", async () => {
  const h = host({ local: true }); await h.controller.lifecycle(h.ctx, "start");
  const pending = h.controller.show(h.ctx, { title: "Old branch", html: "Old branch" });
  h.setBranch([answer("new2")]); await h.controller.lifecycle(h.ctx, "branch");
  await expect(pending).rejects.toThrow(); expect(h.confirms).toBe(0); expect(h.widgets.size).toBe(0);
});

test("the first HTML action at four hours rotates its listener and asks fresh consent without a preflight request", async () => {
  let now = 0; const h = host({ local: true, now: () => now }); await h.controller.lifecycle(h.ctx, "start");
  await h.controller.show(h.ctx, { title: "Before", html: "Before" });
  const previous = await authenticate(h.launch("brainstorming"));
  now = 4 * 60 * 60 * 1000;
  const shown = await h.controller.show(h.ctx, { title: "After", html: "After" });
  const current = await authenticate(h.launch("brainstorming"));
  expect(current.config.epoch).not.toBe(previous.config.epoch);
  expect(activeScreen(await snapshot(current))?.id).toBe(shown.screenId); expect(h.confirms).toBe(2);
});

test("the first manual diagram action at four hours restores the actual history without a preflight request", async () => {
  let now = 0; const h = host({ local: true, now: () => now }); await h.controller.lifecycle(h.ctx, "start");
  h.add(answer("m1")); await h.controller.reconcile(h.ctx);
  const previous = await authenticate(h.launch("diagrams"));
  now = 4 * 60 * 60 * 1000; await h.controller.diagrams(h.ctx);
  const current = await authenticate(h.launch("diagrams"));
  expect(current.config.epoch).not.toBe(previous.config.epoch);
  expect(diagramItems(await snapshot(current)).map(item => item.id)).toEqual(["m1:0"]);
});

test("idle rotation remembers an undiscovered manual close until explicit diagram resume", async () => {
  let now = 0; const h = host({ now: () => now }); await h.controller.lifecycle(h.ctx, "start");
  h.add(answer("m1")); await h.controller.reconcile(h.ctx);
  const previous = await authenticate(h.launch("diagrams"));
  h.tabs.splice(0); now = 4 * 60 * 60 * 1000;
  h.add(answer("m2")); await h.controller.reconcile(h.ctx);
  expect(h.openCount).toBe(1);
  expect(h.mode.muted).toBe(true);
  h.add(answer("m3")); await h.controller.reconcile(h.ctx);
  expect(h.openCount).toBe(1);
  await h.controller.diagrams(h.ctx);
  expect(h.openCount).toBe(2);
  const current = await authenticate(h.launch("diagrams"));
  expect(current.config.epoch).not.toBe(previous.config.epoch);
  expect(diagramItems(await snapshot(current)).map(item => item.id)).toEqual(["m1:0", "m2:0", "m3:0"]);
  expect(h.mode.muted).toBe(false);
});

test("an idle presentation cannot revoke fresh consent when its old CLI reply arrives", async () => {
  let now = 0; const h = host({ now: () => now }); await h.controller.lifecycle(h.ctx, "start");
  const gate = Promise.withResolvers<void>(); h.pauseCreate(gate.promise);
  const old = h.controller.show(h.ctx, { title: "Old", html: "Old" }); await h.creating;
  const expired = await authenticate(h.launch("brainstorming")); now = 4 * 60 * 60 * 1000;
  await fetch(new URL("state", expired.base), { headers: { Cookie: expired.cookie } }).catch(() => {});
  const next = h.controller.show(h.ctx, { title: "New", html: "New" }); gate.resolve();
  await expect(old).rejects.toThrow(); const shown = await next;
  const current = await authenticate(h.launch("brainstorming"));
  expect(activeScreen(await snapshot(current))?.id).toBe(shown.screenId); expect(h.confirms).toBe(2);
});
