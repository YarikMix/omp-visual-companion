import { expect, test } from "bun:test";
import { expect as browserExpect, type Page } from "@playwright/test";
import { withPreview, previewSession, previewExternalRequests, diagramBundle } from "./browser";

import type { BrowserView, ViewFrame, Selection } from "../src/wire";
import type { Subscription } from "../web/channel.js";
import type * as ChannelModule from "../web/channel.js";

interface Consumer {
  views: string[];
  selections: unknown[];
  release: null | (() => void);
  stop: Subscription | null;
}
declare global {
  interface Window {
    consumer: Consumer;
    restored?: string[];
    releaseDiagram?: () => void;
    releaseTheme?: () => void;
    mermaid: { render: (id: string, source: string, stage: Element) => Promise<{ svg: string }> };
  }
}
const source = await Bun.file(new URL("./fixtures/24618.mmd", import.meta.url)).text();
const item = (id: string, text = source) => ({ id, source: text, title: id, ordinal: 0 });

test("full issue labels fit both narrow panels; keyboard zoom, fit and history retain position", () => withPreview(async page => {
  const session = previewSession(page);
  session.publish({ channel: "diagrams", items: [item("m1:0"), item("m2:0")] });
  await browserExpect(page.locator("#viewport svg")).toBeVisible();
  for (const width of [245, 490]) {
    await page.setViewportSize({ width, height: 800 });
    await page.getByRole("button", { name: "Fit diagram", exact: true }).click();
    const missingLabels = await page.locator("#viewport").evaluate(viewport => {
      const bounds = viewport.getBoundingClientRect();
      return ["Inside the existing application", "Separately deployed service", "Repositories"].filter(label => {
        const nodes = [...viewport.querySelectorAll("text")].filter(node => node.textContent?.replace(/\s/g, "") === label.replace(/\s/g, ""));
        const count = label === "Repositories" ? 2 : 1;
        return nodes.length !== count || nodes.some(node => {
          const rect = node.getBoundingClientRect();
          return rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1;
        });
      });
    });
    expect(missingLabels).toEqual([]);
  }
  const history = page.getByRole("combobox", { name: "Diagram history" });
  await history.selectOption("m1:0");
  await browserExpect(page.locator("#viewport svg")).toBeVisible();
  const fitted = await page.locator("#drawing").getAttribute("style");
  await page.locator("#viewport").focus();
  await page.keyboard.press("+"); await page.keyboard.press("ArrowRight");
  expect(await page.locator("#drawing").getAttribute("style")).not.toBe(fitted);
  const transform = await page.locator("#drawing").getAttribute("style");
  session.publish({ channel: "diagrams", items: [item("m1:0"), item("m2:0"), item("m3:0")] });
  await browserExpect(page.getByRole("button", { name: "1 new diagram" })).toBeVisible();
  expect(await history.inputValue()).toBe("m1:0");
  expect(await page.locator("#drawing").getAttribute("style")).toBe(transform);
  await page.setViewportSize({ width: 245, height: 700 });
  expect(await page.locator("#drawing").getAttribute("style")).toBe(transform);
  await page.locator("#viewport").focus(); await page.keyboard.press("f");
  expect(await page.locator("#drawing").getAttribute("style")).not.toBe(transform);
  await page.getByRole("button", { name: "1 new diagram" }).click();
  await browserExpect(history).toHaveValue("m3:0");
  await browserExpect(page.locator("#latest")).toBeHidden();
  session.clear("diagrams");
  await browserExpect(history).toHaveValue("");
  await browserExpect(page.locator("#viewport svg")).toHaveCount(0);
}), 20000);

test("branch restoration clears selection even for shared IDs until explicit selection or a new response", () => withPreview(async page => {
  const session = previewSession(page);
  session.publish({ channel: "diagrams", items: [item("shared")] });
  await browserExpect(page.locator("#viewport svg")).toBeVisible();
  session.publish({ channel: "diagrams", items: [item("shared"), item("restored")], selection: "restore" });
  await browserExpect(page.locator("#history option")).toHaveCount(2);
  await browserExpect(page.locator("#history")).toHaveValue("");
  await browserExpect(page.locator("#viewport svg")).toHaveCount(0);
  await page.locator("#history").selectOption("restored");
  await browserExpect(page.locator("#viewport svg")).toBeVisible();
  session.publish({ channel: "diagrams", items: [item("shared"), item("restored")], selection: "restore" });
  await browserExpect(page.locator("#history")).toHaveValue("");
  session.publish({ channel: "diagrams", items: [item("shared"), item("restored"), item("fresh")] });
  await browserExpect(page.locator("#history")).toHaveValue("fresh");
}), 20000);

test("session termination clears diagram history and cancels transport retry", () => withPreview(async page => {
  const session = previewSession(page);
  session.publish({ channel: "diagrams", items: [item("ending")] });
  await browserExpect(page.locator("#viewport svg")).toBeVisible();
  await page.clock.install();
  let reconnects = 0; page.on("websocket", () => reconnects++);
  await session.stop();
  await browserExpect(page.locator("#history option")).toHaveCount(0);
  await browserExpect(page.locator("#viewport svg")).toHaveCount(0);
  await page.clock.fastForward(2000);
  expect(reconnects).toBe(0);
}), 20000);

async function drawingPosition(page: Page) {
  return page.locator("#drawing").evaluate(node => {
    const matrix = new DOMMatrix(getComputedStyle(node).transform);
    return { left: matrix.e, top: matrix.f, zoom: matrix.a };
  });
}

async function expectZoom(page: Page) {
  const position = await drawingPosition(page);
  await browserExpect(page.locator("#zoom-level")).toHaveText(`${Math.round(position.zoom * 100)}%`);
}

for (const locale of ["ru-RU", "en-US"]) {
  test(`${locale} controls, dark SVG and live theme preserve historical viewport`, () => withPreview(async page => {
    const ru = locale === "ru-RU";
    const session = previewSession(page);
    const items = [
      { ...item("m1:0", "flowchart TD\n A[Historical] --> B[Visible]"), title: "", ordinal: 1 },
      { ...item("m2:0"), title: "User title ".repeat(30) },
    ];
    session.publish({ channel: "diagrams", items });
    const history = page.getByRole("combobox", { name: ru ? "История схем" : "Diagram history", exact: true });
    await browserExpect(page.locator("#viewport svg")).toBeVisible();
    await browserExpect(page.locator("header")).toHaveCSS("background-color", "rgb(34, 40, 50)");
    await browserExpect(history.locator("option").first()).toHaveText(ru ? "1 / 2 — Схема 1" : "1 / 2 — Diagram 1");
    await browserExpect(history.locator("option").last()).toContainText("User title");
    session.publish({ channel: "diagrams", items: [...items, { ...item("authored"), title: "Diagram 3", ordinal: 3 }] });
    await browserExpect(history.locator("option").last()).toHaveText("3 / 3 — Diagram 3");
    session.publish({ channel: "diagrams", items });
    await browserExpect(history.locator("option")).toHaveCount(2);
    for (const name of ru ? ["Предыдущая схема", "Следующая схема", "Увеличить", "Уменьшить", "Вписать схему"] : ["Previous diagram", "Next diagram", "Zoom in", "Zoom out", "Fit diagram"]) {
      await browserExpect(page.getByRole("button", { name, exact: true })).toBeVisible();
    }
    for (const width of [245, 490]) {
      await page.setViewportSize({ width, height: 800 });
      await page.getByRole("button", { name: ru ? "Вписать схему" : "Fit diagram", exact: true }).click();
      await expectZoom(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const controlsFit = await page.locator("header button, header select, #zoom-level").evaluateAll(nodes => nodes.every(node => {
        const box = node.getBoundingClientRect();
        return !box.width || (box.left >= 0 && box.right <= innerWidth && box.top >= 0);
      }));
      expect(controlsFit).toBe(true);
    }
    await history.selectOption("m1:0");
    await browserExpect(page.locator("#viewport svg")).toContainText("Historical");
    await page.locator("#zoom-in").click();
    await page.locator("#viewport").focus(); await page.keyboard.press("ArrowRight");
    await expectZoom(page);
    const position = await drawingPosition(page);
    const nodeFill = () => page.locator("#viewport svg .node rect").first().evaluate(node => getComputedStyle(node).fill);
    const darkFill = await nodeFill();
    session.publish({ channel: "diagrams", items: [...items, item("m3:0")] });
    await browserExpect(page.locator("#latest")).toHaveText(ru ? "Новых схем: 1" : "1 new diagram");
    await page.emulateMedia({ colorScheme: "light" });
    await browserExpect(page.locator("header")).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await browserExpect.poll(nodeFill).not.toBe(darkFill);
    expect(await history.inputValue()).toBe("m1:0");
    expect(await drawingPosition(page)).toEqual(position);
    await browserExpect(page.locator("#latest")).toHaveText(ru ? "Новых схем: 1" : "1 new diagram");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator("#latest").click();
    session.publish({ channel: "diagrams", items: [item("fresh", "flowchart LR\n A[Current theme] --> B[Latest response]")] });
    await browserExpect(page.locator("#viewport svg")).toContainText("Latest response");
    await browserExpect.poll(nodeFill).toBe(darkFill);
    await expectZoom(page);
    expect(previewExternalRequests(page)).toEqual([]);
  }, { locale, colorScheme: "dark" }), 20000);
}

test("a delayed theme render cannot replace the current response or its palette", () => withPreview(async page => {
  const session = previewSession(page);
  session.publish({ channel: "diagrams", items: [item("initial", "flowchart TD\n A[Initial]")] });
  await browserExpect(page.locator("#viewport svg")).toContainText("Initial");
  const initialFill = await page.locator("#viewport svg .node rect").first().evaluate(node => getComputedStyle(node).fill);
  await page.evaluate(() => {
    const render = window.mermaid.render.bind(window.mermaid);
    let delay = true;
    window.mermaid.render = async (...args) => {
      const result = await render(...args);
      if (delay) {
        delay = false;
        const pending = Promise.withResolvers<void>();
        window.releaseDiagram = pending.resolve;
        await pending.promise;
      }
      return result;
    };
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => window.releaseDiagram);
  session.publish({ channel: "diagrams", items: [item("current", "flowchart TD\n A[Current response]")] });
  await browserExpect(page.locator("#history")).toHaveValue("current");
  await page.emulateMedia({ colorScheme: "light" });
  await browserExpect(page.locator("header")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await page.evaluate(() => window.releaseDiagram!());
  await browserExpect(page.locator("#viewport svg")).toContainText("Current response");
  await browserExpect.poll(() => page.locator("#viewport svg .node rect").first().evaluate(node => getComputedStyle(node).fill)).toBe(initialFill);
  await expectZoom(page);
  expect(previewExternalRequests(page)).toEqual([]);
}), 20000);

test("ready waits for the replacing theme render of the current frame", () => withPreview(async page => {
  const session = previewSession(page);
  session.publish({ channel: "diagrams", items: [item("initial", "flowchart TD\n A[Initial]")] });
  await browserExpect(page.locator("#viewport svg")).toContainText("Initial");
  await browserExpect.poll(() => session.ready("diagrams")).toBe(true);
  await page.evaluate(() => {
    const render = window.mermaid.render.bind(window.mermaid);
    let calls = 0;
    window.mermaid.render = async (...args) => {
      const result = await render(...args);
      const pending = Promise.withResolvers<void>();
      if (++calls === 1) window.releaseDiagram = pending.resolve;
      else window.releaseTheme = pending.resolve;
      await pending.promise;
      return result;
    };
  });
  session.publish({ channel: "diagrams", items: [item("current", "flowchart TD\n A[Current response]")] });
  await page.waitForFunction(() => window.releaseDiagram);
  await page.emulateMedia({ colorScheme: "dark" });
  await browserExpect(page.locator("header")).toHaveCSS("background-color", "rgb(34, 40, 50)");
  await page.evaluate(() => window.releaseDiagram!());
  await page.waitForFunction(() => window.releaseTheme);
  await settleViewport(page);
  expect(session.ready("diagrams")).toBe(false);
  await browserExpect(page.locator("#viewport svg")).toContainText("Initial");
  await page.evaluate(() => window.releaseTheme!());
  await browserExpect(page.locator("#viewport svg")).toContainText("Current response");
  await browserExpect.poll(() => session.ready("diagrams")).toBe(true);
  expect(previewExternalRequests(page)).toEqual([]);
}), 20000);

test("dragging labels and canvas never selects; termination and errors keep native input available", () => withPreview(async page => {
  const session = previewSession(page);
  session.publish({ channel: "diagrams", items: [item("drag", "flowchart TD\n A[Drag this label] --> B[Other label]")] });
  const viewport = page.locator("#viewport");
  await browserExpect(viewport.locator("svg")).toBeVisible();
  await page.locator("#zoom-out").click();
  for (const target of [viewport.locator("text").filter({ hasText: "Drag this label" }), viewport]) {
    const box = (await target.boundingBox())!;
    const x = box.x + Math.min(12, box.width / 2), y = box.y + Math.min(12, box.height / 2);
    const before = await drawingPosition(page);
    await page.mouse.move(x, y); await page.mouse.down();
    if (target === viewport) {
      await viewport.evaluate(node => node.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 2, isPrimary: false, button: 0, bubbles: true })));
    }
    await page.mouse.move(x + 45, y + 25, { steps: 5 });
    expect((await drawingPosition(page)).left).not.toBe(before.left);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("");
    await page.mouse.move(4, 4); await page.mouse.up();
    const ended = await drawingPosition(page);
    await page.mouse.move(100, 300);
    expect(await drawingPosition(page)).toEqual(ended);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("");
  }
  for (const event of ["pointercancel", "lostpointercapture"]) {
    await page.mouse.move(10, 300); await page.mouse.down();
    await viewport.evaluate((node, type) => node.dispatchEvent(new PointerEvent(type, { pointerId: 1 })), event);
    const ended = await drawingPosition(page);
    await page.mouse.move(70, 330); await page.mouse.up();
    expect(await drawingPosition(page)).toEqual(ended);
  }
  expect(await viewport.evaluate(node => {
    const event = new WheelEvent("wheel", { ctrlKey: true, cancelable: true, bubbles: true });
    node.dispatchEvent(event); return event.defaultPrevented;
  })).toBe(false);
  expect(await viewport.evaluate(node => getComputedStyle(node).touchAction)).toBe("auto");
  await viewport.focus(); const beforeKey = await drawingPosition(page); await page.keyboard.press("ArrowRight");
  expect((await drawingPosition(page)).left - beforeKey.left).toBeCloseTo(28, 2);
  session.publish({ channel: "diagrams", items: [item("error", "not a diagram")] });
  await browserExpect(page.getByRole("alert")).toContainText("not a diagram");
  const error = page.getByRole("alert");
  const box = (await error.boundingBox())!;
  const errorPosition = await drawingPosition(page);
  await page.mouse.move(box.x + 2, box.y + 8); await page.mouse.down();
  await page.mouse.move(box.x + 170, box.y + 55, { steps: 8 }); await page.mouse.up();
  expect(await page.evaluate(() => getSelection()?.toString())).not.toBe("");
  expect(await error.evaluate(node => getComputedStyle(node).userSelect)).toBe("text");
  expect(await drawingPosition(page)).toEqual(errorPosition);
}), 20000);

async function settleViewport(page: Page) {
  await page.evaluate(async () => {
    for (let index = 0; index < 2; index++) {
      const frame = Promise.withResolvers<void>();
      requestAnimationFrame(() => frame.resolve());
      await frame.promise;
    }
  });
}

test("automatically fitted history stays fixed on new diagrams and resize without manual zoom", () => withPreview(async page => {
  const session = previewSession(page);
  const history = page.getByRole("combobox", { name: "Diagram history" });
  const drawing = page.locator("#drawing");
  const items = [item("old"), item("live", "flowchart TD\n A[Live]")];
  session.publish({ channel: "diagrams", items });
  await browserExpect(page.locator("#viewport svg")).toContainText("Live");
  await history.selectOption("old");
  await browserExpect(page.locator("#viewport svg")).toContainText("Repositories");
  await settleViewport(page);
  const initial = await drawing.getAttribute("style");

  session.publish({ channel: "diagrams", items: [...items, item("new", "flowchart TD\n A[Newest]")] });
  await browserExpect(page.getByRole("button", { name: "1 new diagram" })).toBeVisible();
  await settleViewport(page);
  const afterUpdate = await drawing.getAttribute("style");
  await page.setViewportSize({ width: 245, height: 700 });
  await settleViewport(page);
  const afterResize = await drawing.getAttribute("style");
  expect({ afterUpdate, afterResize }).toEqual({ afterUpdate: initial, afterResize: initial });

  await page.getByRole("button", { name: "Fit diagram", exact: true }).click();
  const explicitlyFitted = await drawing.getAttribute("style");
  expect(explicitlyFitted).not.toBe(initial);
  await page.setViewportSize({ width: 490, height: 800 });
  await settleViewport(page);
  expect(await drawing.getAttribute("style")).toBe(explicitlyFitted);

  await page.getByRole("button", { name: "1 new diagram" }).click();
  await browserExpect(history).toHaveValue("new");
  await browserExpect(page.locator("#viewport svg")).toContainText("Newest");
  await browserExpect.poll(() => session.ready("diagrams")).toBe(true);
  await settleViewport(page);
  const liveFit = await drawing.getAttribute("style");
  await page.setViewportSize({ width: 245, height: 700 });
  await settleViewport(page);
  expect(await drawing.getAttribute("style")).not.toBe(liveFit);
}), 20000);

test("errors stay local, unsafe directives, external links and executable labels cannot act", () => withPreview(async page => {
  const session = previewSession(page);
  const dialogs: string[] = [];
  page.on("dialog", async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  const attack = 'flowchart TD\n A["<img src=https://example.invalid/a onerror=alert(1)>"] --> B[Safe]\n click B "https://example.invalid/"';
  session.publish({ channel: "diagrams", items: [item("valid"), item("broken", "not a diagram")] });
  await browserExpect(page.getByRole("alert")).toContainText("not a diagram");
  await page.getByRole("combobox").selectOption("valid");
  await browserExpect(page.locator("#viewport svg")).toBeVisible();
  session.publish({ channel: "diagrams", items: [item("attack", attack)] });
  await browserExpect(page.locator("#viewport svg")).toContainText("Safe");
  expect(await page.locator("#viewport a, #viewport script, #viewport image, #viewport foreignObject, #viewport [onerror]").count()).toBe(0);
  const url = page.url();
  await page.locator("#viewport").getByText("Safe", { exact: true }).click();
  expect(page.url()).toBe(url);
  session.publish({ channel: "diagrams", items: [item("config", '%%{init: {"securityLevel":"loose"}}%%\nflowchart TD\n A-->B')] });
  await browserExpect(page.getByRole("alert")).toContainText("configuration");
  expect(previewExternalRequests(page)).toEqual([]);
  expect(dialogs).toEqual([]);
}), 20000);

test("shared channel consumer acknowledges only applied frames and scopes brainstorming events", async () => {
  const bundle = await diagramBundle(); bundle.entry = "channel.js";
  const selections: unknown[] = [];
  await withPreview(async page => {
    const session = previewSession(page);
    await page.evaluate(async () => {
      // Модуль загружается внутри изолированной браузерной страницы, не процесса Bun
      const { subscribe } = await import(new URL("app/channel.js", location.href).href) as typeof ChannelModule;
      const state: Consumer = { views: [], selections: [], release: null, stop: null };
      window.consumer = state;
      state.stop = subscribe("brainstorming", async (view: BrowserView) => {
        if (view.channel !== "brainstorming") return;
        state.views.push(view.screen?.id ?? "empty");
        if (view.screen?.id === "slow") {
          const pending = Promise.withResolvers<void>(); state.release = pending.resolve; await pending.promise;
        }
      }, (selection: Selection) => state.selections.push(selection));
    });
    session.publish({ channel: "brainstorming", screen: { id: "slow", title: "Slow", html: "<p>Slow</p>", assets: {} } });
    await page.waitForFunction(() => window.consumer.release);
    expect(session.ready("brainstorming")).toBe(false);
    session.publish({ channel: "brainstorming", screen: { id: "current", title: "Current", html: "<p>Current</p>", assets: {} } });
    await page.waitForFunction(() => window.consumer.views.includes("current"));
    await page.evaluate(() => window.consumer.release!());
    await browserExpect.poll(() => session.ready("brainstorming")).toBe(true);
    expect(await page.evaluate(() => window.consumer.stop!.sendSelection({ screenId: "slow", selectedChoices: ["a"] }))).toBe(false);
    await browserExpect.poll(() => page.evaluate(() => window.consumer.stop!.sendSelection({ screenId: "current", selectedChoices: ["a"], choice: "a" }))).toBe(true);
    await browserExpect.poll(() => selections.length).toBe(1);
    expect(selections[0]).toEqual({ screenId: "current", selectedChoices: ["a"], choice: "a" });
    await browserExpect.poll(() => page.evaluate(() => window.consumer.selections)).toEqual([{ screenId: "current", selectedChoices: ["a"], choice: "a" }]);
    await page.evaluate(() => window.consumer.stop!());
    expect(await page.evaluate(() => window.consumer.stop!.sendSelection({ screenId: "current", selectedChoices: [] }))).toBe(false);
    await page.reload();
    await page.evaluate(async () => {
      // Модуль загружается внутри изолированной браузерной страницы, не процесса Bun
      const { subscribe } = await import(new URL("app/channel.js", location.href).href) as typeof ChannelModule;
      subscribe("brainstorming", (_view: BrowserView, frame: ViewFrame) => { window.restored = frame.selectedChoices; });
    });
    await page.waitForFunction(() => window.restored?.includes("a"));
    expect(previewExternalRequests(page)).toEqual([]);
  }, { channel: "brainstorming", bundle, onSelection: selection => selections.push(selection) });
}, 20000);
