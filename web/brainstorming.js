import { subscribe } from './channel.js';
import { mountScreen, mountSnapshot, disposeScreen } from './sandbox.js';

const theme = `body{font-family:system-ui,sans-serif;padding:16px;color:#202124;background:#fafafa}.options{display:flex;flex-direction:column;gap:12px}.cards,.split,.pros-cons{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr));gap:12px}.card,.option,[data-choice]{padding:12px;border:2px solid #999;border-radius:8px;cursor:pointer}.selected{border-color:#0071e3;background:#e8f4fd}[data-choice]:focus-visible,button:focus-visible{outline:3px solid #0071e3;outline-offset:2px}.mockup,.placeholder{padding:16px;border:1px solid #999}.subtitle{color:#555}button{font:inherit} @media(prefers-color-scheme:dark){body{color:#eee;background:#202124}.selected{background:#19334a}.subtitle{color:#bbb}}`;

// Данные не могут закрыть script при повторном инертном разборе шаблона
function scriptData(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

// Совместимость описывает только данные дерева и обработчики узкого API VM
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
    const handler = node.getAttribute('onclick');
    if (handler && /^\s*toggleSelect\(this\)\s*;?\s*$/.test(handler)) node.removeAttribute('onclick');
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
  const prefix = doc.createElement('script');
  prefix.textContent = `globalThis.brainstorm=Object.freeze({choice:value=>ui.choice(value)});`;
  template.content.prepend(prefix);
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
  document.body.append(frameRoot);
  const link = document.createElement('link');
  link.rel = 'stylesheet'; link.href = new URL('brainstorming.css', root).href;
  document.head.append(link);
  const live = document.querySelector('#live');
  const archive = document.querySelector('#archive');
  const selector = document.querySelector('#screens');
  const status = document.querySelector('#status');
  const history = new Map();
  let activeId = null;
  let handle;
  let generation = 0;
  let choiceOrder = new Map();
  let browsing = 0;
  let mounting;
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
      return;
    }
    snapshot.selectedChoices.sort((a, b) => (choiceOrder.get(a) ?? Infinity) - (choiceOrder.get(b) ?? Infinity));
    const bytes = new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
    totalBytes -= item.bytes;
    item.snapshot = snapshot; item.bytes = bytes; totalBytes += bytes;
    limitHistory();
  }
  function limitHistory() {
    while (history.size > 20 || totalBytes > 32 * 1024 * 1024) {
      const id = [...history.keys()].find(id => id !== activeId);
      if (!id) break;
      totalBytes -= history.get(id).bytes; history.delete(id);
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
    disposeScreen(archive);
    if (id === activeId) {
      archive.hidden = true; live.hidden = false; selector.value = id; status.textContent = 'Active screen'; return;
    }
    const item = history.get(id);
    if (!item?.snapshot) return;
    live.hidden = true; archive.hidden = false; status.textContent = 'Archived screen — read only';
    const result = await mountSnapshot(archive, item.snapshot);
    if (own !== browsing) result.dispose();
  }
  selector.addEventListener('change', () => view(selector.value));
  document.querySelector('#latest').addEventListener('click', () => { if (activeId) view(activeId); });
  const subscription = subscribe('brainstorming', async (value, frame) => {
    const screen = value.screen;
    if (screen && screen.id === activeId) { await mounting; return; }
    const own = ++generation;
    ++browsing;
    try { capture(); }
    finally { disposeScreen(live); handle = undefined; disposeScreen(archive); }
    live.replaceChildren(); archive.replaceChildren(); archive.hidden = true; live.hidden = false;
    activeId = screen?.id ?? null;
    if (!screen) {
      history.clear(); totalBytes = 0; selector.replaceChildren(); status.textContent = 'Waiting for a screen'; return;
    }
    history.set(screen.id, { title: screen.title, snapshot: null, bytes: 0 });
    limitHistory();
    options(); selector.value = screen.id; status.textContent = 'Active screen';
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
    }, frame.selectedChoices);
    const result = await mounting;
    if (own !== generation) { result.dispose(); return; }
    initialized = true;
    handle = result;
    capture(); options();
  }, undefined, cleanup);
  function cleanup() {
    ++generation; ++browsing;
    disposeScreen(live); disposeScreen(archive); handle = undefined;
    history.clear(); totalBytes = 0; activeId = null;
    live.replaceChildren(); archive.replaceChildren(); selector.replaceChildren();
    status.textContent = 'Session ended';
  }
  addEventListener('pagehide', () => { subscription(); cleanup(); }, { once: true });
}
start().catch(error => {
  const alert = document.createElement('p'); alert.setAttribute('role', 'alert'); alert.textContent = `Preview unavailable: ${error.message}`; document.body.append(alert);
});
