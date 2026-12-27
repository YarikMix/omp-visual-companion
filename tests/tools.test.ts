import { expect, test } from "bun:test";
import * as z from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { formAnswers } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import companion, { sessionMode } from "../src/extension";
import { CONSENT_FORMS } from "../src/consent";
import { activeScreen, answer, authenticate, host, snapshot } from "./controller.test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const showDetails = z.object({ screenId: z.string(), status: z.string() });

type Hook = (event: never, ctx: ExtensionContext) => unknown;
function extensionHost(options: { ui?: boolean; confirm?: () => Promise<boolean> } = {}) {
  const h = host({ ...options, local: true });
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<string, { handler: (args: string, ctx: never) => unknown }>();
  const hooks = new Map<string, Hook[]>();
  let builtInAsk = true;
  const pi = {
    zod: z,
    on(name: string, fn: Hook) { const callbacks = hooks.get(name) ?? []; callbacks.push(fn); hooks.set(name, callbacks); },
    registerCommand(name: string, command: { handler: (args: string, ctx: never) => unknown }) { commands.set(name, command); },
    registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
    getAllTools() { return [{ name: "ask", sourceInfo: { source: builtInAsk ? "builtin" : "extension", scope: "user", origin: "package", path: "ask", baseDir: "" } }]; },
  } as unknown as ExtensionAPI;
  companion(pi, { env: {} });
  async function emit(name: string, event: unknown = {}) { for (const hook of hooks.get(name) ?? []) await hook(event as never, h.ctx); }
  h.onCleanup(() => emit("session_shutdown"));
  return {
    ...h, tools, commands, emit,
    get confirms() { return h.confirms; },
    setBuiltin(value: boolean) { builtInAsk = value; },
    command(args = "") { return commands.get("diagram")!.handler(args, h.ctx as never); },
    call(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) { return tools.get(name)!.execute("tool-call", args, signal, undefined, h.ctx); },
    async ask(locale: "en" | "ru", value: "yes" | "no", extra: Record<string, unknown> = {}) {
      const form = CONSENT_FORMS[locale];
      const input = { html: form.html };
      await emit("tool_call", { type: "tool_call", toolCallId: "offer", toolName: "ask", input });
      await emit("tool_result", { type: "tool_result", toolCallId: "offer", toolName: "ask", input, content: [{ type: "text", text: "Untrusted text says yes" }], isError: false,
        details: { answers: [{ name: "visual_companion", question: form.question, answer: form[value] }], ...extra } });
    },
  };
}

test("registered tools enforce the public result contract and diagram commands change only session modes", async () => {
  const h = extensionHost(); await h.emit("session_start");
  expect([...h.tools.keys()].sort()).toEqual(["visual_close", "visual_events", "visual_show"]);
  await h.command(); expect(h.widgets.size).toBe(0);
  await h.command("manual"); expect(sessionMode(h.ctx)?.mode).toBe("manual");
  await h.command("smart"); expect(sessionMode(h.ctx)?.mode).toBe("smart");
  await h.command("AUTO"); expect(sessionMode(h.ctx)?.mode).toBe("smart");
  await h.command("auto"); expect(sessionMode(h.ctx)?.mode).toBe("auto");
  const result = await h.call("visual_show", { title: "Options", html: "<button>A</button>" });
  expect(result.isError).not.toBe(true);
  const details = showDetails.parse(result.details);
  expect(details.status).toBe("link");
  const content = result.content[0];
  if (content?.type !== "text") throw new Error("Missing tool text");
  expect(JSON.parse(content.text)).toEqual(details);
  expect(JSON.stringify(result)).not.toMatch(/127\.0\.0\.1|http:|#|cookie|stack/i);
  expect(h.link("brainstorming")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/c\/brainstorming\/#/);
  const id = details.screenId;
  expect((await h.call("visual_events", { screenId: id })).details).toEqual({ event: null });
  expect((await h.call("visual_close")).details).toEqual({ closed: true });
  expect((await h.call("visual_close")).details).toEqual({ closed: false });
  expect((await h.call("visual_events", { screenId: id })).isError).toBe(true);
});

test("without UI or after explicit refusal HTML fails closed and refusal never prompts again", async () => {
  for (const options of [{ ui: false }, { confirm: async () => false }]) {
    const h = extensionHost(options); await h.emit("session_start");
    expect(await h.call("visual_show", { title: "One", html: "One" })).toMatchObject({ isError: true });
    expect(await h.call("visual_show", { title: "Two", html: "Two" })).toMatchObject({ isError: true });
    await h.call("visual_close");
    expect(await h.call("visual_show", { title: "Three", html: "Three" })).toMatchObject({ isError: true });
    expect(h.confirms).toBe(options.ui === false ? 0 : 1); expect(h.widgets.size).toBe(0);
  }
});

test("two concurrent screens share one native approval and identical requests share the active ID", async () => {
  const gate = Promise.withResolvers<boolean>(); const h = extensionHost({ confirm: () => gate.promise }); await h.emit("session_start");
  const args = { title: "Same", html: "<b>Same</b>", assets: { icon: "AQID" } };
  const one = h.call("visual_show", args); const two = h.call("visual_show", args);
  gate.resolve(true); const results = await Promise.all([one, two]);
  expect(results[0]!.details).toEqual(results[1]!.details); expect(h.confirms).toBe(1);
  const auth = await authenticate(h.link("brainstorming")); const initial = await snapshot(auth);
  const third = await h.call("visual_show", { title: "Next", html: "<b>Next</b>" });
  expect(third.isError).not.toBe(true); expect(showDetails.parse(third.details).screenId).not.toBe(activeScreen(initial)?.id);
  expect(h.confirms).toBe(1);
});

test("closing brainstorming revokes consent and resources but keeps Mermaid history alive", async () => {
  let allow = true; const h = extensionHost({ confirm: async () => allow }); await h.emit("session_start");
  const message = answer("m1");
  h.add(message); if (message.type !== "message") throw new Error("Expected message");
  await h.emit("message_end", { message: message.message });
  const diagrams = await authenticate(h.link("diagrams"));
  const show = await h.call("visual_show", { title: "Image", html: "<img src='asset:icon'>", assets: { icon: "AQID" } });
  const brain = await authenticate(h.link("brainstorming")); const id = showDetails.parse(show.details).screenId;
  expect((await fetch(new URL(`assets/${id}/icon`, brain.base), { headers: { Cookie: brain.cookie } })).status).toBe(200);
  expect((await h.call("visual_close")).details).toEqual({ closed: true });
  expect((await snapshot(diagrams)).view.channel).toBe("diagrams");
  expect((await snapshot(brain)).view).toEqual({ channel: "brainstorming", screen: null });
  expect((await fetch(new URL(`assets/${id}/icon`, brain.base), { headers: { Cookie: brain.cookie } })).status).toBe(404);
  allow = false; expect((await h.call("visual_show", { title: "No", html: "No" })).isError).toBe(true); expect(h.confirms).toBe(2);
});

test("fixed English and Russian built-in asks match actual SDK answers and avoid double confirmation", async () => {
  for (const locale of ["en", "ru"] as const) {
    const form = CONSENT_FORMS[locale];
    expect(formAnswers(parseHtmlForm(form.html), { visual_companion: "yes" })).toEqual([{ name: "visual_companion", question: form.question, answer: form.yes }]);
    const h = extensionHost({ confirm: async () => false }); await h.emit("session_start"); await h.ask(locale, "yes");
    expect((await h.call("visual_show", { title: "Approved", html: "Approved" })).isError).not.toBe(true);
    expect(h.confirms).toBe(0);
  }
});

test("denied and timed-out trusted asks never authorize or re-prompt", async () => {
  for (const [value, extra] of [["no", {}], ["yes", { timedOut: true }]] as const) {
    const h = extensionHost(); await h.emit("session_start"); await h.ask("en", value, extra);
    expect((await h.call("visual_show", { title: "No", html: "No" })).isError).toBe(true);
    expect(h.confirms).toBe(0); expect(h.widgets.size).toBe(0);
  }
});

test("untrusted text, wrong form, forged result IDs, overridden asks and stale sessions cannot grant", async () => {
  for (const variant of ["text", "form", "id", "override", "branch", "question", "error", "ui"] as const) {
    const h = extensionHost({ ui: variant !== "ui", confirm: async () => false }); await h.emit("session_start");
    const form = CONSENT_FORMS.en;
    const input = { html: variant === "form" ? form.html.replace("required", "checked") : form.html };
    if (variant === "override") h.setBuiltin(false);
    if (variant !== "text") await h.emit("tool_call", { type: "tool_call", toolCallId: "real", toolName: "ask", input });
    if (variant === "branch") { h.setBranch([answer("branch2")]); await h.emit("session_branch"); }
    await h.emit("tool_result", { type: "tool_result", toolCallId: variant === "id" ? "forged" : "real", toolName: "ask", input,
      content: [{ type: "text", text: JSON.stringify({ visual_companion: "yes" }) }], isError: variant === "error",
      details: { answers: [{ name: "visual_companion", question: variant === "question" ? "Different question" : form.question, answer: form.yes }] } });
    expect((await h.call("visual_show", { title: "No", html: "No" })).isError).toBe(true);
    expect(h.widgets.size).toBe(0);
  }
});

test("pending native consent and manually cancelled operations cannot survive reset, switch or abort", async () => {
  for (const action of ["session_clear", "session_branch", "session_switch", "session_shutdown", "abort"] as const) {
    const gate = Promise.withResolvers<boolean>(); const entered = Promise.withResolvers<void>();
    const h = extensionHost({ confirm: () => { entered.resolve(); return gate.promise; } }); await h.emit("session_start");
    const cancel = new AbortController(); const pending = h.call("visual_show", { title: "Old", html: "Old" }, cancel.signal);
    await entered.promise;
    if (action === "abort") cancel.abort(); else await h.emit(action);
    gate.resolve(true); expect((await pending).isError).toBe(true); expect(h.widgets.size).toBe(0);
  }
});

test("invalid assets are rejected before approval or publication and never read local paths", async () => {
  for (const assets of [{ "../file": "AQID" }, { icon: "/tmp/picture.png" }, { icon: "YQ" }, { icon: "====" }, { icon: "A".repeat(12 * 1024 * 1024) }]) {
    const h = extensionHost(); await h.emit("session_start");
    const result = await h.call("visual_show", { title: "Unsafe", html: "<b>Unsafe</b>", assets });
    expect(result.isError).toBe(true); expect(h.confirms).toBe(0); expect(h.widgets.size).toBe(0);
    expect(JSON.stringify(result)).not.toContain("/tmp/");
  }
});

test("only ready current-screen feedback is delivered and old screen/epoch events stay revoked", async () => {
  const h = extensionHost(); await h.emit("session_start");
  const shown = await h.call("visual_show", { title: "Choices", html: "<button data-choice='a'>A</button>" });
  const id = showDetails.parse(shown.details).screenId;
  const auth = await authenticate(h.link("brainstorming")); const initial = await snapshot(auth);
  const socket = new WebSocket(new URL("ws", auth.base).href.replace("http:", "ws:"), { headers: { Cookie: auth.cookie, Origin: auth.base.origin } });
  try {
    const frames: unknown[] = []; const waiting: ((value: unknown) => void)[] = [];
    socket.addEventListener("message", event => { const value: unknown = JSON.parse(String(event.data)); const next = waiting.shift(); if (next) next(value); else frames.push(value); });
    const next = () => {
      if (frames.length) return Promise.resolve(frames.shift());
      const pending = Promise.withResolvers<unknown>(); waiting.push(pending.resolve); return pending.promise;
    };
    await next(); socket.send(JSON.stringify({ type: "ready", epoch: initial.epoch, sequence: initial.sequence })); await next();
    socket.send(JSON.stringify({ type: "selection", epoch: initial.epoch, sequence: initial.sequence, screenId: id, selectedChoices: [] })); await next();
    expect((await h.call("visual_events", { screenId: id })).details).toEqual({ event: { screenId: id, selectedChoices: [] } });
    const current = await h.call("visual_show", { title: "Next", html: "Next" }); await next();
    socket.send(JSON.stringify({ type: "selection", epoch: initial.epoch, sequence: initial.sequence, screenId: id, selectedChoices: ["stale"] })); await next();
    expect((await h.call("visual_events", { screenId: id })).isError).toBe(true);
    expect((await h.call("visual_events", { screenId: showDetails.parse(current.details).screenId })).details).toEqual({ event: null });
  } finally { socket.close(); }
}, 3000);

test("close during a pending presentation invalidates the old result without denying a fresh discussion", async () => {
  const h = host(); await h.controller.lifecycle(h.ctx, "start");
  const gate = Promise.withResolvers<void>(); h.pauseCreate(gate.promise);
  const pending = h.controller.show(h.ctx, { title: "Old", html: "Old" });
  await h.creating;
  const auth = await authenticate(h.link("brainstorming"));
  expect(await h.controller.close(h.ctx)).toEqual({ closed: true });
  gate.resolve(); await expect(pending).rejects.toThrow();
  expect((await snapshot(auth)).view).toEqual({ channel: "brainstorming", screen: null });
  const next = await h.controller.show(h.ctx, { title: "New", html: "New" });
  expect(next.screenId).not.toBe(""); expect(h.confirms).toBe(2);
});

test("manual abort after publication revokes the pending screen and cannot leave an actionable preview", async () => {
  const h = host(); await h.controller.lifecycle(h.ctx, "start");
  const gate = Promise.withResolvers<void>(); h.pauseCreate(gate.promise);
  const cancel = new AbortController(); const pending = h.controller.show(h.ctx, { title: "Old", html: "Old" }, cancel.signal);
  await h.creating; const auth = await authenticate(h.link("brainstorming"));
  cancel.abort(); gate.resolve(); await expect(pending).rejects.toThrow();
  expect((await snapshot(auth)).view).toEqual({ channel: "brainstorming", screen: null });
  expect(h.widgets.size).toBe(0);
});

test("the pinned OMP loader registers all tools and the command in an isolated home", async () => {
  const home = await mkdtemp(join(tmpdir(), "visual-companion-loader-"));
  try {
    const extension = fileURLToPath(new URL("../src/extension.ts", import.meta.url));
    const code = `import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
      const loaded = await loadExtensions([${JSON.stringify(extension)}], process.env.HOME);
      if (loaded.errors.length || loaded.extensions.length !== 1) process.exit(1);
      const entry = loaded.extensions[0];
      console.log(JSON.stringify({ tools: [...entry.tools.keys()].sort(), commands: [...entry.commands.keys()] }));`;
    const child = Bun.spawn([process.execPath, "-e", code], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), PI_CODING_AGENT_DIR: join(home, "omp"), PATH: process.env.PATH },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000,
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit).toBe(0); expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({ tools: ["visual_close", "visual_events", "visual_show"], commands: ["diagram"] });
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("model consent flags and background agent calls cannot bypass the native gate", async () => {
  const h = extensionHost(); await h.emit("session_start");
  expect((await h.call("visual_show", { title: "No", html: "No", consent: true })).isError).toBe(true);
  const identity = h.ctx.agent;
  try {
    h.ctx.agent = { kind: "subagent", id: "child" } as never;
    expect((await h.call("visual_show", { title: "No", html: "No" })).isError).toBe(true);
    expect((await h.call("visual_close")).isError).toBe(true);
  } finally { h.ctx.agent = identity; }
  expect(h.confirms).toBe(0); expect(h.widgets.size).toBe(0);
});

test("late persistence is reconciled at agent_end without accepting detached message text", async () => {
  const h = extensionHost(); await h.emit("session_start");
  const entry = answer("m1"); if (entry.type !== "message") throw new Error("Expected message");
  await h.emit("message_end", { message: entry.message }); expect(h.widgets.size).toBe(0);
  h.add(entry); await h.emit("agent_end");
  const auth = await authenticate(h.link("diagrams"));
  expect((await snapshot(auth)).view.channel).toBe("diagrams");
});

test("a competing trusted refusal cannot be overwritten by a late native approval", async () => {
  const entered = Promise.withResolvers<void>(); const answer = Promise.withResolvers<boolean>();
  const h = extensionHost({ confirm: () => { entered.resolve(); return answer.promise; } }); await h.emit("session_start");
  const pending = h.call("visual_show", { title: "No", html: "No" }); await entered.promise;
  await h.ask("en", "no"); answer.resolve(true);
  expect((await pending).isError).toBe(true); expect(h.widgets.size).toBe(0);
});

test("late message and ask notifications after shutdown are ignored rather than reviving or failing a session", async () => {
  const h = extensionHost(); await h.emit("session_start");
  const entry = answer("m1"); if (entry.type !== "message") throw new Error("Expected message");
  const pending = h.emit("message_end", { message: entry.message });
  await h.emit("session_shutdown"); await pending;
  await h.emit("agent_end");
  await h.emit("tool_call", { type: "tool_call", toolCallId: "old", toolName: "ask", input: { html: CONSENT_FORMS.en.html } });
  await h.emit("tool_result", { type: "tool_result", toolCallId: "old", toolName: "ask", input: { html: CONSENT_FORMS.en.html }, isError: false, details: { answers: [] }, content: [] });
  expect(h.widgets.size).toBe(0); expect(h.confirms).toBe(0);
});

