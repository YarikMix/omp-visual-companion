// Сценарии auth, server, lifecycle и ws-protocol адаптированы из YarikMix/omp-superpowers
// MIT, Copyright (c) 2025 Jesse Vincent — см LICENSE
import { afterEach, expect, test } from "bun:test";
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
  for (const mode of ["blocked", "denied", "success", "refresh"]) {
    const actions: string[] = [];
    const location = { hash: mode === "refresh" ? "" : link.hash, pathname: link.pathname, search: "" };
    const history = { replaceState() { actions.push("strip"); if (mode === "blocked") throw Error("blocked"); location.hash = ""; } };
    const fetcher = async (path: string) => {
      actions.push(path);
      return { ok: mode !== "denied", json: async () => ({ entry: "app/main.js" }) };
    };
    const document = {
      body: { textContent: "", append(module: { src: string; type: string }) { actions.push(module.src); expect(module.type).toBe("module"); } },
      createElement() { actions.push("content"); return {}; },
    };
    await new Function("location", "history", "fetch", "document", `return ${script.trim()}`)(location, history, fetcher, document);
    if (mode === "blocked") expect(actions).toEqual(["strip"]);
    else if (mode === "denied") expect(actions).toEqual(["strip", "exchange"]);
    else expect(actions).toEqual(["strip", mode === "refresh" ? "config" : "exchange", "content", "app/main.js"]);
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

test("binary, invalid JSON and oversized messages are rejected without stopping the listener", async () => {
  const session = await setup();
  const auth = await exchange(session);
  for (const payload of [new Uint8Array([1, 2]), "not json", "x".repeat(16385)]) {
    const client = await connect(auth);
    await client.next();
    const closed = Promise.withResolvers<number>();
    client.ws.addEventListener("close", event => closed.resolve(event.code), { once: true });
    client.ws.send(payload);
    expect([1003, 1007, 1009]).toContain(await closed.promise);
    expect(await session.healthy()).toBe(true);
  }
  const oversized = await fetch(auth.base + "exchange", { method: "POST", headers: { Origin: auth.origin }, body: "x".repeat(16385) });
  expect(oversized.status).toBe(413);
});
