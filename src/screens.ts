import { ID, MAX_EVENT_BYTES, readClientEvent, type Screen, type Selection } from "./wire";

export function createScreens(): { show(screen: Screen): void; accept(event: Selection): boolean; read(id: string): Selection | null; clear(): void } {
  const used = new Set<string>();
  let current: Screen | null = null;
  let selection: Selection | null = null;
  return {
    show(screen) {
      if (!ID.test(screen.id)) throw new Error("Invalid screen ID");
      if (current?.id === screen.id) {
        if (current.html !== screen.html || current.title !== screen.title) throw new Error("Screen ID already used");
        return;
      }
      if (used.has(screen.id)) throw new Error("Screen ID already used");
      used.add(screen.id);
      current = { ...screen, assets: {} };
      selection = null;
    },
    accept(event) {
      if (!event || typeof event !== "object" || Object.keys(event).some(key => !["screenId", "selectedChoices", "choice"].includes(key))) return false;
      if (!current || event.screenId !== current.id || !Array.isArray(event.selectedChoices) || event.selectedChoices.length > 128) return false;
      const checked = readClientEvent({ ...event, type: "selection", epoch: "local", sequence: 0 });
      if (checked?.type !== "selection" || new TextEncoder().encode(JSON.stringify(checked)).byteLength > MAX_EVENT_BYTES) return false;
      selection = { screenId: event.screenId, selectedChoices: [...event.selectedChoices] };
      if (event.choice !== undefined) selection.choice = event.choice;
      return true;
    },
    read(id) {
      if (!current || current.id !== id) throw new Error("Screen is not active");
      return selection ? { ...selection, selectedChoices: [...selection.selectedChoices] } : null;
    },
    clear() { current = null; selection = null; },
  };
}
