import { expect, test } from "bun:test";
import { expect as browserExpect, type Page } from "@playwright/test";
import { withPreview, previewExternalRequests, previewSession } from "./browser";
import type { BrowserBundle, Selection } from "../src/wire";

type Snapshot = { markup: string; selectedChoices: string[]; values: Record<string, string> };
declare global {
  interface Window {
    show(html: string, id?: string, assets?: Record<string, string>): Promise<void>;
    archive(snapshot: Snapshot): Promise<void>;
    handle: { snapshot(): Snapshot; dispose(): void };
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
    import { mountScreen, mountSnapshot } from './sandbox.js';
    const container = document.createElement('main'); document.body.append(container);
    window.selections = [];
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
