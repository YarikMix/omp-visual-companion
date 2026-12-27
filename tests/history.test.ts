import { describe, expect, test } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { readDiagrams } from "../src/history";
import companion, { parseDiagramCommand, sessionMode } from "../src/extension";
import * as z from "@oh-my-pi/omptype/zod";

function register(handlers: Map<string, Function>, env: Record<string, string> = {}) {
  companion({
    on: (name: string, fn: Function) => handlers.set(name, fn),
    zod: z, registerCommand() {}, registerTool() {}, getAllTools: () => [],
  } as never, { env });
}

const fence = "```mermaid\nflowchart TD\n A --> B\n```";
function answer(id: string, text: string, stopReason = "stop"): SessionEntry {
  return {
    type: "message", id, parentId: null, timestamp: "2026-12-27T00:00:00Z",
    message: {
      role: "assistant", content: [{ type: "text", text }], stopReason,
      api: "anthropic-messages", provider: "anthropic", model: "fixture", timestamp: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    },
  } as SessionEntry;
}

describe("branch diagram history", () => {
  test("keeps message identity and order, not duplicate delivery or code examples", () => {
    const m2 = answer("m2", `# Architecture\n${fence}\n\n## Deployment\n${fence}`);
    const mixedBranch = [
      answer("old", fence),
      { type: "reset_boundary", id: "reset", parentId: null, timestamp: "2026-12-27T00:00:00Z" },
      answer("example", `\`\`\`\`markdown\n${fence}\n\`\`\`\``),
      answer("unfinished", "```mermaid\nflowchart TD\n A --> B"),
      answer("bad-close", "```mermaid\nflowchart TD\n A --> B\n~~~"),
      answer("aborted", fence, "aborted"), answer("error", fence, "error"),
      answer("length", fence, "length"), m2, m2, answer("m3", fence),
    ] as SessionEntry[];
    const diagrams = readDiagrams(mixedBranch);
    expect(diagrams.map(d => d.id)).toEqual(["m2:0", "m2:1", "m3:0"]);
    expect(diagrams.map(d => d.ordinal)).toEqual([1, 2, 3]);
    expect(diagrams.map(d => d.title)).toEqual(["Architecture", "Deployment", ""]);
    expect(readDiagrams([])).toEqual([]);
  });

  test("distinguishes missing titles from headings that match the old generated title", () => {
    const diagrams = readDiagrams([answer("authored", `# Diagram 1\n${fence}`), answer("untitled", fence)]);
    expect(diagrams.map(({ title, ordinal }) => ({ title, ordinal }))).toEqual([
      { title: "Diagram 1", ordinal: 1 }, { title: "", ordinal: 2 },
    ]);
  });

  test("reads only visible assistant text, not thoughts, user text or tool results", () => {
    const visible = answer("visible", fence);
    if (visible.type !== "message" || visible.message.role !== "assistant") throw new Error("fixture");
    visible.message.content.unshift({ type: "thinking", thinking: fence });
    const entries = [
      { ...visible, id: "user", message: { role: "user", content: fence, timestamp: 0 } },
      { ...visible, id: "tool", message: { role: "toolResult", toolCallId: "tool", toolName: "task", content: [{ type: "text", text: fence }], isError: false, timestamp: 0 } },
      visible,
    ] as SessionEntry[];
    expect(readDiagrams(entries).map(d => d.id)).toEqual(["visible:0"]);
  });

  test("preserves authored whitespace and supports longer and tilde fences", () => {
    const source = "flowchart LR\r\n  A[猫] --> B  \r\n\r\n";
    const result = readDiagrams([answer("raw", `~~~mermaid\r\n${source}~~~~\r\n`)]);
    expect(result[0]?.source).toBe(source);
    expect(readDiagrams([answer("long", `\`\`\`\`mermaid\nA --> B\n\`\`\`\n\`\`\`\``)])[0]?.source).toBe("A --> B\n```\n");
  });

  test("extracts closed diagrams from task list items without checkbox offset drift", () => {
    const markdown = "- [ ] Overview\n  ```mermaid\n  flowchart TD\n  A --> B\n  ```\n- [x] Next\n  ```mermaid\n  flowchart LR\n  B --> C\n  ```";
    expect(readDiagrams([answer("tasks", markdown)])).toEqual([
      { id: "tasks:0", source: "flowchart TD\nA --> B\n", title: "", ordinal: 1 },
      { id: "tasks:1", source: "flowchart LR\nB --> C\n", title: "", ordinal: 2 },
    ]);
  });

  test("preserves nested diagram CRLF and authored body whitespace", () => {
    for (const markdown of [
      "> ```mermaid\r\n> flowchart TD\r\n>   A --> B  \r\n> ```\r\n",
      "- [ ] Overview\r\n  ```mermaid\r\n  flowchart TD\r\n    A --> B  \r\n  ```\r\n",
      "> - [ ] Overview\r\n>   ```mermaid\r\n>   flowchart TD\r\n>     A --> B  \r\n>   ```\r\n",
    ]) {
      expect(readDiagrams([answer("nested", markdown)]).map(d => d.source))
        .toEqual(["flowchart TD\r\n  A --> B  \r\n"]);
    }
  });

  test("joins consecutive visible text chunks without losing a real fence", () => {
    const entry = answer("chunks", "```mermaid\nflowchart TD\n");
    if (entry.type !== "message" || entry.message.role !== "assistant") throw new Error("fixture");
    entry.message.content.push({ type: "text", text: "A --> B\n```" });
    expect(readDiagrams([entry]).map(d => d.source)).toEqual(["flowchart TD\nA --> B\n"]);
  });

  test("does not join text across hidden blocks into a false fence", () => {
    const entry = answer("split", "```mermaid\nflowchart TD\n");
    if (entry.type !== "message" || entry.message.role !== "assistant") throw new Error("fixture");
    entry.message.content.push({ type: "thinking", thinking: "hidden" }, { type: "text", text: "A --> B\n```" });
    expect(readDiagrams([entry])).toEqual([]);
  });
});

describe("diagram command modes", () => {
  test("parses open and exact modes without accepting extra arguments", () => {
    expect(parseDiagramCommand("  ")).toEqual({ kind: "open" });
    for (const mode of ["auto", "manual", "smart"] as const) {
      expect(parseDiagramCommand(` ${mode} `)).toEqual({ kind: "mode", mode });
    }
    for (const input of ["AUTO", "automatic", "auto manual"]) {
      expect(parseDiagramCommand(input).kind).toBe("invalid");
    }
  });

  test("initial factory resets session modes and ignores subagents", () => {
    const handlers = new Map<string, Function>();
    register(handlers);
    const main = { agent: { kind: "main" }, ui: { setWidget() {} }, sessionManager: { getSessionId: () => "a", getLeafId: () => null, getBranch: () => [] } };
    const sub = { ...main, agent: { kind: "sub" } };
    handlers.get("session_start")!({}, main);
    const state = sessionMode(main as never)!;
    state.mode = "smart";
    expect(sessionMode(main as never)?.mode).toBe("smart");
    expect(sessionMode(sub as never)).toBeUndefined();
    state.muted = true;
    handlers.get("session_clear")!({}, main);
    expect(sessionMode(main as never)?.mode).toBe("smart");
    expect(sessionMode(main as never)?.muted).toBe(false);
    handlers.get("session_start")!({}, main);
    expect(sessionMode(main as never)?.mode).toBe("auto");
    handlers.get("session_shutdown")!({}, main);
    expect(sessionMode(main as never)).toBeUndefined();
  });

  test("starts SSH sessions in manual mode and keeps independent session choices", () => {
    const handlers = new Map<string, Function>();
    register(handlers, { SSH_CONNECTION: "fixture" });
    let id = "remote-a";
    const ctx = { agent: { kind: "main" }, ui: { setWidget() {} }, sessionManager: { getSessionId: () => id, getLeafId: () => null, getBranch: () => [] } };
    handlers.get("session_start")!({}, ctx);
    expect(sessionMode(ctx as never)?.mode).toBe("manual");
    sessionMode(ctx as never)!.mode = "smart";
    id = "remote-b";
    handlers.get("session_switch")!({}, ctx);
    expect(sessionMode(ctx as never)?.mode).toBe("manual");
    id = "remote-a";
    handlers.get("session_switch")!({}, ctx);
    expect(sessionMode(ctx as never)?.mode).toBe("smart");
    handlers.get("session_shutdown")!({}, ctx);
  });
});
