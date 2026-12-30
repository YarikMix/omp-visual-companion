import { expect, test } from "bun:test";
import { createScreens } from "../src/screens";
import type { Screen, Selection } from "../src/wire";

const screen = (id: string): Screen => ({ id, title: "Options", html: "<p>Options</p>", assets: {} });

test("compare selection only accepts one known variant and snapshots mutable input", () => {
  const screens = createScreens();
  const set = { id: "set", title: "Set", variants: [{ id: "a", title: "A", html: "same" }, { id: "b", title: "B", html: "same" }], assets: { icon: new Uint8Array([1]) } };
  screens.show(set);
  set.variants[1]!.id = "changed";
  expect(screens.accept({ screenId: "set", selectedChoices: ["changed"] })).toBe(false);
  expect(screens.accept({ screenId: "set", selectedChoices: ["missing"] })).toBe(false);
  expect(screens.accept({ screenId: "set", selectedChoices: ["a", "b"] })).toBe(false);
  expect(screens.accept({ screenId: "set", selectedChoices: ["a"], choice: "a" })).toBe(false);
  expect(screens.accept({ screenId: "set", selectedChoices: ["b"] })).toBe(true);
  expect(screens.read("set")).toEqual({ screenId: "set", selectedChoices: ["b"] });
  expect(() => screens.show(set)).toThrow();
  expect(screens.accept({ screenId: "set", selectedChoices: [] })).toBe(true);
  expect(screens.read("set")).toEqual({ screenId: "set", selectedChoices: [] });
  screens.clear(); expect(screens.accept({ screenId: "set", selectedChoices: ["a"] })).toBe(false);
});

test("compare screen IDs cannot be reused with different assets or modes", () => {
  const screens = createScreens(); const one = screen("one"); screens.show(one);
  expect(() => screens.show({ id: "missing-assets", title: "Invalid", html: "invalid" } as never)).toThrow();
  expect(() => screens.show(one)).not.toThrow();
  expect(() => screens.show({ ...one, assets: { image: new Uint8Array([1]) } })).toThrow();
  expect(() => screens.show({ id: "one", title: "Options", assets: {}, variants: [{ id: "a", title: "A", html: "a" }, { id: "b", title: "B", html: "b" }] })).toThrow();
});
test("absence, empty choice, replacement and clear have distinct outcomes", () => {
  const screens = createScreens();
  screens.show(screen("one"));
  expect(screens.read("one")).toBeNull();
  expect(screens.accept({ screenId: "one", selectedChoices: ["a"], choice: "a" })).toBe(true);
  expect(screens.accept({ screenId: "one", selectedChoices: [], choice: "a" })).toBe(true);
  expect(screens.read("one")?.selectedChoices).toEqual([]);
  screens.show(screen("two"));
  expect(screens.read("two")).toBeNull();
  expect(screens.accept({ screenId: "one", selectedChoices: ["a"] })).toBe(false);
  expect(() => screens.read("one")).toThrow();
  expect(() => screens.show(screen("one"))).toThrow();
  screens.clear();
  expect(() => screens.read("two")).toThrow();
});
test("closed event schema and copies prevent corrupting another read", () => {
  const screens = createScreens();
  screens.show(screen("one"));
  for (const event of [
    { screenId: "one", selectedChoices: ["a", "a"] },
    { screenId: "one", selectedChoices: [], command: "run" },
    { screenId: "one", selectedChoices: ["x".repeat(1025)] },
    { screenId: "one", selectedChoices: Array.from({ length: 129 }, (_, i) => String(i)) },
  ]) expect(screens.accept(event as Selection)).toBe(false);
  const event = { screenId: "one", selectedChoices: ["a"] };
  expect(screens.accept(event)).toBe(true);
  event.selectedChoices.push("b");
  screens.read("one")!.selectedChoices.push("c");
  screens.show(screen("one"));
  expect(screens.read("one")?.selectedChoices).toEqual(["a"]);
  expect(() => screens.show({ ...screen("one"), html: "changed" })).toThrow();
});
