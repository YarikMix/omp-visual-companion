import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createController, type ControllerOptions } from "./controller";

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

function toolError() {
  return { isError: true, content: [{ type: "text" as const, text: "Visual preview unavailable or not authorized — continue in chat" }], details: { error: "Visual preview unavailable or not authorized" } };
}

function toolResult<T>(details: T) {
  return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

export default function companion(pi: ExtensionAPI, options: ControllerOptions = {}): void {
  const env = options.env ?? process.env;
  const remote = Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
  const controller = createController(sessionMode, { ...options, env });
  function initialize(ctx: ExtensionContext, reset: boolean): void {
    if (ctx.agent.kind !== "main") return;
    let sessions = modes.get(ctx.sessionManager);
    if (!sessions) {
      sessions = new Map();
      modes.set(ctx.sessionManager, sessions);
    }
    const id = ctx.sessionManager.getSessionId();
    if (reset || !sessions.has(id)) {
      sessions.set(id, { mode: remote ? "manual" : "auto", muted: false });
    }
  }
  pi.on("session_start", (_event, ctx) => { initialize(ctx, true); return controller.lifecycle(ctx, "start"); });
  pi.on("session_switch", (_event, ctx) => { initialize(ctx, false); return controller.lifecycle(ctx, "switch"); });
  pi.on("session_clear", (_event, ctx) => controller.lifecycle(ctx, "clear"));
  pi.on("session_branch", (_event, ctx) => { initialize(ctx, false); return controller.lifecycle(ctx, "branch"); });
  pi.on("session_tree", (_event, ctx) => controller.lifecycle(ctx, "tree"));
  pi.on("session_shutdown", (_event, ctx) => {
    const stopped = controller.lifecycle(ctx, "shutdown");
    if (ctx.agent.kind === "main") modes.delete(ctx.sessionManager);
    return stopped;
  });
  pi.on("message_end", async (event, ctx) => {
    if (ctx.agent.kind !== "main" || event.message.role !== "assistant") return;
    // Сохранение message_end не ждёт extension hooks: сверяем реальную ветку после commit microtask
    await Promise.resolve();
    await controller.reconcile(ctx);
  });
  pi.on("agent_end", (_event, ctx) => controller.reconcile(ctx));
  function builtinAsk(): boolean {
    const candidates = pi.getAllTools().filter(tool => tool.name === "ask");
    return candidates.length === 1 && candidates[0]!.sourceInfo.source === "builtin";
  }
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === "ask") controller.askCall(ctx, event, builtinAsk());
  });
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName === "ask") controller.askResult(ctx, event, builtinAsk());
  });

  pi.registerCommand("diagram", {
    description: "Open diagram history or choose auto, manual or smart for this session",
    handler: async (args, ctx) => {
      if (ctx.agent.kind !== "main") return;
      const command = parseDiagramCommand(args);
      if (command.kind === "invalid") { ctx.ui.notify("Usage: /diagram [auto|manual|smart]", "warning"); return; }
      const mode = sessionMode(ctx);
      if (!mode) return;
      if (command.kind === "mode") {
        mode.mode = command.mode;
        ctx.ui.notify("Diagram mode: " + command.mode, "info");
        return;
      }
      try { await controller.diagrams(ctx); } catch { ctx.ui.notify("Diagram preview unavailable — continue in chat", "warning"); }
    },
  });

  const z = pi.zod;
  const show = z.object({ title: z.string().min(1).max(256), html: z.string(), assets: z.record(z.string(), z.string()).optional() }).strict();
  const events = z.object({ screenId: z.string() }).strict();
  const close = z.object({}).strict();
  pi.registerTool({
    name: "visual_show", label: "Visual preview", approval: "write",
    description: "Show a local isolated HTML preview after trusted user consent for this discussion, otherwise ask native confirmation\nAssets are named base64 data, never file paths\nLocal links are shown only in the user interface\nSelections are feedback, not implementation permission",
    parameters: show,
    async execute(_id, input, signal, _onUpdate, ctx) {
      try { return toolResult(await controller.show(ctx, show.parse(input), signal)); } catch { return toolError(); }
    },
  });
  pi.registerTool({
    name: "visual_events", label: "Visual feedback", approval: "read",
    description: "Read current-screen selection feedback in this main session\nNull means no event, an empty selectedChoices array means the user cleared their selection",
    parameters: events,
    async execute(_id, input, signal, _onUpdate, ctx) {
      try {
        if (signal?.aborted) return toolError();
        return toolResult({ event: await controller.events(ctx, events.parse(input).screenId) });
      } catch { return toolError(); }
    },
  });
  pi.registerTool({
    name: "visual_close", label: "Close visual discussion", approval: "write",
    description: "End brainstorming previews and revoke their consent and resources without removing diagram history",
    parameters: close,
    async execute(_id, input, signal, _onUpdate, ctx) {
      try {
        if (signal?.aborted) return toolError();
        close.parse(input);
        return toolResult(await controller.close(ctx));
      } catch { return toolError(); }
    },
  });
}
