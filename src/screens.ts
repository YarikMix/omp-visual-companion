import { MAX_EVENT_BYTES, readClientEvent, screenKey, validSelection, type Screen, type Selection } from "./wire";

export function createScreens(): { show(screen: Screen): void; accept(event: Selection): boolean; read(id: string): Selection | null; clear(): void } {
  const used = new Set<string>();
  let current: Screen | null = null;
  let key: string | undefined;
  let selection: Selection | null = null;
  return {
    show(screen) {
      const nextKey = screenKey(screen);
      if (current?.id === screen.id) {
        if (key !== nextKey) throw new Error("Screen ID already used");
        return;
      }
      if (used.has(screen.id)) throw new Error("Screen ID already used");
      used.add(screen.id);
      key = nextKey;
      const content = "variants" in screen ? { variants: screen.variants.map(variant => ({ ...variant })) } : { html: screen.html };
      current = { id: screen.id, title: screen.title, ...content, assets: {} };
      selection = null;
    },
    accept(event) {
      if (!event || typeof event !== "object" || Object.keys(event).some(key => !["screenId", "selectedChoices", "choice"].includes(key))) return false;
      if (!current || event.screenId !== current.id || !Array.isArray(event.selectedChoices) || event.selectedChoices.length > 128) return false;
      const checked = readClientEvent({ ...event, type: "selection", epoch: "local", sequence: 0 });
      if (checked?.type !== "selection" || !validSelection(current, checked) || new TextEncoder().encode(JSON.stringify(checked)).byteLength > MAX_EVENT_BYTES) return false;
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
