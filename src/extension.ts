import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

export type Mode = "auto" | "manual" | "smart";
export type DiagramCommand = { kind: "open" } | { kind: "mode"; mode: Mode } | { kind: "invalid" };
export interface SessionMode { mode: Mode; muted: boolean }

export function parseDiagramCommand(args: string): DiagramCommand {
  const value = args.trim();
  if (!value) return { kind: "open" };
  if (value === "auto" || value === "manual" || value === "smart") return { kind: "mode", mode: value };
  return { kind: "invalid" };
}

const modes = new WeakMap<object, Map<string, SessionMode>>();

export function sessionMode(ctx: ExtensionContext): SessionMode | undefined {
  if (ctx.agent.kind !== "main") return undefined;
  return modes.get(ctx.sessionManager)?.get(ctx.sessionManager.getSessionId());
}

export default function companion(pi: ExtensionAPI): void {
  function initialize(ctx: ExtensionContext, reset: boolean): void {
    if (ctx.agent.kind !== "main") return;
    let sessions = modes.get(ctx.sessionManager);
    if (!sessions) {
      sessions = new Map();
      modes.set(ctx.sessionManager, sessions);
    }
    const id = ctx.sessionManager.getSessionId();
    if (reset || !sessions.has(id)) {
      const remote = Boolean(process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY);
      sessions.set(id, { mode: remote ? "manual" : "auto", muted: false });
    }
  }
  pi.on("session_start", (_event, ctx) => initialize(ctx, true));
  pi.on("session_switch", (_event, ctx) => initialize(ctx, false));
  pi.on("session_clear", (_event, ctx) => {
    const state = sessionMode(ctx);
    if (state) state.muted = false;
  });
  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.agent.kind === "main") modes.delete(ctx.sessionManager);
  });
}
