import { expect, test } from "bun:test";
import { updateHistory, createLatestRenderer } from "../web/diagrams.js";
import type { Diagram } from "../src/history";

const diagram = (id: string): Diagram => ({ id, source: "flowchart TD\n A-->B", title: id, ordinal: 0 });
const a = diagram("m1:0"), b = diagram("m2:0"), c = diagram("m3:0"), d = diagram("m3:1");
const initial = { items: [], selectedId: null, unread: 0, zoom: 1, left: 0, top: 0 };

test("older selection retains its viewport and counts only new IDs", () => {
  const previous = { ...initial, items: [a, b, c], selectedId: b.id, zoom: 1.35, left: 28, top: 50 };
  const afterNew = updateHistory(previous, [a, b, c, d]);
  expect(afterNew).toMatchObject({ selectedId: "m2:0", unread: 1, zoom: 1.35, left: 28, top: 50 });
  expect(updateHistory(afterNew, [a, b, c, d])).toMatchObject({ unread: 1, selectedId: b.id });
  expect(previous.items).toEqual([a, b, c]);
});

test("latest follows additions and branch replacement clears the old viewport", () => {
  const latest = { ...initial, items: [a, b], selectedId: b.id, unread: 3, zoom: 2, left: 10, top: 20 };
  expect(updateHistory(latest, [a, b, c, d])).toMatchObject({ selectedId: d.id, unread: 0, zoom: 1, left: 0, top: 0 });
  expect(updateHistory(latest, [a, b])).toMatchObject({ selectedId: b.id, unread: 0, zoom: 2, left: 10, top: 20 });
  expect(updateHistory(latest, [])).toEqual(initial);
  expect(updateHistory(latest, [c])).toMatchObject({ selectedId: c.id, unread: 0, zoom: 1, left: 0, top: 0 });
});

test("late render completion and failure cannot replace a newer diagram or clear", async () => {
  const pending = new Map<string, PromiseWithResolvers<string>>();
  const rendered: unknown[] = [];
  const render = createLatestRenderer((source: string) => {
    const task = Promise.withResolvers<string>(); pending.set(source, task); return task.promise;
  }, (value: unknown, error: unknown) => rendered.push([value, error]));
  const old = render("old"), current = render("current");
  pending.get("current")!.resolve("new SVG"); await current;
  pending.get("old")!.resolve("old SVG"); await old;
  expect(rendered).toEqual([["new SVG", null]]);
  const failed = render("failed"); await render(null);
  pending.get("failed")!.reject(new Error("old failure")); await failed;
  expect(rendered).toEqual([["new SVG", null], [null, null]]);
});
