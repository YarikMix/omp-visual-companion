import { expect, test } from "bun:test";
import { chromium, expect as browserExpect, type Page } from "@playwright/test";
import { withPreview, previewExternalRequests, previewSession } from "./browser";
import type { BrowserBundle, Selection } from "../src/wire";

type Snapshot = { markup: string; selectedChoices: string[]; values: Record<string, string> };
type Viewport = { ratio: number; scrollable: boolean; width: number; userScroll: boolean; userTime: number };
type Handle = { snapshot(): Snapshot; dispose(): void; readonly failed: boolean; readonly filteredCssCount: number; setScroll(ratio: number, userTime?: number): void; measure(): void };
declare global {
  interface Window {
    show(html: string, id?: string, assets?: Record<string, string>): Promise<void>;
    archive(snapshot: Snapshot): Promise<void>;
    prepareStyles(html: string, archived?: boolean): Promise<{ markup: string; filteredCssCount: number }>;
    handle: Handle;
    prepareComparison(html: string[], id?: string, assets?: Record<string, string>): Promise<void>;
    compare(html: string[], archived?: boolean): Promise<void>;
    cancel(): void;
    cancelPreparation(): void;
    cancelComparison(): void;
    handles: Handle[];
    viewports: Viewport[][];
    failures: string[];
    flushViewport(): void;
    flushScroll(): void;
    flushScrollCommand(): void;
    selections: Selection[];
    hostSentinel?: boolean;
  }
}

const interactive = await Bun.file(new URL("./fixtures/interactive.html", import.meta.url)).text();
const encoder = new TextEncoder();
const pixelPng = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS1sAAAAASUVORK5CYII=", "base64"));
function paddedPng(bytes: number): Uint8Array {
  const png = new Uint8Array(bytes);
  png.set(pixelPng);
  return png;
}
async function sandboxBundle(): Promise<BrowserBundle> {
  const assets: BrowserBundle["assets"] = {};
  for (const id of ["sandbox.js", "markup.js", "runtime.worker.js"]) {
    assets[id] = { body: new Uint8Array(await Bun.file(new URL("../web/" + id, import.meta.url)).arrayBuffer()), type: "text/javascript" };
  }
  const core = new URL("./dist/", import.meta.resolve("quickjs-emscripten-core/package.json"));
  const wasm = new URL("./dist/", import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/package.json"));
  for (const id of ["module-ES6BEMUI.mjs", "chunk-V2S4ZYJR.mjs"]) {
    const source = await Bun.file(new URL(id, core)).text();
    // Единственное bare-имя закреплённого дистрибутива заменяем явным локальным ID
    assets[id] = { body: encoder.encode(source.replaceAll('from"@jitl/quickjs-ffi-types"', 'from"./quickjs-ffi-types.mjs"')), type: "text/javascript" };
  }
  assets["quickjs-ffi-types.mjs"] = { body: new Uint8Array(await Bun.file(new URL(import.meta.resolve("@jitl/quickjs-ffi-types"))).arrayBuffer()), type: "text/javascript" };
  for (const id of ["ffi.mjs", "emscripten-module.browser.mjs", "emscripten-module.wasm"]) {
    assets[id] = { body: new Uint8Array(await Bun.file(new URL(id, wasm)).arrayBuffer()), type: id.endsWith(".wasm") ? "application/wasm" : "text/javascript" };
  }
  assets["purify.es.mjs"] = { body: new Uint8Array(await Bun.file(new URL(import.meta.resolve("dompurify"))).arrayBuffer()), type: "text/javascript" };
  assets["harness.js"] = { type: "text/javascript", body: encoder.encode(`
    import { mountScreen, mountSnapshot, disposeScreen } from './sandbox.js';
    import * as markup from './markup.js';
    const { prepareMarkup, serializeMarkup, prepareVariants } = markup;
    window.prepareStyles = async (html, archived = false) => {
      const prepared = await prepareMarkup({ html }, undefined, archived);
      return { markup: serializeMarkup(prepared.root), filteredCssCount: prepared.filteredCssCount };
    };
    const container = document.createElement('main'); document.body.append(container);
    container.style.height = '300px';
    window.cancel = () => disposeScreen(container);
    window.selections = [];
    window.failures = [];
    window.prepareComparison = async (html, id = 'compare', assets = {}) => {
      const abort = new AbortController();
      window.cancelPreparation = () => abort.abort();
      await prepareVariants({ id, assets, variants: html.map((html, i) => ({ id: 'v'+i, title: 'Variant '+i, html })) }, abort.signal);
    };
    let columns = [];
    window.cancelComparison = () => { for (const column of columns) { disposeScreen(column); column.remove(); } };
    window.compare = async (html, archived = false) => {
      window.cancelComparison();
      const screen = { id: 'compare', assets: {}, variants: html.map((html, i) => ({ id: 'v'+i, title: 'Variant '+i, html })) };
      const prepared = archived ? [] : await prepareVariants(screen);
      window.viewports = html.map(() => []);
      columns = html.map(() => {
        const column = document.createElement('section');
        column.style.cssText = 'height:240px;width:360px;display:inline-block';
        document.body.append(column); return column;
      });
      window.handles = await Promise.all(columns.map((column, i) => {
        const options = { prepared: prepared[i], comparison: true, onViewport: value => window.viewports[i].push(value), onFailure: reason => window.failures.push(reason) };
        if (archived) return mountSnapshot(column, { markup: html[i], selectedChoices: [], values: {} }, options);
        return mountScreen(column, { ...screen.variants[i], id: screen.id, assets: screen.assets }, selection => window.selections.push(selection), [], options);
      }));
    };
    window.show = async (html, id = 'screen', assets = {}) => {
      window.handle = await mountScreen(container, { id, title: 'Preview', html, assets }, selection => window.selections.push(selection));
    };
    window.archive = async snapshot => { window.handle = await mountSnapshot(container, snapshot); };
  `) };
  return { entry: "harness.js", assets };
}
async function withSandbox(run: (page: Page) => Promise<void>, bundle?: BrowserBundle) {
  return withPreview(async page => {
    page.setDefaultTimeout(3000);
    await page.waitForFunction(() => typeof window.show === "function");
    await run(page);
  }, { channel: "brainstorming", bundle: bundle ?? await sandboxBundle() });
}
const frameOf = (page: Page) => page.frames().find(frame => frame !== page.mainFrame());
async function show(page: Page, html = interactive, id = "screen", assets: Record<string, string> = {}) {
  await page.evaluate(({ html, id, assets }) => window.show(html, id, assets), { html, id, assets });
}
test("compare CSS preserves Astra colors and columns without network", () => withSandbox(async page => {
  await page.setViewportSize({ width: 1100, height: 800 });
  const html = `<style>
    .chooser { --blue:#165ccf; --line:#dce3ee; --size:12px; display:grid; gap:16px;
      grid-template-columns:repeat(auto-fit,minmax(min(100%,395px),1fr)); }
    .card { border:1px solid var(--line); }
    .cta { background:var(--blue); padding:var(--missing,var(--size,8px)); }
  </style><div class="chooser"><article id="first" class="card"><button id="cta" class="cta">Choose</button></article>
    <article id="second" class="card" style="--local:var(--blue,#000);color:var(--local)">Second</article></div>`;
  const prepared = await page.evaluate(html => window.prepareStyles(html), html);
  await show(page, html);
  for (const archived of [false, true]) {
    if (archived) {
      const snapshot = await page.evaluate(() => window.handle.snapshot());
      await page.evaluate(snapshot => window.archive(snapshot), snapshot);
    }
    const frame = frameOf(page)!;
    await browserExpect(frame.locator("#cta")).toHaveCSS("background-color", "rgb(22, 92, 207)");
    await browserExpect(frame.locator("#cta")).toHaveCSS("padding-top", "12px");
    await browserExpect(frame.locator("#first")).toHaveCSS("border-top-color", "rgb(220, 227, 238)");
    await browserExpect(frame.locator("#second")).toHaveCSS("color", "rgb(22, 92, 207)");
    const first = (await frame.locator("#first").boundingBox())!;
    const second = (await frame.locator("#second").boundingBox())!;
    expect(second.x).toBeGreaterThan(first.x);
    expect(second.y).toBe(first.y);
  }
  expect(prepared.filteredCssCount).toBe(0);
  expect(previewExternalRequests(page)).toEqual([]);
}), 20000);

test("compare CSS rejects unsafe custom properties and fallbacks", () => withSandbox(async page => {
  const html = `<style>
    #safe { --blue:#165ccf; --remote:url(https://blocked.invalid/escape); --asset:url(asset:pixel);
      --quoted:"https://blocked.invalid/escape"; --words:arbitrary tokens;
      --unknown:secret(12px); --escaped:r\\65 d; --import:@import;
      background-color:var(--blue); background-image:var(--remote);
      color:var(--blue,var(--missing,url(https://blocked.invalid/fallback)));
      padding:var(--size,secret(12px)); }
  </style><div id="safe" style="--inline:url(https://blocked.invalid/inline);border:1px solid var(--blue,url(asset:pixel))">Safe</div>`;
  for (const archived of [false, true]) {
    const prepared = await page.evaluate(({ html, archived }) => window.prepareStyles(html, archived), { html, archived });
    expect(prepared.filteredCssCount).toBeGreaterThan(0);
    expect(prepared.markup).not.toMatch(/--(?:remote|asset|quoted|words|unknown|escaped|import|inline)\s*:/);
    expect(prepared.markup).not.toMatch(/(?<![-\w])(?:color|padding|border):var\(--(?:blue|size)/);
    expect(prepared.markup).not.toContain("url(");
    if (archived) await page.evaluate(markup => window.archive({ markup, values: {}, selectedChoices: [] }), html);
    else await show(page, html);
    await browserExpect(frameOf(page)!.locator("#safe")).toHaveCSS("background-color", "rgb(22, 92, 207)");
    await browserExpect(frameOf(page)!.locator("#safe")).toHaveCSS("background-image", "none");
    await browserExpect(frameOf(page)!.locator("#safe")).toHaveCSS("padding-top", "0px");
  }
  const archivedFallback = await page.evaluate(() => window.prepareStyles('<div style="color:var(--blue,red url(data:image/png;base64,AAAA))"></div>', true));
  expect(archivedFallback.markup).not.toContain('color:');
  expect(archivedFallback.filteredCssCount).toBe(1);
  const counted = await page.evaluate(() => window.prepareStyles('<style>#x{--bad:"string";color:var(--x,url(asset:pixel))}</style><div id="x" style="--bad:url(asset:pixel);color:red"></div>'));
  expect(counted.filteredCssCount).toBe(3);
  expect(previewExternalRequests(page)).toEqual([]);
}), 20000);

test("compare preparation limits the entire set", () => withSandbox(async page => {
  const session = previewSession(page);
  session.publish({ channel: "brainstorming", screen: { id: "compare", title: "Compare", html: "", assets: { pixel: paddedPng(1024 * 1024) } } });
  let requests = 0;
  page.on("request", request => { if (new URL(request.url()).pathname.endsWith('/assets/compare/pixel')) requests++; });
  const image = '<img id="same" src="asset:pixel">';
  const reason = await page.evaluate(async image => {
    try { await window.prepareComparison(Array(8).fill(image.repeat(2).replace('id="same"', 'id="first"')), 'compare', { pixel: 'assets/compare/pixel' }); return ''; }
    catch (error) { return String(error); }
  }, image);
  expect(reason).toMatch(/expanded|normalized/i);
  expect(requests).toBe(1);
  expect(page.workers()).toHaveLength(0);
  expect(await page.locator('iframe').count()).toBe(0);
  const sourceReason = await page.evaluate(async () => {
    try { await window.prepareComparison(['x'.repeat(600 * 1024), 'y'.repeat(600 * 1024)]); return ''; }
    catch (error) { return String(error); }
  });
  expect(sourceReason).toMatch(/markup size/i);
  await page.evaluate(() => window.compare(['<div id="same">First</div>', '<div id="same">Second</div>']));
  const frames = page.frames().filter(frame => frame !== page.mainFrame());
  expect(await frames[0]!.locator('#same').textContent()).toBe('First');
  expect(await frames[1]!.locator('#same').textContent()).toBe('Second');
}), 20000);

test('compare bridge newer user input rejects delayed synchronization without echo', () => withSandbox(async page => {
  await page.evaluate(() => window.compare(['<div style="height:2000px">First</div>', '<div style="height:2000px">Second</div>']));
  const first = (await page.locator('iframe').nth(0).boundingBox())!;
  await page.mouse.move(first.x + 30, first.y + 30); await page.mouse.wheel(0, 400);
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.at(-1)?.userScroll)).toBe(true);
  const time = await page.evaluate(() => window.viewports[0]!.at(-1)!.userTime);
  await page.evaluate(time => {
    const send = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function(message, transfer) {
      if (message?.type === 'scroll') {
        const port = this;
        window.flushScrollCommand = () => { MessagePort.prototype.postMessage = send; send.call(port, message, transfer); };
      } else send.call(this, message, transfer);
    };
    window.handles[1]!.setScroll(0.2, time);
  }, time);
  await page.frames()[2]!.evaluate(() => {
    const request = requestAnimationFrame;
    const cancel = cancelAnimationFrame;
    const callbacks: (FrameRequestCallback | undefined)[] = [];
    window.requestAnimationFrame = callback => callbacks.push(callback);
    window.cancelAnimationFrame = id => { callbacks[id - 1] = undefined; };
    window.flushViewport = () => {
      window.requestAnimationFrame = request; window.cancelAnimationFrame = cancel;
      for (const callback of callbacks) callback?.(performance.now());
    };
  });
  const second = (await page.locator('iframe').nth(1).boundingBox())!;
  await page.mouse.move(second.x + 30, second.y + 30); await page.mouse.wheel(0, 900);
  await browserExpect.poll(() => page.frames()[2]!.evaluate(() => scrollY)).toBe(900);
  expect(await page.evaluate(() => window.viewports[1]!.some(value => value.userScroll))).toBe(false);
  await page.evaluate(() => window.flushScrollCommand());
  await page.frames()[2]!.evaluate(() => { window.flushViewport(); const painted = Promise.withResolvers<void>(); requestAnimationFrame(() => requestAnimationFrame(painted.resolve)); return painted.promise; });
  expect(await page.frames()[2]!.evaluate(() => scrollY)).toBe(900);
  await browserExpect.poll(() => page.evaluate(() => window.viewports[1]!.at(-1)?.userScroll)).toBe(true);
}), 20000);

test('compare bridge long scrollbar drag keeps user intent until release cancel or blur', () => withSandbox(async host => {
  // Общий harness скрывает scrollbar при запуске Chromium, здесь нужен настоящий ползунок
  const browser = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] });
  try {
    const page = await browser.newPage({ viewport: { width: 490, height: 800 } });
    await page.goto(previewSession(host).url('brainstorming'));
    await page.waitForFunction(() => typeof window.compare === 'function');
    await page.evaluate(() => window.compare(['<div style="height:3000px">Long document</div>', '<div>Other</div>']));
    const frame = frameOf(page)!;
    await frame.evaluate(() => {
      const style = document.createElement('style');
      style.textContent = 'html{overflow-y:scroll}::-webkit-scrollbar{width:16px}::-webkit-scrollbar-thumb{background:#777}';
      document.head.append(style);
    });
    expect(await frame.evaluate(() => innerWidth - document.documentElement.clientWidth)).toBe(16);
    await page.clock.install();
    const box = (await page.locator('iframe').first().boundingBox())!;
    for (const ending of ['release', 'cancel', 'blur']) {
      await page.evaluate(() => { window.handles[0]!.setScroll(0); window.handles[0]!.measure(); });
      await browserExpect.poll(() => frame.evaluate(() => scrollY)).toBe(0);
      await frame.locator('body').evaluate(node => { node.tabIndex = 0; node.focus(); });
      await page.mouse.move(box.x + box.width - 8, box.y + 12);
      await page.mouse.down();
      try {
        await page.clock.fastForward(1100);
        await page.mouse.move(box.x + box.width - 8, box.y + 80);
        await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.at(-1)?.ratio ?? 0)).toBeGreaterThan(0.1);
        expect(await page.evaluate(() => window.viewports[0]!.at(-1)?.userScroll)).toBe(true);
        const firstTime = await page.evaluate(() => window.viewports[0]!.at(-1)!.userTime);
        await page.clock.fastForward(1100);
        await page.mouse.move(box.x + box.width - 8, box.y + 140);
        await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.at(-1)?.ratio ?? 0)).toBeGreaterThan(0.4);
        expect(await page.evaluate(() => window.viewports[0]!.at(-1)?.userTime ?? 0)).toBeGreaterThan(firstTime);
        expect(await page.evaluate(() => window.viewports[0]!.at(-1)?.userScroll)).toBe(true);
        if (ending === 'release') await page.mouse.up();
        else {
          // Снимаем нативный capture, не позволяя pointerup подменить проверяемое завершение
          await frame.evaluate(() => addEventListener('pointerup', event => event.stopImmediatePropagation(), { capture: true, once: true }));
          if (ending === 'cancel') await frame.evaluate(() => dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 })));
          else await page.locator('body').evaluate(node => { node.tabIndex = 0; node.focus(); });
          await page.mouse.up();
        }
        await frame.evaluate(() => { const painted = Promise.withResolvers<void>(); requestAnimationFrame(() => requestAnimationFrame(painted.resolve)); return painted.promise; });
        await frame.evaluate(() => scrollTo(0, 200));
        await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.at(-1)?.ratio)).toBeCloseTo(200 / 2776, 2);
        expect(await page.evaluate(() => window.viewports[0]!.at(-1)?.userScroll)).toBe(false);
      } finally { await page.mouse.up(); }
    }
  } finally { await browser.close(); }
}), 20000);

test('compare bridge PageDown allows button paging but control navigation stays non-leading', () => withSandbox(async page => {
  await page.evaluate(() => window.compare([
    '<button id="button">Action</button><input id="text" value="Editable"><select id="select" size="2"><option value="a">First</option><option value="b">Second</option></select><div style="height:3000px">Long document</div>',
    '<div style="height:4000px">Neighbor</div>',
  ]));
  const frame = frameOf(page)!;
  await frame.locator('#button').press('Space');
  await frame.locator('#text').press('End');
  await frame.locator('#text').press('ArrowLeft');
  await frame.locator('#select').press('ArrowDown');
  await browserExpect(frame.locator('#select')).toBeFocused();
  await page.evaluate(() => window.handles[0]!.measure());
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.at(-1)?.userTime)).toBe(0);
  expect(await page.evaluate(() => window.viewports[0]!.some(viewport => viewport.userScroll))).toBe(false);
  await frame.locator('#button').focus();
  await page.keyboard.press('PageDown');
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.some(viewport => viewport.userScroll && viewport.userTime > 0))).toBe(true);
}), 20000);

test('compare bridge distinguishes user scroll from measurements', () => withSandbox(async page => {
  await page.evaluate(() => window.compare(['<div style="height:2000px">Tall</div>', '<div>Short</div>']));
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.at(-1)?.userScroll)).toBe(false);
  const box = (await page.locator('iframe').first().boundingBox())!;
  await page.mouse.move(box.x + 30, box.y + 30); await page.mouse.wheel(0, 500);
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.at(-1)?.userScroll)).toBe(true);
  await page.evaluate(() => window.handles[0]!.measure());
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.at(-1)?.userScroll)).toBe(false);
}), 20000);

test("compare bridge clamps scroll without echo", () => withSandbox(async page => {
  await page.evaluate(() => window.compare([
    '<div id="same" style="height:2000px;width:1200px">Tall</div><button id="vote" data-choice="inside">Vote</button><button id="widen">Widen</button><output id="expand" style="white-space:nowrap">Short</output><script>ui.on("vote","click",()=>ui.choice("inside"));ui.on("widen","click",()=>ui.text("expand","W".repeat(300)))</script>',
    '<div id="same" style="height:1000px">Other</div>',
    '<div id="same">No range</div>',
  ]));
  const frames = page.frames().filter(frame => frame !== page.mainFrame());
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.at(-1)?.width ?? 0)).toBeGreaterThanOrEqual(1200);
  expect(await page.evaluate(() => window.handles.every(handle => !handle.failed))).toBe(true);
  await browserExpect.poll(() => page.evaluate(() => window.viewports.every(values => values.length > 0))).toBe(true);
  await Promise.all(frames.map(frame => frame.evaluate(() => { const painted = Promise.withResolvers<void>(); requestAnimationFrame(() => requestAnimationFrame(() => painted.resolve())); return painted.promise; })));
  await page.evaluate(() => { window.viewports.forEach(values => values.splice(0)); window.handles[0]!.setScroll(0.5); window.handles[1]!.setScroll(0.5); window.handles[2]!.setScroll(0.5); });
  for (const frame of frames.slice(0, 2)) {
    await browserExpect.poll(() => frame.evaluate(() => scrollY / (document.scrollingElement!.scrollHeight - innerHeight))).toBeCloseTo(0.5, 2);
  }
  // Два кадра отделяют программный scroll от следующего пользовательского события
  await frames[0]!.evaluate(() => { const painted = Promise.withResolvers<void>(); requestAnimationFrame(() => requestAnimationFrame(() => painted.resolve())); return painted.promise; });
  expect(await page.evaluate(() => window.viewports.flat())).toEqual([]);
  await frames[0]!.evaluate(() => scrollTo(0, 300));
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.length)).toBe(1);
  expect(await page.evaluate(() => window.viewports[1]!.length)).toBe(0);
  await page.evaluate(() => window.viewports[0]!.splice(0));
  // Удерживаем уже назначенный кадр, пока команда scroll проходит по настоящему порту
  await frames[0]!.evaluate(() => {
    const request = requestAnimationFrame;
    const cancel = cancelAnimationFrame;
    const callbacks: (FrameRequestCallback | undefined)[] = [];
    window.requestAnimationFrame = callback => callbacks.push(callback);
    window.cancelAnimationFrame = id => { callbacks[id - 1] = undefined; };
    window.flushViewport = () => {
      window.requestAnimationFrame = request;
      window.cancelAnimationFrame = cancel;
      for (const callback of callbacks) callback?.(performance.now());
    };
    dispatchEvent(new Event('scroll'));
  });
  await page.evaluate(() => window.handles[0]!.setScroll(0.6));
  await browserExpect.poll(() => frames[0]!.evaluate(() => scrollY / (document.scrollingElement!.scrollHeight - innerHeight))).toBeCloseTo(0.6, 2);
  await frames[0]!.evaluate(() => { window.flushViewport(); const painted = Promise.withResolvers<void>(); requestAnimationFrame(() => requestAnimationFrame(() => painted.resolve())); return painted.promise; });
  expect(await page.evaluate(() => window.viewports[0])).toEqual([]);
  await page.evaluate(() => { window.handles[1]!.setScroll(Infinity); window.handles[1]!.setScroll(NaN); window.postMessage({type:'viewport',screenId:'compare',ratio:1,scrollable:true,width:9999}, '*'); });
  expect(await frames[1]!.evaluate(() => scrollY / (document.scrollingElement!.scrollHeight - innerHeight))).toBeCloseTo(0.5, 2);
  await frames[0]!.locator('#vote').click();
  expect(await page.evaluate(() => window.selections)).toEqual([]);
  await frames[1]!.evaluate(() => {
    const send = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function(message) {
      if (message?.type === 'viewport') {
        send.call(this, { ...message, screenId: 'obsolete', width: 9999 });
        send.call(this, { ...message, ratio: NaN });
        send.call(this, { ...message, width: -1 });
        send.call(this, { ...message, scrollable: 'yes' });
        send.call(this, { ...message, userScroll: 'yes' });
      }
      send.call(this, message);
    };
  });
  await page.evaluate(() => window.handles[1]!.measure());
  await browserExpect.poll(() => page.evaluate(() => window.viewports[1]!.length)).toBe(1);
  expect(await page.evaluate(() => window.handles[1]!.failed)).toBe(false);
  await frames[0]!.locator('#widen').click();
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.at(-1)?.width ?? 0)).toBeGreaterThan(2000);
  await page.evaluate(() => { window.handles[1]!.setScroll(2); window.handles[2]!.measure(); });
  await browserExpect.poll(() => frames[1]!.evaluate(() => scrollY / (document.scrollingElement!.scrollHeight - innerHeight))).toBe(1);
  await browserExpect.poll(() => page.evaluate(() => window.viewports[2]!.at(-1)?.scrollable)).toBe(false);
  await page.evaluate(() => window.cancelComparison());
  await page.evaluate(() => window.compare(['<button id="same">Archive</button><div style="height:1000px"></div>', '<div id="same">Other</div>'], true));
  expect(page.workers()).toHaveLength(0);
  const archive = frameOf(page)!;
  expect(await archive.locator('#same').isEnabled()).toBe(false);
  await page.evaluate(() => window.handles[0]!.setScroll(0.5));
  await browserExpect.poll(() => archive.evaluate(() => scrollY / (document.scrollingElement!.scrollHeight - innerHeight))).toBeCloseTo(0.5, 2);
}), 20000);

test("compare bridge preserves one-pixel user scroll after unchanged command", () => withSandbox(async page => {
  await page.evaluate(() => window.compare([
    '<style>html,body{margin:0}</style><div style="height:241px">One pixel range</div>',
    '<div>Other</div>',
  ]));
  const frame = frameOf(page)!;
  expect(await frame.evaluate(() => document.scrollingElement!.scrollHeight - document.scrollingElement!.clientHeight)).toBe(1);
  await page.evaluate(() => { window.viewports[0]!.splice(0); window.handles[0]!.setScroll(0); window.handles[0]!.measure(); });
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.at(-1)?.ratio)).toBe(0);
  await page.evaluate(() => window.viewports[0]!.splice(0));
  await frame.evaluate(() => scrollTo(0, 1));
  await frame.evaluate(() => { const painted = Promise.withResolvers<void>(); requestAnimationFrame(() => requestAnimationFrame(() => painted.resolve())); return painted.promise; });
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.map(value => value.ratio))).toEqual([1]);
}), 20000);

test("compare bridge suppresses repeated identical pending commands", () => withSandbox(async page => {
  await page.evaluate(() => window.compare([
    '<style>html,body{margin:0}</style><div style="height:241px">One pixel range</div>',
    '<div>Other</div>',
  ]));
  const frame = frameOf(page)!;
  // Держим нативное событие до повторной команды, не подменяя порт или scrollTop
  await frame.evaluate(() => {
    const hold = (event: Event) => event.stopImmediatePropagation();
    addEventListener('scroll', hold, true);
    window.flushScroll = () => { removeEventListener('scroll', hold, true); dispatchEvent(new Event('scroll')); };
  });
  await page.evaluate(() => { window.handles[0]!.setScroll(1); window.handles[0]!.setScroll(1); window.handles[0]!.measure(); });
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.at(-1)?.ratio)).toBe(1);
  await page.evaluate(() => window.viewports[0]!.splice(0));
  await frame.evaluate(() => { window.flushScroll(); const painted = Promise.withResolvers<void>(); requestAnimationFrame(() => requestAnimationFrame(() => painted.resolve())); return painted.promise; });
  expect(await page.evaluate(() => window.viewports[0])).toEqual([]);
  await frame.evaluate(() => scrollTo(0, 0));
  await browserExpect.poll(() => page.evaluate(() => window.viewports[0]!.map(value => value.ratio))).toEqual([0]);
}), 20000);

test("compare disposal cancels pending frames", () => withSandbox(async page => {
  await page.evaluate(() => window.prepareComparison(['<div>First</div>', '<div>Second</div>']));
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/runtime.worker.js', async route => { waiting.resolve(); await release.promise; await route.continue().catch(() => {}); });
  const mounting = page.evaluate(() => window.compare(['<div id="same">First</div>', '<div id="same">Second</div>']));
  await waiting.promise;
  await page.evaluate(() => window.cancelComparison());
  release.resolve();
  await mounting;
  expect(await page.locator('iframe').count()).toBe(0);
  await browserExpect.poll(() => page.workers().length).toBe(0);
  const measurements = await page.evaluate(() => window.viewports.map(values => values.length));
  await page.evaluate(() => { for (const handle of window.handles) { handle.measure(); handle.setScroll(0.8); } window.postMessage({ type:'ready', screenId:'compare' }, '*'); });
  expect(await page.evaluate(() => window.viewports.map(values => values.length))).toEqual(measurements);
  expect(await page.evaluate(() => window.selections)).toEqual([]);
  await page.unroute('**/runtime.worker.js');
  const session = previewSession(page);
  session.publish({ channel: 'brainstorming', screen: { id: 'pending', title: 'Pending', html: '', assets: { pixel: pixelPng } } });
  const requested = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<void>();
  const mountRequested = Promise.withResolvers<void>();
  const mountRespond = Promise.withResolvers<void>();
  let loads = 0;
  await page.route('**/assets/pending/pixel', async route => {
    if (++loads === 1) { requested.resolve(); await respond.promise; }
    else { mountRequested.resolve(); await mountRespond.promise; }
    await route.continue().catch(() => {});
  });
  const preparation = page.evaluate(async () => {
    try { await window.prepareComparison(['<img src="asset:pixel">', '<div>Other</div>'], 'pending', { pixel: 'assets/pending/pixel' }); return ''; }
    catch (error) { return (error as Error).name; }
  });
  await requested.promise;
  await page.evaluate(() => window.cancelPreparation());
  expect(await preparation).toBe('AbortError');
  respond.resolve();
  const pendingMount = page.evaluate(() => window.show('<img src="asset:pixel">', 'pending', { pixel: 'assets/pending/pixel' }));
  await mountRequested.promise;
  await page.evaluate(() => window.cancel());
  await pendingMount;
  mountRespond.resolve();
  expect(await page.locator('iframe').count()).toBe(0);
  expect(page.workers()).toHaveLength(0);
  await page.unroute('**/assets/pending/pixel');
  await show(page, '<div id="same"></div><div id="same"></div>');
  expect(await page.evaluate(() => window.handle.failed)).toBe(true);
  expect(await page.getByRole('alert').textContent()).toMatch(/duplicate/i);
  await show(page);
  await clickTwice(page);
  await page.evaluate(() => window.cancel());
  await page.evaluate(() => window.compare(['<button id="same">First</button><script>throw new Error("initial failure")</script>', '<div id="same">Second</div>']));
  expect(await page.evaluate(() => window.handles[0]!.failed)).toBe(true);
  expect(await page.evaluate(() => window.failures)).toEqual([expect.stringContaining('initial failure')]);
  await page.evaluate(() => window.cancelComparison());
  await browserExpect.poll(() => page.workers().length).toBe(0);
}), 20000);

async function clickTwice(page: Page) {
  const frame = frameOf(page);
  if (frame) {
    await frame.locator("#increment").click();
    await frame.locator("#increment").click();
    await browserExpect(frame.locator("#count")).toHaveText("2");
  }
  const renderedCount = frame ? await frame.locator("#count").textContent() : null;
  expect(renderedCount).toBe("2");
}

test("QuickJS counter, input, keyboard, inline handler and snapshot preserve actual state", () => withSandbox(async page => {
  const requests: string[] = [];
  page.on("request", request => requests.push(new URL(request.url()).pathname));
  await show(page);
  await clickTwice(page);
  const frame = frameOf(page)!;
  await frame.locator("#name").fill("Ada");
  await browserExpect(frame.locator("#echo")).toHaveText("Ada");
  await frame.locator("#name").press("Enter");
  await frame.locator("#option").click();
  await browserExpect(frame.locator("#echo")).toHaveText("changed:Ada");
  await browserExpect(frame.locator("#option")).toHaveClass("selected");
  await browserExpect.poll(() => page.evaluate(() => window.selections)).toEqual([
    { screenId: "screen", selectedChoices: ["enter"], choice: "enter" },
    { screenId: "screen", selectedChoices: ["enter", "option"], choice: "option" },
  ]);
  const snapshot = await page.evaluate(() => window.handle.snapshot());
  expect(snapshot.values.name).toBe("Ada");
  expect(snapshot.selectedChoices).toEqual(["enter", "option"]);
  expect(snapshot.markup).toContain(">2</output>");
  expect(snapshot.markup).not.toMatch(/<script|onclick/i);
  expect(await frame.locator("#count").evaluate(node => getComputedStyle(node).animationName)).toBe("pulse");
  expect(requests.some(path => path.endsWith("/runtime.worker.js"))).toBe(true);
  expect(requests.some(path => path.endsWith("/emscripten-module.wasm"))).toBe(true);
  expect(await page.locator("iframe").getAttribute("sandbox")).toBe("allow-scripts");
  expect(await frame.evaluate(() => { try { return parent.document === document; } catch { return false; } })).toBe(false);
  await frame.locator("#option").click();
  await frame.locator("#name").press("Enter");
  await browserExpect.poll(() => page.evaluate(() => window.handle.snapshot().selectedChoices)).toEqual([]);
  expect(await frame.locator("#option").getAttribute("class")).toBe("");
  expect(previewExternalRequests(page)).toEqual([]);
}), 20000);

test("programmatic textarea changes update ui.value in the same and subsequent handlers", () => withSandbox(async page => {
  await show(page, `<textarea id="field">old</textarea><button id="change">Change</button><button id="read">Read</button><output id="same"></output><output id="later"></output><script>
    ui.on('change','click',()=>{ui.text('field','new');ui.text('same',ui.value('field'))});
    ui.on('read','click',()=>ui.text('later',ui.value('field')));
  </script>`);
  const frame = frameOf(page)!;
  await frame.locator("#change").click();
  await browserExpect(frame.locator("#field")).toHaveValue("new");
  expect((await page.evaluate(() => window.handle.snapshot())).values.field).toBe("new");
  await browserExpect(frame.locator("#same")).toHaveText("new");
  await frame.locator("#read").click();
  await browserExpect(frame.locator("#later")).toHaveText("new");
}), 20000);

test("inert malformed markup, CSS, SVG, fonts, forms and VM browser probes cannot request or navigate", () => withSandbox(async page => {
  const hostRequests: string[] = [];
  const navigations: string[] = [];
  const dialogs: string[] = [];
  const initialUrl = page.url();
  page.on("request", request => { if (request.url().includes("escape") || request.url().includes("blocked.invalid")) hostRequests.push(request.url()); });
  page.on("framenavigated", frame => { if (frame.url() !== "about:srcdoc" && frame.url() !== initialUrl) navigations.push(frame.url()); });
  page.on("dialog", async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  const attack = `<!doctype html><html><head>
    <base href="https://blocked.invalid/"><meta http-equiv="refresh" content="0;url=https://blocked.invalid/escape">
    <link rel="stylesheet" href="https://blocked.invalid/escape.css"><link rel="preload" as="image" href="/escape-preload">
    <style>@import 'https://blocked.invalid/escape.css'; @font-face { font-family: hostile; src: url('/escape-font'); }
    #safe { background-image: url('/escape-css'); cursor: url('https://blocked.invalid/escape'), auto; }
    #safe::before { content: image-set(url('/escape-set') 1x); } </style>
    </head><body><img src="/escape-image" srcset="https://blocked.invalid/escape 2x" onerror="parent.hostSentinel=true">
    <iframe src="/escape-frame" srcdoc="<script>top.location='/escape'<\/script>"></iframe><object data="/escape-object"></object>
    <svg><image href="/escape-svg"/><use href="https://blocked.invalid/escape#x"/><foreignObject><img src="/escape-foreign"></foreignObject><animate attributeName="href" values="/escape-animation"/></svg>
    <form action="/escape-form"><input id="field" value="safe"><button id="submit">Submit</button></form>
    <a id="link" href="https://blocked.invalid/escape" ping="/escape-ping" target="_top" download>Link</a>
    <button id="safe">Safe</button><output id="probe">pending</output>
    <script>
      const attempts = [() => fetch('/escape-fetch'), () => new XMLHttpRequest(), () => new WebSocket('ws://blocked.invalid/escape'),
        () => localStorage.getItem('unused'), () => indexedDB.open('unused'), () => document.forms[0].submit(),
        () => window.open('/escape-window'), () => parent.location.assign('/escape-parent'), () => location.href='/escape-location',
        () => new Worker('/escape-worker'), () => Function('return this')().document.body.append('escape')];
      let denied = 0; for (const attempt of attempts) { try { attempt(); } catch { denied++; } }
      ui.text('probe', String(denied)); ui.on('safe', 'click', () => ui.text('probe', 'still safe'));
    </script>
    <math><mtext><table><mglyph><style><!--</style><img title="--><img src='/escape-mutation' onerror='parent.hostSentinel=true'>">
    </body></html>`;
  await show(page, attack);
  const frame = frameOf(page);
  const denied = frame ? await frame.locator("#probe").textContent() : null;
  expect(denied).toBe("11");
  await frame!.locator("#safe").click();
  await browserExpect(frame!.locator("#probe")).toHaveText("still safe");
  await frame!.locator("#submit").click();
  await frame!.locator("#link").click();
  await page.evaluate(async () => {
    const painted = Promise.withResolvers<void>();
    requestAnimationFrame(() => requestAnimationFrame(() => painted.resolve()));
    await painted.promise;
  });
  expect(await frame!.locator("script:not([nonce]),iframe,object,link,meta[http-equiv=refresh],base,[href],[srcset],[onerror],form").count()).toBe(0);
  expect(await page.evaluate(() => window.hostSentinel)).toBeUndefined();
  expect(hostRequests).toEqual([]);
  expect(previewExternalRequests(page)).toEqual([]);
  const parentUrl = page.url();
  expect(parentUrl).toBe(initialUrl);
  expect(navigations).toEqual([]);
  expect(dialogs).toEqual([]);
}), 20000);

test("only registered raster resources reach markup; external and SVG resource bytes stay inert", () => withSandbox(async page => {
  const session = previewSession(page);
  const png = pixelPng;
  session.publish({ channel: "brainstorming", screen: { id: "resources", title: "Resources", html: "", assets: { pixel: png, vector: encoder.encode('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://blocked.invalid/escape"/></svg>') } } });
  await show(page, '<img id="pixel" src="asset:pixel"><img id="vector" src="asset:vector"><img id="remote" src="https://blocked.invalid/escape">', "resources", { pixel: "assets/resources/pixel", vector: "assets/resources/vector", remote: "https://blocked.invalid/escape" });
  const frame = frameOf(page);
  const loaded = frame ? await frame.locator("#pixel").evaluate(async image => { await (image as HTMLImageElement).decode(); return (image as HTMLImageElement).naturalWidth; }) : 0;
  expect(loaded).toBe(1);
  expect(await frame!.locator("#vector").getAttribute("src")).toBeNull();
  expect(await frame!.locator("#remote").getAttribute("src")).toBeNull();
  expect(previewExternalRequests(page)).toEqual([]);
}), 20000);

test("repeated raster references stop before oversized normalized markup reaches the iframe", () => withSandbox(async page => {
  const session = previewSession(page);
  const png = paddedPng(1024 * 1024);
  // Уменьшенный случай: максимум около 22 МиБ вместо многогигабайтного документа
  for (const kind of ["images", "css", "escaped"]) {
    const count = kind === "escaped" ? 11 : 16;
    let html = Array.from({ length: count }, (_, index) => kind === "css"
      ? `<div id="image-${index}" style="background-image:url('asset:pixel')"></div>`
      : `<img id="image-${index}" src="asset:pixel">`).join("");
    if (kind === "escaped") html += '&'.repeat(500 * 1024);
    session.publish({ channel: "brainstorming", screen: { id: kind, title: "Repeated raster", html, assets: { pixel: png } } });
    await show(page, html, kind, { pixel: `assets/${kind}/pixel` });
    const alert = page.getByRole("alert");
    expect(await alert.count()).toBe(1);
    expect(await alert.textContent()).toMatch(/expanded|normalized/i);
    expect(await page.locator("iframe").count()).toBe(0);
    expect(page.workers().length).toBe(0);
    expect(await page.evaluate(() => window.selections)).toEqual([]);
    await show(page);
    await clickTwice(page);
  }
  expect(previewExternalRequests(page)).toEqual([]);
}), 20000);

test("a raster data URI larger than source HTML limit survives a real archived round trip", () => withSandbox(async page => {
  const session = previewSession(page);
  const html = '<img id="pixel" src="asset:pixel"><div id="background" style="background-image:url(asset:pixel)"></div>';
  session.publish({ channel: "brainstorming", screen: { id: "large-raster", title: "Raster snapshot", html, assets: { pixel: paddedPng(1024 * 1024) } } });
  await show(page, html, "large-raster", { pixel: "assets/large-raster/pixel" });
  const frame = frameOf(page)!;
  expect(await frame.locator("#pixel").evaluate(async image => { await (image as HTMLImageElement).decode(); return (image as HTMLImageElement).naturalWidth; })).toBe(1);
  expect(await frame.locator("#background").evaluate(node => getComputedStyle(node).backgroundImage.startsWith('url("data:image/png;base64,'))).toBe(true);
  const snapshot = await page.evaluate(() => window.handle.snapshot());
  expect(snapshot.markup.length).toBeGreaterThan(1024 * 1024);
  await page.evaluate(snapshot => window.archive(snapshot), snapshot);
  const reason = await page.evaluate(() => document.querySelector('[role="alert"]')?.textContent ?? null);
  expect(reason).toBeNull();
  expect(await frameOf(page)!.locator("#pixel").evaluate(async image => { await (image as HTMLImageElement).decode(); return (image as HTMLImageElement).naturalWidth; })).toBe(1);
  expect(await frameOf(page)!.locator("#background").evaluate(node => getComputedStyle(node).backgroundImage.startsWith('url("data:image/png;base64,'))).toBe(true);
  expect(await page.evaluate(() => window.handle.snapshot())).toEqual(snapshot);
  expect(page.workers().length).toBe(0);
  expect(previewExternalRequests(page)).toEqual([]);
  await show(page, 'x'.repeat(1024 * 1024 + 1));
  expect(await page.getByRole("alert").textContent()).toMatch(/Markup size limit/);
}), 20000);

test("VM text operations archive the updated native control values, including edited textarea", () => withSandbox(async page => {
  for (const edited of [false, true]) {
    await show(page, `<textarea id="field">old</textarea><select id="select"><option id="option">old option</option></select>
      <select id="empty"><option>old</option></select><button id="replace">Replace</button><script>
      ui.on('replace', 'click', () => { ui.text('field', 'new'); ui.text('option', 'new option'); ui.text('empty', 'no options'); });
    </script>`);
    const frame = frameOf(page)!;
    if (edited) {
      await frame.locator("#field").fill("edited");
      await browserExpect.poll(() => page.evaluate(() => window.handle.snapshot().values.field)).toBe("edited");
    }
    await frame.locator("#replace").click();
    await browserExpect(frame.locator("#field")).toHaveValue("new");
    const snapshot = await page.evaluate(() => window.handle.snapshot());
    expect(snapshot.values).toEqual({ field: "new", select: "new option", empty: "" });
    await page.evaluate(snapshot => window.archive(snapshot), snapshot);
    const archive = frameOf(page)!;
    expect(await archive.locator("#field").inputValue()).toBe("new");
    expect(await archive.locator("#select").inputValue()).toBe("new option");
    expect(await archive.locator("#empty").inputValue()).toBe("");
    expect(await archive.locator("#field").isEnabled()).toBe(false);
  }
}), 20000);

test("CPU, memory, VM and unknown API failures stop the screen and allow the next valid mount", () => withSandbox(async page => {
  for (const [id, script, reason] of [
    ["cpu", "ui.on('fail', 'click', () => { while (true) {} });", /CPU|interrupt|time/i],
    ["memory", "ui.on('fail', 'click', () => { globalThis.large = new Uint8Array(40 * 1024 * 1024); });", /memory|alloc/i],
    ["exception", "ui.on('fail', 'click', () => { throw new Error('intentional VM failure'); });", /intentional VM failure/],
    ["unknown", "ui.on('fail', 'click', () => { try { ui.navigate('x'); } catch {} });", /unknown|unsupported/i],
    ["foreign", "ui.on('fail', 'click', () => ui.text('other-screen-id', 'bad'));", /unknown|element/i],
    ["queue", "ui.on('fail', 'click', () => { for (let i=0;i<300;i++) ui.choice('flood'+i); });", /limit|queue|operations/i],
  ] as const) {
    await show(page, `<button id="fail">Fail</button><script>${script}</script>`, id);
    const frame = frameOf(page);
    if (frame) await frame.locator("#fail").click();
    await browserExpect(page.getByRole("alert")).toContainText(reason, { timeout: 3000 });
    expect(await page.evaluate(() => window.selections)).toEqual([]);
    await show(page, interactive, "recovery-" + id);
    await clickTwice(page);
  }
}), 20000);

// Реальные часы проверяют таймеры внутри WASM Worker, отдельного от часов Bun
// Вместо задержек тест ждёт наблюдаемое состояние и завершение Worker
test("timers are local, removed screens cannot emit, and archived state never reexecutes", () => withSandbox(async page => {
  await show(page, `<button id="later">Later</button><output id="count">0</output><script>
    let n=0; const timer=setInterval(() => { ui.text('count', String(++n)); if(n===2) clearInterval(timer); }, 10);
    ui.on('later','click', () => { setTimeout(() => ui.choice('stale'), 60000); ui.text('count', 'armed'); });
  </script>`, "old");
  let frame = frameOf(page);
  const timerExists = frame ? await frame.locator("#count").count() : 0;
  expect(timerExists).toBe(1);
  await browserExpect(frame!.locator("#count")).toHaveText("2");
  await frame!.locator("#later").click();
  await browserExpect(frame!.locator("#count")).toHaveText("armed");
  const oldWorker = page.workers()[0]!;
  const closed = Promise.withResolvers<void>();
  oldWorker.once("close", () => closed.resolve());
  await show(page);
  await closed.promise;
  await clickTwice(page);
  await browserExpect.poll(() => page.evaluate(() => window.selections)).toEqual([]);
  const snapshot = await page.evaluate(() => window.handle.snapshot());
  await page.evaluate(snapshot => window.archive(snapshot), snapshot);
  frame = frameOf(page);
  await browserExpect(frame!.locator("#count")).toHaveText("2");
  expect(await frame!.locator("#increment").isEnabled()).toBe(false);
  await frame!.evaluate(() => { document.getElementById('increment')?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await browserExpect(frame!.locator("#count")).toHaveText("2");
  expect(await page.evaluate(() => window.handle.snapshot())).toEqual(snapshot);
  const staleEvents = await page.evaluate(() => window.selections);
  expect(staleEvents).toEqual([]);
  expect(page.workers().length).toBe(0);
}), 20000);

test("VM element IDs that match JavaScript properties remain ordinary value data", () => withSandbox(async page => {
  await show(page, `<input id="__proto__" value="ordinary"><div id="constructor"></div><output id="result">pending</output>
    <script>ui.text('result', ui.value('__proto__') + '/' + ui.value('constructor'));</script>`);
  const result = await frameOf(page)!.locator("#result").textContent();
  expect(result).toBe("ordinary/");
  expect(await page.getByRole("alert").count()).toBe(0);
}), 20000);

test("archived native controls retain checkbox, radio and multiple-select state", () => withSandbox(async page => {
  await show(page, `<input id="check" type="checkbox" checked>
    <input id="first" type="radio" name="group" checked><input id="second" type="radio" name="group">
    <select id="many" multiple><option id="a" value="a">A</option><option id="b" value="b">B</option></select>`);
  const frame = frameOf(page)!;
  await frame.locator("#check").uncheck();
  await frame.locator("#second").check();
  await frame.locator("#many").selectOption(["a", "b"]);
  await browserExpect.poll(() => page.evaluate(() => window.handle.snapshot().values.many)).toBe("a");
  const snapshot = await page.evaluate(() => window.handle.snapshot());
  await page.evaluate(snapshot => window.archive(snapshot), snapshot);
  const archive = frameOf(page)!;
  expect(await archive.locator("#check").isChecked()).toBe(false);
  expect(await archive.locator("#first").isChecked()).toBe(false);
  expect(await archive.locator("#second").isChecked()).toBe(true);
  expect(await archive.locator("#many").evaluate(select => [...(select as HTMLSelectElement).selectedOptions].map(option => option.value))).toEqual(["a", "b"]);
  expect(await page.evaluate(() => window.selections)).toEqual([]);
}), 20000);

test("overlapping mounts and forged global messages cannot revive an obsolete runtime", () => withSandbox(async page => {
  await page.evaluate(async () => {
    const first = window.show('<script>setTimeout(() => ui.choice("old"), 10)</script>', 'old');
    const current = window.show('<button id="increment">Increment</button><output id="count">0</output><script>let n=0;ui.on("increment","click",()=>ui.text("count",String(++n)))</script>', 'current');
    await Promise.all([first, current]);
    window.postMessage({ type: 'choice', screenId: 'current', choice: 'forged', selectedChoices: ['forged'] }, '*');
  });
  await clickTwice(page);
  expect(await page.locator("iframe").count()).toBe(1);
  const staleEvents = await page.evaluate(() => window.selections);
  expect(staleEvents).toEqual([]);
}), 20000);

test("outer watchdog terminates a stalled initialized worker without trusting its VM interrupt", () => withSandbox(async page => {
  await show(page);
  const worker = page.workers().find(worker => worker.url().endsWith("/runtime.worker.js"));
  expect(Boolean(worker)).toBe(true);
  await worker!.evaluate(() => { self.onmessage = () => { while (true) {} }; });
  await frameOf(page)!.locator("#increment").click();
  await browserExpect(page.getByRole("alert")).toContainText(/watchdog|respond|time/i, { timeout: 3000 });
  const staleEvents = await page.evaluate(() => window.selections);
  expect(staleEvents).toEqual([]);
  await show(page);
  await clickTwice(page);
}), 20000);

test("missing local WASM reports a failure instead of evaluating model code in the browser", async () => {
  const bundle = await sandboxBundle();
  delete bundle.assets["emscripten-module.wasm"];
  await withSandbox(async page => {
    await show(page, '<output id="count">0</output><script>globalThis.hostSentinel=true; ui.text("count","browser fallback")</script>');
    await browserExpect(page.getByRole("alert")).toContainText(/WASM|initial|load|abort/i);
    expect(await page.evaluate(() => window.hostSentinel)).toBeUndefined();
    expect(await page.evaluate(() => window.selections)).toEqual([]);
    expect(previewExternalRequests(page)).toEqual([]);
  }, bundle);
}, 20000);
