import { prepareMarkup, serializeMarkup } from './markup.js';

const active = new WeakMap();
const EVENTS = new Set(['click', 'input', 'change', 'keydown']);
const SCREEN_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

// В iframe исполняется только этот доверенный мост, никогда код макета
function frameBridge(screenId, archived) {
  const root = document.body.firstElementChild;
  const nodes = new Map([...root.querySelectorAll('[id]')].map(node => [node.id, node]));
  let port;
  let pending = 0;
  let frozen = archived;
  let viewportFrame = 0;
  let measurementPending = false;
  let userScrollPending = false;
  let expectedScroll = null;
  let lastScrollTop = 0;
  let baselineWidth = null;
  let fitRightInset = 0;
  let measuredFitWidth = null;
  let userTime = 0;
  let inputRange = 0;
  let inputAt = -Infinity;
  let scrollPointer = null;
  function endIntent(event) {
    if (event.type !== 'blur' && event.pointerId !== scrollPointer) return;
    scrollPointer = null;
    inputAt = -Infinity;
  }
  function intent(event) {
    if (!event.isTrusted) return;
    if (event.type === 'keydown') {
      if (event.defaultPrevented || !['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(event.key)) return;
      if (event.target.closest?.('input,textarea,select,[contenteditable]')) return;
      // Space активирует кнопку, остальные клавиши прокручивают документ даже при фокусе на ней
      if (event.key === ' ' && event.target.closest?.('button')) return;
    }
    if (event.type === 'pointerdown') {
      if (event.button !== 0 || event.clientX < document.documentElement.clientWidth || event.clientX >= innerWidth) return;
      scrollPointer = event.pointerId;
    }
    const documentRoot = document.scrollingElement;
    inputRange = documentRoot.scrollHeight - documentRoot.clientHeight;
    inputAt = performance.now();
    userTime = performance.timeOrigin + inputAt;
  }
  for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) addEventListener(type, intent, { passive: true });
  for (const type of ['pointerup', 'pointercancel', 'blur']) addEventListener(type, endIntent);
  function viewport() {
    const documentRoot = document.scrollingElement;
    const range = Math.max(0, documentRoot.scrollHeight - documentRoot.clientHeight);
    if (baselineWidth !== null && Math.abs(documentRoot.clientWidth - baselineWidth) < 1) measuredFitWidth = Math.max(baselineWidth, root.getBoundingClientRect().left + scrollX + root.scrollWidth + fitRightInset);
    const width = baselineWidth === null ? Math.max(documentRoot.clientWidth, documentRoot.scrollWidth) : measuredFitWidth ?? baselineWidth;
    return { ratio: range ? Math.max(0, Math.min(1, documentRoot.scrollTop / range)) : 0, scrollable: range > 0, width, baselineWidth, needsBaseline: baselineWidth !== null && measuredFitWidth === null, userTime };
  }
  function measure(fromScroll = false) {
    if (!port) return;
    if (fromScroll !== true && fromScroll !== 'automatic') measurementPending = true;
    if (fromScroll === true) userScrollPending = true;
    if (viewportFrame) return;
    viewportFrame = requestAnimationFrame(() => {
      viewportFrame = 0;
      measurementPending = false;
      const userScroll = userScrollPending;
      userScrollPending = false;
      port?.postMessage({ type: 'viewport', screenId, ...viewport(), userScroll });
    });
  }
  function scrolled() {
    const top = document.scrollingElement.scrollTop;
    const vertical = top !== lastScrollTop;
    lastScrollTop = top;
    // Подавляем только ожидаемую позицию, не следующий ручной scroll
    if (expectedScroll !== null) {
      const own = document.scrollingElement.scrollTop === expectedScroll;
      expectedScroll = null;
      if (own) return;
    }
    const documentRoot = document.scrollingElement;
    const range = documentRoot.scrollHeight - documentRoot.clientHeight;
    const user = vertical && (scrollPointer !== null || performance.now() - inputAt < 1000) && range === inputRange;
    if (user && scrollPointer !== null) userTime = performance.timeOrigin + performance.now();
    measure(user ? true : 'automatic');
  }
  function escape(event) {
    if (event.key === 'Escape') port?.postMessage({ type: 'escape', screenId });
  }
  addEventListener('keydown', escape);
  const observer = new ResizeObserver(measure);
  observer.observe(root);
  function contentChanged() {
    measuredFitWidth = null; inputAt = -Infinity; scrollPointer = null; userScrollPending = false;
    measure();
  }
  root.addEventListener('load', contentChanged, true);
  addEventListener('resize', measure);
  addEventListener('scroll', scrolled, { passive: true });
  function disconnect() {
    observer.disconnect();
    cancelAnimationFrame(viewportFrame);
    viewportFrame = 0;
    root.removeEventListener('load', contentChanged, true);
    removeEventListener('resize', measure);
    removeEventListener('scroll', scrolled);
    removeEventListener('keydown', escape);
    for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) removeEventListener(type, intent);
    for (const type of ['pointerup', 'pointercancel', 'blur']) removeEventListener(type, endIntent);
    removeEventListener('message', connect);
    port?.close();
    port = undefined;
  }
  addEventListener('pagehide', disconnect, { once: true });
  function freeze() {
    frozen = true;
    root.inert = true;
    for (const control of root.querySelectorAll('button,input,textarea,select')) control.disabled = true;
  }
  if (archived) freeze();
  function connect(event) {
    if (event.source !== parent || event.data?.type !== 'connect' || event.data.screenId !== screenId || event.ports.length !== 1 || port) return;
    port = event.ports[0];
    removeEventListener('message', connect);
    port.onmessage = event => {
      const message = event.data;
      if (message?.screenId !== screenId) return;
      if (message.type === 'dispose') { freeze(); disconnect(); return; }
      if (message.type === 'measure') {
        measuredFitWidth = null;
        if (message.baselineWidth === null || (Number.isFinite(message.baselineWidth) && message.baselineWidth > 0)) {
          baselineWidth = message.baselineWidth;
          if (baselineWidth === null) root.style.removeProperty('width');
          else {
            const body = getComputedStyle(document.body);
            fitRightInset = parseFloat(body.marginRight) + parseFloat(body.paddingRight);
            root.style.width = `${Math.max(0, baselineWidth - root.getBoundingClientRect().left - scrollX - fitRightInset)}px`;
          }
        }
        measure(); return;
      }
      if (message.type === 'scroll') {
        if (!Number.isFinite(message.ratio)) return;
        if (message.userTime !== undefined && (!Number.isFinite(message.userTime) || message.userTime < userTime)) return;
        const documentRoot = document.scrollingElement;
        const range = Math.max(0, documentRoot.scrollHeight - documentRoot.clientHeight);
        if (range === 0) return;
        // Команда заменяет отложенный scroll, но не запрос новых размеров
        if (!measurementPending) {
          cancelAnimationFrame(viewportFrame);
          viewportFrame = 0;
        }
        userScrollPending = false;
        const previousScroll = documentRoot.scrollTop;
        scrollTo({ top: Math.max(0, Math.min(1, message.ratio)) * range, behavior: 'instant' });
        const actualScroll = documentRoot.scrollTop;
        // Повтор той же команды сохраняет ещё ожидаемое событие, а no-op не создаёт новое
        if (actualScroll !== previousScroll) expectedScroll = actualScroll;
        else if (expectedScroll !== actualScroll) expectedScroll = null;
        return;
      }
      if (message.type === 'freeze') { freeze(); return; }
      if (message.type === 'ack') { pending = Math.max(0, pending - 1); return; }
      if (frozen || message.type !== 'apply' || !Array.isArray(message.operations) || message.operations.length > 128) return;
      for (const operation of message.operations) {
        const node = nodes.get(operation.id);
        if (!node || !root.contains(node)) continue;
        if (operation.kind === 'text') {
          for (const child of node.querySelectorAll('[id]')) nodes.delete(child.id);
          node.textContent = operation.value;
          if (node.localName === 'textarea') node.value = operation.value;
        } else if (operation.kind === 'toggle') {
          node.classList.toggle(operation.value);
          if (operation.value === 'selected' && node.hasAttribute('data-choice') && (!node.matches('input,select,textarea,a[href]') || node.hasAttribute('aria-pressed'))) node.setAttribute('aria-pressed', String(node.classList.contains('selected')));
        }
      }
      if (message.operations.length) contentChanged();
    };
    port.start();
    port.postMessage({ type: 'ready', screenId });
    measure();
  }
  addEventListener('message', connect);
  root.addEventListener('submit', event => event.preventDefault());
  for (const eventName of ['click', 'input', 'change', 'keydown']) root.addEventListener(eventName, event => {
    if (event.target.closest?.('a')) event.preventDefault();
    if (!port || frozen) return;
    const target = event.target;
    if (eventName === 'keydown' && target.closest('[data-choice]') && !target.closest('button,input,select,textarea,a[href]') && (event.key === 'Enter' || event.key === ' ')) {
      if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === ' ') event.preventDefault();
    }
    if (!nodes.has(target.id)) return;
    if (++pending > 64) { freeze(); port.postMessage({ type: 'error', screenId, error: 'Input event queue limit' }); return; }
    const path = [];
    for (let node = target; node && node !== root && path.length < 32; node = node.parentElement) if (nodes.has(node.id)) path.push(node.id);
    port.postMessage({ type: 'event', screenId, event: {
      id: target.id, path, event: eventName,
      value: typeof target.value === 'string' ? target.value.slice(0, 4096) : '',
      key: typeof event.key === 'string' ? event.key.slice(0, 64) : '',
      checked: typeof target.checked === 'boolean' ? target.checked : null,
      selected: target.localName === 'select' ? [...target.selectedOptions].map(option => option.id) : null,
    } });
  });
}

/** @typedef {{markup:string,selectedChoices:string[],values:Record<string,string>}} Snapshot */

export function mountScreen(container, screen, emit, selectedChoices = [], options = {}) {
  return mount(container, screen, emit, undefined, selectedChoices, options);
}

// Отмена доступна до завершения асинхронной инициализации экрана
export function disposeScreen(container) {
  active.get(container)?.dispose();
}

// Архив восстанавливает только очищенные данные, без Worker, скриптов и событий
export function mountSnapshot(container, snapshot, options = {}) {
  return mount(container, { id: 'archive', title: 'Archived preview', html: snapshot.markup, assets: {} }, undefined, snapshot, [], options);
}

async function mount(container, screen, emit, saved, selectedChoices = [], options = {}) {
  disposeScreen(container);
  const wrapper = document.createElement('section');
  wrapper.style.cssText = 'width:100%;height:100%;min-height:0;min-width:0;display:flex;flex-direction:column';
  const iframe = document.createElement('iframe');
  iframe.title = typeof screen.title === 'string' ? screen.title : 'Interactive preview';
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  iframe.style.cssText = 'width:100%;height:100%;min-height:0;min-width:0;flex:1;border:0;display:block';
  const abort = new AbortController();
  const channel = new MessageChannel();
  const port = channel.port1;
  const finished = Promise.withResolvers();
  const frameReady = Promise.withResolvers();
  let prepared;
  let worker;
  let disposed = false;
  let failed = false;
  let watchdog;
  let busy = false;
  let nextRequest = 0;
  let inFlight = 0;
  let lastTurn = 0;
  let runningTurn = 0;
  const queue = [];
  const selected = new Set();
  const handle = {
    get failed() { return failed; },
    get filteredCssCount() { return prepared?.filteredCssCount ?? 0; },
    setScroll(ratio, userTime) {
      if (!disposed && !failed && Number.isFinite(ratio)) port.postMessage({ type: 'scroll', screenId: screen.id, ratio: Math.max(0, Math.min(1, ratio)), userTime });
    },
    measure(baselineWidth) {
      if (!disposed && !failed) port.postMessage({ type: 'measure', screenId: screen.id, baselineWidth });
    },
    snapshot() {
      try {
        return { markup: prepared ? serializeMarkup(prepared.root) : '', selectedChoices: [...selected], values: { ...prepared?.values } };
      } catch (error) { fail(error.message); throw error; }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stop();
      wrapper.remove();
      if (active.get(container) === handle) active.delete(container);
    },
  };
  active.set(container, handle);
  container.append(wrapper);
  function stop() {
    clearTimeout(watchdog);
    abort.abort();
    if (worker) {
      worker.terminate();
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker = undefined;
    }
    queue.length = 0;
    port.postMessage({ type: 'dispose', screenId: screen.id });
    port.onmessage = null;
    iframe.onload = null;
    port.close(); channel.port2.close();
    iframe.remove();
    frameReady.resolve(); finished.resolve();
  }
  function fail(reason) {
    if (disposed || failed) return;
    failed = true;
    stop();
    const alert = document.createElement('p');
    alert.setAttribute('role', 'alert');
    alert.textContent = `Preview stopped: ${String(reason).slice(0, 2048)}`;
    wrapper.append(alert);
    options.onFailure?.(String(reason));
  }
  function armWatchdog(milliseconds = 2000) {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => fail('Worker watchdog time limit'), milliseconds);
  }
  function pump() {
    if (disposed || failed || busy || inFlight || queue.length === 0) return;
    const event = queue.shift();
    inFlight = ++nextRequest;
    armWatchdog();
    worker.postMessage({ type: 'event', screenId: screen.id, request: inFlight, event });
  }
  function value(id, text, state) {
    if (!Object.hasOwn(prepared.values, id)) return;
    prepared.values[id] = text;
    const node = prepared.nodes.get(id);
    if (node.localName === 'select') {
      if (state?.selected) for (const option of node.options) option.selected = state.selected.includes(option.id);
      else if (!node.multiple) node.value = text;
      for (const option of node.options) option.toggleAttribute('selected', option.selected);
    } else {
      node.value = text;
      if (node.localName === 'textarea') node.textContent = text;
      else node.setAttribute('value', text);
    }
    if (typeof state?.checked === 'boolean') {
      node.checked = state.checked;
      node.toggleAttribute('checked', state.checked);
      if (node.type === 'radio' && node.name && state.checked) {
        for (const other of prepared.nodes.values()) if (other !== node && other.localName === 'input' && other.type === 'radio' && other.name === node.name) {
          other.checked = false; other.removeAttribute('checked');
        }
      }
    }
  }
  function apply(operations) {
    if (!Array.isArray(operations) || operations.length > 128) throw new Error('Operation queue limit');
    for (const operation of operations) {
      if (!operation || typeof operation.value !== 'string' || operation.value.length > 4096 || !['text', 'toggle', 'choice'].includes(operation.kind)) throw new Error('Invalid UI operation');
      if (operation.kind === 'choice') {
        if (operation.id !== '' || operation.value.length > 1024) throw new Error('Invalid choice');
      } else if (!prepared.nodes.has(operation.id)) throw new Error('Unknown element ID');
      if (operation.kind === 'toggle' && !/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(operation.value)) throw new Error('Invalid class name');
    }
    port.postMessage({ type: 'apply', screenId: screen.id, operations: operations.filter(operation => operation.kind !== 'choice') });
    for (const operation of operations) {
      if (disposed || failed) return;
      if (operation.kind === 'choice') {
        if (options.comparison) continue;
        if (selected.has(operation.value)) selected.delete(operation.value); else selected.add(operation.value);
        if (selected.size > 128) throw new Error('Selection size limit');
        emit({ screenId: screen.id, selectedChoices: [...selected], choice: operation.value });
      } else {
        const node = prepared.nodes.get(operation.id);
        if (!node || !prepared.root.contains(node)) throw new Error('Unknown element ID');
        if (operation.kind === 'text') {
          for (const child of node.querySelectorAll('[id]')) { prepared.nodes.delete(child.id); delete prepared.values[child.id]; }
          node.textContent = operation.value;
          if (node.localName === 'textarea') node.value = operation.value;
          if (Object.hasOwn(prepared.values, node.id)) prepared.values[node.id] = node.value;
          const select = node.closest('select');
          if (select && select !== node) prepared.values[select.id] = select.value;
        } else {
          node.classList.toggle(operation.value);
          if (operation.value === 'selected' && node.hasAttribute('data-choice') && (!node.matches('input,select,textarea,a[href]') || node.hasAttribute('aria-pressed'))) node.setAttribute('aria-pressed', String(node.classList.contains('selected')));
        }
      }
    }
  }
  try {
    if (!SCREEN_ID.test(screen.id)) throw new Error('Invalid screen ID');
    const initial = saved?.selectedChoices ?? selectedChoices;
    if (!Array.isArray(initial) || initial.length > 128 || initial.some(value => typeof value !== 'string' || value.length > 1024)) throw new Error('Invalid initial selection');
    for (const value of initial) {
      if (selected.has(value)) throw new Error('Duplicate initial choice');
      selected.add(value);
    }
    prepared = options.prepared ?? await prepareMarkup(screen, abort.signal, Boolean(saved));
    if (disposed) return handle;
    if (saved) for (const [id, text] of Object.entries(saved.values)) if (typeof text === 'string' && text.length <= 4096 && prepared.nodes.has(id)) value(id, text);
    const nonce = [...document.scripts].find(script => script.nonce)?.nonce;
    if (!nonce || !/^[A-Za-z0-9_-]+$/.test(nonce)) throw new Error('Missing trusted frame nonce');
    const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
    port.onmessage = event => {
      if (disposed || failed) return;
      const message = event.data;
      if (message?.screenId !== screen.id) return;
      if (message.type === 'ready') { frameReady.resolve(); return; }
      if (message.type === 'escape') { options.onEscape?.(); return; }
      if (message.type === 'viewport') {
        if (Number.isFinite(message.ratio) && message.ratio >= 0 && message.ratio <= 1 && typeof message.scrollable === 'boolean' && Number.isFinite(message.width) && message.width > 0) {
          if (typeof message.userScroll !== 'boolean' || typeof message.needsBaseline !== 'boolean' || !Number.isFinite(message.userTime) || message.userTime < 0 || (message.baselineWidth !== null && (!Number.isFinite(message.baselineWidth) || message.baselineWidth <= 0))) return;
          options.onViewport?.({ ratio: message.ratio, scrollable: message.scrollable, width: message.width, userScroll: message.userScroll, userTime: message.userTime, baselineWidth: message.baselineWidth, needsBaseline: message.needsBaseline === true });
        }
        return;
      }
      if (saved) return;
      if (message.type === 'error') { fail('Input event queue limit'); return; }
      const data = message.event;
      if (message.type !== 'event' || !prepared.nodes.has(data?.id) || !EVENTS.has(data.event) || typeof data.value !== 'string' || data.value.length > 4096 || typeof data.key !== 'string' || data.key.length > 64 || !Array.isArray(data.path) || data.path.length > 32 || data.path.some(id => !prepared.nodes.has(id))) { fail('Invalid input event'); return; }
      const node = prepared.nodes.get(data.id);
      if (data.checked !== null && (typeof data.checked !== 'boolean' || node.localName !== 'input')) { fail('Invalid control state'); return; }
      if (data.selected !== null && (node.localName !== 'select' || !Array.isArray(data.selected) || data.selected.length > 128 || data.selected.some(id => prepared.nodes.get(id)?.localName !== 'option' || !node.contains(prepared.nodes.get(id))))) { fail('Invalid select state'); return; }
      if (queue.length >= 64) { fail('Input event queue limit'); return; }
      value(data.id, data.value, data);
      queue.push(data);
      pump();
    };
    port.start();
    iframe.onload = () => {
      if (disposed || failed) return;
      iframe.contentWindow.postMessage({ type: 'connect', screenId: screen.id }, '*', [channel.port2]);
    };
    iframe.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer"></head><body><div>${serializeMarkup(prepared.root)}</div><script nonce="${nonce}">(${frameBridge.toString()})(${JSON.stringify(screen.id)},${Boolean(saved)})</script></body></html>`;
    armWatchdog(10000);
    wrapper.prepend(iframe);
    await frameReady.promise;
    if (disposed || failed) return handle;
    if (saved) { clearTimeout(watchdog); return handle; }
    worker = new Worker(new URL('./runtime.worker.js', import.meta.url), { type: 'module' });
    worker.onerror = event => { event.preventDefault(); fail(`Worker initialization or execution failed: ${event.message}`); };
    worker.onmessageerror = () => fail('Invalid worker message');
    worker.onmessage = event => {
      if (disposed || failed) return;
      const message = event.data;
      if (message?.screenId !== screen.id) return;
      if (message.type === 'initialized') { armWatchdog(); return; }
      if (message.type === 'error') { fail(message.error); return; }
      if (message.type === 'busy') {
        if (busy || message.sequence !== lastTurn + 1) { fail('Invalid worker sequence'); return; }
        busy = true; runningTurn = message.sequence;
        if (!inFlight) armWatchdog();
        return;
      }
      if (message.type !== 'result' || !busy || message.sequence !== runningTurn || (message.reply !== 0 && message.reply !== inFlight)) { fail('Invalid worker result'); return; }
      clearTimeout(watchdog);
      busy = false; lastTurn = runningTurn;
      try { apply(message.operations); }
      catch (error) { fail(error.message); return; }
      if (message.reply === inFlight) {
        if (inFlight !== 1) port.postMessage({ type: 'ack', screenId: screen.id });
        inFlight = 0;
      }
      finished.resolve();
      pump();
    };
    inFlight = ++nextRequest;
    worker.postMessage({ type: 'init', screenId: screen.id, request: inFlight, nodes: [...prepared.nodes.keys()], values: prepared.values, textareas: [...prepared.nodes.values()].filter(node => node.localName === 'textarea').map(node => node.id), scripts: prepared.scripts });
    await finished.promise;
  } catch (error) { if (!disposed) fail(error.message); }
  return handle;
}
