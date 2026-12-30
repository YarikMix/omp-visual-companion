import DOMPurify from './purify.es.mjs';

const ID = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;
const RESOURCE_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
const EVENTS = new Set(['click', 'input', 'change', 'keydown']);
const MAX_SOURCE_MARKUP_BYTES = 1024 * 1024;
const MAX_NORMALIZED_MARKUP_BYTES = 16 * 1024 * 1024;
const TAGS = 'div span p section article header footer main nav aside h1 h2 h3 h4 h5 h6 ul ol li dl dt dd pre code blockquote strong em b i u s small sub sup br hr button input textarea select option optgroup label fieldset legend output progress meter details summary table thead tbody tfoot tr th td caption colgroup col img figure figcaption a svg g path rect circle ellipse line polyline polygon text tspan'.split(' ');
const ATTRS = 'id class title role tabindex style src alt width height type value checked disabled readonly multiple selected placeholder min max step maxlength rows cols for name open colspan rowspan scope viewBox d x y x1 x2 y1 y2 cx cy r rx ry points fill stroke stroke-width transform text-anchor data-choice data-multi'.split(' ');
const PROPERTIES = new Set(('display position top right bottom left inset z-index box-sizing width height min-width max-width min-height max-height margin margin-top margin-right margin-bottom margin-left padding padding-top padding-right padding-bottom padding-left gap row-gap column-gap grid grid-template-columns grid-template-rows grid-column grid-row grid-auto-flow grid-auto-columns grid-auto-rows flex flex-direction flex-wrap flex-grow flex-shrink flex-basis align-items align-content align-self justify-content justify-items justify-self order overflow overflow-x overflow-y color background background-color background-image border border-width border-style border-color border-radius border-top border-right border-bottom border-left outline outline-offset box-shadow opacity font font-family font-size font-weight font-style line-height letter-spacing text-align text-decoration text-transform text-overflow white-space word-break overflow-wrap vertical-align list-style list-style-type cursor user-select pointer-events appearance accent-color object-fit object-position transform transform-origin transition transition-property transition-duration transition-timing-function animation animation-name animation-duration animation-delay animation-iteration-count animation-direction animation-fill-mode animation-play-state animation-timing-function fill stroke stroke-width').split(' '));
const FUNCTIONS = new Set('rgb rgba hsl hsla oklch oklab lab lch calc min max clamp repeat minmax linear-gradient radial-gradient repeating-linear-gradient repeating-radial-gradient translate translatex translatey translate3d scale scalex scaley scale3d rotate rotatex rotatey rotatez skew skewx skewy matrix matrix3d cubic-bezier steps'.split(' '));
const CUSTOM_PROPERTY = /^--[A-Za-z_][A-Za-z0-9_-]{0,127}$/;

function closingParenthesis(value, start) {
  let depth = 1;
  for (let index = start; index < value.length; index++) {
    if (value[index] === '(') depth++;
    else if (value[index] === ')' && --depth === 0) return index;
  }
  return -1;
}

function safeCssValue(value, scalar = false, depth = 0, directResources = false) {
  if (depth > 32 || /[\\<>@\x00-\x1f]/.test(value)) return false;
  const functions = /(?<![\w-])([-a-z_][\w-]*)\s*\(/gi;
  let match;
  while ((match = functions.exec(value))) {
    const name = match[1].toLowerCase();
    if (name !== 'var') {
      if (name === 'url' && directResources && !scalar) {
        const end = closingParenthesis(value, match.index + match[0].length);
        if (end === -1) return false;
        functions.lastIndex = end + 1;
        continue;
      }
      if (!FUNCTIONS.has(name)) return false;
      continue;
    }
    const start = match.index + match[0].length;
    const end = closingParenthesis(value, start);
    if (end === -1) return false;
    const argumentsText = value.slice(start, end);
    const comma = argumentsText.indexOf(',');
    const property = (comma === -1 ? argumentsText : argumentsText.slice(0, comma)).trim();
    if (!CUSTOM_PROPERTY.test(property)) return false;
    if (comma !== -1 && !safeCssValue(argumentsText.slice(comma + 1).trim(), true, depth + 1)) return false;
    functions.lastIndex = end + 1;
  }
  if (!scalar) return true;
  // Переменные не хранят строки, URL или произвольные последовательности токенов
  if (/^var\s*\(/i.test(value)) return closingParenthesis(value, value.indexOf('(') + 1) === value.length - 1;
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:%|px|em|rem|ch|ex|vw|vh|vmin|vmax|svw|svh|dvw|dvh|cm|mm|in|pt|pc|q|deg|rad|turn|s|ms)?$/i.test(value)) return true;
  return /^[#\w\s.,%()+/-]+$/.test(value) && CSS.supports('color', value);
}

function markupBytes(value, escaped = false) {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (escaped && (code === 34 || code === 160)) bytes += 6;
    else if (escaped && code === 38) bytes += 5;
    else if (escaped && (code === 60 || code === 62)) bytes += 4;
    else if (code < 128) bytes++;
    else if (code < 2048) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) { bytes += 4; index++; }
    else bytes += 3;
  }
  return bytes;
}

function normalizedBytes(root) {
  // Считаем верхнюю границу экранированного UTF-8 до выделения строки innerHTML
  let bytes = 0;
  function reserve(size) {
    bytes += size;
    if (bytes > MAX_NORMALIZED_MARKUP_BYTES) throw new Error('Normalized markup size limit');
  }
  const pending = [root];
  while (pending.length) {
    const parent = pending.pop();
    for (const node of parent.childNodes) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        reserve(2 * node.localName.length + 5);
        for (const attribute of node.attributes) reserve(attribute.name.length + 4 + markupBytes(attribute.value, true));
        pending.push(node);
      } else if (node.nodeType === Node.TEXT_NODE) reserve(markupBytes(node.textContent, parent.localName !== 'style'));
      else if (node.nodeType === Node.COMMENT_NODE) reserve(markupBytes(node.textContent) + 7);
    }
  }
  return bytes;
}

export function serializeMarkup(root) {
  normalizedBytes(root);
  return root.innerHTML;
}

function* declaredProperties(style) {
  // CSSOM разворачивает shorthand с var() в longhand с пустыми значениями
  const source = style.cssText;
  let start = 0;
  let depth = 0;
  let quote = '';
  for (let index = 0; index <= source.length; index++) {
    const character = source[index];
    if (character === '\\') { index++; continue; }
    if (quote) { if (character === quote) quote = ''; continue; }
    if (character === '"' || character === "'") quote = character;
    else if (character === '(') depth++;
    else if (character === ')') depth--;
    else if ((character === ';' && depth === 0) || index === source.length) {
      const colon = source.indexOf(':', start);
      if (colon !== -1 && colon < index) yield source.slice(start, colon).trim();
      start = index + 1;
    }
  }
}

function declarations(style, resources, reserveResource, archived, stats) {
  const clean = [];
  for (const property of declaredProperties(style)) {
    const custom = CUSTOM_PROPERTY.test(property);
    let value = style.getPropertyValue(property).trim();
    if ((!PROPERTIES.has(property) && !custom) || value.length > (archived ? MAX_NORMALIZED_MARKUP_BYTES : 8192) || /[\\<>@\x00-\x1f]/.test(value)) {
      stats.filteredCssCount++;
      continue;
    }
    if (custom) {
      if (safeCssValue(value, true)) clean.push(`${property}:${value}`);
      else stats.filteredCssCount++;
      continue;
    }
    // Проверяем fallback до замены URL, иначе удаление ресурса скроет опасные токены
    if (!safeCssValue(value, false, 0, true)) { stats.filteredCssCount++; continue; }
    let invalidResource = false;
    value = value.replace(/url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/gi, (_match, _quote, ref) => {
      if (archived && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(ref)) return `url("${ref}")`;
      const resource = resources.get(ref.replace(/^asset:/, ''));
      if (!ref.startsWith('asset:') || !resource?.startsWith('data:image/')) { invalidResource = true; return ''; }
      reserveResource(resource);
      return `url("${resource}")`;
    });
    const withoutResources = value.replace(/url\("data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+"\)/g, '');
    if (invalidResource || !safeCssValue(withoutResources)) { stats.filteredCssCount++; continue; }
    clean.push(`${property}:${value}`);
  }
  return clean.join(';');
}

function stylesheet(source, resources, reserveResource, archived, stats) {
  // Конструируемая таблица не подключена к документу и не загружает @import
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(source);
  function rules(list) {
    const output = [];
    for (const rule of list) {
      if (rule.type === CSSRule.STYLE_RULE) {
        if (!/^[\w\s.#,:>+~*()[\]="'^$|%-]+$/.test(rule.selectorText)) continue;
        const body = declarations(rule.style, resources, reserveResource, archived, stats);
        if (body) output.push(`${rule.selectorText}{${body}}`);
      } else if (rule.type === CSSRule.MEDIA_RULE) {
        if (/^[\w\s():.\/-]+$/.test(rule.conditionText)) output.push(`@media ${rule.conditionText}{${rules(rule.cssRules)}}`);
      } else if (rule.type === CSSRule.KEYFRAMES_RULE && /^[\w-]+$/.test(rule.name)) {
        const frames = [];
        for (const frame of rule.cssRules) {
          if (/^[\d\s.,%a-z]+$/.test(frame.keyText)) frames.push(`${frame.keyText}{${declarations(frame.style, resources, reserveResource, archived, stats)}}`);
        }
        output.push(`@keyframes ${rule.name}{${frames.join('')}}`);
      }
    }
    return output.join('\n');
  }
  return rules(sheet.cssRules);
}

async function localResources(screen, references, signal, budget) {
  const resources = budget.resources;
  for (const id of references) {
    signal?.throwIfAborted();
    if (budget.loaded.has(id) || !RESOURCE_ID.test(id) || !Object.hasOwn(screen.assets ?? {}, id)) continue;
    budget.loaded.add(id);
    const asset = screen.assets[id];
    let bytes;
    if (asset instanceof Uint8Array) bytes = asset;
    else if (asset === `assets/${screen.id}/${id}` && RESOURCE_ID.test(screen.id)) {
      const response = await fetch(new URL('../' + asset, import.meta.url), { signal, redirect: 'error' });
      if (!response.ok) throw new Error('Local resource is unavailable');
      if (Number(response.headers.get('content-length')) > 8 * 1024 * 1024) throw new Error('Local resource size limit');
      bytes = new Uint8Array(await response.arrayBuffer());
    } else continue;
    signal?.throwIfAborted();
    budget.resourceBytes += bytes.byteLength;
    if (budget.resourceBytes > 8 * 1024 * 1024) throw new Error('Local resource size limit');
    let type;
    if (bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71 && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) type = 'png';
    else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) type = 'jpeg';
    else if (String.fromCharCode(...bytes.subarray(0, 6)) === 'GIF89a' || String.fromCharCode(...bytes.subarray(0, 6)) === 'GIF87a') type = 'gif';
    else if (String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') type = 'webp';
    if (!type) continue;
    let encoded = '';
    for (let offset = 0; offset < bytes.length; offset += 24576) encoded += btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24576)));
    resources.set(id, `data:image/${type};base64,${encoded}`);
  }
  return resources;
}

function preparationBudget() {
  return { expandedBytes: 0, normalizedBytes: 0, resourceBytes: 0, resources: new Map(), loaded: new Set() };
}

// Весь набор проверяется до создания первого iframe или Worker
export async function prepareVariants(screen, signal) {
  signal?.throwIfAborted();
  if (!Array.isArray(screen.variants) || screen.variants.length < 2 || screen.variants.length > 8) throw new Error('Variant count limit');
  let sourceBytes = 0;
  for (const variant of screen.variants) {
    if (typeof variant.html !== 'string') throw new Error('Markup size limit');
    sourceBytes += markupBytes(variant.html);
    if (sourceBytes > MAX_SOURCE_MARKUP_BYTES) throw new Error('Markup size limit');
  }
  const budget = preparationBudget();
  const prepared = [];
  for (const variant of screen.variants) {
    prepared.push(await prepareMarkup({ ...variant, id: screen.id, assets: screen.assets }, signal, false, budget));
    signal?.throwIfAborted();
  }
  return prepared;
}

export async function prepareMarkup(screen, signal, archived = false, budget = preparationBudget()) {
  signal?.throwIfAborted();
  const stats = { filteredCssCount: 0 };
  if (typeof screen.html !== 'string') throw new Error('Markup size limit');
  const sourceBytes = markupBytes(screen.html);
  if (sourceBytes > (archived ? MAX_NORMALIZED_MARKUP_BYTES : MAX_SOURCE_MARKUP_BYTES)) throw new Error('Markup size limit');
  budget.expandedBytes += sourceBytes;
  function reserveResource(resource) {
    // Каждая ссылка расходует общий бюджет до копирования data URI в DOM или CSS
    budget.expandedBytes += resource.length;
    if (budget.expandedBytes > MAX_NORMALIZED_MARKUP_BYTES) throw new Error('Expanded markup size limit');
  }
  // У этого документа нет browsing context, а содержимое template всегда инертно
  const document = window.document.implementation.createHTMLDocument('');
  const template = document.createElement('template');
  template.innerHTML = screen.html;
  const scripts = [];
  for (const script of template.content.querySelectorAll('script')) {
    if (!archived) {
      if (script.hasAttribute('src') || (script.type && !['text/javascript', 'application/javascript'].includes(script.type))) throw new Error('Unsupported script source or type');
      scripts.push(script.textContent);
    }
    script.remove();
  }
  if (scripts.length > 64) throw new Error('Script count limit');
  const sources = [];
  for (const style of template.content.querySelectorAll('style')) { sources.push(style.textContent); style.remove(); }
  const elements = [...template.content.querySelectorAll('*')];
  if (elements.length > 2048) throw new Error('Element count limit');
  const references = new Set();
  for (const element of elements) {
    if (element.localName === 'img') {
      const ref = element.getAttribute('src') ?? '';
      if (ref.startsWith('asset:')) references.add(ref.slice(6));
    }
    sources.push(element.getAttribute('style') ?? '');
  }
  for (const source of sources) for (const match of source.matchAll(/url\(\s*['"]?asset:([A-Za-z0-9_.-]+)['"]?\s*\)/gi)) references.add(match[1]);
  const resources = await localResources(screen, references, signal, budget);
  signal?.throwIfAborted();
  const handlers = [];
  const ids = new Set(elements.map(element => element.id).filter(Boolean));
  let nextId = 0;
  for (const element of elements) {
    if (!element.id) { do { element.id = `vc-${++nextId}`; } while (ids.has(element.id)); ids.add(element.id); }
    element.setAttribute('data-vc-element', element.id);
    for (const attribute of [...element.attributes]) {
      if (attribute.name.startsWith('on')) {
        const event = attribute.name.slice(2);
        if (!archived && EVENTS.has(event)) handlers.push({ id: element.id, event, source: attribute.value });
        element.removeAttributeNode(attribute);
      }
    }
    if (element.hasAttribute('style')) {
      const value = declarations(element.style, resources, reserveResource, archived, stats);
      if (value) element.setAttribute('style', value); else element.removeAttribute('style');
    }
    if (element.localName === 'img') {
      const ref = element.getAttribute('src') ?? '';
      let value;
      if (ref.startsWith('asset:')) {
        value = resources.get(ref.slice(6));
        if (value) reserveResource(value);
      }
      // Снимки уже содержат проверенные растровые data URI, не SVG и не HTML
      else if (archived && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(ref)) value = ref;
      if (value) element.setAttribute('src', value); else element.removeAttribute('src');
    }
    if (element.namespaceURI === 'http://www.w3.org/2000/svg') {
      for (const attribute of [...element.attributes]) {
        if (/[\\]|url\s*\(/i.test(attribute.value)) element.removeAttributeNode(attribute);
      }
    }
    if (element.localName === 'input' && !['text', 'number', 'checkbox', 'radio', 'range', 'button', 'color', 'date', 'email', 'search', 'tel', 'url', 'password'].includes(element.getAttribute('type') ?? 'text')) element.setAttribute('type', 'text');
  }
  const fragment = DOMPurify.sanitize(template.content, {
    ALLOWED_TAGS: TAGS, ALLOWED_ATTR: [...ATTRS, 'data-vc-element'], ALLOW_ARIA_ATTR: true, ALLOW_DATA_ATTR: false,
    ADD_DATA_URI_TAGS: ['img'], RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['template'],
  });
  const root = document.createElement('div');
  root.append(fragment);
  const nodes = new Map();
  for (const element of root.querySelectorAll('*')) {
    // ID — только ключ Map, не свойство window/document, защиту DOMPurify не отключаем
    const id = element.getAttribute('data-vc-element');
    element.removeAttribute('data-vc-element');
    if (!ID.test(id ?? '') || nodes.has(id)) throw new Error('Invalid or duplicate element ID');
    element.id = id;
    nodes.set(id, element);
    // Ни один URL-атрибут не переживает нормализацию, кроме проверенного img.src
    for (const attribute of [...element.attributes]) {
      if (/^(href|xlink:href|action|formaction|srcset|poster|ping|background)$/i.test(attribute.name) || /^on/i.test(attribute.name)) element.removeAttributeNode(attribute);
    }
  }
  for (const handler of handlers) if (nodes.has(handler.id)) scripts.push(`ui.on(${JSON.stringify(handler.id)},${JSON.stringify(handler.event)},function(event){${handler.source}\n});`);
  const css = sources.slice(0, sources.length - elements.length).map(source => stylesheet(source, resources, reserveResource, archived, stats)).join('\n');
  if (css) { const style = document.createElement('style'); style.textContent = css; root.prepend(style); }
  const values = Object.create(null);
  for (const [id, element] of nodes) if (['input', 'select', 'textarea'].includes(element.localName)) values[id] = element.value;
  budget.normalizedBytes += normalizedBytes(root);
  if (budget.normalizedBytes > MAX_NORMALIZED_MARKUP_BYTES) throw new Error('Normalized markup size limit');
  return { root, nodes, values, scripts, filteredCssCount: stats.filteredCssCount };
}
