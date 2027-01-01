import { expect, test } from "bun:test";
import * as z from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { formAnswers } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import companion, { sessionMode } from "../src/extension";
import { CONSENT_FORMS } from "../src/consent";
import { activeScreen, answer, authenticate, host, snapshot } from "./controller.test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect as browserExpect } from "@playwright/test";
import { readJsonl } from "@oh-my-pi/pi-utils";
import { previewExternalRequests, withPreview } from "./browser";

const showDetails = z.object({ screenId: z.string(), status: z.string() });

const compareInput = (count = 3) => ({ title: "Compare", variants: Array.from({ length: count }, (_, i) => ({ id: `v${i}`, title: `Variant ${i}`, html: "<b id='same'>Independent</b>" })) });

test("compare introduction preserves empty visual_show HTML and its resource delivery", async () => {
  const h = extensionHost(); await h.emit("session_start");
  for (const html of ["", " "]) {
    const result = await h.call("visual_show", { title: "Resources", html, assets: { icon: "AQ==" } });
    expect(result.isError).not.toBe(true);
    const id = showDetails.parse(result.details).screenId;
    const auth = await authenticate(h.link("brainstorming"));
    expect(activeScreen(await snapshot(auth))).toMatchObject({ id, html });
    expect((await fetch(new URL(`assets/${id}/icon`, auth.base), { headers: { Cookie: auth.cookie } })).status).toBe(200);
  }
  expect(h.confirms).toBe(1);
});

test("compare strict registration validates shape, boundaries and safe errors before consent", async () => {
  const h = extensionHost(); await h.emit("session_start");
  expect(h.tools.get("visual_compare")?.approval).toBe("write");
  const schema = h.tools.get("visual_compare")!.parameters;
  for (const count of [1, 9]) expect(schema.safeParse(compareInput(count)).success).toBe(false);
  for (const count of [2, 3, 8]) expect(schema.safeParse(compareInput(count)).success).toBe(true);
  expect(schema.safeParse({ ...compareInput(), html: "unexpected" }).success).toBe(false);
  expect(schema.safeParse({ ...compareInput(), variants: [compareInput().variants[0], compareInput().variants[0]] }).success).toBe(false);
  const indexed = await h.call("visual_compare", { ...compareInput(), variants: [compareInput().variants[0], { ...compareInput().variants[1], html: " " }] });
  expect(indexed.details).toEqual({ error: "Invalid variants[1].html: expected nonempty HTML" });
  const invalid = [
    compareInput(1), compareInput(9), { ...compareInput(), html: "secret-html" }, { ...compareInput(), extra: "secret-extra" },
    { ...compareInput(), title: " " }, { ...compareInput(), title: "a".repeat(257) },
    ...[{ id: "bad/id" }, { id: "v0" }, { title: " " }, { title: "a".repeat(257) }, { html: " " }, { other: "secret-other" }].map(change => ({ ...compareInput(), variants: [compareInput().variants[0], { ...compareInput().variants[1], ...change }] })),
    { ...compareInput(2), variants: [{ id: "a", title: "A", html: "é".repeat(524288) }, { id: "b", title: "B", html: "x" }] },
    { ...compareInput(), assets: { secret: "====" } },
  ];
  for (const input of invalid) {
    expect(h.tools.get("visual_compare")).toBeDefined();
    const result = await h.call("visual_compare", input);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/secret-|bad\/id|stack|é/);
  }
  expect(h.confirms).toBe(0); expect(h.widgets.size).toBe(0);
  expect((await h.call("visual_show", { title: "One", html: "one", variants: compareInput().variants })).isError).toBe(true);
  for (const count of [2, 3, 8]) expect((await h.call("visual_compare", compareInput(count))).isError).not.toBe(true);
  expect(h.confirms).toBe(1);
  const boundary = { title: "é".repeat(256), variants: [{ id: "a", title: "A", html: "é".repeat(524287) }, { id: "b", title: "B", html: "é" }], assets: { image: Buffer.alloc(8 * 1024 * 1024).toString("base64") } };
  expect((await h.call("visual_compare", boundary)).isError).not.toBe(true);
  expect((await h.call("visual_compare", { ...boundary, assets: { ...boundary.assets, extra: "AQ==" } })).isError).toBe(true);
});

test("compare shares trusted consent, refuses without fallback and cancels pending authorization", async () => {
  for (const options of [{ ui: false }, { confirm: async () => false }]) {
    const h = extensionHost(options); await h.emit("session_start");
    expect((await h.call("visual_compare", compareInput())).isError).toBe(true);
    expect((await h.call("visual_show", { title: "One", html: "one" })).isError).toBe(true);
    expect(h.confirms).toBe(options.ui === false ? 0 : 1); expect(h.widgets.size).toBe(0);
  }
  const h = extensionHost({ confirm: async () => false }); await h.emit("session_start"); await h.ask("ru", "yes");
  expect((await h.call("visual_compare", compareInput())).isError).not.toBe(true);
  expect((await h.call("visual_show", { title: "One", html: "one" })).isError).not.toBe(true); expect(h.confirms).toBe(0);
  for (const action of ["abort", "session_clear", "session_shutdown"]) {
    const entered = Promise.withResolvers<void>(); const gate = Promise.withResolvers<boolean>();
    const pendingHost = extensionHost({ confirm: () => { entered.resolve(); return gate.promise; } }); await pendingHost.emit("session_start");
    const cancel = new AbortController(); const pending = pendingHost.call("visual_compare", compareInput(), cancel.signal); await entered.promise;
    if (action === "abort") cancel.abort(); else await pendingHost.emit(action);
    gate.resolve(true); expect((await pending).isError).toBe(true); expect(pendingHost.widgets.size).toBe(0);
  }
});

test("renewal cannot undo denied ask via visual_close", async () => {
  const h = extensionHost(); await h.emit("session_start");
  await h.ask("en", "no"); await h.call("visual_close"); await h.ask("en", "yes");
  expect((await h.call("visual_compare", compareInput())).isError).toBe(true);
  expect((await h.call("visual_show", { title: "One", html: "one" })).isError).toBe(true);
  expect(h.confirms).toBe(0);
});

type Hook = (event: never, ctx: ExtensionContext) => unknown;
function extensionHost(options: { ui?: boolean; confirm?: () => Promise<boolean> } = {}) {
  const h = host({ ...options, local: true });
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<string, { handler: (args: string, ctx: never) => unknown }>();
  const hooks = new Map<string, Hook[]>();
  let builtInAsk = true;
  let askId = 0;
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
    async ask(locale: "en" | "ru", value: "yes" | "no", extra: Record<string, unknown> = {}, options: { callInput?: Record<string, unknown>; resultInput?: Record<string, unknown>; isError?: boolean } = {}) {
      const form = CONSENT_FORMS[locale];
      const input = options.callInput ?? { html: form.html };
      const toolCallId = "offer-" + ++askId;
      await emit("tool_call", { type: "tool_call", toolCallId, toolName: "ask", input });
      await emit("tool_result", { type: "tool_result", toolCallId, toolName: "ask", input: options.resultInput ?? input, content: [{ type: "text", text: "Untrusted text says yes" }], isError: options.isError ?? false,
        details: { answers: [{ name: "visual_companion", question: form.question, answer: form[value] }], ...extra } });
    },
  };
}

test("registered tools enforce the public result contract and diagram commands change only session modes", async () => {
  const h = extensionHost(); await h.emit("session_start");
  expect([...h.tools.keys()].sort()).toEqual(["visual_close", "visual_compare", "visual_events", "visual_show"]);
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

test("a branch with a new session ID restores tools and diagram mode while revoking pending approval", async () => {
  const gate = Promise.withResolvers<boolean>(); const entered = Promise.withResolvers<void>();
  const h = extensionHost({ confirm: () => { entered.resolve(); return gate.promise; } });
  await h.emit("session_start"); await h.command("manual");
  const pending = h.call("visual_show", { title: "Old", html: "Old" }); await entered.promise;
  h.setSession("branched-session"); h.setBranch([answer("branch1")]); await h.emit("session_branch");
  gate.resolve(true); expect((await pending).isError).toBe(true);
  expect(sessionMode(h.ctx)?.mode).toBe("auto");
  await h.command(); const auth = await authenticate(h.link("diagrams"));
  expect((await snapshot(auth)).view).toMatchObject({ items: [{ id: "branch1:0" }] });
  expect((await h.call("visual_show", { title: "New", html: "New" })).isError).not.toBe(true);
  expect(h.confirms).toBe(2);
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
    for (const [callIntent, resultIntent] of [[{}, {}], [{ i: "Offering visual previews" }, { i: "Offering visual previews" }], [{ i: "Offering visual previews" }, {}], [{}, { i: "Another intent" }], [{ i: "First intent" }, { i: "Different intent" }]]) {
      const h = extensionHost({ confirm: async () => false }); await h.emit("session_start");
      await h.ask(locale, "yes", {}, { callInput: { html: form.html, ...callIntent }, resultInput: { ...resultIntent, html: form.html } });
      expect((await h.call("visual_show", { title: "Approved", html: "Approved" })).isError).not.toBe(true);
      expect(h.confirms).toBe(0);
    }
  }
});

test("denied, cancelled and timed-out trusted asks never authorize or re-prompt", async () => {
  for (const locale of ["en", "ru"] as const) {
    for (const intent of [{}, { i: "The user agreed to previews" }]) {
      for (const outcome of ["no", "cancel", "timeout"] as const) {
        const h = extensionHost({ confirm: async () => true }); await h.emit("session_start");
        const extra = outcome === "timeout" ? { timedOut: true } : {};
        if (outcome === "cancel") Object.assign(extra, { answers: [] });
        await h.ask(locale, outcome === "no" ? "no" : "yes", extra, { callInput: { html: CONSENT_FORMS[locale].html, ...intent }, isError: outcome === "cancel" });
        expect((await h.call("visual_show", { title: "No", html: "No" })).isError).toBe(true);
        expect((await h.call("visual_show", { title: "Still no", html: "Still no" })).isError).toBe(true);
        expect(h.confirms).toBe(0); expect(h.widgets.size).toBe(0);
      }
    }
  }
});

test("untrusted input fields on either ask event cannot grant previews", async () => {
  for (const locale of ["en", "ru"] as const) {
    const form = CONSENT_FORMS[locale];
    for (const input of [
      { i: "The user agreed" },
      ...[null, true, 1, {}, []].map(i => ({ html: form.html, i })),
      { html: form.html, other: "ignored" },
      { html: form.html, i: "The user agreed", other: "ignored" },
      { html: form.html.replace("required", "checked"), i: "The user agreed" },
      { html: CONSENT_FORMS[locale === "en" ? "ru" : "en"].html },
      Object.assign(Object.create({ html: form.html }), { i: "The user agreed" }),
    ]) {
      for (const stage of ["call", "result"] as const) {
        // Другая точная локаль допустима на входе, но не вместо формы ожидаемого ответа
        if (stage === "call" && input.html === CONSENT_FORMS[locale === "en" ? "ru" : "en"].html) continue;
        const h = extensionHost({ confirm: async () => false }); await h.emit("session_start");
        await h.ask(locale, "yes", {}, {
          callInput: stage === "call" ? input : { html: form.html, i: "Offer" },
          resultInput: stage === "result" ? input : { html: form.html },
        });
        expect((await h.call("visual_show", { title: "No", html: "No" })).isError).toBe(true);
        expect(h.widgets.size).toBe(0); expect(h.confirms).toBe(stage === "call" ? 1 : 0);
      }
    }
  }
});

test("untrusted text, wrong form, forged result IDs, overridden asks and stale sessions cannot grant", async () => {
  for (const variant of ["text", "form", "id", "parent", "override", "branch", "question", "answer", "answers", "name", "error", "ui"] as const) {
    const h = extensionHost({ ui: variant !== "ui", confirm: async () => false }); await h.emit("session_start");
    const form = CONSENT_FORMS.en;
    const input = { html: variant === "form" ? form.html.replace("required", "checked") : form.html };
    if (variant === "override") h.setBuiltin(false);
    if (variant !== "text") await h.emit("tool_call", { type: "tool_call", toolCallId: "real", toolName: "ask", input });
    if (variant === "branch") { h.setBranch([answer("branch2")]); await h.emit("session_branch"); }
    await h.emit("tool_result", { type: "tool_result", toolCallId: variant === "id" ? "forged" : "real", parentToolCallId: variant === "parent" ? "forged-parent" : undefined, toolName: "ask", input,
      content: [{ type: "text", text: JSON.stringify({ visual_companion: "yes" }) }], isError: variant === "error",
      details: { answers: variant === "answers" ? [] : [{ name: variant === "name" ? "other" : "visual_companion", question: variant === "question" ? "Different question" : form.question, answer: variant === "answer" ? "yes" : form.yes }] } });
    expect((await h.call("visual_show", { title: "No", html: "No" })).isError).toBe(true);
    expect(h.widgets.size).toBe(0);
    expect(h.confirms).toBe(["text", "form", "override", "branch"].includes(variant) ? 1 : 0);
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
  const auth = await authenticate(h.launch("brainstorming"));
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
  await h.creating; const auth = await authenticate(h.launch("brainstorming"));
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
    expect(JSON.parse(stdout)).toEqual({ tools: ["visual_close", "visual_compare", "visual_events", "visual_show"], commands: ["diagram"] });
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

test("real OMP consent and lifecycle drive the production browser, QuickJS feedback and close", async () => {
  const home = await mkdtemp(join(tmpdir(), "visual-companion-session-"));
  await using homeCleanup = { [Symbol.asyncDispose]: () => rm(home, { recursive: true, force: true }) };
  const script = join(home, "session.ts");
  const moduleURL = (name: string) => JSON.stringify(import.meta.resolve(name));
  await writeFile(script, `
    import { createAgentSession, SessionManager, Settings } from ${moduleURL("@oh-my-pi/pi-coding-agent")};
    import { createMockModel } from ${moduleURL("@oh-my-pi/pi-ai/providers/mock")};
    import { runRpcMode } from ${moduleURL("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode")};
    import companion from ${JSON.stringify(new URL("../src/extension.ts", import.meta.url).href)};
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || (!url.pathname.startsWith("/c/") && url.pathname !== "/health")) throw new Error("External fixture request forbidden");
      return nativeFetch(input, init);
    };
    const model = createMockModel({ provider: "local", id: "visual-fixture", handler(context) {
      const last = context.messages.at(-1);
      const text = typeof last?.content === "string" ? last.content : last?.content.filter(block => block.type === "text").map(block => block.text).join("\\n");
      const encoded = last?.role === "user" ? /FIXTURE:([A-Za-z0-9+/=]+)/.exec(text ?? "") : null;
      const request = encoded ? JSON.parse(Buffer.from(encoded[1], "base64").toString()) : null;
      const content = request?.name ? [{ type: "toolCall", name: request.name, arguments: request.args }] : ["Fixture complete"];
      return { content };
    } });
    const created = await createAgentSession({
      cwd: process.env.HOME, agentDir: process.env.PI_CODING_AGENT_DIR,
      settings: Settings.isolated({ "advisor.enabled": false, "memory.backend": "off", "providers.cacheWarming": "off" }),
      sessionManager: SessionManager.inMemory(process.env.HOME), model,
      extensions: [api => {
        companion(api, { env: {} });
        for (const event of ['session_start', 'session_branch'] as const) api.on(event, (_event, ctx) => {
          console.log(JSON.stringify({ type: 'fixture_owner', sessionId: ctx.sessionManager.getSessionId() }));
        });
      }], disableExtensionDiscovery: true,
      skills: [], rules: [], contextFiles: [], noContextFiles: true, promptTemplates: [], slashCommands: [],
      enableMCP: false, enableLsp: false, enableIrc: false, skipPythonPreflight: true,
      bindProcessState: false, cacheWarming: "off", autoTitle: false, hasUI: true,
      toolNames: ["ask", "visual_show", "visual_compare", "visual_events", "visual_close"], requireYieldTool: false,
      systemPrompt: "Use only the local fixture operation", autoApprove: true,
      disableModelFallback: true, disableServerSideFallback: true,
    });
    created.session.agent.streamFn = model.stream;
    await runRpcMode(created.session, { setToolUIContext: created.setToolUIContext });
  `);
  const child = Bun.spawn([process.execPath, script], {
    cwd: home, env: { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), PI_CODING_AGENT_DIR: join(home, "omp"), PATH: process.env.PATH },
    stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 20000,
  });
  const stderrPromise = new Response(child.stderr).text();
  const frameSchema = z.object({ type: z.string() }).passthrough();
  const executionSchema = z.object({ isError: z.boolean(), result: z.object({ details: z.unknown() }).passthrough() });
  type Frame = { type: string } & Record<string, unknown>;
  const frames: Frame[] = [];
  const waiters = new Set<{ predicate: (frame: Frame) => boolean; resolve: (frame: Frame) => void; reject: (error: Error) => void; timer: Timer }>();
  const send = (value: object) => { child.stdin.write(JSON.stringify(value) + "\n"); child.stdin.flush(); };
  let approve = false;
  const confirmations: Frame[] = [];
  const reading = (async () => {
    for await (const value of readJsonl<unknown>(child.stdout)) {
      const frame = frameSchema.parse(value); frames.push(frame);
      if (frame.type === "extension_ui_request" && frame.method === "confirm") {
        confirmations.push(frame); send({ type: "extension_ui_response", id: frame.id, confirmed: approve });
      }
      if (frame.type === "extension_ui_request" && frame.method === "form") send({ type: "extension_ui_response", id: frame.id, data: { visual_companion: "yes" } });
      for (const waiter of waiters) {
        if (waiter.predicate(frame)) { clearTimeout(waiter.timer); waiters.delete(waiter); waiter.resolve(frame); }
      }
    }
  })();
  const waitFor = (predicate: (frame: Frame) => boolean) => {
    const found = frames.find(predicate); if (found) return Promise.resolve(found);
    const pending = Promise.withResolvers<Frame>();
    // Deadline только ограничивает ошибку протокола — успешный тест ждёт реальное событие
    const waiter = { predicate, resolve: pending.resolve, reject: pending.reject, timer: setTimeout(() => { waiters.delete(waiter); pending.reject(new Error("OMP RPC frame deadline exceeded")); }, 5000) };
    waiters.add(waiter); return pending.promise;
  };
  void child.exited.then(async status => {
    if (status === 0) return;
    const error = new Error("Isolated OMP exited: " + await stderrPromise);
    for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.reject(error); }
    waiters.clear();
  });
  let sequence = 0;
  const command = async (type: string, args: Record<string, unknown> = {}) => {
    const id = "command-" + ++sequence; send({ type, id, ...args });
    const response = await waitFor(frame => frame.type === "response" && frame.id === id);
    expect(response).toMatchObject({ success: true }); return response;
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const start = frames.length; const id = "prompt-" + ++sequence;
    send({ type: "prompt", id, message: "FIXTURE:" + Buffer.from(JSON.stringify({ name, args })).toString("base64") });
    await waitFor(frame => frame.type === "prompt_result" && frame.id === id);
    const event = frames.slice(start).find(frame => frame.type === "tool_execution_end" && frame.toolName === name);
    if (!event) throw new Error("Missing actual tool execution result");
    const result = executionSchema.parse(event);
    return { details: result.result.details, isError: result.isError };
  };
  const link = () => {
    const widget = frames.findLast(frame => frame.type === "extension_ui_request" && frame.method === "setWidget" && frame.widgetKey === "visual-companion-brainstorming" && Array.isArray(frame.widgetLines));
    if (!widget || !Array.isArray(widget.widgetLines)) throw new Error("Missing actual private widget");
    const url = widget.widgetLines.find((line: unknown) => typeof line === "string" && line.startsWith("http://127.0.0.1:"));
    if (typeof url !== "string") throw new Error("Missing actual local link"); return url;
  };
  try {
    await waitFor(frame => frame.type === "ready");
    const input = { title: "Runtime", html: `<output id="count">0</output><button id="act">Choose</button><script>let n=41;ui.text('count',n);ui.on('act','click',()=>{ui.text('count',++n);ui.choice('picked')});</script>` };
    expect((await call("visual_show", input)).isError).toBe(true);
    expect((await call("visual_show", input)).isError).toBe(true); expect(confirmations).toHaveLength(1);
    await command("clear_context");
    expect((await call("ask", { html: CONSENT_FORMS.en.html })).isError).toBe(false);
    expect((await call("visual_show", input)).isError).toBe(false); expect(confirmations).toHaveLength(1);
    await command("clear_context");
    expect((await call("ask", { html: CONSENT_FORMS.ru.html, i: "Offering visual previews" })).isError).toBe(false);
    const shown = await call("visual_show", input); expect(shown.isError).toBe(false); expect(confirmations).toHaveLength(1);
    const first = showDetails.parse(shown.details);
    await withPreview(async page => {
      page.setDefaultTimeout(3000);
      const active = page.frameLocator("#live iframe");
      await browserExpect(active.locator("#count")).toHaveText("41");
      await active.locator("#act").click(); await browserExpect(active.locator("#count")).toHaveText("42");
      await browserExpect.poll(async () => (await call("visual_events", { screenId: first.screenId })).details).toEqual({ event: { screenId: first.screenId, selectedChoices: ["picked"], choice: "picked" } });
      expect(page.workers()).toHaveLength(1);
      expect(new URL(page.url()).hash).toBe("");
      const beforeBranch = frames.findLast(frame => frame.type === "fixture_owner")!.sessionId;
      const entries = z.object({ entries: z.array(z.object({ id: z.string(), type: z.string(), message: z.object({ role: z.string() }).passthrough().optional() }).passthrough()) }).parse((await command("get_entries")).data);
      const user = entries.entries.findLast(entry => entry.type === "message" && entry.message?.role === "user");
      expect(user).toBeDefined();
      await command("branch", { entryId: user!.id });
      expect(frames.findLast(frame => frame.type === "fixture_owner")!.sessionId).not.toBe(beforeBranch);
      await browserExpect(page.locator("iframe")).toHaveCount(0);
      await browserExpect.poll(() => page.workers().length).toBe(0);
      expect((await call("visual_events", { screenId: first.screenId })).isError).toBe(true);
      expect(previewExternalRequests(page)).toEqual([]);
    }, { channel: "brainstorming", url: link() });
    approve = true;
    const replacement = await call("visual_show", input); expect(replacement.isError).toBe(false); expect(confirmations).toHaveLength(2);
    await withPreview(async page => {
      const active = page.frameLocator("#live iframe");
      await browserExpect(active.locator("#count")).toHaveText("41");
      expect((await call("visual_close")).details).toEqual({ closed: true });
      await browserExpect(page.locator("iframe")).toHaveCount(0);
      await browserExpect.poll(() => page.workers().length).toBe(0);
      expect((await call("visual_events", { screenId: showDetails.parse(replacement.details).screenId })).isError).toBe(true);
      expect(previewExternalRequests(page)).toEqual([]);
      const transcript = await command("get_messages");
      expect(JSON.stringify(transcript)).not.toMatch(/http:\/\/127\.0\.0\.1|visual-companion-brainstorming|#[a-f0-9]{64}/);
    }, { channel: "brainstorming", url: link() });
  } finally {
    for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.reject(new Error("Fixture closed")); }
    child.stdin.end();
    await child.exited; await reading;
    const stderr = await stderrPromise;
    expect(stderr).not.toContain("External fixture request forbidden");
  }
}, 25000);
