import { expect, test } from "bun:test";
import { mermaidRows } from "@oh-my-pi/pi-tui/text/markdown/mermaid";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { overflow, shouldOpen } from "../src/width";

const theme = { fgResolved: (_color: string, text: string) => text } as Theme;
// Публичный пример https://github.com/can1357/oh-my-pi/issues/24618
const issue24618 = `flowchart TD
    UI[Web application] --> API[Shared API contract]
    API --> PROTOTYPE
    API -.-> PROD

    subgraph PROTOTYPE[Prototype implementation]
        PC[Request handlers] --> PS[Business services]
        PS --> PR[Repositories]
        PS --> PA[Infrastructure adapters]
    end

    subgraph PROD[Production implementation]
        GC[Request handlers] --> GS[Business services]
        GS --> GR[Repositories]
        GS --> GA[Infrastructure adapters]
    end

    PROD -.-> A[Inside the existing application]
    PROD -.-> B[Separately deployed service]`;

test("detects the real unclipped TUI issue fixture at 80 columns", () => {
  expect(overflow(issue24618, 80, theme)).toBe(true);
});

test("uses terminal cell widths at the exact Unicode boundary", () => {
  const source = "flowchart TD\n A[猫猫]";
  const rows = mermaidRows(source, 8, theme);
  expect(rows).toBeDefined();
  expect(overflow(source, 8, theme)).toBe(false);
  expect(overflow(source, 7, theme)).toBe(true);
});

test("does not guess without valid available columns or renderable Mermaid", () => {
  for (const columns of [undefined, 0, -1, NaN, Infinity, 1.5]) {
    expect(overflow(issue24618, columns, theme)).toBeUndefined();
  }
  expect(overflow("", 80, theme)).toBeUndefined();
  expect(overflow("not Mermaid", 80, theme)).toBeUndefined();
});

test("opens only allowed modes and never while muted", () => {
  expect(shouldOpen("auto", undefined, false)).toBe(true);
  expect(shouldOpen("smart", undefined, false)).toBe(false);
  for (const measured of [undefined, false, true]) {
    expect(shouldOpen("manual", measured, false)).toBe(false);
    for (const mode of ["auto", "manual", "smart"] as const) {
      expect(shouldOpen(mode, measured, true)).toBe(false);
    }
  }
  expect(shouldOpen("smart", true, false)).toBe(true);
  expect(shouldOpen("smart", false, false)).toBe(false);
  expect(shouldOpen("auto", false, false)).toBe(true);
});
