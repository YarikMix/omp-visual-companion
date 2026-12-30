import type { BrowserBundle, Channel } from "./wire";

export type BrowserRegistry = Record<Channel, BrowserBundle>;
let registry: Promise<BrowserRegistry> | undefined;

export function browserAssets(): Promise<BrowserRegistry> {
  if (!registry) registry = loadAssets().catch(error => { registry = undefined; throw error; });
  return registry;
}

async function loadAssets(): Promise<BrowserRegistry> {
  const diagrams: BrowserBundle = { entry: "diagrams.js", assets: Object.create(null) };
  const brainstorming: BrowserBundle = { entry: "brainstorming.js", assets: Object.create(null) };
  for (const [bundle, ids] of [
    [diagrams, ["diagrams.js", "diagrams.html", "diagrams.css", "channel.js"]],
    [brainstorming, ["brainstorming.js", "brainstorming.html", "brainstorming.css", "channel.js", "comparison.js", "sandbox.js", "markup.js", "runtime.worker.js"]],
  ] as const) {
    for (const id of ids) {
      let type = "text/javascript";
      if (id.endsWith(".css")) type = "text/css";
      else if (id.endsWith(".html")) type = "text/html";
      bundle.assets[id] = { body: await Bun.file(new URL("../web/" + id, import.meta.url)).bytes(), type };
    }
  }
  // Standalone OMP разрешает явные файлы, но не все условные bare-экспорты
  for (const [bundle, id, url] of [
    [diagrams, "mermaid.min.js", new URL(import.meta.resolve("mermaid/dist/mermaid.min.js"))],
    [diagrams, "purify.min.js", new URL(import.meta.resolve("dompurify/dist/purify.min.js"))],
    [brainstorming, "purify.es.mjs", new URL("./purify.es.mjs", import.meta.resolve("dompurify/dist/purify.min.js"))],
    [brainstorming, "quickjs-ffi-types.mjs", new URL("./dist/index.mjs", import.meta.resolve("@jitl/quickjs-ffi-types/package.json"))],
  ] as const) {
    bundle.assets[id] = { body: await Bun.file(url).bytes(), type: "text/javascript" };
  }
  const core = new URL("./dist/", import.meta.resolve("quickjs-emscripten-core/package.json"));
  const wasm = new URL("./dist/", import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/package.json"));
  for (const id of ["module-ES6BEMUI.mjs", "chunk-V2S4ZYJR.mjs"]) {
    let text = await Bun.file(new URL(id, core)).text();
    if (id === "chunk-V2S4ZYJR.mjs") {
      // Единственная замена закреплённого bare specifier на локальный модуль
      const specifier = 'from"@jitl/quickjs-ffi-types"';
      if (!text.includes(specifier)) throw new Error("Unsupported local runtime distribution");
      text = text.replaceAll(specifier, 'from"./quickjs-ffi-types.mjs"');
    }
    brainstorming.assets[id] = { body: new TextEncoder().encode(text), type: "text/javascript" };
  }
  for (const id of ["ffi.mjs", "emscripten-module.browser.mjs", "emscripten-module.wasm"]) {
    brainstorming.assets[id] = { body: await Bun.file(new URL(id, wasm)).bytes(), type: id.endsWith(".wasm") ? "application/wasm" : "text/javascript" };
  }
  return { diagrams, brainstorming };
}
