import { randomUUID } from "node:crypto";
import type { ExtensionContext, ToolCallEvent, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { browserAssets } from "./assets";
import { Consent, isConsentOffer } from "./consent";
import type { SessionMode } from "./extension";
import { readDiagrams, type Diagram } from "./history";
import type { Environment, Run } from "./orca";
import { createPlacement, target } from "./placement";
import { createScreens } from "./screens";
import { startSession } from "./session";
import { measurementHint, shouldOpen } from "./width";
import { ID, MAX_ASSET_BYTES, ScreenInputError, screenKey, validateContent, type Channel, type Screen, type Session, type Variant } from "./wire";

export interface ControllerOptions { env?: Environment; run?: Run; now?: () => number }
export interface ShowInput { title: string; html: string; assets?: Record<string, string> }
export interface CompareInput { title: string; variants: Variant[]; assets?: Record<string, string> }
export type { Variant } from "./wire";
export interface ShowResult { screenId: string; status: "opened" | "updated" | "link" | "pending" }
export type Lifecycle = "start" | "switch" | "branch" | "clear" | "tree" | "shutdown";

function resetId(entries: readonly SessionEntry[]): string | undefined {
  return entries.findLast(entry => entry.type === "reset_boundary")?.id;
}

class Owner {
  readonly id: string;
  readonly manager: ExtensionContext["sessionManager"];
  readonly key = randomUUID();
  ctx: ExtensionContext;
  generation = 0;
  consent = new Consent();
  previewClosed = false;
  screens = createScreens();
  seen = new Set<string>();
  items: Diagram[] = [];
  leaf: string | null = null;
  reset?: string;
  session?: Session;
  last?: { key: string; screenId: string };
  published?: Diagram[];
  queue: Promise<unknown> = Promise.resolve();
  waiting = new Map<Channel, { generation: number; session: Session; timer?: Timer }>();
  placement;

  constructor(ctx: ExtensionContext, readonly mode: SessionMode, private readonly options: ControllerOptions, private readonly env: Environment) {
    this.ctx = ctx;
    this.manager = ctx.sessionManager;
    this.id = ctx.sessionManager.getSessionId();
    this.placement = this.newPlacement();
    this.read(ctx.sessionManager.getBranch());
  }

  newPlacement() {
    return createPlacement(this.env, this.options.run, { ready: channel => this.session?.ready(channel) ?? false });
  }

  read(entries: SessionEntry[]): void {
    this.seen.clear();
    for (const entry of entries) this.seen.add(entry.id);
    this.items = readDiagrams(entries);
    this.leaf = entries.at(-1)?.id ?? null;
    this.reset = resetId(entries);
  }

  cancelWaiting(channel?: Channel): void {
    for (const [key, wait] of this.waiting) {
      if (channel && key !== channel) continue;
      clearTimeout(wait.timer);
      this.waiting.delete(key);
    }
  }

  clearWidgets(): void {
    this.ctx.ui.setWidget("visual-companion-diagrams", undefined);
    this.ctx.ui.setWidget("visual-companion-brainstorming", undefined);
  }

  resetPreview(preservePlacement = false): void {
    this.cancelWaiting();
    this.consent.revoke();
    this.consent = new Consent();
    this.previewClosed = false;
    this.screens.clear();
    this.last = undefined;
    this.published = undefined;
    this.clearWidgets();
    if (preservePlacement) this.placement.rotate();
    else {
      this.placement.forget("diagrams");
      this.placement.forget("brainstorming");
      this.placement = this.newPlacement();
    }
  }

  invalidate(entries: SessionEntry[]): void {
    this.generation++;
    this.resetPreview();
    this.queue = Promise.resolve();
    this.read(entries);
    if (this.session) {
      try {
        this.session.clear("brainstorming");
        this.session.publish({ channel: "diagrams", items: this.items, selection: "restore" });
        this.published = this.items;
      } catch { /* Истёкший listener восстановится только при разрешённом показе */ }
    }
  }

  async stop(): Promise<void> {
    this.invalidate([]);
    this.consent.revoke();
    await this.session?.stop();
    this.session = undefined;
  }
}

function decode(input: ShowInput | CompareInput): { key: string; screen: Screen } {
  validateContent(input);
  const assets: Record<string, Uint8Array> = Object.create(null);
  let total = 0;
  for (const id of Object.keys(input.assets ?? {})) {
    const value = input.assets![id]!;
    if (!ID.test(id) || typeof value !== "string" || value.length > Math.ceil(MAX_ASSET_BYTES / 3) * 4 || value.length % 4 !== 0) throw new ScreenInputError("Invalid assets: expected named base64 data");
    const bytes = Buffer.from(value, "base64");
    total += bytes.byteLength;
    if (total > MAX_ASSET_BYTES || bytes.toString("base64") !== value) throw new ScreenInputError("Invalid assets: noncanonical base64 or total exceeds 8 MiB");
    assets[id] = bytes;
  }
  const content = "variants" in input ? { variants: input.variants.map(variant => ({ ...variant })) } : { html: input.html };
  const screen: Screen = { id: "pending", title: input.title, ...content, assets };
  return { key: screenKey(screen), screen };
}

export function createController(getMode: (ctx: ExtensionContext) => SessionMode | undefined, options: ControllerOptions = {}) {
  const source = options.env ?? process.env;
  const env: Environment = {};
  for (const key of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "ORCA_CLI_COMMAND", "ORCA_DEV_REPO_ROOT", "ORCA_TERMINAL_HANDLE", "ORCA_TAB_ID", "PATH", "HOME", "TMPDIR", "XDG_RUNTIME_DIR"]) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  let active: Owner | undefined;

  function current(ctx: ExtensionContext): boolean {
    return ctx.agent.kind === "main" && active !== undefined && active.manager === ctx.sessionManager && active.id === ctx.sessionManager.getSessionId();
  }

  function owner(ctx: ExtensionContext): Owner {
    if (!active || !current(ctx)) throw new Error("No active main session");
    const state = active;
    const entries = ctx.sessionManager.getBranch();
    if ((state.leaf !== null && !entries.some(entry => entry.id === state.leaf)) || resetId(entries) !== state.reset) state.invalidate(entries);
    state.ctx = ctx;
    return state;
  }

  function valid(state: Owner, generation: number, ctx: ExtensionContext, signal?: AbortSignal): boolean {
    if (signal?.aborted || active !== state || state.generation !== generation) return false;
    try { return owner(ctx) === state && state.generation === generation; } catch { return false; }
  }

  function check(state: Owner, generation: number, ctx: ExtensionContext, signal?: AbortSignal, consent?: Consent): void {
    if (!valid(state, generation, ctx, signal) || (consent && state.consent !== consent)) throw new Error("Visual operation cancelled");
  }

  function serialize<T>(state: Owner, generation: number, ctx: ExtensionContext, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const result = state.queue.then(() => { check(state, generation, ctx, signal); return action(); });
    state.queue = result.catch(() => {});
    return result;
  }

  async function listener(state: Owner, generation: number, ctx: ExtensionContext, signal?: AbortSignal, consent?: Consent): Promise<Session> {
    if (state.session && await state.session.healthy()) {
      check(state, generation, ctx, signal, consent);
      return state.session;
    }
    check(state, generation, ctx, signal, consent);
    const assets = await browserAssets();
    check(state, generation, ctx, signal, consent);
    await state.session?.stop();
    check(state, generation, ctx, signal, consent);
    let created: Session | undefined;
    const session = await startSession(state.key + ":" + generation, event => { if (active === state) state.screens.accept(event); }, {
      browserAssets: assets, now: options.now,
      onReady(channel) {
        const wait = state.waiting.get(channel);
        if (!created || !wait || wait.session !== created || state.session !== created ||
            !valid(state, wait.generation, state.ctx) || !created.ready(channel)) return;
        state.cancelWaiting(channel);
        state.ctx.ui.setWidget("visual-companion-" + channel, undefined);
      },
      onStop() {
        if (!created || active !== state || state.session !== created) return;
        state.session = undefined;
        state.resetPreview(true);
      },
    });
    created = session;
    if (!valid(state, generation, ctx, signal) || (consent && state.consent !== consent)) { await session.stop(); throw new Error("Visual operation cancelled"); }
    state.session = session;
    state.last = undefined;
    state.screens.clear();
    session.publish({ channel: "diagrams", items: state.items, selection: "restore" });
    state.published = undefined;
    return session;
  }

  async function present(state: Owner, generation: number, ctx: ExtensionContext, channel: Channel, explicit: boolean, signal?: AbortSignal, consent?: Consent): Promise<ShowResult["status"]> {
    check(state, generation, ctx, signal, consent);
    const session = state.session!;
    const placement = state.placement;
    state.cancelWaiting(channel);
    const kind = target(env);
    const widget = "visual-companion-" + channel;
    const showLink = () => {
      const link = session.url(channel);
      const lines = [channel === "diagrams" ? "Diagrams — local preview" : "Brainstorming — local preview", link];
      if (kind === "ssh") lines.push(`Forward 127.0.0.1:${new URL(link).port} through SSH and open the same localhost address`);
      if (ctx.hasUI) ctx.ui.setWidget(widget, lines);
    };
    if (kind === "orca") ctx.ui.setWidget(widget, undefined);
    else showLink();
    const status = await placement.present(channel, session.url(channel), explicit);
    check(state, generation, ctx, signal, consent);
    if (state.session !== session || state.placement !== placement) throw new Error("Visual operation cancelled");
    if (status === "closed") {
      ctx.ui.setWidget("visual-companion-" + channel, undefined);
      if (channel === "diagrams") state.mode.muted = true;
      else {
        state.consent.revoke();
        state.consent = new Consent();
        state.previewClosed = true;
        state.screens.clear(); state.last = undefined;
        state.session!.clear("brainstorming");
      }
      throw new Error("Panel closed");
    }
    if (status === "opened" || status === "updated") ctx.ui.setWidget(widget, undefined);
    if (status === "link" && kind !== "orca") showLink();
    if (status === "pending" && channel === "diagrams" && !explicit) ctx.ui.notify("Diagrams saved — use /diagram to open without replacing the current view", "info");
    if (kind === "orca" && (status === "loading" || status === "link") && !session.ready(channel)) {
      const wait: { generation: number; session: Session; timer?: Timer } = { generation, session };
      state.waiting.set(channel, wait);
      if (status === "link") showLink();
      else {
        wait.timer = setTimeout(() => {
          if (state.waiting.get(channel) !== wait || !valid(state, wait.generation, state.ctx) || state.session !== session || state.placement !== placement) return;
          if (session.ready(channel)) {
            state.cancelWaiting(channel);
            state.ctx.ui.setWidget(widget, undefined);
          } else if (state.waiting.get(channel) === wait) showLink();
        }, 5000);
        wait.timer.unref();
      }
    }
    return status === "loading" ? "pending" : status;
  }

  return {
    async lifecycle(ctx: ExtensionContext, reason: Lifecycle): Promise<void> {
      if (ctx.agent.kind !== "main") return;
      if (reason === "start" || reason === "switch" || reason === "shutdown" ||
          (reason === "branch" && active?.manager === ctx.sessionManager && active.id !== ctx.sessionManager.getSessionId())) {
        const previous = active;
        active = undefined;
        const stopped = previous?.stop();
        if (reason !== "shutdown") {
          const mode = getMode(ctx);
          if (mode) active = new Owner(ctx, mode, options, env);
        }
        await stopped;
      } else {
        const state = active;
        if (state && state.manager === ctx.sessionManager && state.id === ctx.sessionManager.getSessionId()) {
          state.invalidate(ctx.sessionManager.getBranch());
          if (reason === "clear") state.mode.muted = false;
        }
      }
    },

    async reconcile(ctx: ExtensionContext): Promise<void> {
      if (!current(ctx)) return;
      const state = owner(ctx);
      const entries = ctx.sessionManager.getBranch();
      let changed = false;
      for (const entry of entries) {
        if (state.seen.has(entry.id)) continue;
        state.seen.add(entry.id);
        changed = true;
      }
      state.leaf = entries.at(-1)?.id ?? null;
      if (!changed) return;
      const items = readDiagrams(entries);
      if (items.length === state.items.length && items.every((item, index) => state.items[index]?.id === item.id)) return;
      state.items = items;
      const automatic = target(env) !== "ssh" && shouldOpen(state.mode.mode, undefined, state.mode.muted);
      if (state.mode.mode === "smart" && !state.mode.muted && ctx.hasUI) ctx.ui.notify(measurementHint, "info");
      const generation = state.generation;
      await state.session?.healthy();
      if (!valid(state, generation, ctx) || (!state.session && !automatic)) return;
      await serialize(state, generation, ctx, async () => {
        const session = await listener(state, generation, ctx);
        if (state.published !== state.items) {
          session.publish({ channel: "diagrams", items: state.items }); state.published = state.items;
        }
        if (automatic) await present(state, generation, ctx, "diagrams", false);
      }).catch(() => { if (valid(state, generation, ctx) && ctx.hasUI && !state.mode.muted) ctx.ui.notify("Diagram preview unavailable — use /diagram", "warning"); });
    },

    async diagrams(ctx: ExtensionContext): Promise<void> {
      const state = owner(ctx);
      const generation = state.generation;
      await state.session?.healthy();
      check(state, generation, ctx);
      state.items = readDiagrams(ctx.sessionManager.getBranch());
      if (!state.items.length) { ctx.ui.notify("No diagrams yet — complete a response with a Mermaid block", "info"); return; }
      state.mode.muted = false;
      await serialize(state, generation, ctx, async () => {
        const session = await listener(state, generation, ctx);
        session.publish({ channel: "diagrams", items: state.items, selection: "latest" }); state.published = state.items;
        await present(state, generation, ctx, "diagrams", true);
      });
    },

    async show(ctx: ExtensionContext, input: ShowInput | CompareInput, signal?: AbortSignal): Promise<ShowResult> {
      const state = owner(ctx);
      const generation = state.generation;
      const value = decode(input);
      let consent = state.consent;
      const healthy = await state.session?.healthy();
      // Истечение listener начинает новый контекст, как и до проверки согласия
      if (healthy === false) consent = state.consent;
      check(state, generation, ctx, signal, consent);
      if (state.previewClosed || !await consent.authorize(ctx, () => valid(state, generation, ctx, signal) && state.consent === consent, signal)) throw new Error("Visual consent required");
      return serialize(state, generation, ctx, async () => {
        check(state, generation, ctx, signal, consent);
        const session = await listener(state, generation, ctx, signal, consent);
        const first = !state.last;
        if (state.last?.key !== value.key) {
          const screen: Screen = { ...value.screen, id: randomUUID() };
          state.screens.show(screen);
          session.publish({ channel: "brainstorming", screen });
          state.last = { key: value.key, screenId: screen.id };
        }
        const screenId = state.last!.screenId;
        const abort = () => {
          if (active !== state || state.generation !== generation || state.consent !== consent || state.last?.screenId !== screenId) return;
          state.consent.revoke(); state.screens.clear(); state.last = undefined;
          state.placement.forget("brainstorming");
          state.cancelWaiting("brainstorming");
          try { session.clear("brainstorming"); } catch { /* Истёкший listener уже отозвал экран */ }
          ctx.ui.setWidget("visual-companion-brainstorming", undefined);
        };
        signal?.addEventListener("abort", abort, { once: true });
        try {
          if (signal?.aborted) abort();
          const status = await present(state, generation, ctx, "brainstorming", first, signal, consent);
          return { screenId, status };
        } finally { signal?.removeEventListener("abort", abort); }
      }, signal);
    },

    async events(ctx: ExtensionContext, id: string) {
      const state = owner(ctx);
      const generation = state.generation;
      await state.session?.healthy();
      check(state, generation, ctx);
      return state.screens.read(id);
    },

    async close(ctx: ExtensionContext): Promise<{ closed: boolean }> {
      const state = owner(ctx);
      const closed = Boolean(state.last);
      state.cancelWaiting("brainstorming");
      state.queue = Promise.resolve();
      const denied = state.consent.denied;
      state.consent.revoke();
      if (!denied) state.consent = new Consent();
      state.screens.clear(); state.last = undefined;
      state.placement.forget("brainstorming");
      state.ctx.ui.setWidget("visual-companion-brainstorming", undefined);
      if (state.session) {
        try { state.session.clear("brainstorming"); } catch { /* Доступ уже отозван остановленным listener */ }
      }
      return { closed };
    },

    askCall(ctx: ExtensionContext, event: ToolCallEvent, builtin: boolean): void {
      if (!current(ctx) || !ctx.hasUI) return;
      const state = owner(ctx);
      if (target(env) === "orca" && !state.consent.denied &&
          (state.consent.granted || state.previewClosed) && isConsentOffer(event, builtin)) {
        state.consent.revoke();
        state.consent = new Consent();
        state.previewClosed = false;
        state.placement.forget("brainstorming");
        state.cancelWaiting("brainstorming");
        state.screens.clear(); state.last = undefined;
        ctx.ui.setWidget("visual-companion-brainstorming", undefined);
        try { state.session?.clear("brainstorming"); } catch { /* Истёкший listener уже отозвал экран */ }
      }
      state.consent.observeCall(event, builtin);
    },
    askResult(ctx: ExtensionContext, event: ToolResultEvent, builtin: boolean): void {
      if (current(ctx) && ctx.hasUI) owner(ctx).consent.observeResult(event, builtin);
    },
  };
}
