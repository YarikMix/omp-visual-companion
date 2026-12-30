import { expect, test } from "bun:test";
import { expect as browserExpect, type Page } from "@playwright/test";
import { withPreview, previewExternalRequests, previewSession } from "./browser";
import type { Selection } from "../src/wire";
import { browserAssets } from "../src/assets";
import { startSession } from "../src/session";

declare global {
  interface Window { nextRejectedRender: Promise<void>; fixtureSocket?: WebSocket }
}

async function bundle() {
  return (await browserAssets()).brainstorming;
}
const html = `<div class="options"><div id="a" data-choice="a"><span>Alpha</span></div><button id="b" data-choice="b">Beta</button></div>
<div class="cards"><div id="c" data-choice="c">Gamma<div data-multiselect><button id="d" data-choice="d">Delta</button></div></div></div>
<div data-multiselect><button id="e" data-choice="e">Echo</button><button id="f" data-choice="f">Foxtrot</button></div>
<button id="explicit" onclick="ui.choice('explicit')">Explicit</button><output id="stamp"></output><output id="count">0</output><button id="increment">Increment</button><script>let n=0;ui.text('stamp',String(Math.random()));ui.on('increment','click',()=>ui.text('count',++n));</script>`;
function publish(page: Page, id: string, source = html) {
  previewSession(page).publish({ channel: "brainstorming", screen: { id, title: id, html: source, assets: {} } });
}
async function ready(page: Page) {
  await browserExpect.poll(() => previewSession(page).ready("brainstorming")).toBe(true);
}
const frame = (page: Page) => page.frames().find(f => f !== page.mainFrame() && f.url() === "about:srcdoc")!;

test("idle expiration releases runtime and history without retrying the ended session", async () => {
  let now = 0;
  const session = await startSession(crypto.randomUUID(), () => {}, { now: () => now, browserAssets: { brainstorming: await bundle() } });
  try {
    await withPreview(async page => {
      session.publish({ channel: "brainstorming", screen: { id: "idle", title: "Idle", html, assets: {} } });
      await browserExpect.poll(() => session.ready("brainstorming")).toBe(true);
      expect(page.workers()).toHaveLength(1);
      await page.clock.install();
      let reconnects = 0; page.on("websocket", () => reconnects++);
      now = 4 * 60 * 60 * 1000;
      expect(await session.healthy()).toBe(false);
      await browserExpect(page.locator("iframe")).toHaveCount(0);
      await browserExpect(page.locator("#screens option")).toHaveCount(0);
      await browserExpect.poll(() => page.workers().length).toBe(0);
      await page.clock.fastForward(2000);
      expect(reconnects).toBe(0);
    }, { channel: "brainstorming", url: session.url("brainstorming") });
  } finally { await session.stop(); }
}, 20000);

for (const selected of [true, false]) {
  test(`disconnected ${selected ? "selection" : "empty snapshot"} is replayed only after same-screen readiness`, async () => {
    const events: Selection[] = [];
    await withPreview(async page => {
      await page.addInitScript(() => {
        const Native = WebSocket;
        window.WebSocket = class extends Native {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols); window.fixtureSocket = this;
          }
        };
      });
      await page.reload(); publish(page, "reconnect"); await ready(page);
      await browserExpect.poll(() => page.evaluate(() => window.fixtureSocket?.readyState)).toBe(1);
      await page.clock.install(); await page.clock.pauseAt(new Date());
      const stamp = await frame(page).locator("#stamp").textContent();
      if (!selected) {
        await frame(page).locator("#a").click();
        await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(["a"]);
      }
      await page.evaluate(() => window.fixtureSocket!.close(4000));
      await browserExpect.poll(() => previewSession(page).ready("brainstorming")).toBe(false);
      await frame(page).locator("#a").click();
      await browserExpect(frame(page).locator("#a")).toHaveAttribute("aria-pressed", String(selected));
      await page.clock.fastForward(1000);
      await ready(page);
      await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(selected ? ["a"] : []);
      expect(await frame(page).locator("#stamp").textContent()).toBe(stamp);
      expect(page.workers()).toHaveLength(1);
      await page.evaluate(() => window.fixtureSocket!.close(4000));
      await browserExpect.poll(() => previewSession(page).ready("brainstorming")).toBe(false);
      await frame(page).locator("#b").click();
      await browserExpect(frame(page).locator("#b")).toHaveAttribute("aria-pressed", "true");
      publish(page, "replacement"); await page.clock.fastForward(1000); await ready(page);
      await frame(page).locator("#e").click();
      await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(["e"]);
      expect(events.some(event => event.screenId === "replacement" && event.selectedChoices.includes("b"))).toBe(false);
    }, { channel: "brainstorming", bundle: await bundle(), onSelection: event => events.push(event) });
  }, 20000);
}

test("data-choice groups, nested choices, keyboard, focus and explicit VM feedback", async () => {
  const events: Selection[] = [];
  await withPreview(async page => {
    page.setDefaultTimeout(3000);
    publish(page, "one"); await ready(page);
    const f = frame(page);
    expect(await f.locator("#a").getAttribute("role")).toBe("button");
    await f.locator("#a").focus();
    await f.locator("#a").press("Enter");
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(["a"]);
    expect(await f.locator("#a").evaluate(node => getComputedStyle(node).outlineStyle)).not.toBe("none");
    await f.locator("#a").press("Space");
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual([]);
    await f.locator("#b").press("Enter");
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(["b"]);
    expect(events.filter(e => e.choice === "b")).toHaveLength(1);
    await browserExpect(f.locator('#b')).toHaveAttribute('aria-pressed', 'true');
    await f.locator("#c").click({ position: { x: 5, y: 5 } });
    await f.locator("#d").click();
    await f.locator("#e").click(); await f.locator("#f").click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(["b", "c", "d", "e", "f"]);
    await f.locator("#explicit").click();
    await browserExpect.poll(() => events.at(-1)?.choice).toBe("explicit");
    expect(previewExternalRequests(page)).toEqual([]);
  }, { channel: "brainstorming", bundle: await bundle(), onSelection: e => events.push(e) });
}, 20000);

test("archives never rerun scripts, active return keeps runtime and other channel is independent", async () => {
  const events: Selection[] = [];
  await withPreview(async page => {
    page.setDefaultTimeout(3000);
    publish(page, "one"); await ready(page);
    await frame(page).locator("#a").click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(["a"]);
    const stamp = await frame(page).locator('#stamp').textContent();
    publish(page, "one"); await ready(page);
    expect(await frame(page).locator('#stamp').textContent()).toBe(stamp);
    publish(page, "two"); await ready(page);
    await frame(page).locator("#b").click();
    await frame(page).locator("#increment").click();
    await browserExpect(frame(page).locator("#count")).toHaveText("1");
    previewSession(page).publish({ channel: "diagrams", items: [] });
    await browserExpect(frame(page).locator("#count")).toHaveText("1");
    await page.locator("#screens").selectOption("one");
    await browserExpect(page.locator("#archive iframe")).toBeVisible();
    const archived = page.frames().find(f => f !== page.mainFrame() && f !== frame(page) && f.url() === "about:srcdoc")!;
    await browserExpect(archived.locator("#a")).toHaveClass(/selected/);
    expect(await archived.locator('#stamp').textContent()).toBe(stamp);
    await browserExpect(archived.locator('#a')).toHaveAttribute('aria-pressed', 'true');
    expect(await archived.locator("#b").isDisabled()).toBe(true);
    await page.locator("#latest").click();
    await browserExpect(page.locator("#live")).toBeVisible();
    await frame(page).locator("#increment").click();
    await browserExpect(frame(page).locator("#count")).toHaveText("2");
    await browserExpect(frame(page).locator("#b")).toHaveClass(/selected/);
    previewSession(page).clear("brainstorming");
    await browserExpect(page.locator("iframe")).toHaveCount(0);
    await browserExpect(page.locator("#screens option")).toHaveCount(0);
    expect(previewExternalRequests(page)).toEqual([]);
  }, { channel: "brainstorming", bundle: await bundle(), onSelection: e => events.push(e) });
}, 20000);

test("refresh restores the screen's selection before the next group toggle", async () => {
  const events: Selection[] = [];
  await withPreview(async page => {
    page.setDefaultTimeout(3000);
    publish(page, 'refresh'); await ready(page);
    await frame(page).locator('#a').click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(['a']);
    await page.reload(); await ready(page);
    await browserExpect(page.locator('#live iframe')).toHaveCount(1);
    await browserExpect(frame(page).locator('#a')).toHaveClass(/selected/);
    await frame(page).locator('#b').click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(['b']);
  }, { channel: 'brainstorming', bundle: await bundle(), onSelection: event => events.push(event) });
}, 20000);

test('clear releases a pending VM immediately and late cleanup cannot kill its replacement', async () => {
  await withPreview(async page => {
    page.setDefaultTimeout(3000);
    const gate = Promise.withResolvers<void>();
    const workers = new Set();
    let requested = false;
    page.on('worker', worker => { workers.add(worker); worker.on('close', () => workers.delete(worker)); });
    await page.route('**/emscripten-module.wasm', async route => {
      if (!requested) { requested = true; await gate.promise; }
      await route.continue().catch(() => {});
    });
    try {
      publish(page, 'pending');
      await browserExpect.poll(() => requested).toBe(true);
      expect(workers.size).toBe(1);
      previewSession(page).clear('brainstorming');
      await browserExpect(page.locator('#screens option')).toHaveCount(0);
      await browserExpect.poll(() => workers.size, { timeout: 1500 }).toBe(0);
      publish(page, 'replacement'); await ready(page);
      gate.resolve();
      await frame(page).locator('#increment').click();
      await browserExpect(frame(page).locator('#count')).toHaveText('1');
      expect(workers.size).toBe(1);
    } finally { gate.resolve(); }
  }, { channel: 'brainstorming', bundle: await bundle() });
}, 20000);

test('one activation reports one DOM-ordered snapshot and custom keys respect repeat and modifiers', async () => {
  const events: Selection[] = [];
  await withPreview(async page => {
    page.setDefaultTimeout(3000);
    publish(page, 'keys'); await ready(page);
    const f = frame(page);
    await f.locator('#a').click();
    await browserExpect.poll(() => events.length).toBe(1);
    await f.locator('#b').click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(['b']);
    expect(events).toHaveLength(2);
    await f.locator('#f').click(); await f.locator('#e').click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(['b', 'e', 'f']);
    await f.locator('#a').focus();
    await f.locator('#a').press('Control+Enter');
    await page.keyboard.down('Enter'); await page.keyboard.down('Enter'); await page.keyboard.up('Enter');
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(['a', 'e', 'f']);
    expect(events).toHaveLength(5);
    await browserExpect(f.locator('#a')).toHaveAttribute('aria-pressed', 'true');
    await browserExpect(f.locator('#b')).toHaveAttribute('aria-pressed', 'false');
  }, { channel: 'brainstorming', bundle: await bundle(), onSelection: event => events.push(event) });
}, 20000);

test('duplicate IDs stop visibly, malformed full documents stay inert and a later screen recovers', async () => {
  const events: Selection[] = [];
  await withPreview(async page => {
    page.setDefaultTimeout(3000);
    publish(page, 'duplicate', '<button id="same">First</button><button id="same">Second</button>');
    await browserExpect(page.locator('[role=alert]')).toHaveText(/Duplicate element ID/);
    publish(page, 'safe', '<!doctype html><html><head><style>@import "https://blocked.invalid/theme.css";</style></head><body><img src="https://blocked.invalid/image"><button id="answer" data-choice="answer">Answer</button><script>ui.on("answer","click",()=>{try{parent.document.body.remove()}catch{}})</script></body></html>');
    await ready(page);
    await frame(page).locator('#answer').click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(['answer']);
    expect(previewExternalRequests(page)).toEqual([]);
    await browserExpect(page.locator('#screens')).toBeVisible();
    publish(page, 'literal', '<button id="literal" data-choice="&lt;/script&gt;&lt;script&gt;ui.choice(123)&lt;/script&gt;">Literal choice</button>');
    await ready(page);
    await frame(page).locator('#literal').click({ timeout: 1500 });
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(['</script><script>ui.choice(123)</script>']);
  }, { channel: 'brainstorming', bundle: await bundle(), onSelection: event => events.push(event) });
}, 20000);

test('zoom numeric labels fit the native control at 490px', async () => {
  await withPreview(async page => {
    await page.setViewportSize({ width: 490, height: 800 });
    publish(page, 'zoom-labels', '<p>Scale preview</p>'); await ready(page);
    for (const [value, label] of [['1', '100%'], ['1.25', '125%'], ['1.5', '150%']]) {
      await page.locator('#zoom').selectOption(value!);
      const space = await page.locator('#zoom').evaluate(node => {
        const select = node as HTMLSelectElement;
        const style = getComputedStyle(select);
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d')!; context.font = style.font;
        return { available: select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 24, text: context.measureText(select.selectedOptions[0]!.text).width };
      });
      if (process.env.VISUAL_COMPARE_SCREENSHOTS) await page.screenshot({ path: `${process.env.VISUAL_COMPARE_SCREENSHOTS}/zoom-narrow-${label}.png` });
      expect(space.available).toBeGreaterThanOrEqual(space.text);
      expect(await page.locator('#zoom').evaluate(node => (node as HTMLSelectElement).selectedOptions[0]!.text)).toBe(label!);
    }
  }, { channel: 'brainstorming', bundle: await bundle() });
}, 20000);

test('screen history evicts old snapshots without discarding the live screen', async () => {
  await withPreview(async page => {
    page.setDefaultTimeout(3000);
    for (let index = 0; index < 22; index++) {
      publish(page, `version-${index}`, `<button id="choice" data-choice="keep">Version ${index}</button>`);
      await ready(page);
    }
    const ids = await page.locator('#screens option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value));
    expect(ids).toEqual(Array.from({ length: 20 }, (_, index) => `version-${index + 2}`));
    await page.locator('#screens').selectOption('version-2');
    await browserExpect(page.locator('#archive iframe')).toBeVisible();
    await page.locator('#latest').click();
    await browserExpect(frame(page).locator('#choice')).toHaveText('Version 21');
  }, { channel: 'brainstorming', bundle: await bundle() });
}, 20000);

test('snapshot serialization failure cannot prevent clear or the next valid screen', async () => {
  await withPreview(async page => {
    page.setDefaultTimeout(3000);
    // VM выдаёт ограниченные порции через собственный таймер, ждём сигнал ready, не задержку Bun
    const outputs = Array.from({ length: 900 }, (_, index) => `<output id="output-${index}"></output>`).join('');
    publish(page, 'expansion', `<output id="done"></output>${outputs}<script>let i=0;const timer=setInterval(()=>{for(let n=0;n<64&&i<900;n++)ui.text('output-'+i++,'&'.repeat(4096));if(i===900){clearInterval(timer);ui.text('done','ready')}},10);</script>`);
    await ready(page);
    await browserExpect(frame(page).locator('#done')).toHaveText('ready');
    previewSession(page).clear('brainstorming');
    await browserExpect(page.locator('iframe')).toHaveCount(0);
    publish(page, 'recovered'); await ready(page);
    await frame(page).locator('#increment').click();
    await browserExpect(frame(page).locator('#count')).toHaveText('1');
  }, { channel: 'brainstorming', bundle: await bundle() });
}, 20000);

test('refresh restores a large multiselect without exhausting the VM operation queue', async () => {
  const events: Selection[] = [];
  await withPreview(async page => {
    page.setDefaultTimeout(3000);
    const choices = Array.from({ length: 128 }, (_, index) => `<button id="many-${index}" data-choice="many-${index}">${index}</button>`).join('');
    publish(page, 'many', `<div data-multiselect>${choices}</div><output id="boot"></output><button id="all">All</button><script>ui.text('boot','initialized');ui.on('all','click',()=>{for(let i=0;i<128;i++)ui.choice('many-'+i)});</script>`);
    await ready(page);
    await frame(page).locator('#all').click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices.length).toBe(128);
    await page.reload(); await ready(page);
    await browserExpect(page.locator('[role=alert]')).toHaveCount(0);
    await browserExpect(frame(page).locator('#boot')).toHaveText('initialized');
    await frame(page).locator('#many-127').click({ timeout: 1500 });
    await browserExpect.poll(() => events.at(-1)?.selectedChoices.length).toBe(127);
    expect(events.at(-1)?.selectedChoices.includes('many-127')).toBe(false);
  }, { channel: 'brainstorming', bundle: await bundle(), onSelection: event => events.push(event) });
}, 20000);

for (const action of ['clear', 'replacement']) {
  test(`first snapshot failure still permits ${action} and recovery`, async () => {
    await withPreview(async page => {
      page.setDefaultTimeout(3000);
      const png = new Uint8Array(1024 * 1024);
      png.set(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS1sAAAAASUVORK5CYII=', 'base64'));
      const images = '<img src="asset:pixel">'.repeat(11);
      const outputs = Array.from({ length: 128 }, (_, index) => `<output id="initial-${index}"></output>`).join('');
      previewSession(page).publish({ channel: 'brainstorming', screen: {
        id: 'first-failure', title: 'First snapshot failure', assets: { pixel: png },
        html: `${images}${outputs}<script>for(let i=0;i<128;i++)ui.text('initial-'+i,'&'.repeat(4096));</script>`,
      } });
      await ready(page);
      await browserExpect(page.locator('#status')).toHaveText(/Archive unavailable/);
      await browserExpect(page.locator('[role=alert]')).toHaveText(/Normalized markup size limit/);
      if (action === 'clear') {
        previewSession(page).clear('brainstorming');
        await browserExpect(page.locator('iframe')).toHaveCount(0);
      }
      publish(page, 'after-first-failure');
      await ready(page);
      await frame(page).locator('#increment').click();
      await browserExpect(frame(page).locator('#count')).toHaveText('1');
      expect(previewExternalRequests(page)).toEqual([]);
    }, { channel: 'brainstorming', bundle: await bundle() });
  }, 20000);
}

test('single Astra percentage overflow has a stable fit baseline', async () => {
  await withPreview(async page => {
    publish(page, 'percent-single', '<div style="width:200%;height:800px;background:#165ccf">Percentage</div>'); await ready(page);
    await page.getByRole('combobox', {name:'Preview scale'}).selectOption('fit');
    await browserExpect.poll(() => frame(page).evaluate(() => innerWidth)).toBeGreaterThan(800);
    for (let n = 0; n < 8; n++) {
      await frame(page).evaluate(() => (() => { const painted = Promise.withResolvers<void>(); requestAnimationFrame(() => requestAnimationFrame(painted.resolve)); return painted.promise; })());
      expect(await frame(page).evaluate(() => innerWidth)).toBeLessThan(1100);
    }
  }, {channel:'brainstorming',bundle:await bundle()});
}, 20000);

test('single Astra fixed width fit exposes both edges', async () => {
  await withPreview(async page => {
    publish(page, 'fixed-single', '<div style="width:1200px;height:900px;background:#165ccf">Astra fixed</div>'); await ready(page);
    await page.getByRole('combobox', { name: 'Preview scale' }).selectOption('fit');
    await browserExpect.poll(() => frame(page).evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const box = (await page.locator('#live iframe').boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(490);
  }, { channel: 'brainstorming', bundle: await bundle() });
}, 20000);

for (const colorScheme of ['light', 'dark'] as const) {
  test(`single Astra styles and fill ${colorScheme}`, async () => {
    await withPreview(async page => {
      await page.setViewportSize({ width: 1280, height: 360 });
      publish(page, 'astra', `<style>.catalog{--blue:#165ccf;--line:#dce3ee;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:12px}.product{border:1px solid var(--line);padding:12px}.cta{background:var(--blue);color:white;padding:12px;border:0}</style><h1>Astra catalog</h1><div class="catalog"><article class="product"><h2>Atlas</h2><p>Local synthetic product</p><button id="cta" class="cta">Add to catalog</button></article><article class="product"><h2>Orbit</h2><p>Another synthetic product</p></article></div>`); await ready(page);
      await browserExpect(frame(page).locator('#cta')).toHaveCSS('background-color', 'rgb(22, 92, 207)');
      const box = (await page.locator('#live iframe').boundingBox())!;
      expect(Math.abs(360 - box.y - box.height)).toBeLessThan(16);
      await browserExpect(page.getByRole('combobox', { name: 'Preview scale' })).toHaveValue('1');
      if (process.env.VISUAL_COMPARE_SCREENSHOTS) {
        await page.setViewportSize({ width: 1100, height: 800 });
        await browserExpect.poll(async () => (await page.locator('#live iframe').boundingBox())!.height).toBeGreaterThan(600);
        await page.screenshot({ path: `${process.env.VISUAL_COMPARE_SCREENSHOTS}/single-astra-${colorScheme}.png` });
        await page.setViewportSize({ width: 490, height: 800 });
        await page.screenshot({ path: `${process.env.VISUAL_COMPARE_SCREENSHOTS}/single-astra-narrow-${colorScheme}.png` });
      }
      expect(previewExternalRequests(page)).toEqual([]);
    }, { channel: 'brainstorming', bundle: await bundle(), colorScheme });
  }, 20000);
}

test('consecutive rejected screens cannot accumulate unbounded empty history records', async () => {
  await withPreview(async page => {
    page.setDefaultTimeout(3000);
    await browserExpect(page.locator('#live')).toHaveCount(1);
    for (let index = 0; index < 21; index++) {
      await page.evaluate(() => {
        const rendered = Promise.withResolvers<void>();
        window.nextRejectedRender = rendered.promise;
        const observer = new MutationObserver(() => { observer.disconnect(); rendered.resolve(); });
        observer.observe(document.querySelector('#live')!, { childList: true });
      });
      publish(page, `rejected-${index}`, '<button id="same">First</button><button id="same">Second</button>');
      await page.evaluate(() => window.nextRejectedRender);
      await browserExpect(page.locator('[role=alert]')).toHaveText(/Duplicate element ID/);
    }
    expect(await page.locator('#screens option').count()).toBeLessThanOrEqual(20);
    publish(page, 'after-rejections'); await ready(page);
    await frame(page).locator('#increment').click();
    await browserExpect(frame(page).locator('#count')).toHaveText('1');
  }, { channel: 'brainstorming', bundle: await bundle() });
}, 20000);
