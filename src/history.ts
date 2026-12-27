import { Lexer, type Token } from "marked";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

export interface Diagram {
  id: string;
  source: string;
  title: string;
  ordinal: number;
}

function closedSource(raw: string): string | undefined {
  const opening = /^ {0,3}(`{3,}|~{3,})[^\r\n]*\r?\n/.exec(raw);
  if (!opening) return undefined;
  const fence = opening[1]!;
  const closing = new RegExp(
    "(?:^|\\n) {0,3}" + fence[0] + "{" + fence.length + ",}[ \t]*(?:\\r?\\n)?$",
  ).exec(raw);
  if (!closing || closing.index < opening[0].length - 1) return undefined;
  let end = closing.index;
  if (raw[end] === "\n") end++;
  return raw.slice(opening[0].length, end);
}

// Lexer нормализует переводы строк — смещения возвращаем к исходному тексту
function advanceOriginal(source: string, start: number, normalizedLength: number): number {
  let end = start;
  for (let count = 0; count < normalizedLength; count++) {
    if (source[end] === "\r" && source[end + 1] === "\n") end++;
    end++;
  }
  return end;
}

// Дочерние raw-токены согласованы между собой, в отличие от преобразованного text
// Снимаем префиксы контейнера по строкам, сохраняя исходные диапазоны и переводы строк
function nestedSource(tokens: readonly Token[], original: string): string {
  let normalized = "";
  for (const token of tokens) normalized += token.raw;
  const lines = normalized.split("\n");
  let lineIndex = 0;
  let offset = 0;
  let source = "";
  while (lineIndex < lines.length && offset <= original.length) {
    const newline = original.indexOf("\n", offset);
    const end = newline === -1 ? original.length : newline;
    let contentEnd = end;
    if (original[contentEnd - 1] === "\r") contentEnd--;
    const line = lines[lineIndex]!;
    if (line.length <= contentEnd - offset && original.endsWith(line, contentEnd)) {
      source += original.slice(contentEnd - line.length, contentEnd);
      lineIndex++;
      if (lineIndex < lines.length) source += original.slice(contentEnd, end + 1);
    }
    offset = end + 1;
  }
  return source;
}

export function readDiagrams(entries: readonly SessionEntry[]): Diagram[] {
  const diagrams: Diagram[] = [];
  const seen = new Set<string>();
  let start = entries.length;
  while (start > 0 && entries[start - 1]!.type !== "reset_boundary") start--;
  for (let i = start; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.type !== "message" || seen.has(entry.id)) continue;
    const message = entry.message;
    if (message.role !== "assistant" || message.stopReason !== "stop") continue;
    seen.add(entry.id);
    let title: string | undefined;
    let blockIndex = 0;
    function scan(tokens: readonly Token[], original: string): void {
      let offset = 0;
      for (const token of tokens) {
        const end = advanceOriginal(original, offset, token.raw.length);
        const raw = original.slice(offset, end);
        offset = end;
        if (token.type === "heading") title = token.text;
        if (token.type === "code" && token.lang?.trim() === "mermaid") {
          const source = closedSource(raw);
          if (source !== undefined) {
            const ordinal = diagrams.length + 1;
            diagrams.push({ id: entry.id + ":" + blockIndex++, source, title: title || "Diagram " + ordinal, ordinal });
          }
        } else if (token.type === "blockquote" && token.tokens) {
          scan(token.tokens, nestedSource(token.tokens, raw));
        } else if (token.type === "list") {
          let itemOffset = 0;
          for (const item of token.items) {
            const itemEnd = advanceOriginal(raw, itemOffset, item.raw.length);
            scan(item.tokens, nestedSource(item.tokens, raw.slice(itemOffset, itemEnd)));
            itemOffset = itemEnd;
          }
        }
      }
    }
    for (let index = 0; index < message.content.length; index++) {
      const block = message.content[index]!;
      if (block.type !== "text") continue;
      let text = block.text;
      let next = message.content[index + 1];
      while (next?.type === "text") {
        text += next.text;
        index++;
        next = message.content[index + 1];
      }
      scan(Lexer.lex(text), text);
    }
  }
  return diagrams;
}
