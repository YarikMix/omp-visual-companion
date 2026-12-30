import { expect, test } from 'bun:test';
import { expect as browserExpect, type Page } from '@playwright/test';
import { browserAssets } from '../src/assets';
import { withPreview, previewSession, previewExternalRequests } from './browser';
import type { Selection } from '../src/wire';
import { startSession } from '../src/session';

declare global {
  interface Window { eighthPending?: boolean; releaseEighth?: () => void; loadingSelection?: string[]; loadingReady?: boolean; finishFullscreen(success: boolean): Promise<void>; releaseVotes?: () => void; voteInitializers?: (() => void)[] }
}

const variants = (count = 8) => Array.from({ length: count }, (_, index) => ({
  id: `v${index + 1}`, title: index === 7 ? 'Variant eight with a very long accessible title '.repeat(4) : `Variant ${index + 1}`,
  html: `<style>body{background:${index % 2 ? '#ddeeff' : '#ffeedd'}}</style><button id="increment">Increment</button><output id="count">0</output><button id="inside" data-choice="inside">Inside</button><script>let n=0;ui.on('increment','click',()=>ui.text('count',++n));ui.on('inside','click',()=>ui.choice('inside'));</script>`,
}));
function publish(page: Page, id = 'set', count = 8) {
  previewSession(page).publish({ channel: 'brainstorming', screen: { id, title: id, variants: variants(count), assets: {} } });
}
async function screenshot(page: Page, name: string) {
  if (process.env.VISUAL_COMPARE_SCREENSHOTS) await page.screenshot({ path: `${process.env.VISUAL_COMPARE_SCREENSHOTS}/${name}.png` });
}
const scrollRatio = (page: Page, id: string) => inside(page, id).locator('body').evaluate(() => {
  const root = document.scrollingElement!;
  return root.scrollTop / Math.max(1, root.scrollHeight - root.clientHeight);
});

async function wheelVariant(page: Page, id: string, delta: number) {
  const box = (await panel(page, id).locator('.comparison-viewport').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, delta);
}

const ready = (page: Page) => browserExpect.poll(() => previewSession(page).ready('brainstorming')).toBe(true);
const panel = (page: Page, id: string) => page.locator(`#live [data-variant="${id}"]`);
const inside = (page: Page, id: string) => panel(page, id).frameLocator('iframe');
async function preview(run: (page: Page) => Promise<void>, events: Selection[] = []) {
  await withPreview(run, { channel: 'brainstorming', bundle: (await browserAssets()).brainstorming, onSelection: event => events.push(event) });
}

test('compare any two of eight without voting', async () => {
  const events: Selection[] = [];
  await preview(async page => {
    page.setDefaultTimeout(3000);
    publish(page); await ready(page);
    await browserExpect(page.locator('#live iframe:visible')).toHaveCount(2);
    await screenshot(page, 'compare-narrow-two-of-eight');
    const left = (await panel(page, 'v1').boundingBox())!;
    const right = (await panel(page, 'v2').boundingBox())!;
    expect(Math.abs(left.y - right.y)).toBeLessThan(1); expect(right.x).toBeGreaterThan(left.x);
    await inside(page, 'v1').locator('#increment').click();
    await browserExpect(inside(page, 'v1').locator('#count')).toHaveText('1');
    await browserExpect(inside(page, 'v2').locator('#count')).toHaveText('0');
    expect(await inside(page, 'v1').locator('body').evaluate(node => getComputedStyle(node).backgroundColor)).not.toBe(await inside(page, 'v2').locator('body').evaluate(node => getComputedStyle(node).backgroundColor));
    await inside(page, 'v1').locator('#inside').click();
    await panel(page, 'v2').getByRole('combobox').selectOption('v8');
    await panel(page, 'v8').getByRole('button', { name: 'Pin', exact: true }).click();
    await page.setViewportSize({ width: 1100, height: 800 });
    await browserExpect(page.locator('#live iframe:visible')).toHaveCount(3);
    expect((await panel(page, 'v8').boundingBox())!.x).toBeLessThan((await panel(page, 'v1').boundingBox())!.x);
    await panel(page, 'v1').getByRole('button', { name: 'Solo', exact: true }).click();
    await browserExpect(page.locator('#live iframe:visible')).toHaveCount(1);
    await page.getByRole('button', { name: 'Back to comparison' }).click();
    await browserExpect(inside(page, 'v1').locator('#count')).toHaveText('1');
    expect(events).toEqual([]);
    await panel(page, 'v8').getByRole('button', { name: 'Choose', exact: true }).press('Enter');
    await browserExpect.poll(() => events).toEqual([{ screenId: 'set', selectedChoices: ['v8'] }]);
    await panel(page, 'v8').getByRole('button', { name: 'Choose', exact: true }).press('Space');
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual([]);
    await panel(page, 'v8').getByRole('heading').focus();
    expect(await panel(page, 'v8').getByRole('heading').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await panel(page, 'v8').getByRole('button', { name: 'Choose', exact: true }).focus();
    await page.setViewportSize({ width: 1280, height: 360 });
    await browserExpect.poll(async () => {
      const box = (await page.locator('#live iframe:visible').first().boundingBox())!;
      return Math.abs(360 - box.y - box.height);
    }).toBeLessThan(16);
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(360);
    expect(previewExternalRequests(page)).toEqual([]);
  }, events);
}, 20000);

test('compare selection survives reconnect and history is inert', async () => {
  const events: Selection[] = [];
  await preview(async page => {
    page.setDefaultTimeout(3000);
    previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'single', title: 'Single', html: '<p>Single</p>', assets: {} } }); await ready(page);
    publish(page); await ready(page);
    await panel(page, 'v2').getByRole('combobox').selectOption('v8');
    await panel(page, 'v8').getByRole('button', { name: 'Choose', exact: true }).click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(['v8']);
    await page.reload(); await ready(page);
    await browserExpect(page.locator('#live .comparison-selection')).toContainText('Variant eight');
    expect(page.workers()).toHaveLength(8);
    await inside(page, 'v1').locator('#increment').click();
    previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'last', title: 'Last', html: '<button id="last">Last</button>', assets: {} } }); await ready(page);
    await page.locator('#screens').selectOption('set');
    await browserExpect(page.locator('#archive iframe:visible')).toHaveCount(2);
    await page.locator('#archive [data-variant="v2"]').getByRole('combobox').selectOption('v8');
    await browserExpect(page.locator('#archive .comparison-selection')).toContainText('Variant eight');
    expect(await page.locator('#archive [data-variant="v8"]').getByRole('button', { name: 'Choose', exact: true }).isDisabled()).toBe(true);
    expect(page.workers()).toHaveLength(1);
    expect(events).toHaveLength(1);
    await page.locator('#latest').click();
    await browserExpect(page.locator('#live iframe')).toHaveCount(1);
    expect(previewExternalRequests(page)).toEqual([]);
  }, events);
}, 20000);

test('compare partial initialization never becomes ready', async () => {
  await preview(async page => {
    page.setDefaultTimeout(3000);
    await page.addInitScript(() => {
      const Native = Worker;
      window.Worker = class extends Native {
        postMessage(message: { type?: string; scripts?: string[] }, options?: Transferable[] | StructuredSerializeOptions) {
          const send = () => {
            if (Array.isArray(options)) super.postMessage(message, options);
            else super.postMessage(message, options);
          };
          if (message.type === 'init' && message.scripts?.some(script => script.includes('eighth failed'))) {
            window.eighthPending = true;
            window.releaseEighth = send;
          } else send();
        }
      };
    });
    await page.reload();
    const set = variants(); set[7]!.html += '<script>throw new Error("eighth failed")</script>';
    previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'broken', title: 'Broken', variants: set, assets: {} } });
    await browserExpect.poll(() => page.evaluate(() => window.eighthPending)).toBe(true);
    await inside(page, 'v1').locator('#increment').click();
    await browserExpect(inside(page, 'v1').locator('#count')).toHaveText('1');
    expect(previewSession(page).ready('brainstorming')).toBe(false);
    await page.evaluate(() => window.releaseEighth!());
    await browserExpect(page.locator('#live [role=alert]')).toContainText('eighth failed');
    expect(previewSession(page).ready('brainstorming')).toBe(false);
    await browserExpect.poll(() => page.workers().length).toBe(0);
    await browserExpect(page.locator('#live iframe')).toHaveCount(0);
    publish(page, 'recovered', 2); await ready(page);
    previewSession(page).clear('brainstorming');
    await browserExpect(page.locator('iframe')).toHaveCount(0);
    await browserExpect.poll(() => page.workers().length).toBe(0);
  });
}, 20000);

test('three variants fill three equal columns at desktop width', async () => {
  await preview(async page => {
    await page.setViewportSize({ width: 1100, height: 800 }); publish(page, 'three', 3); await ready(page);
    await browserExpect(page.locator('#live iframe:visible')).toHaveCount(3);
    const first = (await panel(page, 'v1').boundingBox())!;
    const middle = (await panel(page, 'v2').boundingBox())!;
    const last = (await panel(page, 'v3').boundingBox())!;
    expect(Math.abs(first.width - last.width)).toBeLessThan(1);
    expect(Math.abs(first.y - last.y)).toBeLessThan(1);
    expect(middle.x).toBeGreaterThan(first.x); expect(last.x).toBeGreaterThan(middle.x);
    await screenshot(page, 'compare-three-options');
  });
}, 20000);

test('offline comparison feedback replays once without resetting layout or local state', async () => {
  const events: Selection[] = [];
  await preview(async page => {
    await page.addInitScript(() => {
      const Native = WebSocket;
      window.WebSocket = class extends Native {
        constructor(url: string | URL, protocols?: string | string[]) { super(url, protocols); window.fixtureSocket = this; }
      };
    });
    await page.reload(); publish(page); await ready(page);
    await inside(page, 'v1').locator('#increment').click();
    await panel(page, 'v2').getByRole('combobox').selectOption('v8');
    await page.clock.install(); await page.clock.pauseAt(new Date());
    await page.evaluate(() => window.fixtureSocket!.close(4000));
    await browserExpect.poll(() => previewSession(page).ready('brainstorming')).toBe(false);
    await panel(page, 'v8').getByRole('button', { name: 'Choose', exact: true }).click();
    await page.clock.fastForward(1000); await ready(page);
    await browserExpect.poll(() => events).toEqual([{ screenId: 'set', selectedChoices: ['v8'] }]);
    await browserExpect(panel(page, 'v8').getByRole('button', { name: 'Choose', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await browserExpect(inside(page, 'v1').locator('#count')).toHaveText('1');
    expect(page.workers()).toHaveLength(8);
    await page.evaluate(() => window.fixtureSocket!.close(4000));
    await browserExpect.poll(() => previewSession(page).ready('brainstorming')).toBe(false);
    await page.getByRole('button', { name: 'Clear selection', exact: true }).click();
    await page.clock.fastForward(1000); await ready(page);
    await browserExpect.poll(() => events).toEqual([{ screenId: 'set', selectedChoices: ['v8'] }, { screenId: 'set', selectedChoices: [] }]);
  }, events);
}, 20000);

test('hidden choice survives pin resize solo swapping and live history return', async () => {
  const events: Selection[] = [];
  await preview(async page => {
    await page.setViewportSize({ width: 1100, height: 800 }); publish(page); await ready(page);
    await panel(page, 'v3').getByRole('button', { name: 'Choose', exact: true }).click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(['v3']);
    await panel(page, 'v1').getByRole('button', { name: 'Pin', exact: true }).click();
    await page.setViewportSize({ width: 490, height: 800 });
    await browserExpect(panel(page, 'v3')).toBeHidden();
    await browserExpect(page.locator('.comparison-selection')).toHaveText('Selected: Variant 3');
    await panel(page, 'v2').getByRole('combobox').selectOption('v8');
    await panel(page, 'v8').getByRole('button', { name: 'Solo', exact: true }).click();
    await panel(page, 'v8').getByRole('combobox').selectOption('v4');
    await browserExpect(page.locator('#live iframe:visible')).toHaveCount(1);
    await browserExpect(panel(page, 'v4')).toBeVisible();
    await page.getByRole('button', { name: 'Back to comparison' }).click();
    await browserExpect(panel(page, 'v1')).toBeVisible();
    await browserExpect(panel(page, 'v8')).toBeVisible();
    await page.setViewportSize({ width: 1100, height: 800 });
    await browserExpect(panel(page, 'v3')).toBeVisible();
    await panel(page, 'v8').getByRole('combobox').selectOption('v3');
    expect((await panel(page, 'v3').boundingBox())!.x).toBeLessThan((await panel(page, 'v8').boundingBox())!.x);
    expect(events).toEqual([{ screenId: 'set', selectedChoices: ['v3'] }]);
    await page.getByRole('button', { name: 'Clear selection', exact: true }).click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual([]);
  }, events);
}, 20000);

test('invalid eighth fragment is rejected before creating any VM', async () => {
  await preview(async page => {
    let workers = 0; page.on('worker', () => workers++);
    const set = variants(); set[7]!.html = '<p id="duplicate">A</p><p id="duplicate">B</p>';
    previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'invalid', title: 'Invalid', variants: set, assets: {} } });
    await browserExpect(page.locator('#live [role=alert]')).toContainText(/duplicate element ID/i);
    expect(workers).toBe(0); expect(previewSession(page).ready('brainstorming')).toBe(false);
    await browserExpect(page.locator('iframe')).toHaveCount(0);
  });
}, 20000);

for (const action of ['clear', 'replacement', 'close'] as const) {
  test(`comparison ${action} releases every pending VM`, async () => {
    await preview(async page => {
      const gate = Promise.withResolvers<void>();
      let requested = false;
      await page.route('**/emscripten-module.wasm', async route => {
        requested = true; await gate.promise; await route.continue().catch(() => {});
      });
      try {
        publish(page, 'pending');
        await browserExpect.poll(() => requested).toBe(true);
        if (action === 'close') await previewSession(page).stop();
        else if (action === 'clear') previewSession(page).clear('brainstorming');
        else previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'next', title: 'Next', html: '<output id="alive">Alive</output>', assets: {} } });
        if (action === 'replacement') {
          await browserExpect(page.locator('#live iframe')).toHaveCount(1);
          await browserExpect.poll(() => page.workers().length).toBe(1);
        } else {
          await browserExpect.poll(() => page.workers().length).toBe(0);
          await browserExpect(page.locator('iframe')).toHaveCount(0);
        }
        gate.resolve();
        if (action === 'replacement') {
          await ready(page);
          await browserExpect(page.locator('#live').frameLocator('iframe').locator('#alive')).toHaveText('Alive');
        }
      } finally { gate.resolve(); }
    });
  }, 20000);
}

test('later VM failure is isolated from its comparison neighbors', async () => {
  await preview(async page => {
    const set = variants(2); set[0]!.html += '<button id="fail">Fail</button><script>ui.on("fail","click",()=>{throw new Error("local failure")})</script>';
    previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'late', title: 'Late', variants: set, assets: {} } }); await ready(page);
    await inside(page, 'v1').locator('#fail').click();
    await browserExpect(panel(page, 'v1').getByRole('alert')).toContainText('local failure');
    await inside(page, 'v2').locator('#increment').click();
    await browserExpect(inside(page, 'v2').locator('#count')).toHaveText('1');
    expect(page.workers()).toHaveLength(1);
  });
}, 20000);

test('comparison expiration releases all runtimes and archived frames', async () => {
  let now = 0;
  const session = await startSession(crypto.randomUUID(), () => {}, { now: () => now, browserAssets: { brainstorming: (await browserAssets()).brainstorming } });
  try {
    await withPreview(async page => {
      session.publish({ channel: 'brainstorming', screen: { id: 'expiring', title: 'Expiring', variants: variants(), assets: {} } });
      await browserExpect.poll(() => session.ready('brainstorming')).toBe(true);
      expect(page.workers()).toHaveLength(8);
      now = 4 * 60 * 60 * 1000; expect(await session.healthy()).toBe(false);
      await browserExpect(page.locator('iframe')).toHaveCount(0);
      await browserExpect.poll(() => page.workers().length).toBe(0);
      await browserExpect(page.locator('#screens option')).toHaveCount(0);
    }, { channel: 'brainstorming', url: session.url('brainstorming') });
  } finally { await session.stop(); }
}, 20000);

test('CSS filtering summary follows live and archived screen metadata', async () => {
  await preview(async page => {
    previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'filtered', title: 'Filtered', variants: [
      { id: 'a', title: 'A', html: '<p style="filter:blur(1px)">A</p>' },
      { id: 'b', title: 'B', html: '<p>B</p>' },
    ], assets: {} } }); await ready(page);
    await browserExpect(page.locator('#css-summary')).toHaveText('Filtered CSS declarations: 1');
    publish(page, 'clean', 2); await ready(page);
    await browserExpect(page.locator('#css-summary')).toHaveText('');
    await page.locator('#screens').selectOption('filtered');
    await browserExpect(page.locator('#archive iframe:visible')).toHaveCount(2);
    await browserExpect(page.locator('#css-summary')).toHaveText('Filtered CSS declarations: 1');
    await page.locator('#latest').click();
    await browserExpect(page.locator('#css-summary')).toHaveText('');
  });
}, 20000);

for (const outcome of ['reject', 'abort'] as const) {
  test(`history at capacity preserves all accepted snapshots after comparison ${outcome}`, async () => {
    await preview(async page => {
      await page.addInitScript(() => {
        const Native = Worker;
        window.Worker = class extends Native {
          postMessage(message: { type?: string; scripts?: string[] }, options?: Transferable[] | StructuredSerializeOptions) {
            const send = () => { if (Array.isArray(options)) super.postMessage(message, options); else super.postMessage(message, options); };
            if (message.type === 'init' && message.scripts?.some(script => script.includes('eighth failed'))) {
              window.eighthPending = true; window.releaseEighth = send;
            } else send();
          }
        };
      });
      await page.reload();
      for (let index = 0; index < 20; index++) {
        previewSession(page).publish({ channel: 'brainstorming', screen: { id: `saved-${index}`, title: `Saved ${index}`, html: `<p id="saved">Saved ${index}</p>`, assets: {} } });
        await ready(page);
      }
      const saved = await page.locator('#screens option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value));
      const set = variants(); set[7]!.html += '<script>throw new Error("eighth failed")</script>';
      previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'pending-failure', title: 'Pending failure', variants: set, assets: {} } });
      await browserExpect.poll(() => page.evaluate(() => window.eighthPending)).toBe(true);
      expect(await page.locator('#screens option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value).filter(id => id.startsWith('saved-')))).toEqual(saved);
      if (outcome === 'reject') {
        await page.evaluate(() => window.releaseEighth!());
        await browserExpect(page.locator('#live [role=alert]')).toContainText('eighth failed');
        expect(await page.locator('#screens option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value))).toEqual(saved);
      } else {
        publish(page, 'replacement', 2); await ready(page);
        await browserExpect(page.locator('#screens option')).toHaveCount(20);
        expect(await page.locator('#screens option[value="pending-failure"]').count()).toBe(0);
        expect(await page.locator('#screens option[value="saved-0"]').count()).toBe(0);
      }
      await page.locator('#screens').selectOption(outcome === 'reject' ? 'saved-0' : 'saved-1');
      await browserExpect(page.locator('#archive').frameLocator('iframe').locator('#saved')).toHaveText(outcome === 'reject' ? 'Saved 0' : 'Saved 1');
    });
  }, 20000);
}

for (const atCapacity of [false, true]) {
  test(atCapacity ? 'oversized comparison snapshot preserves history at capacity and the working live set' : 'oversized comparison snapshot preserves the working live set without partial history', async () => {
    await preview(async page => {
      for (let index = 0; index < (atCapacity ? 20 : 0); index++) {
        previewSession(page).publish({ channel: 'brainstorming', screen: { id: `saved-${index}`, title: `Saved ${index}`, html: `<p id="saved">Saved ${index}</p>`, assets: {} } });
        await ready(page);
      }
      const saved = await page.locator('#screens option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value));
      const png = new Uint8Array(1024 * 1024);
      png.set(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS1sAAAAASUVORK5CYII=', 'base64'));
      const outputs = Array.from({ length: 128 }, (_, i) => `<output id="large-${i}"></output>`).join('');
      const set = variants().map((variant, index) => ({ ...variant, html: `${'<img src="asset:pixel">'.repeat(index < 3 ? 2 : 1)}${outputs}${variant.html}<script>for(let i=0;i<128;i++)ui.text('large-'+i,'&'.repeat(4096));</script>` }));
      previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'large', title: 'Large', variants: set, assets: { pixel: png } } }); await ready(page);
      await browserExpect(page.locator('#archive-note')).toContainText('snapshot size limit');
      expect(await page.locator('#screens option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value))).toEqual(saved);
      if (atCapacity) {
        await page.locator('#screens').selectOption('saved-0');
        await browserExpect(page.locator('#archive').frameLocator('iframe').locator('#saved')).toHaveText('Saved 0');
        await page.locator('#latest').click();
      }
      expect(page.workers()).toHaveLength(8);
      await page.getByRole('combobox', { name: 'Preview scale' }).selectOption('1');
      await inside(page, 'v1').locator('#increment').click();
      await browserExpect(inside(page, 'v1').locator('#count')).toHaveText('1');
      publish(page, 'small', 2); await ready(page);
      await browserExpect(page.locator('#screens option')).toHaveCount(atCapacity ? 20 : 1);
      if (atCapacity) {
        expect(await page.locator('#screens option[value="saved-0"]').count()).toBe(0);
        expect(await page.locator('#screens option[value="saved-1"]').count()).toBe(1);
      }
      expect(previewExternalRequests(page)).toEqual([]);
    });
  }, 20000);
}

test('current selection and clearing from another viewer update the shell without remounting', async () => {
  await preview(async page => {
    publish(page, 'shared', 2); await ready(page);
    await inside(page, 'v1').locator('#increment').click();
    const other = await page.context().newPage();
    try {
      await other.goto(page.url());
      await other.locator('[data-variant="v2"]').getByRole('button', { name: 'Choose', exact: true }).click();
      await browserExpect(panel(page, 'v2').getByRole('button', { name: 'Choose', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await other.getByRole('button', { name: 'Clear selection', exact: true }).click();
      await browserExpect(page.locator('.comparison-selection')).toHaveText('No variant selected');
      await browserExpect(inside(page, 'v1').locator('#count')).toHaveText('1');
      expect(page.workers()).toHaveLength(2);
    } finally { await other.close(); }
  });
}, 20000);

for (const clear of [false, true]) {
  test(`authoritative ${clear ? 'clear' : 'vote'} received during mounting is applied before readiness`, async () => {
    const events: Selection[] = [];
    await preview(async page => {
      publish(page, 'loading-selection', 2); await ready(page);
      if (clear) {
        await panel(page, 'v2').getByRole('button', { name: 'Choose', exact: true }).click();
        await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(['v2']);
      }
      const loading = await page.context().newPage();
      const gate = Promise.withResolvers<void>();
      let requested = false;
      try {
        await loading.addInitScript(() => {
          const Native = WebSocket;
          window.WebSocket = class extends Native {
            constructor(url: string | URL, protocols?: string | string[]) {
              super(url, protocols);
              this.addEventListener('message', event => {
                const frame = JSON.parse(String(event.data));
                if (frame.type === 'selection') window.loadingSelection = frame.selectedChoices;
              });
            }
            send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
              if (typeof data === 'string' && JSON.parse(data).type === 'ready') window.loadingReady = true;
              super.send(data);
            }
          };
        });
        await loading.route('**/emscripten-module.wasm', async route => {
          requested = true; await gate.promise; await route.continue().catch(() => {});
        });
        await loading.goto(page.url());
        await browserExpect.poll(() => requested).toBe(true);
        expect(await loading.evaluate(() => window.loadingReady)).not.toBe(true);
        if (clear) await page.getByRole('button', { name: 'Clear selection', exact: true }).click();
        else await panel(page, 'v2').getByRole('button', { name: 'Choose', exact: true }).click();
        await browserExpect.poll(() => loading.evaluate(() => window.loadingSelection)).toEqual(clear ? [] : ['v2']);
        await browserExpect(panel(loading, 'v2').getByRole('button', { name: 'Choose', exact: true })).toBeDisabled();
        await browserExpect(loading.getByRole('button', { name: 'Clear selection', exact: true })).toBeDisabled();
        gate.resolve();
        await browserExpect.poll(() => loading.evaluate(() => window.loadingReady)).toBe(true);
        await browserExpect(panel(loading, 'v2').getByRole('button', { name: 'Choose', exact: true })).toHaveAttribute('aria-pressed', String(!clear));
        await browserExpect(loading.locator('.comparison-selection')).toHaveText(clear ? 'No variant selected' : 'Selected: Variant 2');
        expect(events).toEqual(clear ? [
          { screenId: 'loading-selection', selectedChoices: ['v2'] },
          { screenId: 'loading-selection', selectedChoices: [] },
        ] : [{ screenId: 'loading-selection', selectedChoices: ['v2'] }]);
      } finally { gate.resolve(); await loading.close(); }
    }, events);
  }, 20000);
}

test('comparison history evicts its twenty-first set and live return retains local state', async () => {
  await preview(async page => {
    for (let index = 0; index < 21; index++) { publish(page, `set-${index}`, 2); await ready(page); }
    const ids = await page.locator('#screens option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value));
    expect(ids).toEqual(Array.from({ length: 20 }, (_, index) => `set-${index + 1}`));
    await inside(page, 'v1').locator('#increment').click();
    await page.locator('#screens').selectOption('set-1');
    await browserExpect(page.locator('#archive iframe:visible')).toHaveCount(2);
    expect(page.workers()).toHaveLength(2);
    await page.locator('#latest').click();
    await browserExpect(inside(page, 'v1').locator('#count')).toHaveText('1');
    expect(previewExternalRequests(page)).toEqual([]);
  });
}, 20000);

test('compare sync PageDown from a focused button leads without preceding wheel', async () => {
  const events: Selection[] = [];
  await preview(async page => {
    const set = [3000, 4200].map((height, index) => ({
      id: `v${index + 1}`, title: `Keyboard ${index + 1}`,
      html: `<button id="key-target">Local action</button><output id="click-count">0</output><div style="height:${height}px">Long document</div><script>let n=0;ui.on('key-target','click',()=>{ui.text('click-count',++n);ui.choice('inside')})</script>`,
    }));
    previewSession(page).publish({ channel:'brainstorming', screen:{ id:'keyboard-scroll', title:'Keyboard scrolling', variants:set, assets:{} } }); await ready(page);
    await inside(page,'v1').locator('#key-target').focus();
    await page.keyboard.press('PageDown');
    await browserExpect.poll(() => scrollRatio(page,'v1')).toBeGreaterThan(0.05);
    await browserExpect.poll(async () => Math.abs(await scrollRatio(page,'v1') - await scrollRatio(page,'v2'))).toBeLessThan(0.01);
    await page.keyboard.press('End');
    await browserExpect.poll(() => scrollRatio(page,'v1')).toBe(1);
    await browserExpect.poll(() => scrollRatio(page,'v2')).toBe(1);
    await page.keyboard.press('PageUp');
    await browserExpect.poll(() => scrollRatio(page,'v1')).toBeLessThan(0.95);
    await browserExpect.poll(async () => Math.abs(await scrollRatio(page,'v1') - await scrollRatio(page,'v2'))).toBeLessThan(0.01);
    await page.keyboard.press('Home');
    await browserExpect.poll(() => scrollRatio(page,'v1')).toBe(0);
    await browserExpect.poll(() => scrollRatio(page,'v2')).toBe(0);
    await page.keyboard.press('Space');
    await browserExpect(inside(page,'v1').locator('#click-count')).toHaveText('1');
    expect(await scrollRatio(page,'v1')).toBe(0);
    expect(await scrollRatio(page,'v2')).toBe(0);
    expect(events).toEqual([]);
  }, events);
}, 20000);

test('compare sync follows latest user scroll', async () => {
  await preview(async page => {
    const set = variants(3);
    set.forEach((variant, index) => { variant.html += `<div style="height:${index === 1 ? 10 : 3000 + index * 1000}px">End</div>`; });
    await page.setViewportSize({ width: 1100, height: 800 });
    previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'scroll', title: 'Scroll', variants: set, assets: {} } }); await ready(page);
    await wheelVariant(page, 'v1', 1100);
    await browserExpect.poll(() => scrollRatio(page, 'v1')).toBeGreaterThan(0);
    await browserExpect.poll(async () => Math.abs(await scrollRatio(page, 'v1') - await scrollRatio(page, 'v3'))).toBeLessThan(0.01);
    expect(await scrollRatio(page, 'v3')).toBeGreaterThan(0.2);
    const prior = await scrollRatio(page, 'v3');
    await wheelVariant(page, 'v3', 2500);
    await browserExpect.poll(() => scrollRatio(page, 'v3')).toBeGreaterThan(prior);
    await browserExpect.poll(async () => Math.abs(await scrollRatio(page, 'v1') - await scrollRatio(page, 'v3'))).toBeLessThan(0.01);
    const saved = await scrollRatio(page, 'v1');
    await page.setViewportSize({ width: 1100, height: 360 });
    await browserExpect.poll(() => inside(page, 'v1').locator('body').evaluate(() => innerHeight)).toBeLessThan(400);
    await browserExpect.poll(async () => Math.abs(await scrollRatio(page, 'v1') - saved)).toBeLessThan(0.01);
    await page.setViewportSize({ width: 490, height: 800 });
    await panel(page, 'v2').getByRole('combobox').selectOption('v3');
    await browserExpect.poll(async () => Math.abs(await scrollRatio(page, 'v3') - saved)).toBeLessThan(0.01);
    await page.getByRole('checkbox', { name: 'Sync scroll' }).uncheck();
    await wheelVariant(page, 'v3', -5000);
    await browserExpect.poll(() => scrollRatio(page, 'v3')).toBe(0);
    expect(Math.abs(await scrollRatio(page, 'v1') - saved)).toBeLessThan(0.01);
    await panel(page, 'v3').getByRole('button', { name: 'Solo', exact: true }).click();
    await wheelVariant(page, 'v3', 600);
    await page.getByRole('button', { name: 'Back to comparison' }).click();
    await browserExpect.poll(() => scrollRatio(page, 'v3')).toBe(0);
    expect(previewExternalRequests(page)).toEqual([]);
  });
}, 20000);

test('compare fit percentage overflow stays bounded at its baseline', async () => {
  await preview(async page => {
    const set = variants(2); set[0]!.html = '<div style="width:200%;height:800px;background:#165ccf">Percent overflow</div>';
    previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'percent', title: 'Percent', variants: set, assets: {} } }); await ready(page);
    await browserExpect.poll(() => inside(page, 'v1').locator('body').evaluate(() => innerWidth)).toBeGreaterThan(600);
    for (let n = 0; n < 8; n++) {
      await inside(page, 'v1').locator('body').evaluate(() => (() => { const painted = Promise.withResolvers<void>(); requestAnimationFrame(() => requestAnimationFrame(painted.resolve)); return painted.promise; })());
      expect(await inside(page, 'v1').locator('body').evaluate(() => innerWidth)).toBeLessThan(800);
    }
  });
}, 20000);

test('compare sync ignores automatic scroll clamping after VM geometry changes', async () => {
  await preview(async page => {
    const html = '<style>.tall{height:3000px}.short{height:1000px}</style><button id="shorten">Shorten</button><div id="content" class="tall">Tall</div><script>ui.on("shorten","click",()=>ui.toggle("content","short"))</script>';
    previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'clamp', title: 'Clamp', variants: [{id:'v1',title:'First',html},{id:'v2',title:'Second',html}], assets: {} } }); await ready(page);
    await wheelVariant(page, 'v1', 1700);
    await browserExpect.poll(() => scrollRatio(page, 'v2')).toBeGreaterThan(0.5);
    const saved = await scrollRatio(page, 'v2');
    await inside(page, 'v1').locator('#shorten').evaluate((node: HTMLButtonElement) => node.click());
    await browserExpect(inside(page, 'v1').locator('#content')).toHaveClass('tall short');
    await inside(page, 'v1').locator('body').evaluate(() => (() => { const painted = Promise.withResolvers<void>(); requestAnimationFrame(() => requestAnimationFrame(painted.resolve)); return painted.promise; })());
    expect(Math.abs(await scrollRatio(page, 'v2') - saved)).toBeLessThan(0.01);
  });
}, 20000);

for (const outcome of ['reject', 'resolve'] as const) {
  test(`compare fit pending fullscreen ${outcome} cannot resurrect canceled expansion`, async () => {
    await preview(async page => {
      publish(page, 'fullscreen-race', 2); await ready(page);
      await page.evaluate(() => {
        const shell = document.querySelector('.brainstorming-shell')!;
        const native = shell.requestFullscreen.bind(shell);
        shell.requestFullscreen = () => {
          const pending = Promise.withResolvers<void>();
          window.finishFullscreen = async success => { if (success) { await native(); pending.resolve(); } else pending.reject(new Error('Denied')); };
          return pending.promise;
        };
      });
      await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
      if (outcome === 'reject') await page.keyboard.press('Escape');
      else await page.getByRole('button', { name: 'Exit expanded view' }).click();
      await page.evaluate(async success => { await window.finishFullscreen(success); }, outcome === 'resolve');
      await browserExpect.poll(() => page.evaluate(() => !document.fullscreenElement && !document.querySelector('.brainstorming-shell')!.classList.contains('expanded'))).toBe(true);
      await browserExpect(page.getByRole('button', { name: 'Fullscreen', exact: true })).toBeVisible();
      await browserExpect(page.locator('header')).toBeVisible();
    });
  }, 20000);
}

test('compare voting remains disabled until every VM initializes', async () => {
  const events: Selection[] = [];
  await preview(async page => {
    await page.addInitScript(() => {
      const Native = Worker;
      window.Worker = class extends Native {
        postMessage(message: { type?: string }, options?: Transferable[] | StructuredSerializeOptions) {
          const send = () => { if (Array.isArray(options)) super.postMessage(message, options); else super.postMessage(message, options); };
          if (message.type === 'init') {
            (window.voteInitializers ??= []).push(send);
            window.releaseVotes = () => window.voteInitializers!.forEach(start => start());
          } else send();
        }
      };
    });
    await page.reload(); publish(page, 'gated', 2);
    await browserExpect.poll(() => page.evaluate(() => typeof window.releaseVotes)).toBe('function');
    await browserExpect(panel(page, 'v1').getByRole('button', { name: 'Choose', exact: true })).toBeDisabled();
    await browserExpect(page.getByRole('button', { name: 'Clear selection', exact: true })).toBeDisabled();
    await page.evaluate(() => window.releaseVotes!());
    const choose = panel(page, 'v2').getByRole('button', { name: 'Choose', exact: true });
    await choose.click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual(['v2']);
    await page.getByRole('button', { name: 'Clear selection', exact: true }).click();
    await browserExpect.poll(() => events.at(-1)?.selectedChoices).toEqual([]);
    await choose.click(); await choose.click();
    await browserExpect.poll(() => events.length).toBe(4);
    expect(events.at(-1)?.selectedChoices).toEqual([]);
  }, events);
}, 20000);

test('compare fit Astra layouts are useful at narrow wide and short sizes', async () => {
  await preview(async page => {
    const set = Array.from({length:8}, (_,index) => ({
      id:`v${index+1}`, title:['Compact list','Product cards','Featured collection'][index%3]! + ` ${index+1}`,
      html:`<style>body{margin:0;padding:18px;font:14px system-ui;color:#182943;background:#f6f8fc}h1{font-size:24px;margin:8px 0}h2{font-size:16px;margin:8px 0}p{line-height:1.5;color:#56677f}.eyebrow{color:#165ccf;font-size:11px;letter-spacing:2px}.products{display:grid;grid-template-columns:${index%3===1?'repeat(2,minmax(0,1fr))':'1fr'};gap:10px}.product{padding:${index%3===0?'10px':'16px'};background:white;border:1px solid #dce3ee;border-radius:10px}.swatch{height:${index%3===2?'120px':index%3===1?'72px':'24px'};background:${index%3===2?'#b9d7ef':'#dce7e2'};border-radius:6px}.cta{display:block;width:100%;padding:12px;border:0;border-radius:8px;background:#165ccf;color:white;font:inherit;margin:14px 0}</style><div class="eyebrow">ASTRA / COLLECTION 2026</div><h1>${['Everyday essentials','Find your next favorite','Designed for your space'][index%3]}</h1><p>Considered objects for a calmer everyday</p><div class="products"><article class="product"><div class="swatch"></div><h2>Atlas lamp</h2><p>Warm light · $84</p></article><article class="product"><div class="swatch"></div><h2>Orbit vase</h2><p>Hand finished · $42</p></article></div><button id="catalog-cta" class="cta">Explore collection</button><p>Local synthetic catalog · No checkout</p>`,
    }));
    previewSession(page).publish({channel:'brainstorming',screen:{id:'astra-compare',title:'Astra collection layouts',variants:set,assets:{}}}); await ready(page);
    await browserExpect(inside(page,'v1').locator('#catalog-cta')).toBeVisible();
    await screenshot(page,'astra-compare-two-of-eight-narrow');
    await panel(page,'v2').getByRole('combobox').selectOption('v8');
    await screenshot(page,'astra-compare-first-and-eighth');
    await page.setViewportSize({width:1100,height:800});
    await browserExpect(page.locator('#live iframe:visible')).toHaveCount(3);
    await panel(page,'v8').getByRole('combobox').selectOption('v2');
    await Promise.all(['v1','v2','v3'].map(id => inside(page,id).locator('body').evaluate(() => {
      const painted = Promise.withResolvers<void>(); requestAnimationFrame(() => requestAnimationFrame(painted.resolve)); return painted.promise;
    })));
    await browserExpect(inside(page,'v2').locator('#catalog-cta')).toBeVisible();
    await browserExpect(inside(page,'v3').locator('#catalog-cta')).toBeVisible();
    await screenshot(page,'astra-compare-three-wide');
    await page.setViewportSize({width:1280,height:360});
    await browserExpect.poll(async () => (await panel(page,'v1').locator('.comparison-viewport').boundingBox())!.y).toBeLessThan(140);
    await screenshot(page,'astra-compare-short');
    expect(previewExternalRequests(page)).toEqual([]);
  });
}, 20000);

test('compare fit compact chrome leaves useful side by side space', async () => {
  await preview(async page => {
    await page.setViewportSize({width:1100,height:800}); publish(page, 'compact-chrome', 3); await ready(page);
    const box = (await panel(page, 'v1').locator('.comparison-viewport').boundingBox())!;
    expect(box.y).toBeLessThan(140);
    expect(box.height).toBeGreaterThan(650);
  });
}, 20000);

test('compare fit dark shell keeps controls readable', async () => {
  await withPreview(async page => {
    publish(page, 'dark', 3); await ready(page);
    await browserExpect(panel(page, 'v1').getByRole('button', { name: 'Choose', exact: true })).toBeVisible();
    await browserExpect(panel(page, 'v2').getByRole('combobox')).toBeVisible();
    await screenshot(page, 'compare-dark-narrow');
    expect(previewExternalRequests(page)).toEqual([]);
  }, { channel: 'brainstorming', bundle: (await browserAssets()).brainstorming, colorScheme: 'dark' });
}, 20000);

test('compare fit native fullscreen and archive share controls', async () => {
  await preview(async page => {
    publish(page, 'native', 3); await ready(page);
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    await browserExpect.poll(() => page.evaluate(() => document.fullscreenElement?.classList.contains('brainstorming-shell'))).toBe(true);
    await page.getByRole('button', { name: 'Exit expanded view' }).click();
    await browserExpect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
    await page.getByRole('combobox', { name: 'Preview scale' }).selectOption('0.75');
    publish(page, 'next', 2); await ready(page);
    await page.locator('#screens').selectOption('native');
    await browserExpect(page.locator('#archive .comparison-frame:visible').first()).toHaveCSS('transform', 'matrix(0.75, 0, 0, 0.75, 0, 0)');
    expect(previewExternalRequests(page)).toEqual([]);
  });
}, 20000);

test('compare fit and fullscreen retain every option', async () => {
  await preview(async page => {
    const set = variants(8); set.forEach(variant => { variant.html += '<div id="fixed" style="width:1200px;height:1600px;background:#165ccf">Fixed edge</div>'; });
    previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'fit', title: 'Fit', variants: set, assets: {} } }); await ready(page);
    await browserExpect.poll(async () => {
      const edge = await inside(page, 'v1').locator('#fixed').boundingBox();
      const column = await panel(page, 'v1').locator('.comparison-viewport').boundingBox();
      return edge!.x + edge!.width - column!.x - column!.width;
    }).toBeLessThanOrEqual(1);
    await browserExpect.poll(() => inside(page, 'v1').locator('body').evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await screenshot(page, 'compare-fixed-narrow-two-of-eight');
    for (const scale of ['0.5', '0.75', '1', '1.25', '1.5']) {
      await page.getByRole('combobox', { name: 'Preview scale' }).selectOption(scale);
      await browserExpect(panel(page, 'v1').locator('.comparison-frame')).toHaveCSS('transform', `matrix(${scale}, 0, 0, ${scale}, 0, 0)`);
    }
    await page.getByRole('combobox', { name: 'Preview scale' }).selectOption('1.25');
    await browserExpect(panel(page, 'v1').locator('.comparison-frame')).toHaveCSS('transform', 'matrix(1.25, 0, 0, 1.25, 0, 0)');
    await panel(page, 'v1').getByRole('button', { name: 'Solo', exact: true }).click();
    await screenshot(page, 'compare-solo');
    await browserExpect(panel(page, 'v1').locator('.comparison-frame')).toHaveCSS('transform', 'matrix(1.25, 0, 0, 1.25, 0, 0)');
    await page.getByRole('button', { name: 'Back to comparison' }).click();
    await page.getByRole('combobox', { name: 'Preview scale' }).selectOption('fit');
    await page.setViewportSize({ width: 1100, height: 800 });
    await browserExpect(page.locator('#live iframe:visible')).toHaveCount(3);
    await Promise.all(['v1', 'v2', 'v3'].map(id => browserExpect.poll(() => inside(page, id).locator('body').evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)));
    await screenshot(page, 'compare-wide-three');
    await page.evaluate(() => { document.querySelector('.brainstorming-shell')!.requestFullscreen = () => Promise.reject(new Error('Host denied')); });
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    await browserExpect(page.getByRole('status').filter({ hasText: 'Fullscreen unavailable' })).toBeVisible();
    await browserExpect(page.getByRole('button', { name: 'Exit expanded view' })).toBeVisible();
    await screenshot(page, 'compare-expanded');
    await inside(page, 'v1').locator('#increment').focus();
    await page.keyboard.press('Escape');
    await browserExpect(page.getByRole('button', { name: 'Fullscreen', exact: true })).toBeFocused();
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    await page.getByRole('button', { name: 'Exit expanded view' }).click();
    await browserExpect(page.getByRole('button', { name: 'Fullscreen', exact: true })).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
    expect(previewExternalRequests(page)).toEqual([]);
  });
}, 20000);

test('single preview fills available height', async () => {
  await preview(async page => {
    page.setDefaultTimeout(3000);
    await page.setViewportSize({ width: 1280, height: 360 });
    previewSession(page).publish({ channel: 'brainstorming', screen: { id: 'single', title: 'Single', html: '<p>Single</p>', assets: {} } }); await ready(page);
    const box = (await page.locator('#live iframe').boundingBox())!;
    expect(Math.abs(360 - box.y - box.height)).toBeLessThan(16);
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(360);
  });
}, 20000);
