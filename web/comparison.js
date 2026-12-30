import { prepareVariants } from './markup.js';
import { mountScreen, mountSnapshot, disposeScreen } from './sandbox.js';

export async function mountComparison(container, screen, { selectedChoices = [], sendSelection, signal, snapshot, onEscape } = {}) {
  signal?.throwIfAborted();
  const abort = new AbortController();
  const root = document.createElement('section');
  root.className = 'comparison';
  const toolbar = document.createElement('div');
  toolbar.className = 'comparison-toolbar';
  const summary = document.createElement('span');
  summary.className = 'comparison-selection'; summary.setAttribute('role', 'status');
  const clear = document.createElement('button');
  clear.type = 'button'; clear.textContent = 'Clear selection'; clear.disabled = Boolean(snapshot);
  const back = document.createElement('button');
  back.type = 'button'; back.textContent = 'Back to comparison'; back.hidden = true;
  const syncLabel = document.createElement('label');
  const sync = document.createElement('input'); sync.type = 'checkbox'; sync.checked = true;
  syncLabel.append(sync, 'Sync scroll');
  toolbar.append(summary, clear, back, syncLabel);
  const grid = document.createElement('div'); grid.className = 'comparison-grid';
  root.append(toolbar, grid); container.append(root);
  const variants = snapshot?.variants ?? screen.variants;
  const panels = new Map();
  let order = variants.map(variant => variant.id);
  let selected = [];
  let pinned;
  let solo;
  let zoom = 'fit';
  let sharedRatio = 0;
  let sharedTime = 0;
  let previousSolo;
  let visibleIds = [];
  let fitFrame = 0;
  let disposed = false;
  let initialized = false;
  let failure;
  const observer = new ResizeObserver(layout);

  function dispose() {
    if (disposed) return;
    disposed = true; abort.abort(); observer.disconnect();
    cancelAnimationFrame(fitFrame);
    signal?.removeEventListener('abort', dispose);
    for (const panel of panels.values()) disposeScreen(panel.frame);
    root.remove();
  }
  function setSelection(ids) {
    selected = variants.filter(variant => ids.includes(variant.id)).slice(0, 1).map(variant => variant.id);
    const chosen = variants.find(variant => selected.includes(variant.id));
    summary.textContent = chosen ? `Selected: ${chosen.title}` : 'No variant selected';
    summary.title = summary.textContent;
    for (const [id, panel] of panels) {
      panel.choose.setAttribute('aria-pressed', String(selected.includes(id)));
      panel.choose.disabled = Boolean(snapshot) || !initialized;
    }
    clear.disabled = Boolean(snapshot) || !initialized || selected.length === 0;
  }
  function vote(ids) {
    if (snapshot || disposed || !initialized) return;
    setSelection(ids);
    sendSelection?.({ screenId: screen.id, selectedChoices: [...selected] });
  }
  function applyScale() {
    if (disposed || grid.clientWidth === 0) return;
    let scale = zoom;
    if (zoom === 'fit') {
      scale = 1;
      for (const id of visibleIds) {
        const panel = panels.get(id);
        const width = panel.viewport.clientWidth;
        scale = Math.min(scale, width / Math.max(360, width, panel.viewportState?.width ?? 0));
      }
    }
    for (const id of visibleIds) {
      const panel = panels.get(id);
      const width = panel.viewport.clientWidth;
      const baseWidth = zoom === 'fit' ? Math.max(360, width, panel.viewportState?.width ?? 0) : width;
      panel.viewport.style.overflow = zoom === 'fit' ? 'hidden' : 'auto';
      panel.frame.style.width = `${baseWidth}px`;
      panel.frame.style.height = `${panel.viewport.clientHeight / scale}px`;
      panel.frame.style.transform = `scale(${scale})`;
    }
  }
  function viewportChanged(id, viewport) {
    if (disposed) return;
    const panel = panels.get(id);
    if (zoom !== 'fit' || viewport.baselineWidth === panel.fitBaseWidth) panel.viewportState = viewport.needsBaseline ? undefined : viewport;
    if (!fitFrame) fitFrame = requestAnimationFrame(() => { fitFrame = 0; applyScale(); });
    if (solo || !visibleIds.includes(id) || !viewport.userScroll || !viewport.scrollable) return;
    if (sync.checked && viewport.userTime < sharedTime) return;
    panel.ratio = viewport.ratio;
    if (!sync.checked) return;
    sharedRatio = viewport.ratio; sharedTime = viewport.userTime;
    for (const otherId of visibleIds) if (otherId !== id) {
      const other = panels.get(otherId); other.ratio = sharedRatio; other.handle?.setScroll(sharedRatio, sharedTime);
    }
  }
  function layout() {
    if (disposed || grid.clientWidth === 0) return;
    const capacity = Math.min(variants.length, Math.max(2, Math.floor(grid.clientWidth / 360)));
    const visible = solo ? [solo] : order.slice(0, capacity);
    const oldVisible = visibleIds;
    visibleIds = visible;
    grid.style.gridTemplateColumns = `repeat(${visible.length},minmax(0,1fr))`;
    back.hidden = !solo;
    for (const [id, panel] of panels) {
      const index = visible.indexOf(id);
      panel.element.hidden = index === -1;
      panel.element.style.order = String(index);
      panel.selector.value = id;
      panel.selector.disabled = !solo && pinned === id;
      panel.pin.setAttribute('aria-pressed', String(pinned === id));
      panel.solo.setAttribute('aria-pressed', String(solo === id));
      if (index === -1) continue;
      const fitBaseWidth = Math.max(360, panel.viewport.clientWidth);
      if (zoom === 'fit' && panel.fitBaseWidth !== fitBaseWidth) {
        panel.fitBaseWidth = fitBaseWidth; panel.viewportState = undefined;
      }
    }
    applyScale();
    for (const id of visible) {
      const panel = panels.get(id);
      let ratio = panel.ratio;
      if (!solo && sync.checked) ratio = sharedRatio;
      if (!solo || previousSolo !== solo || !oldVisible.includes(id)) panel.handle?.setScroll(ratio);
      panel.handle?.measure(zoom === 'fit' ? panel.fitBaseWidth : null);
    }
    previousSolo = solo;
  }
  sync.addEventListener('change', () => { if (sync.checked) layout(); });
  clear.addEventListener('click', () => vote([]));
  back.addEventListener('click', () => { solo = undefined; layout(); });
  for (const variant of variants) {
    const element = document.createElement('article'); element.className = 'comparison-panel'; element.dataset.variant = variant.id; element.setAttribute('aria-label', variant.title);
    const controls = document.createElement('div'); controls.className = 'comparison-controls';
    const selector = document.createElement('select'); selector.setAttribute('aria-label', `Visible variant: ${variant.title}`); selector.title = variant.title;
    for (const optionVariant of variants) {
      const option = document.createElement('option'); option.value = optionVariant.id; option.textContent = optionVariant.title; selector.append(option);
    }
    const heading = document.createElement('h2'); heading.textContent = variant.title; heading.title = variant.title; heading.tabIndex = 0;
    const choose = document.createElement('button'); choose.type = 'button'; choose.textContent = 'Choose'; choose.disabled = true;
    choose.addEventListener('click', () => vote(selected.includes(variant.id) ? [] : [variant.id]));
    const pin = document.createElement('button'); pin.type = 'button'; pin.textContent = 'Pin';
    pin.addEventListener('click', () => {
      if (pinned === variant.id) pinned = undefined;
      else { pinned = variant.id; order = [pinned, ...order.filter(id => id !== pinned)]; }
      layout();
    });
    const soloButton = document.createElement('button'); soloButton.type = 'button'; soloButton.textContent = 'Solo';
    soloButton.addEventListener('click', () => { solo = variant.id; layout(); });
    selector.addEventListener('change', () => {
      if (solo) solo = selector.value;
      else {
        const from = order.indexOf(variant.id), to = order.indexOf(selector.value);
        if (pinned !== selector.value) [order[from], order[to]] = [order[to], order[from]];
      }
      layout();
    });
    const viewport = document.createElement('div'); viewport.className = 'comparison-viewport';
    const frame = document.createElement('div'); frame.className = 'comparison-frame'; viewport.append(frame);
    controls.append(selector, choose, pin, soloButton); element.append(heading, controls, viewport); grid.append(element);
    panels.set(variant.id, { element, selector, choose, pin, solo: soloButton, viewport, frame, handle: undefined, viewportState: undefined, ratio: 0 });
  }
  signal?.addEventListener('abort', dispose, { once: true });
  observer.observe(grid); setSelection(snapshot?.selectedChoices ?? selectedChoices); layout();
  try {
    const prepared = snapshot ? undefined : await prepareVariants(screen, abort.signal);
    abort.signal.throwIfAborted();
    const handles = await Promise.all(variants.map(async (variant, index) => {
      const panel = panels.get(variant.id);
      const options = {
        prepared: prepared?.[index], comparison: true, onEscape,
        onViewport: viewport => viewportChanged(variant.id, viewport),
        onFailure: reason => {
          if (initialized || disposed || failure) return;
          failure = reason;
          abort.abort();
          for (const item of panels.values()) disposeScreen(item.frame);
        },
      };
      const result = snapshot ? await mountSnapshot(panel.frame, variant.snapshot, options) : await mountScreen(panel.frame, { id: screen.id, title: variant.title, html: variant.html, assets: screen.assets }, undefined, [], options);
      panel.handle = result;
      if (disposed || failure) result.dispose();
      return result;
    }));
    if (failure || handles.some(handle => handle.failed)) throw new Error(failure ?? 'Variant initialization failed');
    abort.signal.throwIfAborted();
    initialized = true; setSelection(selected); layout();
    return {
      dispose, setSelection, layout,
      get filteredCssCount() { return handles.reduce((total, handle) => total + handle.filteredCssCount, 0); },
      setZoom(mode) {
        if (mode !== 'fit' && (!Number.isFinite(mode) || mode <= 0)) return;
        if (mode === 'fit' && zoom !== mode) for (const panel of panels.values()) panel.viewportState = undefined;
        zoom = mode; layout();
      },
      snapshot() {
        return { variants: variants.map(variant => ({ id: variant.id, title: variant.title, snapshot: panels.get(variant.id).handle.snapshot() })), selectedChoices: [...selected] };
      },
    };
  } catch (error) { dispose(); throw error; }
}
