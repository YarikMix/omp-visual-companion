/** @typedef {import('../src/history').Diagram} Diagram */
/** @typedef {{items: Diagram[], selectedId: string|null, unread: number, zoom: number, left: number, top: number}} HistoryState */
import { subscribe } from "./channel.js";

/** @param {HistoryState} previous @param {Diagram[]} items @param {"restore"|"latest"} [selection] @returns {HistoryState} */
export function updateHistory(previous, items, selection) {
  if (selection === "restore") return { items, selectedId: null, unread: 0, zoom: 1, left: 0, top: 0 };
  if (selection === "latest") return { items, selectedId: items.at(-1)?.id ?? null, unread: 0, zoom: 1, left: 0, top: 0 };
  const selected = items.find(item => item.id === previous.selectedId);
  const wasLatest = previous.selectedId === previous.items.at(-1)?.id;
  if (!selected || (wasLatest && items.at(-1)?.id !== previous.selectedId)) {
    return { items, selectedId: items.at(-1)?.id ?? null, unread: 0, zoom: 1, left: 0, top: 0 };
  }
  const known = new Set(previous.items.map(item => item.id));
  const added = items.reduce((count, item) => count + Number(!known.has(item.id)), 0);
  return { ...previous, items, unread: wasLatest ? 0 : previous.unread + added };
}

export function createLatestRenderer(render, apply) {
  let generation = 0;
  return async source => {
    const own = ++generation;
    try {
      const result = source === null ? null : await render(source);
      if (own === generation) apply(result, null);
    } catch (error) {
      if (own === generation) apply(null, error);
    }
  };
}

async function classicScript(id) {
  const script = document.createElement("script");
  script.src = new URL(id, import.meta.url).href;
  const loaded = Promise.withResolvers();
  script.onload = loaded.resolve;
  script.onerror = () => loaded.reject(new Error("Unable to load the local renderer"));
  document.head.append(script);
  await loaded.promise;
}

function validatedSvg(svg) {
  const clean = globalThis.DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ["a", "image", "foreignObject", "script", "animate", "set"],
    FORBID_ATTR: ["href", "xlink:href", "src", "target"],
  });
  const parsed = new DOMParser().parseFromString(clean, "image/svg+xml");
  const root = parsed.documentElement;
  if (root.localName !== "svg" || parsed.querySelector("parsererror")) throw new Error("Invalid local SVG");
  for (const node of root.querySelectorAll("*")) {
    for (const attribute of node.attributes) {
      if (/^on/i.test(attribute.name) || /(?:https?:|data:|javascript:|@import|url\(\s*["']?(?!#))/i.test(attribute.value)) {
        throw new Error("External SVG resources are not supported");
      }
    }
    if (node.localName === "style" && /@import|url\(\s*["']?(?!#)/i.test(node.textContent)) throw new Error("External SVG styles are not supported");
  }
  return document.importNode(root, true);
}

async function mount() {
  const policy = document.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'none'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";
  document.head.append(policy);
  const style = document.createElement("link");
  style.rel = "stylesheet"; style.href = new URL("diagrams.css", import.meta.url).href;
  document.head.append(style);
  const response = await fetch(new URL("diagrams.html", import.meta.url));
  if (!response.ok) throw new Error("Unable to load the local viewer");
  const layout = new DOMParser().parseFromString(await response.text(), "text/html");
  document.body.replaceChildren(...[...layout.body.childNodes].map(node => document.importNode(node, true)));
  await classicScript("purify.min.js");
  await classicScript("mermaid.min.js");
  const russian = /^ru(?:-|$)/i.test(navigator.language);
  const labels = russian ? {
    controls: "Управление схемой", history: "История схем", navigation: "Навигация по схеме",
    previous: "Предыдущая схема", next: "Следующая схема", fit: "Вписать схему",
    zoomIn: "Увеличить", zoomOut: "Уменьшить", zoomLevel: "Масштаб", fitText: "Вписать",
    canvas: "Холст схемы: стрелки — перенос, плюс и минус — масштаб, F — вписать",
  } : {
    controls: "Diagram controls", history: "Diagram history", navigation: "Diagram navigation",
    previous: "Previous diagram", next: "Next diagram", fit: "Fit diagram",
    zoomIn: "Zoom in", zoomOut: "Zoom out", zoomLevel: "Zoom level", fitText: "Fit",
    canvas: "Diagram canvas, arrows to pan, plus and minus to zoom, F to fit",
  };
  document.documentElement.lang = russian ? "ru" : "en";
  document.title = russian ? "Схемы — Visual Companion" : "Diagrams — Visual Companion";
  for (const [selector, label] of [
    ["header", labels.controls], ["#history", labels.history], ["nav", labels.navigation],
    ["#previous", labels.previous], ["#next", labels.next], ["#fit", labels.fit],
    ["#zoom-in", labels.zoomIn], ["#zoom-out", labels.zoomOut], ["#zoom-level", labels.zoomLevel],
    ["#viewport", labels.canvas],
  ]) {
    const element = document.querySelector(selector);
    element.setAttribute("aria-label", label);
    element.title = label;
  }
  document.querySelector('label[for="history"]').textContent = labels.history;
  document.querySelector("#fit").textContent = labels.fitText;
  const themeQuery = matchMedia("(prefers-color-scheme: dark)");
  let dark = themeQuery.matches;
  const select = document.querySelector("#history");
  const viewport = document.querySelector("#viewport");
  const drawing = document.querySelector("#drawing");
  const errorText = document.querySelector("#error");
  const latest = document.querySelector("#latest");
  const previous = document.querySelector("#previous");
  const next = document.querySelector("#next");
  const zoomLevel = document.querySelector("#zoom-level");
  let state = { items: [], selectedId: null, unread: 0, zoom: 1, left: 0, top: 0 };
  let svgWidth = 1, svgHeight = 1, renderId = 0;
  let fitted = true;
  let pendingSource = null;
  let activeRender = Promise.resolve();
  let renderQueue = Promise.resolve();

  function transform() {
    drawing.style.transform = `translate(${state.left}px, ${state.top}px) scale(${state.zoom})`;
    zoomLevel.textContent = `${Math.round(state.zoom * 100)}%`;
  }
  function fit() {
    if (!drawing.firstChild) return;
    state.zoom = Math.min((viewport.clientWidth - 16) / svgWidth, (viewport.clientHeight - 16) / svgHeight);
    state.left = (viewport.clientWidth - svgWidth * state.zoom) / 2;
    state.top = (viewport.clientHeight - svgHeight * state.zoom) / 2;
    fitted = true; transform();
  }
  const render = createLatestRenderer(async source => {
    // Конфигурация источника не может ослабить локальную политику
    if (/%%\s*\{|^\s*---/m.test(source)) throw new Error("Source configuration is not supported");
    const renderDark = dark;
    const draw = async () => {
      // Инициализация и отрисовка одной темы не пересекаются с другой
      globalThis.mermaid.initialize({
        startOnLoad: false, securityLevel: "strict", htmlLabels: false,
        suppressErrorRendering: true, theme: renderDark ? "dark" : "default",
        secure: ["secure", "securityLevel", "startOnLoad", "htmlLabels", "theme", "themeCSS", "themeVariables", "flowchart", "maxTextSize", "maxEdges", "suppressErrorRendering"],
      });
      const stage = document.createElement("div");
      stage.className = "render-stage"; stage.inert = true; stage.setAttribute("aria-hidden", "true");
      document.body.append(stage);
      try {
        const { svg } = await globalThis.mermaid.render(`diagram-${++renderId}`, source, stage);
        return validatedSvg(svg);
      } finally {
        stage.remove();
      }
    };
    renderQueue = renderQueue.then(draw, draw);
    return renderQueue;
  }, (svg, error) => {
    drawing.replaceChildren(); errorText.textContent = ""; errorText.hidden = !error;
    if (error) {
      errorText.textContent = `${error instanceof Error ? error.message : String(error)}\n\n${pendingSource ?? ""}`;
    }
    if (svg) {
      const box = svg.viewBox.baseVal;
      if (!(box.width > 0 && box.height > 0)) throw new Error("Invalid SVG dimensions");
      svgWidth = box.width; svgHeight = box.height;
      svg.setAttribute("width", String(svgWidth)); svg.setAttribute("height", String(svgHeight));
      svg.style.maxWidth = "none";
      drawing.append(svg);
      if (fitted) fit(); else transform();
    }
  });
  function controls() {
    select.replaceChildren(...state.items.map((item, index) => {
      const option = document.createElement("option"); option.value = item.id;
      let title = item.title;
      if (!title) title = `${russian ? "Схема" : "Diagram"} ${item.ordinal}`;
      option.textContent = `${index + 1} / ${state.items.length} — ${title}`; return option;
    }));
    select.value = state.selectedId ?? "";
    select.disabled = state.items.length === 0;
    const index = state.items.findIndex(item => item.id === state.selectedId);
    previous.disabled = index <= 0; next.disabled = index < 0 || index === state.items.length - 1;
    latest.hidden = state.unread === 0;
    if (russian) latest.textContent = `Новых схем: ${state.unread}`;
    else latest.textContent = `${state.unread} new diagram${state.unread === 1 ? "" : "s"}`;
  }
  async function show() {
    controls();
    pendingSource = state.items.find(item => item.id === state.selectedId)?.source ?? null;
    await render(pendingSource);
  }
  function applyTheme(value) {
    dark = value;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    activeRender = show();
  }
  const themeChanged = event => applyTheme(event.matches);
  themeQuery.addEventListener("change", themeChanged);
  applyTheme(dark);
  function choose(id) {
    if (!state.items.some(item => item.id === id)) return;
    state.selectedId = id;
    if (id === state.items.at(-1)?.id) state.unread = 0;
    state.zoom = 1; state.left = 0; state.top = 0; fitted = true;
    activeRender = show();
  }
  select.addEventListener("change", () => choose(select.value));
  previous.addEventListener("click", () => choose(state.items[state.items.findIndex(item => item.id === state.selectedId) - 1]?.id));
  next.addEventListener("click", () => choose(state.items[state.items.findIndex(item => item.id === state.selectedId) + 1]?.id));
  latest.addEventListener("click", () => choose(state.items.at(-1)?.id));
  document.querySelector("#fit").addEventListener("click", fit);
  function zoom(factor) {
    const value = Math.max(0.02, Math.min(10, state.zoom * factor));
    const ratio = value / state.zoom;
    state.left = viewport.clientWidth / 2 - (viewport.clientWidth / 2 - state.left) * ratio;
    state.top = viewport.clientHeight / 2 - (viewport.clientHeight / 2 - state.top) * ratio;
    state.zoom = value; fitted = false; transform();
  }
  document.querySelector("#zoom-in").addEventListener("click", () => zoom(1.2));
  document.querySelector("#zoom-out").addEventListener("click", () => zoom(1 / 1.2));
  viewport.addEventListener("keydown", event => {
    if (event.key === "+" || event.key === "=") zoom(1.2);
    else if (event.key === "-") zoom(1 / 1.2);
    else if (event.key.toLowerCase() === "f") fit();
    else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
      if (event.key === "ArrowLeft") state.left -= 28;
      if (event.key === "ArrowRight") state.left += 28;
      if (event.key === "ArrowUp") state.top -= 28;
      if (event.key === "ArrowDown") state.top += 28;
      fitted = false; transform();
    } else return;
    event.preventDefault();
  });
  let pointer = null;
  viewport.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary || pointer || !drawing.firstChild || event.target.closest("#error")) return;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    viewport.setPointerCapture(event.pointerId);
    viewport.focus({ preventScroll: true });
  });
  viewport.addEventListener("pointermove", event => {
    if (!pointer || pointer.id !== event.pointerId) return;
    state.left += event.clientX - pointer.x; state.top += event.clientY - pointer.y;
    pointer.x = event.clientX; pointer.y = event.clientY; fitted = false; transform();
  });
  function endPan(event) {
    if (!pointer || pointer.id !== event.pointerId) return;
    pointer = null;
    if (viewport.hasPointerCapture(event.pointerId)) viewport.releasePointerCapture(event.pointerId);
  }
  viewport.addEventListener("lostpointercapture", endPan);
  viewport.addEventListener("pointercancel", endPan);
  viewport.addEventListener("pointerup", endPan);
  const observer = new ResizeObserver(() => {
    if (fitted && state.selectedId === state.items.at(-1)?.id) fit();
  });
  observer.observe(viewport);
  const stop = subscribe("diagrams", async view => {
    const before = state.items.find(item => item.id === state.selectedId);
    state = updateHistory(state, view.items, view.selection);
    const after = state.items.find(item => item.id === state.selectedId);
    controls();
    if (before?.id !== after?.id || before?.source !== after?.source) {
      fitted = true;
      activeRender = show();
    }
    let pending;
    do {
      pending = activeRender;
      await pending;
    } while (pending !== activeRender);
  }, undefined, () => {
    observer.disconnect();
    state = updateHistory(state, [], "restore");
    activeRender = show();
  });
  window.addEventListener("pagehide", () => { stop(); observer.disconnect(); themeQuery.removeEventListener("change", themeChanged); }, { once: true });
}

if (typeof document !== "undefined" && location.pathname.startsWith("/c/diagrams/")) {
  void mount().catch(error => { document.body.textContent = error instanceof Error ? error.message : "Unable to load the local viewer"; });
}
