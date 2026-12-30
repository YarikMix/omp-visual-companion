import { createHash } from "node:crypto";
import type { Diagram } from "./history";

export type Channel = "diagrams" | "brainstorming";
export interface Variant { id: string; title: string; html: string }
export type ScreenContent = { html: string } | { variants: Variant[] };
export type Screen = { id: string; title: string; assets: Record<string, Uint8Array> } & ScreenContent;
export type View = { channel: "diagrams"; items: Diagram[]; selection?: "restore" | "latest" } | { channel: "brainstorming"; screen: Screen | null };
export interface Selection {
  screenId: string;
  selectedChoices: string[];
  choice?: string;
}
export interface BrowserAsset {
  body: Uint8Array;
  type: string;
}
export interface BrowserBundle {
  entry: string;
  assets: Record<string, BrowserAsset>;
}
export interface SessionOptions {
  browserAssets?: Partial<Record<Channel, BrowserBundle>>;
  now?: () => number;
  onStop?: () => void;
  onReady?: (channel: Channel) => void;
}
export interface Session {
  url(channel: Channel): string;
  publish(view: View): void;
  healthy(): Promise<boolean>;
  clear(channel: Channel): void;
  ready(channel: Channel): boolean;
  stop(): Promise<void>;
}
export type BrowserScreen = { id: string; title: string; assets: Record<string, string> } & ScreenContent;
export type BrowserView = { channel: "diagrams"; items: Diagram[]; selection?: "restore" | "latest" } | { channel: "brainstorming"; screen: BrowserScreen | null };
export interface ViewFrame {
  type: "view";
  epoch: string;
  sequence: number;
  view: BrowserView;
  selectedChoices: string[];
}
export type ClientEvent =
  | { type: "heartbeat" }
  | { type: "ready"; epoch: string; sequence: number }
  | ({ type: "selection"; epoch: string; sequence: number } & Selection);

export const MAX_EVENT_BYTES = 16 * 1024;
export const MAX_HTML_BYTES = 1024 * 1024;
export const MAX_ASSET_BYTES = 8 * 1024 * 1024;
export const ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

export class ScreenInputError extends Error {}

export function validateContent(input: unknown, screen = false): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ScreenInputError("Invalid screen object");
  const value = input as Record<string, unknown>;
  const compare = Object.hasOwn(value, "variants");
  const allowed = ["title", compare ? "variants" : "html", "assets"];
  if (screen) allowed.push("id");
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new ScreenInputError("Invalid screen fields");
  if (screen && (typeof value.id !== "string" || !ID.test(value.id))) throw new ScreenInputError("Invalid screen ID");
  const title = (text: unknown, field: string) => {
    if (typeof text !== "string" || !text.trim() || text.length > 256) throw new ScreenInputError(`Invalid ${field}: expected 1–256 characters`);
  };
  title(value.title, "title");
  let bytes = 0;
  const html = (text: unknown, field: string) => {
    if (typeof text !== "string") throw new ScreenInputError(`Invalid ${field}: expected HTML string`);
    if (compare && !text.trim()) throw new ScreenInputError(`Invalid ${field}: expected nonempty HTML`);
    bytes += Buffer.byteLength(text);
    if (bytes > MAX_HTML_BYTES) throw new ScreenInputError(`Invalid ${field}: total HTML exceeds 1 MiB`);
  };
  if (compare) {
    if (!Array.isArray(value.variants) || value.variants.length < 2 || value.variants.length > 8) throw new ScreenInputError("Invalid variants: expected 2–8 variants");
    const ids = new Set<string>();
    for (const [index, item] of value.variants.entries()) {
      const field = `variants[${index}]`;
      if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some(key => !["id", "title", "html"].includes(key))) throw new ScreenInputError(`Invalid ${field} fields`);
      if (typeof item.id !== "string" || !ID.test(item.id) || ids.has(item.id)) throw new ScreenInputError(`Invalid ${field}.id: expected a unique ID`);
      ids.add(item.id);
      title(item.title, `${field}.title`);
      html(item.html, `${field}.html`);
    }
  } else html(value.html, "html");
  if ((screen || value.assets !== undefined) && (!value.assets || typeof value.assets !== "object" || Array.isArray(value.assets))) throw new ScreenInputError("Invalid assets object");
}

// Ключ разделяет режимы и границы полей, порядок вариантов значим, порядок ресурсов — нет
export function screenKey(screen: Screen): string {
  validateContent(screen, true);
  const hash = createHash("sha256");
  const field = (value: string | Uint8Array) => { hash.update(Buffer.byteLength(value) + ":").update(value); };
  field(screen.title);
  if ("variants" in screen) {
    field("compare"); field(String(screen.variants.length));
    for (const variant of screen.variants) { field(variant.id); field(variant.title); field(variant.html); }
  } else { field("show"); field(screen.html); }
  let bytes = 0;
  for (const id of Object.keys(screen.assets).sort()) {
    const body = screen.assets[id];
    if (!ID.test(id)) throw new ScreenInputError("Invalid asset ID");
    if (!(body instanceof Uint8Array)) throw new ScreenInputError("Invalid assets: expected bytes");
    bytes += body.byteLength;
    if (bytes > MAX_ASSET_BYTES) throw new ScreenInputError("Screen assets exceed 8 MiB");
    field(id); field(body);
  }
  return hash.digest("hex");
}

export function validSelection(screen: Screen | BrowserScreen, event: Selection): boolean {
  if (!("variants" in screen)) return true;
  return event.choice === undefined && event.selectedChoices.length <= 1 && event.selectedChoices.every(id => screen.variants.some(variant => variant.id === id));
}

// Схема закрыта: неизвестные поля не могут превратиться в команды потребителя
export function readClientEvent(value: unknown): ClientEvent | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const event = value as Record<string, unknown>;
  if (event.type === "heartbeat" && Object.keys(event).length === 1) return { type: "heartbeat" };
  if (typeof event.epoch !== "string" || !Number.isSafeInteger(event.sequence) || Number(event.sequence) < 0) return;
  if (event.type === "ready" && Object.keys(event).length === 3) {
    return { type: "ready", epoch: event.epoch, sequence: Number(event.sequence) };
  }
  if (event.type !== "selection" || typeof event.screenId !== "string" || !ID.test(event.screenId)) return;
  if (!Array.isArray(event.selectedChoices) || !event.selectedChoices.every(choice => typeof choice === "string" && choice.length <= 1024)) return;
  if (new Set(event.selectedChoices).size !== event.selectedChoices.length) return;
  if (event.choice !== undefined && (typeof event.choice !== "string" || event.choice.length > 1024)) return;
  if (Object.keys(event).some(key => !["type", "epoch", "sequence", "screenId", "selectedChoices", "choice"].includes(key))) return;
  const result: ClientEvent = {
    type: "selection", epoch: event.epoch, sequence: Number(event.sequence),
    screenId: event.screenId, selectedChoices: event.selectedChoices,
  };
  if (typeof event.choice === "string") result.choice = event.choice;
  return result;
}
