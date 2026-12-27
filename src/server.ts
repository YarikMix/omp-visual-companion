// Адаптация границ доступа из YarikMix/omp-superpowers
// MIT, Copyright (c) 2025 Jesse Vincent — см LICENSE
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";
import {
  ID, MAX_ASSET_BYTES, MAX_EVENT_BYTES, MAX_HTML_BYTES, readClientEvent,
  type Channel, type Selection, type Session, type SessionOptions,
  type View, type ViewFrame,
} from "./wire";

const IDLE_MS = 4 * 60 * 60 * 1000;
const LINK_MS = 60_000;
const CHANNELS: Channel[] = ["diagrams", "brainstorming"];
interface Client { channel: Channel; readySequence: number | null }
interface ChannelState {
  frame: ViewFrame;
  assets: Record<string, Uint8Array<ArrayBuffer>>;
  launch?: { token: string; expires: number };
  credentials: Set<string>;
  cookie: string;
  bundle?: { entry: string; assets: Record<string, { body: Uint8Array<ArrayBuffer>; type: string }> };
}

function equalSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function bootstrap(nonce: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Visual Companion</title></head><body>Connecting…<script nonce="${nonce}">
(async () => { try {
  const token = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  if (location.hash) throw new Error('URL not cleared');
  const response = await fetch(token ? 'exchange' : 'config', token ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token })
  } : {});
  if (!response.ok) throw new Error('Access expired');
  const config = await response.json();
  if (config.entry) {
    const module = document.createElement('script');
    module.type = 'module'; module.src = config.entry; module.nonce = '${nonce}';
    document.body.textContent = ''; document.body.append(module);
  } else document.body.textContent = 'Waiting for the local viewer';
} catch { document.body.textContent = 'Unable to connect — request a new local link'; } })()
</script></body></html>`;
}

export function createChannelServer(
  onSelection: (selection: Selection) => void,
  options: SessionOptions,
  onStop: () => void,
): Session {
  const now = options.now ?? Date.now;
  const epoch = randomBytes(16).toString("hex");
  const healthKey = randomBytes(32).toString("hex");
  const states = {} as Record<Channel, ChannelState>;
  for (const channel of CHANNELS) {
    const source = options.browserAssets?.[channel];
    let bundle: ChannelState["bundle"];
    if (source) {
      if (!ID.test(source.entry) || !Object.hasOwn(source.assets, source.entry)) throw new Error("Invalid browser entry ID");
      bundle = { entry: source.entry, assets: Object.create(null) };
      for (const [id, asset] of Object.entries(source.assets)) {
        if (!ID.test(id) || /[\r\n]/.test(asset.type)) throw new Error("Invalid browser asset ID or type");
        bundle.assets[id] = { body: asset.body.slice(), type: asset.type };
      }
    }
    states[channel] = {
      frame: { type: "view", epoch, sequence: 0, selectedChoices: [], view: channel === "diagrams" ? { channel, items: [] } : { channel, screen: null } },
      assets: Object.create(null), credentials: new Set(), cookie: `vc-${epoch}-${channel}`, bundle,
    };
  }
  let sequence = 0;
  let lastActivity = now();
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  let idleTimer: Timer;
  const clients = new Set<ServerWebSocket<Client>>();

  function reply(body: BodyInit | null, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(body, { status, headers: {
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY", "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      ...headers,
    } });
  }

  function active(): boolean {
    if (!stopped && now() - lastActivity >= IDLE_MS) void stop();
    return !stopped;
  }

  function touch(): void {
    lastActivity = now();
    touchTimer();
  }

  function touchTimer(): void {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (active()) touchTimer(); }, Math.max(1, IDLE_MS - (now() - lastActivity)));
    idleTimer.unref();
  }

  function authorized(request: Request, state: ChannelState): boolean {
    const cookies = request.headers.get("cookie")?.split(";") ?? [];
    for (const cookie of cookies) {
      const [name, value] = cookie.trim().split("=");
      if (name !== state.cookie || !value) continue;
      for (const key of state.credentials) {
        if (equalSecret(value, key)) return true;
      }
    }
    return false;
  }

  const server = Bun.serve<Client>({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: MAX_EVENT_BYTES,
    async fetch(request, transport) {
      const url = new URL(request.url);
      if (request.headers.get("host") !== transport.url.host || url.host !== transport.url.host) return reply("Forbidden", 403);
      if (!active()) return reply("Session stopped", 410);
      if (url.search || (request.headers.has("origin") && request.headers.get("origin") !== transport.url.origin)) return reply("Forbidden", 403);
      if (url.pathname === "/health") {
        if (request.method !== "GET" || !equalSecret(request.headers.get("authorization") ?? "", `Bearer ${healthKey}`)) return reply("Forbidden", 403);
        return reply(epoch);
      }
      const route = /^\/c\/(diagrams|brainstorming)\/(.*)$/.exec(url.pathname);
      if (!route) return reply("Not found", 404);
      const channel = route[1] as Channel;
      const state = states[channel];
      const path = route[2]!;
      if (request.method === "GET" && path === "") {
        const nonce = randomBytes(16).toString("hex");
        return reply(bootstrap(nonce), 200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": `default-src 'none'; script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; frame-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        });
      }
      if (request.method === "POST" && path === "exchange") {
        if (request.headers.get("origin") !== transport.url.origin) return reply("Forbidden", 403);
        let body: string;
        try { body = await request.text(); } catch { return reply("Request too large", 413); }
        if (Buffer.byteLength(body) > MAX_EVENT_BYTES) return reply("Request too large", 413);
        let value: unknown;
        try { value = JSON.parse(body); } catch { return reply("Invalid exchange", 400); }
        if (!active()) return reply("Session stopped", 410);
        if (!value || typeof value !== "object" || !("token" in value) || typeof value.token !== "string") return reply("Forbidden", 403);
        const launch = state.launch;
        if (!launch || now() >= launch.expires || !equalSecret(value.token, launch.token)) return reply("Forbidden", 403);
        state.launch = undefined;
        const credential = randomBytes(32).toString("hex");
        state.credentials.add(credential);
        return reply(JSON.stringify({ epoch, entry: state.bundle ? `app/${state.bundle.entry}` : null }), 200, {
          "Content-Type": "application/json",
          "Set-Cookie": `${state.cookie}=${credential}; HttpOnly; SameSite=Strict; Path=/c/${channel}/`,
        });
      }
      if (!authorized(request, state)) return reply("Forbidden", 403);
      if (request.method !== "GET") return reply("Method not allowed", 405);
      if (path === "state") return reply(JSON.stringify(state.frame), 200, { "Content-Type": "application/json" });
      if (path === "config") return reply(JSON.stringify({ epoch, entry: state.bundle ? `app/${state.bundle.entry}` : null }), 200, { "Content-Type": "application/json" });
      if (path === "ws") {
        if (request.headers.get("origin") !== transport.url.origin) return reply("Forbidden", 403);
        if (transport.upgrade(request, { data: { channel, readySequence: null } })) return;
        return reply("Invalid WebSocket upgrade", 400);
      }
      const app = /^app\/([A-Za-z0-9_.-]+)$/.exec(path);
      if (app && state.bundle && Object.hasOwn(state.bundle.assets, app[1]!)) {
        const asset = state.bundle.assets[app[1]!]!;
        return reply(asset.body, 200, {
          "Content-Type": asset.type,
          "Content-Security-Policy": "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        });
      }
      const resource = /^assets\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(path);
      const view = state.frame.view;
      if (resource && channel === "brainstorming" && view.channel === "brainstorming" && resource[1] === view.screen?.id && Object.hasOwn(state.assets, resource[2]!)) {
        // Ресурсы не исполняются как HTML или JS в доверенном origin
        return reply(state.assets[resource[2]!]!, 200, { "Content-Type": "application/octet-stream" });
      }
      return reply("Not found", 404);
    },
    error() { return reply("Invalid request", 400); },
    websocket: {
      maxPayloadLength: MAX_EVENT_BYTES, idleTimeout: 0,
      open(ws) {
        if (!active()) { ws.close(1001, "Session stopped"); return; }
        clients.add(ws);
        ws.send(JSON.stringify(states[ws.data.channel].frame));
      },
      close(ws) { clients.delete(ws); },
      message(ws, message) {
        if (!active()) { ws.close(1001, "Session stopped"); return; }
        if (typeof message !== "string") { ws.close(1003, "Text required"); return; }
        if (Buffer.byteLength(message) > MAX_EVENT_BYTES) { ws.close(1009, "Message too large"); return; }
        let value: unknown;
        try { value = JSON.parse(message); } catch { ws.close(1007, "Invalid JSON"); return; }
        const event = readClientEvent(value);
        const state = states[ws.data.channel];
        const frame = state.frame;
        if (!event) { ws.send('{"type":"error","error":"Invalid event"}'); return; }
        if (event.type === "heartbeat") { ws.send('{"type":"heartbeat"}'); return; }
        if (event.epoch !== epoch || event.sequence !== frame.sequence) { ws.send('{"type":"error","error":"Stale event"}'); return; }
        if (event.type === "ready") {
          ws.data.readySequence = event.sequence;
          ws.send(JSON.stringify({ type: "ready", epoch, sequence: frame.sequence }));
          options.onReady?.(ws.data.channel);
          return;
        }
        if (ws.data.readySequence !== frame.sequence || frame.view.channel !== "brainstorming" || frame.view.screen?.id !== event.screenId) {
          ws.send('{"type":"error","error":"Inactive screen"}'); return;
        }
        const selection: Selection = { screenId: event.screenId, selectedChoices: event.selectedChoices };
        if (event.choice !== undefined) selection.choice = event.choice;
        frame.selectedChoices = [...event.selectedChoices];
        touch();
        const accepted = JSON.stringify({ type: "selection", epoch, sequence: frame.sequence, ...selection });
        for (const client of clients) {
          if (client.data.channel === ws.data.channel) client.send(accepted);
        }
        onSelection(selection);
      },
    },
  });

  function publish(view: View): void {
    if (!active()) throw new Error("Session stopped");
    const state = states[view.channel];
    let next: ViewFrame["view"];
    const assets: ChannelState["assets"] = Object.create(null);
    let selectedChoices: string[] = [];
    if (view.channel === "diagrams") {
      next = { channel: view.channel, items: view.items.map(item => ({ ...item })) };
      if (view.selection) next.selection = view.selection;
    } else if (!view.screen) {
      next = { channel: view.channel, screen: null };
    } else {
      const screen = view.screen;
      if (!ID.test(screen.id)) throw new Error("Invalid screen ID");
      if (Buffer.byteLength(screen.html) > MAX_HTML_BYTES) throw new Error("HTML exceeds 1 MiB");
      let bytes = 0;
      for (const [id, body] of Object.entries(screen.assets)) {
        if (!ID.test(id)) throw new Error("Invalid asset ID");
        bytes += body.byteLength;
        if (bytes > MAX_ASSET_BYTES) throw new Error("Screen assets exceed 8 MiB");
      }
      const urls: Record<string, string> = Object.create(null);
      for (const [id, body] of Object.entries(screen.assets)) {
        assets[id] = body.slice();
        urls[id] = `assets/${screen.id}/${id}`;
      }
      next = { channel: view.channel, screen: { id: screen.id, title: screen.title, html: screen.html, assets: urls } };
      if (state.frame.view.channel === "brainstorming" && state.frame.view.screen?.id === screen.id) selectedChoices = state.frame.selectedChoices;
    }
    state.assets = assets;
    state.frame = { type: "view", epoch, sequence: ++sequence, view: next, selectedChoices };
    touch();
    const text = JSON.stringify(state.frame);
    for (const client of clients) {
      if (client.data.channel === view.channel) {
        client.data.readySequence = null;
        client.send(text);
      }
    }
  }

  function stop(): Promise<void> {
    if (stopPromise) return stopPromise;
    stopped = true;
    clearTimeout(idleTimer);
    for (const state of Object.values(states)) {
      state.launch = undefined;
      state.credentials.clear();
      state.assets = Object.create(null);
      state.bundle = undefined;
      state.frame = { type: "view", epoch, sequence: ++sequence, selectedChoices: [], view: state.frame.view.channel === "diagrams" ? { channel: "diagrams", items: [] } : { channel: "brainstorming", screen: null } };
    }
    for (const client of clients) {
      client.send(JSON.stringify({ type: "stopped", epoch }));
      client.close(4001, "Session stopped");
    }
    clients.clear();
    stopPromise = server.stop(true);
    onStop();
    options.onStop?.();
    return stopPromise;
  }
  touchTimer();
  return {
    url(channel) {
      if (!active()) throw new Error("Session stopped");
      const state = states[channel];
      if (!state.launch || now() >= state.launch.expires) state.launch = { token: randomBytes(32).toString("hex"), expires: now() + LINK_MS };
      touch();
      return `${server.url.origin}/c/${channel}/#${state.launch.token}`;
    },
    publish,
    clear(channel) { publish(channel === "diagrams" ? { channel, items: [] } : { channel, screen: null }); },
    ready(channel) {
      if (!active()) return false;
      for (const client of clients) {
        if (client.data.channel === channel && client.data.readySequence === states[channel].frame.sequence) return true;
      }
      return false;
    },
    async healthy() {
      if (!active()) return false;
      try {
        const response = await fetch(`${server.url.origin}/health`, { headers: { Authorization: `Bearer ${healthKey}` }, signal: AbortSignal.timeout(1000) });
        return active() && response.ok && await response.text() === epoch;
      } catch { return false; }
    },
    stop,
  };
}
