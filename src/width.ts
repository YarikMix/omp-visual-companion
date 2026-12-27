import { mermaidRows } from "@oh-my-pi/pi-tui/text/markdown/mermaid";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { Mode } from "./extension";

export function overflow(source: string, columns: number | undefined, theme: Theme): boolean | undefined {
  if (columns === undefined || !Number.isSafeInteger(columns) || columns <= 0) return undefined;
  const rows = mermaidRows(source, columns, theme);
  if (!rows?.length) return undefined;
  return rows.some(row => visibleWidth(row) > columns);
}

export function shouldOpen(mode: Mode, overflow: boolean | undefined, muted: boolean): boolean {
  if (muted || mode === "manual") return false;
  return mode === "auto" || overflow === true;
}

export const measurementHint = "Diagram width is unavailable — use /diagram to open the full view";
