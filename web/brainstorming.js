import { subscribe } from './channel.js';
import { mountScreen, mountSnapshot, disposeScreen } from './sandbox.js';
import { mountComparison } from './comparison.js';

const theme = `body{font-family:system-ui,sans-serif;padding:16px;color:#202124;background:#fafafa}.options{display:flex;flex-direction:column;gap:12px}.cards,.split,.pros-cons{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr));gap:12px}.card,.option,[data-choice]{padding:12px;border:2px solid #999;border-radius:8px;cursor:pointer}.selected{border-color:#0071e3;background:#e8f4fd}[data-choice]:focus-visible,button:focus-visible{outline:3px solid #0071e3;outline-offset:2px}.mockup,.placeholder{padding:16px;border:1px solid #999}.subtitle{color:#555}button{font:inherit} @media(prefers-color-scheme:dark){body{color:#eee;background:#202124}.selected{background:#19334a}.subtitle{color:#bbb}}`;

// Данные не могут закрыть script при повторном инертном разборе шаблона
function scriptData(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

// Встроенные data-choice используют только узкий API VM
function adapt(screen, css, selectedChoices) {
  if (new TextEncoder().encode(screen.html).byteLength > 1024 * 1024) throw new Error('Markup size limit');
  const doc = document.implementation.createHTMLDocument('');
  const template = doc.createElement('template');
  template.innerHTML = screen.html;
  const elements = [...template.content.querySelectorAll('*')];
  if (elements.length > 2048) throw new Error('Element count limit');
  const ids = new Set();
  for (const node of elements) if (node.id) {
    if (ids.has(node.id)) throw new Error('Duplicate element ID');
    ids.add(node.id);
  }
  let serial = 0;
  for (const node of elements) if (!node.id) {
    do { node.id = `choice-node-${++serial}`; } while (ids.has(node.id));
    ids.add(node.id);
  }
  const choices = [...template.content.querySelectorAll('[data-choice]')];
  if (choices.length > 128 || new Set(choices.map(node => node.dataset.choice)).size !== choices.length) throw new Error('Invalid or duplicate choices');
  const native = 'button,input,select,textarea,a[href]';
  const groups = '.options,.cards,[data-multiselect]';
  const records = choices.map(node => {
    const group = node.closest(groups);
    node.classList.toggle('selected', selectedChoices.includes(node.dataset.choice));
    if ((!node.matches(native) || node.localName === 'button') && !node.hasAttribute('aria-pressed')) node.setAttribute('aria-pressed', String(node.classList.contains('selected')));
    if (!node.matches(native)) {
      if (!node.hasAttribute('role')) node.setAttribute('role', 'button');
      if (!node.hasAttribute('tabindex')) node.tabIndex = 0;
    }
    return { id: node.id, value: node.dataset.choice, group: group?.id ?? '', multi: !group || group.hasAttribute('data-multiselect') };
  });
  const targets = Object.create(null);
  const keys = Object.create(null);
  for (const node of elements) {
    const choice = node.closest('[data-choice]');
    if (!choice) continue;
    targets[node.id] = choice.id;
    if (!node.closest(native) && !node.closest('[contenteditable]')) keys[node.id] = choice.id;
  }
  const script = doc.createElement('script');
  script.textContent = `(()=>{
    const records=${scriptData(records)},targets=JSON.parse(${scriptData(JSON.stringify(targets))}),keys=JSON.parse(${scriptData(JSON.stringify(keys))});
    const initial=${scriptData(selectedChoices)};
    const selected=new Set(records.filter(item=>initial.includes(item.value)).map(item=>item.id));
    function toggle(item){
      if(!item.multi)for(const other of records)if(other!==item&&other.group===item.group&&selected.has(other.id)){selected.delete(other.id);ui.toggle(other.id,'selected');ui.choice(other.value);}
      if(selected.has(item.id))selected.delete(item.id);else selected.add(item.id);
      ui.toggle(item.id,'selected');ui.choice(item.value);
    }
    for(const item of records){
      ui.on(item.id,'click',event=>{if(targets[event.targetId]===item.id)toggle(item);});
      ui.on(item.id,'keydown',event=>{if(keys[event.targetId]===item.id&&(event.key==='Enter'||event.key===' '))toggle(item);});
    }
  })();`;
  template.content.append(script);
  const style = doc.createElement('style');
  style.textContent = css;
  template.content.prepend(style);
  return { screen: { ...screen, html: template.innerHTML }, choices: records.map(item => item.value) };
}

async function start() {
  const root = new URL('.', import.meta.url);
  const response = await fetch(new URL('brainstorming.html', root));
  if (!response.ok) throw new Error('Viewer frame is unavailable');
  const frameRoot = document.createElement('section');
  frameRoot.innerHTML = await response.text();
  frameRoot.className = 'brainstorming-shell';
  document.body.append(frameRoot);
  const link = document.createElement('link');
  link.rel = 'stylesheet'; link.href = new URL('brainstorming.css', root).href;
  document.head.append(link);
  const live = document.querySelector('#live');
  const archive = document.querySelector('#archive');
  const selector = document.querySelector('#screens');
  const status = document.querySelector('#status');
  const archiveNote = document.querySelector('#archive-note');
  const cssSummary = document.querySelector('#css-summary');
  const zoom = document.querySelector('#zoom');
  const fullscreen = document.querySelector('#fullscreen');
  const fullscreenNote = document.querySelector('#fullscreen-note');
  let expanded = false;
  let fullscreenOperation = 0;
  let focusBeforeExpand;
  let zoomChanged = false;
  const singleWidths = new WeakMap();
  const singleBaselines = new WeakMap();
  function singleViewport(container, viewport) {
    if (viewport.baselineWidth === (singleBaselines.get(container) ?? null)) {
      if (viewport.needsBaseline) singleWidths.delete(container);
      else singleWidths.set(container, viewport.width);
    }
    applyZoom();
  }
  function applyZoom() {
    const current = archive.hidden ? handle : archiveHandle;
    const mode = zoom.value === 'fit' ? 'fit' : Number(zoom.value);
    if (current?.setZoom) { current.setZoom(mode); return; }
    const container = archive.hidden ? live : archive;
    const wrapper = container.firstElementChild;
    if (!wrapper || wrapper.classList.contains('comparison')) return;
    const width = container.clientWidth;
    const baseline = mode === 'fit' ? Math.max(360, width) : null;
    if (current && singleBaselines.get(container) !== baseline) {
      singleBaselines.set(container, baseline); singleWidths.delete(container);
      current.measure(baseline);
    }
    const measuredWidth = Math.max(360, width, singleWidths.get(container) ?? 0);
    const scale = mode === 'fit' ? Math.min(1, width / measuredWidth) : mode;
    wrapper.style.width = `${mode === 'fit' ? measuredWidth : width}px`;
    wrapper.style.height = `${container.clientHeight / scale}px`;
    wrapper.style.transformOrigin = 'top left';
    wrapper.style.transform = `scale(${scale})`;
    container.style.overflow = mode === 'fit' ? 'hidden' : 'auto';
  }
  zoom.addEventListener('change', () => {
    zoomChanged = true;
    if (zoom.value === 'fit') singleWidths.delete(archive.hidden ? live : archive);
    applyZoom();
    const current = archive.hidden ? handle : archiveHandle;
    current?.measure?.();
  });
  function restoreView() {
    ++fullscreenOperation;
    expanded = false; frameRoot.classList.remove('expanded');
    fullscreen.textContent = 'Fullscreen'; fullscreenNote.textContent = '';
    focusBeforeExpand?.focus(); applyZoom();
  }
  fullscreen.addEventListener('click', async () => {
    if (expanded || document.fullscreenElement === frameRoot) {
      if (document.fullscreenElement === frameRoot) await document.exitFullscreen();
      restoreView(); return;
    }
    focusBeforeExpand = document.activeElement;
    const operation = ++fullscreenOperation;
    expanded = true; fullscreen.textContent = 'Exit expanded view';
    try {
      await frameRoot.requestFullscreen();
      if (operation !== fullscreenOperation || !expanded) {
        if (!expanded && document.fullscreenElement === frameRoot) await document.exitFullscreen();
        return;
      }
    } catch {
      if (operation !== fullscreenOperation || !expanded) return;
      frameRoot.classList.add('expanded'); fullscreenNote.textContent = 'Fullscreen unavailable — expanded within this panel';
    }
    applyZoom();
  });
  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement === frameRoot && !expanded) { void document.exitFullscreen(); return; }
    if (!document.fullscreenElement && expanded) restoreView();
  });
  function escapeExpanded() {
    if (expanded && !document.fullscreenElement) restoreView();
  }
  document.addEventListener('keydown', event => { if (event.key === 'Escape') escapeExpanded(); });
  const resize = new ResizeObserver(entries => {
    for (const entry of entries) singleWidths.delete(entry.target);
    applyZoom();
  });
  resize.observe(live); resize.observe(archive);
  const history = new Map();
  let activeId = null;
  let authoritativeChoices = [];
  let handle;
  let generation = 0;
  let choiceOrder = new Map();
  let browsing = 0;
  let mounting;
  let renderAbort;
  let archiveAbort;
  let archiveHandle;
  let totalBytes = 0;
  function capture() {
    if (!handle || !activeId) return;
    const item = history.get(activeId);
    if (!item) return;
    let snapshot;
    try { snapshot = handle.snapshot(); }
    catch (error) {
      totalBytes -= item.bytes; history.delete(activeId);
      status.textContent = `Archive unavailable: ${error.message}`;
      archiveNote.textContent = status.textContent;
      return;
    }
    snapshot.selectedChoices.sort((a, b) => (choiceOrder.get(a) ?? Infinity) - (choiceOrder.get(b) ?? Infinity));
    const bytes = new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
    totalBytes -= item.bytes;
    if (bytes > 32 * 1024 * 1024) {
      history.delete(activeId);
      archiveNote.textContent = 'Archive unavailable: snapshot size limit — active screen is preserved';
      return;
    }
    item.snapshot = snapshot; item.bytes = bytes; item.filteredCssCount = handle.filteredCssCount; totalBytes += bytes;
    limitHistory();
  }
  function limitHistory() {
    let saved = 0;
    for (const item of history.values()) if (item.snapshot) saved++;
    for (const [id, item] of history) {
      if (saved <= 20 && totalBytes <= 32 * 1024 * 1024) break;
      if (id === activeId || !item.snapshot) continue;
      totalBytes -= item.bytes; history.delete(id); saved--;
    }
  }
  function options() {
    const selected = selector.value;
    selector.replaceChildren(...[...history].map(([id, item]) => {
      const option = document.createElement('option'); option.value = id; option.textContent = item.title; return option;
    }));
    selector.value = history.has(selected) ? selected : activeId;
  }
  async function view(id) {
    const own = ++browsing;
    archiveAbort?.abort(); archiveHandle?.dispose(); archiveHandle = undefined;
    disposeScreen(archive); archive.replaceChildren();
    singleWidths.delete(archive); singleBaselines.delete(archive); archive.style.overflow = '';
    if (id === activeId) {
      archive.hidden = true; live.hidden = false; selector.value = id; status.textContent = 'Active screen';
      cssSummary.textContent = handle?.filteredCssCount ? `Filtered CSS declarations: ${handle.filteredCssCount}` : '';
      applyZoom(); return;
    }
    const item = history.get(id);
    if (!item?.snapshot) return;
    live.hidden = true; archive.hidden = false; status.textContent = 'Archived screen — read only';
    cssSummary.textContent = item.filteredCssCount ? `Filtered CSS declarations: ${item.filteredCssCount}` : '';
    archiveAbort = new AbortController();
    try {
      const result = item.snapshot.variants
        ? await mountComparison(archive, { id, title: item.title }, { snapshot: item.snapshot, signal: archiveAbort.signal, onEscape: escapeExpanded })
        : await mountSnapshot(archive, item.snapshot, { onEscape: escapeExpanded, onViewport: viewport => singleViewport(archive, viewport) });
      if (own !== browsing) result.dispose();
      else { archiveHandle = result; applyZoom(); }
    } catch (error) {
      if (own === browsing) status.textContent = `Archive unavailable: ${error.message}`;
    }
  }
  selector.addEventListener('change', () => view(selector.value));
  document.querySelector('#latest').addEventListener('click', () => { if (activeId) view(activeId); });
  const subscription = subscribe('brainstorming', async (value, frame) => {
    const screen = value.screen;
    if (screen && screen.id === activeId) {
      const own = generation;
      authoritativeChoices = frame.selectedChoices;
      await mounting;
      if (own === generation) handle?.setSelection?.(authoritativeChoices);
      return;
    }
    const own = ++generation;
    ++browsing;
    try { capture(); }
    finally {
      if (history.get(activeId)?.snapshot === null) history.delete(activeId);
      renderAbort?.abort(); handle?.dispose(); disposeScreen(live); handle = undefined;
      archiveAbort?.abort(); archiveHandle?.dispose(); archiveHandle = undefined; disposeScreen(archive);
    }
    live.replaceChildren(); archive.replaceChildren(); archive.hidden = true; live.hidden = false;
    singleWidths.delete(live); singleWidths.delete(archive);
    singleBaselines.delete(live); singleBaselines.delete(archive);
    live.style.overflow = ''; archive.style.overflow = '';
    activeId = screen?.id ?? null;
    authoritativeChoices = frame.selectedChoices;
    cssSummary.textContent = '';
    if (!screen) {
      history.clear(); totalBytes = 0; selector.replaceChildren(); archiveNote.textContent = ''; status.textContent = 'Waiting for a screen'; return;
    }
    if (!zoomChanged) zoom.value = screen.variants ? 'fit' : '1';
    history.set(screen.id, { title: screen.title, snapshot: null, bytes: 0 });
    options(); selector.value = screen.id; status.textContent = 'Active screen';
    renderAbort = new AbortController();
    if (screen.variants) {
      choiceOrder = new Map(screen.variants.map((variant, index) => [variant.id, index]));
      mounting = mountComparison(live, screen, {
        selectedChoices: frame.selectedChoices, signal: renderAbort.signal, onEscape: escapeExpanded,
        sendSelection: event => { if (own === generation) subscription.sendSelection(event); },
      });
      try {
        const result = await mounting;
        if (own !== generation) { result.dispose(); return; }
        handle = result;
        handle.setSelection(authoritativeChoices); applyZoom();
        cssSummary.textContent = result.filteredCssCount ? `Filtered CSS declarations: ${result.filteredCssCount}` : '';
        capture(); options();
      } catch (error) {
        if (own !== generation) return;
        history.delete(screen.id); options();
        const alert = document.createElement('p'); alert.setAttribute('role', 'alert'); alert.textContent = `Preview stopped: ${error.message}`; live.append(alert);
        throw error;
      }
      return;
    }
    let prepared;
    try { prepared = adapt(screen, theme, frame.selectedChoices); }
    catch (error) {
      history.delete(screen.id); options();
      const alert = document.createElement('p'); alert.setAttribute('role', 'alert'); alert.textContent = `Preview stopped: ${error.message}`; live.append(alert);
      throw error;
    }
    choiceOrder = new Map(prepared.choices.map((choice, index) => [choice, index]));
    let initialized = false;
    let pendingSelection;
    let queued = false;
    mounting = mountScreen(live, prepared.screen, event => {
      if (!initialized || own !== generation || event.screenId !== activeId) return;
      event.selectedChoices.sort((a, b) => (choiceOrder.get(a) ?? Infinity) - (choiceOrder.get(b) ?? Infinity));
      pendingSelection = event;
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (own === generation) subscription.sendSelection(pendingSelection);
      });
    }, frame.selectedChoices, { onEscape: escapeExpanded, onViewport: viewport => singleViewport(live, viewport) });
    const result = await mounting;
    if (own !== generation) { result.dispose(); return; }
    if (result.failed) throw new Error('Preview initialization failed');
    initialized = true;
    handle = result; applyZoom();
    cssSummary.textContent = result.filteredCssCount ? `Filtered CSS declarations: ${result.filteredCssCount}` : '';
    capture(); options();
  }, event => {
    if (event.screenId !== activeId) return;
    authoritativeChoices = event.selectedChoices;
    handle?.setSelection?.(authoritativeChoices);
  }, cleanup);
  function cleanup() {
    ++generation; ++browsing;
    renderAbort?.abort(); archiveAbort?.abort(); handle?.dispose(); archiveHandle?.dispose(); archiveHandle = undefined;
    disposeScreen(live); disposeScreen(archive); handle = undefined;
    history.clear(); totalBytes = 0; activeId = null; authoritativeChoices = [];
    live.replaceChildren(); archive.replaceChildren(); selector.replaceChildren();
    cssSummary.textContent = ''; archiveNote.textContent = '';
    status.textContent = 'Session ended';
  }
  addEventListener('pagehide', () => { resize.disconnect(); subscription(); cleanup(); }, { once: true });
}
start().catch(error => {
  const alert = document.createElement('p'); alert.setAttribute('role', 'alert'); alert.textContent = `Preview unavailable: ${error.message}`; document.body.append(alert);
});
