// Сценарии auth, server, lifecycle и ws-protocol адаптированы из YarikMix/omp-superpowers
// MIT, Copyright (c) 2025 Jesse Vincent — см LICENSE
import { afterEach, expect, test } from "bun:test";
import { chromium } from "@playwright/test";
import { startSession, type Session, type SessionOptions } from "../src/session";
import type { Channel, Selection } from "../src/wire";

interface Auth {
  base: string;
  origin: string;
  cookie: string;
  response: Response;
  link: URL;
}
interface TestMessage {
  type: string;
  epoch: string;
  sequence: number;
  selectedChoices: string[];
  view: {
    channel: Channel;
    items: { id: string }[];
    screen: { html: string; assets: Record<string, string> } | null;
  };
}

const sessions: Session[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await Promise.all(sessions.splice(0).map(s => s.stop()));
});

async function setup(onSelection: (s: Selection) => void = () => {}, options: SessionOptions = {}) {
  const session = await startSession(crypto.randomUUID(), onSelection, options);
  sessions.push(session);
  return session;
}

async function exchange(session: Session, channel: Channel = "brainstorming") {
  const link = new URL(session.url(channel));
  const base = new URL(".", link).href;
  const response = await fetch(base + "exchange", {
    method: "POST", headers: { Origin: link.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token: link.hash.slice(1) }),
  });
  expect(response.status).toBe(200);
  return { base, origin: link.origin, cookie: response.headers.get("set-cookie")!.split(";")[0]!, response, link };
}

async function connect(auth: Auth, origin = auth.origin) {
  const ws = new WebSocket(auth.base.replace("http:", "ws:") + "ws", {
    headers: { Cookie: auth.cookie, Origin: origin },
  });
  sockets.push(ws);
  const messages: TestMessage[] = [];
  const waiters: ((value: TestMessage) => void)[] = [];
  ws.addEventListener("message", event => {
    const message = JSON.parse(String(event.data));
    const resolve = waiters.shift();
    if (resolve) resolve(message); else messages.push(message);
  });
  const opening = Promise.withResolvers<boolean>();
  ws.addEventListener("open", () => opening.resolve(true), { once: true });
  ws.addEventListener("error", () => opening.resolve(false), { once: true });
  const opened = await opening.promise;
  return {
    ws, opened,
    next() {
      if (messages.length) return Promise.resolve(messages.shift()!);
      const pending = Promise.withResolvers<TestMessage>();
      waiters.push(pending.resolve);
      return pending.promise;
    },
  };
}

test("compare validates direct publication and rejects invalid votes before persistence or broadcast", async () => {
  const selected: Selection[] = []; const session = await setup(s => selected.push(s)); const auth = await exchange(session);
  const screen = { id: "set", title: "Set", variants: [{ id: "a", title: "A", html: "same" }, { id: "b", title: "B", html: "same" }], assets: {} };
  session.publish({ channel: "brainstorming", screen });
  expect(() => session.publish({ channel: "brainstorming", screen: { id: "missing-assets", title: "Invalid", html: "invalid" } as never })).toThrow();
  expect(() => session.publish({ channel: "brainstorming", screen })).not.toThrow();
  screen.variants[0]!.html = "mutated";
  const c = await connect(auth); const frame = await c.next();
  expect(frame.view.screen).toMatchObject({ variants: [{ id: "a", html: "same" }, { id: "b", html: "same" }] });
  c.ws.send(JSON.stringify({ type: "ready", epoch: frame.epoch, sequence: frame.sequence })); await c.next();
  const vote = { type: "selection", epoch: frame.epoch, sequence: frame.sequence, screenId: "set", selectedChoices: ["b"] };
  c.ws.send(JSON.stringify(vote)); expect((await c.next()).type).toBe("selection");
  for (const invalid of [{ selectedChoices: ["missing"] }, { selectedChoices: ["a", "b"] }, { choice: "b" }]) {
    c.ws.send(JSON.stringify({ ...vote, ...invalid })); expect((await c.next()).type).toBe("error");
    const restored = await connect(auth); expect((await restored.next()).selectedChoices).toEqual(["b"]); restored.ws.close();
  }
  expect(selected).toEqual([{ screenId: "set", selectedChoices: ["b"] }]);
  c.ws.send(JSON.stringify({ ...vote, selectedChoices: [] })); expect((await c.next()).type).toBe("selection");
  const empty = await connect(auth); expect((await empty.next()).selectedChoices).toEqual([]);
  for (const invalid of [
    { ...screen, id: "invalid1", html: "extra" }, { ...screen, id: "invalid2", variants: screen.variants.slice(0, 1) },
    { ...screen, id: "invalid3", variants: [screen.variants[0], screen.variants[0]] },
    { ...screen, id: "invalid4", variants: [{ ...screen.variants[0], title: " " }, screen.variants[1]] },
    screen,
  ]) expect(() => session.publish({ channel: "brainstorming", screen: invalid as never })).toThrow();
  const current = await connect(auth); const unchanged = await current.next(); expect(unchanged.sequence).toBe(frame.sequence); expect(unchanged.selectedChoices).toEqual([]);
  session.clear("brainstorming"); await c.next();
  c.ws.send(JSON.stringify(vote)); expect((await c.next()).type).toBe("error");
});

test("compare introduction preserves direct single-screen empty HTML resource fixtures", async () => {
  const session = await setup(); const auth = await exchange(session);
  session.publish({ channel: "brainstorming", screen: { id: "empty", title: "Resources", html: "", assets: { icon: new Uint8Array([42]) } } });
  const c = await connect(auth); const frame = await c.next();
  expect(frame.view.screen!.html).toBe("");
  const resource = await fetch(auth.base + "assets/empty/icon", { headers: { Cookie: auth.cookie } });
  expect(resource.status).toBe(200); expect(new Uint8Array(await resource.arrayBuffer())).toEqual(new Uint8Array([42]));
});

function selection(frame: TestMessage, screenId = "screen-a") {
  return { type: "selection", epoch: frame.epoch, sequence: frame.sequence, screenId, selectedChoices: ["a"], choice: "a" };
}

// Снятие Origin, cookie scope или одноразовости откроет данные соседней вкладке
test("channel exchange is single use, scoped, origin bound and never in a query", async () => {
  const session = await setup();
  const auth = await exchange(session);
  expect(auth.response.headers.get("set-cookie")).toContain("HttpOnly");
  expect(auth.response.headers.get("set-cookie")).toContain("SameSite=Strict");
  expect(auth.response.headers.get("set-cookie")).toContain("Path=/c/brainstorming/");
  expect((await fetch(auth.base + "exchange", { method: "POST", headers: { Origin: auth.origin }, body: JSON.stringify({ token: auth.link.hash.slice(1) }) })).status).toBe(403);
  expect((await fetch(auth.origin + "/c/diagrams/state", { headers: { Cookie: auth.cookie } })).status).toBe(403);
  expect((await fetch(auth.base + "state?key=" + auth.link.hash.slice(1), { headers: { Cookie: auth.cookie } })).status).toBe(403);
  expect((await fetch(auth.base + "state")).status).toBe(403);
  const other = await setup();
  const otherLink = new URL(other.url("brainstorming"));
  expect((await fetch(otherLink.origin + "/c/brainstorming/state", { headers: { Cookie: auth.cookie } })).status).toBe(403);
  expect((await fetch(auth.base + "state", { headers: { Cookie: auth.cookie, Origin: "http://evil.invalid" } })).status).toBe(403);
  expect((await fetch(auth.base + "state", { headers: { Cookie: auth.cookie, Host: "evil.invalid" } })).status).toBe(403);
});

test("an unused launch survives repeated links but rotates after consumption or expiry", async () => {
  let now = 0; const session = await setup(() => {}, { now: () => now });
  const original = session.url("brainstorming");
  expect(session.url("brainstorming")).toBe(original);
  await exchange(session);
  const next = session.url("brainstorming"); expect(next).not.toBe(original);
  now = 60_000;
  const renewed = session.url("brainstorming"); expect(renewed).not.toBe(next);
  expect((await fetch(new URL("exchange", next), { method: "POST", headers: { Origin: new URL(next).origin }, body: JSON.stringify({ token: new URL(next).hash.slice(1) }) })).status).toBe(403);
  await exchange(session);
});

test("launch links expire and cannot cross sessions or channels", async () => {
  let now = 0;
  const a = await setup(() => {}, { now: () => now });
  const b = await setup();
  const link = new URL(a.url("diagrams"));
  const bLink = new URL(b.url("diagrams"));
  for (const target of [bLink.origin + "/c/diagrams/exchange", link.origin + "/c/brainstorming/exchange"]) {
    expect((await fetch(target, { method: "POST", headers: { Origin: new URL(target).origin }, body: JSON.stringify({ token: link.hash.slice(1) }) })).status).toBe(403);
  }
  now = 60_000;
  expect((await fetch(link.origin + "/c/diagrams/exchange", { method: "POST", headers: { Origin: link.origin }, body: JSON.stringify({ token: link.hash.slice(1) }) })).status).toBe(403);
});

test("bootstrap removes fragments before exchange or loading trusted content, including blocked history", async () => {
  const session = await setup();
  const link = new URL(session.url("diagrams"));
  const response = await fetch(link);
  const html = await response.text();
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!;
  const nonce = /<script nonce="([^"]+)">/.exec(html)![1]!;
  for (const mode of ["blocked", "denied", "success", "refresh"]) {
    const actions: string[] = [];
    const modules: { src: string; type: string; nonce?: string }[] = [];
    const location = { hash: mode === "refresh" ? "" : link.hash, pathname: link.pathname, search: "" };
    const history = { replaceState() { actions.push("strip"); if (mode === "blocked") throw Error("blocked"); location.hash = ""; } };
    const fetcher = async (path: string) => {
      actions.push(path);
      return { ok: mode !== "denied", json: async () => ({ entry: "app/main.js" }) };
    };
    const document = {
      body: { textContent: "", append(module: { src: string; type: string; nonce?: string }) {
        actions.push(module.src); modules.push(module);
      } },
      createElement() { actions.push("content"); return {}; },
    };
    await new Function("location", "history", "fetch", "document", `return ${script.trim()}`)(location, history, fetcher, document);
    if (mode === "blocked") expect(actions).toEqual(["strip"]);
    else if (mode === "denied") expect(actions).toEqual(["strip", "exchange"]);
    else {
      expect(actions).toEqual(["strip", mode === "refresh" ? "config" : "exchange", "content", "app/main.js"]);
      expect(modules).toEqual([{ src: "app/main.js", type: "module", nonce }]);
    }
  }
});

test("only registered browser assets and current screen resource IDs are readable", async () => {
  const session = await setup(() => {}, { browserAssets: {
    diagrams: { entry: "main.js", assets: { "main.js": { body: new TextEncoder().encode("export const view = 'diagrams';"), type: "text/javascript" } } },
  } });
  session.publish({ channel: "brainstorming", screen: { id: "screen-a", title: "A", html: "<h1>private</h1>", assets: { "image.png": new Uint8Array([1, 2, 3]) } } });
  const a = await exchange(session);
  const d = await exchange(session, "diagrams");
  expect(await (await fetch(d.base + "app/main.js", { headers: { Cookie: d.cookie } })).text()).toBe("export const view = 'diagrams';");
  expect((await fetch(a.base + "app/main.js", { headers: { Cookie: a.cookie } })).status).toBe(404);
  expect(new Uint8Array(await (await fetch(a.base + "assets/screen-a/image.png", { headers: { Cookie: a.cookie } })).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  for (const path of ["assets/screen-b/image.png", "assets/screen-a/%2e%2e%2fpackage.json", "app/%2fetc%2fpasswd", "app/node_modules/mermaid/package.json"]) {
    expect((await fetch(a.base + path, { headers: { Cookie: a.cookie } })).status).not.toBe(200);
  }
  session.clear("brainstorming");
  expect((await fetch(a.base + "assets/screen-a/image.png", { headers: { Cookie: a.cookie } })).status).toBe(404);
});

test("publication is atomic, bounded and snapshots mutable inputs", async () => {
  const session = await setup();
  const auth = await exchange(session);
  const screen = { id: "screen-a", title: "A", html: "hello", assets: { image: new Uint8Array([42]) } };
  session.publish({ channel: "brainstorming", screen });
  screen.assets.image[0] = 0;
  screen.html = "changed";
  const state: TestMessage = await (await fetch(auth.base + "state", { headers: { Cookie: auth.cookie } })).json();
  expect(state.view.screen!.html).toBe("hello");
  expect(state.view.screen!.assets).toEqual({ image: "assets/screen-a/image" });
  expect(new Uint8Array(await (await fetch(auth.base + "assets/screen-a/image", { headers: { Cookie: auth.cookie } })).arrayBuffer())[0]).toBe(42);
  expect(() => session.publish({ channel: "brainstorming", screen: { ...screen, html: "é".repeat(524289) } })).toThrow("HTML");
  expect(() => session.publish({ channel: "brainstorming", screen: { ...screen, assets: { a: new Uint8Array(4 * 1024 * 1024), b: new Uint8Array(4 * 1024 * 1024 + 1) } } })).toThrow("assets");
  expect(() => session.publish({ channel: "brainstorming", screen: { ...screen, id: "../escape" } })).toThrow("ID");
  const after: TestMessage = await (await fetch(auth.base + "state", { headers: { Cookie: auth.cookie } })).json();
  expect(after.sequence).toBe(state.sequence);
});

test("websocket requires same origin and channel credentials", async () => {
  const session = await setup();
  const auth = await exchange(session);
  expect((await connect(auth, "http://evil.invalid")).opened).toBe(false);
  expect((await connect(auth, "")).opened).toBe(false);
  expect((await connect({ ...auth, base: auth.origin + "/c/diagrams/" })).opened).toBe(false);
  expect((await connect(auth)).opened).toBe(true);
});

test("channel snapshots, readiness and selected state survive reconnect without cross channel broadcasts", async () => {
  const selected: Selection[] = [];
  const session = await setup(s => selected.push(s));
  const auth = await exchange(session);
  const diagrams = await exchange(session, "diagrams");
  session.publish({ channel: "brainstorming", screen: { id: "screen-a", title: "A", html: "hello", assets: {} } });
  const b = await connect(auth);
  const d = await connect(diagrams);
  const frame = await b.next();
  expect(frame.view.channel).toBe("brainstorming");
  expect((await d.next()).view).toEqual({ channel: "diagrams", items: [] });
  expect(session.ready("brainstorming")).toBe(false);
  b.ws.send(JSON.stringify({ type: "ready", epoch: frame.epoch, sequence: frame.sequence }));
  expect((await b.next()).type).toBe("ready");
  expect(session.ready("brainstorming")).toBe(true);
  b.ws.send(JSON.stringify(selection(frame)));
  expect((await b.next()).type).toBe("selection");
  expect(selected).toEqual([{ screenId: "screen-a", selectedChoices: ["a"], choice: "a" }]);
  session.publish({ channel: "diagrams", items: [{ id: "m:0", source: "graph TD; A-->B", title: "D", ordinal: 1 }] });
  expect((await d.next()).view.items[0].id).toBe("m:0");
  b.ws.send(JSON.stringify({ type: "heartbeat" }));
  expect((await b.next()).type).toBe("heartbeat");
  const reconnected = await connect(auth);
  const restored = await reconnected.next();
  expect(restored.selectedChoices).toEqual(["a"]);
  expect(restored.sequence).toBe(frame.sequence);
  b.ws.close(); reconnected.ws.close();
  await Promise.all([b.ws, reconnected.ws].map(ws => {
    const pending = Promise.withResolvers<CloseEvent>();
    ws.addEventListener("close", pending.resolve, { once: true });
    return pending.promise;
  }));
  expect(session.ready("brainstorming")).toBe(false);
  expect(await session.healthy()).toBe(true);
});

test("ready observer sees only accepted current channel frames", async () => {
  const accepted: Channel[] = [];
  const session = await setup(() => {}, { onReady: channel => { expect(session.ready(channel)).toBe(true); accepted.push(channel); } });
  const c = await connect(await exchange(session, "diagrams"));
  const old = await c.next();
  session.publish({ channel: "diagrams", items: [] });
  const frame = await c.next();
  for (const event of [{ type: "ready", epoch: old.epoch, sequence: old.sequence }, { type: "ready", epoch: "foreign", sequence: frame.sequence }]) {
    c.ws.send(JSON.stringify(event)); expect((await c.next()).type).toBe("error");
  }
  expect(accepted).toEqual([]);
  c.ws.send(JSON.stringify({ type: "ready", epoch: frame.epoch, sequence: frame.sequence }));
  expect((await c.next()).type).toBe("ready");
  expect(accepted).toEqual(["diagrams"]);
});

test("stale screen events and malformed input never reach the consumer", async () => {
  const selected: Selection[] = [];
  const session = await setup(s => selected.push(s));
  const auth = await exchange(session);
  session.publish({ channel: "brainstorming", screen: { id: "screen-a", title: "A", html: "a", assets: {} } });
  const client = await connect(auth);
  const frame = await client.next();
  client.ws.send(JSON.stringify({ type: "ready", epoch: frame.epoch, sequence: frame.sequence }));
  await client.next();
  for (const payload of [null, [], { type: "unknown" }, { ...selection(frame), selectedChoices: "a" }, { ...selection(frame), epoch: "other" }, selection(frame, "forged"), { ...selection(frame), choice: 12 }, { ...selection(frame), command: "oops" }]) {
    client.ws.send(JSON.stringify(payload));
    expect((await client.next()).type).toBe("error");
  }
  session.publish({ channel: "brainstorming", screen: { id: "screen-b", title: "B", html: "b", assets: {} } });
  await client.next();
  client.ws.send(JSON.stringify(selection(frame)));
  expect((await client.next()).type).toBe("error");
  session.clear("brainstorming");
  expect((await client.next()).view.screen).toBeNull();
  client.ws.send(JSON.stringify(selection(frame)));
  expect((await client.next()).type).toBe("error");
  expect(selected).toEqual([]);
});

test("consumer clearing synchronously cannot broadcast stale events after the cleared screen", async () => {
  const session = await setup(() => session.clear("brainstorming"));
  const auth = await exchange(session);
  session.publish({ channel: "brainstorming", screen: { id: "screen-a", title: "A", html: "a", assets: {} } });
  const client = await connect(auth);
  const frame = await client.next();
  client.ws.send(JSON.stringify({ type: "ready", epoch: frame.epoch, sequence: frame.sequence }));
  await client.next();
  client.ws.send(JSON.stringify(selection(frame)));
  expect((await client.next()).type).toBe("selection");
  expect((await client.next()).view.screen).toBeNull();
});

test("heartbeat and authenticated refresh do not extend idle or retain connections after stop", async () => {
  let now = 0;
  const session = await setup(() => {}, { now: () => now });
  const auth = await exchange(session);
  const client = await connect(auth);
  await client.next();
  now = 4 * 60 * 60 * 1000 - 1;
  client.ws.send(JSON.stringify({ type: "heartbeat" }));
  expect((await client.next()).type).toBe("heartbeat");
  expect((await fetch(auth.base + "state", { headers: { Cookie: auth.cookie } })).status).toBe(200);
  now++;
  const closed = Promise.withResolvers<CloseEvent>();
  client.ws.addEventListener("close", closed.resolve, { once: true });
  expect(await session.healthy()).toBe(false);
  await closed.promise;
  expect(session.ready("brainstorming")).toBe(false);
});

test("screen limits accept exact byte boundaries and reject traversal resource IDs", async () => {
  const session = await setup();
  const auth = await exchange(session);
  session.publish({ channel: "brainstorming", screen: {
    id: "screen-a", title: "A", html: "é".repeat(524288), assets: { image: new Uint8Array(8 * 1024 * 1024) },
  } });
  expect((await fetch(auth.base + "assets/screen-a/image", { headers: { Cookie: auth.cookie } })).headers.get("content-type")).toBe("application/octet-stream");
  expect(() => session.publish({ channel: "brainstorming", screen: { id: "screen-a", title: "A", html: "a", assets: { "../escape": new Uint8Array([1]) } } })).toThrow("ID");
});

test("binary and invalid JSON close with their own protocol codes", async () => {
  const session = await setup();
  const auth = await exchange(session);
  for (const { payload, code } of [{ payload: new Uint8Array([1, 2]), code: 1003 }, { payload: "not json", code: 1007 }]) {
    const client = await connect(auth);
    await client.next();
    const closed = Promise.withResolvers<number>();
    client.ws.addEventListener("close", event => closed.resolve(event.code), { once: true });
    client.ws.send(payload);
    expect(await closed.promise).toBe(code);
    expect(await session.healthy()).toBe(true);
  }
});

test("valid selection at 16 KiB is accepted and one byte more closes for size", async () => {
  const session = await setup();
  const auth = await exchange(session);
  session.publish({ channel: "brainstorming", screen: { id: "screen-a", title: "A", html: "a", assets: {} } });
  const client = await connect(auth);
  const frame = await client.next();
  client.ws.send(JSON.stringify({ type: "ready", epoch: frame.epoch, sequence: frame.sequence }));
  await client.next();
  const event = {
    ...selection(frame), selectedChoices: Array.from({ length: 16 }, (_, i) => i + ":" + "x".repeat(990)), choice: "",
  };
  event.choice = "x".repeat(16384 - Buffer.byteLength(JSON.stringify(event)));
  const boundary = JSON.stringify(event);
  expect(Buffer.byteLength(boundary)).toBe(16384);
  client.ws.send(boundary);
  expect((await client.next()).type).toBe("selection");

  const oversized = JSON.stringify({ ...event, choice: event.choice + "x" });
  expect(Buffer.byteLength(oversized)).toBe(16385);
  const closed = Promise.withResolvers<number>();
  client.ws.addEventListener("close", message => closed.resolve(message.code), { once: true });
  client.ws.send(oversized);
  expect(await Promise.race([
    closed.promise.then(code => ({ type: "close", code })),
    client.next().then(message => ({ type: "message", message: message.type })),
  ])).toEqual({ type: "close", code: 1009 });
  expect(await session.healthy()).toBe(true);
  const response = await fetch(auth.base + "exchange", { method: "POST", headers: { Origin: auth.origin }, body: "x".repeat(16385) });
  expect(response.status).toBe(413);
});

test("registered worker imports a module and executes WASM under its response CSP", async () => {
  const encode = new TextEncoder();
  const session = await setup(() => {}, { browserAssets: { brainstorming: {
    entry: "main.js", assets: {
      "main.js": { type: "text/javascript", body: encode.encode(`
        const output = document.createElement('output');
        document.body.append(output);
        const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }) => { output.textContent = JSON.stringify(data); };
        worker.onerror = () => { output.textContent = JSON.stringify({ error: 'Worker failed' }); };
      `) },
      "worker.js": { type: "text/javascript", body: encode.encode(`
        try {
          // Динамический импорт проверяет CSP уже запущенного worker, а не начального графа модулей
          const { offset } = await import('./offset.js');
          const { instance } = await WebAssembly.instantiateStreaming(fetch(new URL('./answer.wasm', import.meta.url)));
          let evalBlocked = false;
          try { new Function('return 1')(); } catch { evalBlocked = true; }
          postMessage({ value: instance.exports.answer() + offset, evalBlocked });
        } catch (error) { postMessage({ error: error.message }); }
      `) },
      "offset.js": { type: "text/javascript", body: encode.encode("export const offset = 1;") },
      // Модуль экспортирует answer(): i32, возвращающий 42
      "answer.wasm": { type: "application/wasm", body: new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0,
        1, 5, 1, 96, 0, 1, 127,
        3, 2, 1, 0,
        7, 10, 1, 6, 97, 110, 115, 119, 101, 114, 0, 0,
        10, 6, 1, 4, 0, 65, 42, 11,
      ]) },
    },
  } } });
  session.publish({ channel: "brainstorming", screen: { id: "screen-a", title: "A", html: "untrusted", assets: { "screen.js": encode.encode("throw Error('untrusted');") } } });
  const auth = await exchange(session);
  const resource = await fetch(auth.base + "assets/screen-a/screen.js", { headers: { Cookie: auth.cookie } });
  expect(resource.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  expect(resource.headers.get("content-type")).toBe("application/octet-stream");

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    await context.route("**/*", async route => {
      if (new URL(route.request().url()).origin === auth.origin) await route.continue();
      else await route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    await page.goto(session.url("brainstorming"));
    await page.waitForFunction(() => document.querySelector("output")?.textContent);
    expect(await page.locator("output").textContent()).toBe('{"value":43,"evalBlocked":true}');
  } finally { await browser.close(); }
}, 10000);
