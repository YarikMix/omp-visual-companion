import { QuickJSWASMModule } from './module-ES6BEMUI.mjs';
import { QuickJSFFI } from './ffi.mjs';
import loadWasm from './emscripten-module.browser.mjs';

const EVENTS = new Set(['click', 'input', 'change', 'keydown']);
let screenId;
let runtime;
let context;
let dispatch;
let fireTimer;
let deadline = 0;
let interrupted = false;
let fatal;
let operations;
let turn = 0;
let stopped = false;
const timers = new Map();
let nodes;

function stop(error) {
  if (stopped) return;
  stopped = true;
  for (const timer of timers.values()) clearTimeout(timer.native);
  timers.clear();
  postMessage({ type: 'error', screenId, error: String(error.message ?? error).slice(0, 2048) });
  dispatch?.dispose();
  fireTimer?.dispose();
  context?.dispose();
  runtime?.dispose();
  self.close();
}

function checked(result) {
  if (result.error) {
    const name = context.getProp(result.error, 'name');
    const message = context.getProp(result.error, 'message');
    const text = `${context.getString(name)}: ${context.getString(message)}`;
    name.dispose(); message.dispose(); result.error.dispose();
    throw new Error(interrupted ? 'CPU time limit (500 ms)' : text);
  }
  result.value.dispose();
}

function run(reply, work) {
  if (stopped) return;
  const sequence = ++turn;
  postMessage({ type: 'busy', screenId, sequence });
  operations = [];
  fatal = undefined;
  interrupted = false;
  deadline = performance.now() + 500;
  try {
    work();
    const jobs = runtime.executePendingJobs(64);
    if (jobs.error) checked(jobs);
    if (runtime.hasPendingJob()) throw new Error('Pending job queue limit');
    if (fatal) throw fatal;
    if (performance.now() > deadline) throw new Error('CPU time limit (500 ms)');
    postMessage({ type: 'result', screenId, sequence, reply, operations });
  } catch (error) { stop(error); }
}

// Этот код исполняется только внутри QuickJS и не получает объекты Worker или DOM
const bootstrap = `
(() => {
  const send = globalThis.__op, schedule = globalThis.__timer, cancel = globalThis.__cancel, fault = globalThis.__fault;
  delete globalThis.__op; delete globalThis.__timer; delete globalThis.__cancel; delete globalThis.__fault;
  const nodes = new Set(globalThis.__nodes), values = globalThis.__values, textareas = new Set(globalThis.__textareas);
  delete globalThis.__nodes; delete globalThis.__values; delete globalThis.__textareas;
  const parse = JSON.parse;
  const listeners = new Map(), timers = new Map();
  let nextTimer = 0, listenerCount = 0;
  function fail(message) { fault(message); throw new Error(message); }
  function id(value) { if (typeof value !== 'string' || !nodes.has(value)) fail('Unknown element ID'); return value; }
  function text(value) { if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') fail('Unsupported UI value'); return String(value); }
  const api = Object.freeze({
    on(target, event, handler) {
      id(target);
      if (!['click','input','change','keydown'].includes(event) || typeof handler !== 'function') fail('Unsupported event or handler');
      if (++listenerCount > 512) fail('Handler queue limit');
      const key = target + '/' + event;
      if (!listeners.has(key)) listeners.set(key, []);
      listeners.get(key).push(handler);
    },
    text(target, value) {
      const key = id(target), next = text(value);
      send('text', key, next);
      if (textareas.has(key)) values[key] = next;
    },
    value(target) {
      const key = id(target);
      if (!Object.hasOwn(values, key)) return '';
      return values[key];
    },
    toggle(target, className) { send('toggle', id(target), text(className)); },
    choice(value) { send('choice', '', text(value)); }
  });
  globalThis.ui = new Proxy(api, { get(target, property) { if (!Object.hasOwn(target, property)) fail('Unknown UI API'); return target[property]; } });
  function timer(callback, delay, interval, args) {
    if (typeof callback !== 'function' || !Number.isFinite(delay) || delay < 0 || delay > 2147483647) fail('Unsupported timer');
    const token = ++nextTimer;
    timers.set(token, { callback, interval, args }); schedule(token, Math.max(10, delay), interval);
    return token;
  }
  globalThis.setTimeout = (callback, delay = 0, ...args) => timer(callback, delay, false, args);
  globalThis.setInterval = (callback, delay = 0, ...args) => timer(callback, delay, true, args);
  globalThis.clearTimeout = globalThis.clearInterval = token => { timers.delete(token); cancel(token); };
  return {
    dispatch(json) {
      const event = parse(json);
      if (Object.hasOwn(values, event.id)) values[event.id] = event.value;
      const data = Object.freeze({ type: event.event, targetId: event.id, value: event.value, key: event.key });
      for (const target of event.path) for (const handler of listeners.get(target + '/' + event.event) ?? []) handler(data);
    },
    timer(token) {
      const entry = timers.get(token); if (!entry) return;
      if (!entry.interval) timers.delete(token);
      entry.callback(...entry.args);
    }
  };
})()
`;

async function initialize(message) {
  screenId = message.screenId;
  nodes = new Set(message.nodes);
  if (nodes.size > 2048 || message.scripts.length > 576) throw new Error('Initialization size limit');
  const module = await loadWasm({
    locateFile: () => new URL('./emscripten-module.wasm', import.meta.url).href,
    wasmMemory: new WebAssembly.Memory({ initial: 256, maximum: 1024 }),
    print: () => {}, printErr: () => {},
  });
  module.type = 'sync';
  const quickjs = new QuickJSWASMModule(module, new QuickJSFFI(module));
  runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(32 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  runtime.setInterruptHandler(() => {
    if (performance.now() <= deadline) return false;
    interrupted = true;
    return true;
  });
  context = runtime.newContext();
  function string(handle, limit) {
    if (context.typeof(handle) !== 'string') throw new Error('Unsupported operation argument');
    const value = context.getString(handle);
    if (value.length > limit) throw new Error('Operation size limit');
    return value;
  }
  function expose(name, fn) {
    const handle = context.newFunction(name, (...args) => {
      try { return fn(...args); }
      catch (error) { fatal = error; throw error; }
    });
    context.setProp(context.global, name, handle); handle.dispose();
  }
  expose('__fault', reason => { fatal = new Error(string(reason, 1024)); });
  expose('__op', (kindHandle, idHandle, valueHandle) => {
    const kind = string(kindHandle, 16), id = string(idHandle, 128), value = string(valueHandle, 4096);
    if (!['text', 'toggle', 'choice'].includes(kind) || (kind !== 'choice' && !nodes.has(id))) throw new Error('Unknown operation or element ID');
    if (kind === 'toggle' && !/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(value)) throw new Error('Unsupported class name');
    if (kind === 'choice' && value.length > 1024) throw new Error('Choice size limit');
    if (operations.length >= 128) throw new Error('Operation queue limit');
    operations.push({ kind, id, value });
  });
  expose('__timer', (idHandle, delayHandle, intervalHandle) => {
    const id = context.getNumber(idHandle), delay = context.getNumber(delayHandle);
    const interval = context.dump(intervalHandle) === true;
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isFinite(delay) || delay < 10 || delay > 2147483647 || timers.size >= 64) throw new Error('Timer queue limit');
    const entry = { native: null, interval };
    const tick = () => {
      if (!timers.has(id) || stopped) return;
      if (!interval) timers.delete(id);
      run(0, () => {
        const token = context.newNumber(id);
        try { checked(context.callFunction(fireTimer, context.undefined, token)); }
        finally { token.dispose(); }
      });
      if (interval && timers.has(id) && !stopped) entry.native = setTimeout(tick, delay);
    };
    timers.set(id, entry);
    entry.native = setTimeout(tick, delay);
  });
  expose('__cancel', idHandle => {
    const id = context.getNumber(idHandle);
    clearTimeout(timers.get(id)?.native); timers.delete(id);
  });
  // Только сериализованные начальные данные пересекают границу VM
  deadline = performance.now() + 500;
  checked(context.evalCode(`globalThis.__nodes=JSON.parse(${JSON.stringify(JSON.stringify(message.nodes))});globalThis.__values=JSON.parse(${JSON.stringify(JSON.stringify(message.values))});globalThis.__textareas=JSON.parse(${JSON.stringify(JSON.stringify(message.textareas))});`, 'state.js', { type: 'global' }));
  const result = context.evalCode(bootstrap, 'ui.js', { type: 'global' });
  if (result.error) { checked(result); return; }
  dispatch = context.getProp(result.value, 'dispatch');
  fireTimer = context.getProp(result.value, 'timer');
  result.value.dispose();
  postMessage({ type: 'initialized', screenId });
  run(message.request, () => {
    for (const script of message.scripts) checked(context.evalCode(script, 'screen.js', { type: 'global' }));
  });
}

self.onmessage = event => {
  const message = event.data;
  if (!screenId && message?.type === 'init') {
    initialize(message).catch(stop);
    return;
  }
  if (stopped || message?.screenId !== screenId || message.type !== 'event' || !context) return;
  const data = message.event;
  if (!nodes.has(data?.id) || !EVENTS.has(data.event) || typeof data.value !== 'string' || data.value.length > 4096 || typeof data.key !== 'string' || data.key.length > 64 || !Array.isArray(data.path) || data.path.length > 32 || data.path.some(id => !nodes.has(id))) { stop(new Error('Invalid input event')); return; }
  run(message.request, () => {
    const json = context.newString(JSON.stringify(data));
    try { checked(context.callFunction(dispatch, context.undefined, json)); }
    finally { json.dispose(); }
  });
};
