import type { Diagram } from "./history";

export type Channel = "diagrams" | "brainstorming";
export interface Screen {
  id: string;
  title: string;
  html: string;
  assets: Record<string, Uint8Array>;
}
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
export type BrowserScreen = Omit<Screen, "assets"> & { assets: Record<string, string> };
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
