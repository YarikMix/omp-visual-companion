import { expect, test } from "bun:test";
import { expect as browserExpect } from "@playwright/test";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonl } from "@oh-my-pi/pi-utils";
import { withInstalled, run } from "./install.test";
import { withPreview, previewExternalRequests } from "./browser";

const omp = resolve(process.env.OMP_BINARY ?? Bun.which("omp") ?? fileURLToPath(new URL("../node_modules/.bin/omp", import.meta.url)));

test("the actual pinned OMP CLI resolves every installed browser asset including ESM aliases", async () => {
  await withInstalled(async ({ home, installed, env }) => {
    expect((await run([omp, "--version"], home, env)).trim()).toBe("omp/19.8.14");
    const probe = join(home, "asset-probe.ts");
    await Bun.write(probe, `import { browserAssets } from ${JSON.stringify(join(installed, "src/assets.ts"))};
      import { startSession } from ${JSON.stringify(join(installed, "src/session.ts"))};
      export default function(pi) {
        let preview;
        pi.on("session_shutdown", () => preview?.stop());
        pi.on("session_start", async () => {
          try {
            const bundles = await browserAssets();
            preview = await startSession(crypto.randomUUID(), () => {}, {browserAssets:bundles});
            preview.publish({channel:"diagrams",items:[{id:"diagram",source:"flowchart LR\\nA[Start] --> B[Complete]",title:"Installed diagram",ordinal:1}]});
            preview.publish({channel:"brainstorming",screen:{id:"runtime",title:"Installed VM",html:"<output id='value'>0</output><script>ui.text('value',6*7)</script>",assets:{}}});
            process.send({diagrams:Object.keys(bundles.diagrams.assets).sort(),brainstorming:Object.keys(bundles.brainstorming.assets).sort(),wasm:WebAssembly.validate(bundles.brainstorming.assets["emscripten-module.wasm"].body),diagramLink:preview.url("diagrams"),brainstormingLink:preview.url("brainstorming")});
          } catch(error) { process.send({error:String(error)}); }
        });
      }`);
    const opened = Promise.withResolvers<Record<string, any>>();
    const child = Bun.spawn([omp, "--mode", "rpc", "--no-session", "--model", "openai/gpt-4o", "-e", probe], {
      cwd: home, env, stdin: "pipe", stdout: "ignore", stderr: "pipe", timeout: 15000,
      ipc(message) { opened.resolve(message); },
    });
    const stderr = new Response(child.stderr).text();
    void child.exited.then(async code => opened.reject(new Error(`OMP exited ${code} before asset readiness: ${await stderr}`)));
    try {
      const assets = await opened.promise;
      expect(assets.error).toBeUndefined();
      expect(assets.wasm).toBe(true);
      expect(assets.diagrams).toEqual(["channel.js", "diagrams.css", "diagrams.html", "diagrams.js", "mermaid.min.js", "purify.min.js"]);
      expect(assets.brainstorming).toEqual(["brainstorming.css", "brainstorming.html", "brainstorming.js", "channel.js", "chunk-V2S4ZYJR.mjs", "comparison.js", "emscripten-module.browser.mjs", "emscripten-module.wasm", "ffi.mjs", "markup.js", "module-ES6BEMUI.mjs", "purify.es.mjs", "quickjs-ffi-types.mjs", "runtime.worker.js", "sandbox.js"]);
      await withPreview(async page => {
        await browserExpect(page.locator("svg")).toBeVisible();
        expect(previewExternalRequests(page)).toEqual([]);
      }, { url: assets.diagramLink });
      await withPreview(async page => {
        await browserExpect(page.frameLocator("#live iframe").locator("#value")).toHaveText("42");
        expect(page.workers()).toHaveLength(1);
        expect(previewExternalRequests(page)).toEqual([]);
      }, { channel: "brainstorming", url: assets.brainstormingLink });
    } finally {
      child.stdin.end();
      expect(await child.exited).toBe(0);
      expect(await stderr).not.toContain("error:");
    }
  });
}, 90000);

// Модель детерминированная: реальные SDK, инструменты, RPC и браузер остаются в цепочке
async function withSession(run: (session: { call: (name: string, args?: object) => Promise<any>; prompt: (message: string) => Promise<void>; link: (channel: string) => string; messages: () => Promise<unknown> }) => Promise<void>) {
  await withInstalled(async ({ home, installed, env }) => {
    const specifier = (name: string) => JSON.stringify(import.meta.resolve(name));
    const script = join(home, "session.ts");
    await Bun.write(script, `
      import { createAgentSession, SessionManager, Settings } from ${specifier("@oh-my-pi/pi-coding-agent")};
      import { createMockModel } from ${specifier("@oh-my-pi/pi-ai/providers/mock")};
      import { runRpcMode } from ${specifier("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode")};
      import { loadExtensions } from ${specifier("@oh-my-pi/pi-coding-agent/extensibility/extensions/loader")};
      const loaded = await loadExtensions([${JSON.stringify(join(installed, "src/extension.ts"))}], process.env.HOME);
      if (loaded.errors.length) throw new Error(JSON.stringify(loaded.errors));
      const model = createMockModel({provider:"local",id:"package-fixture",handler(context){
        const last=context.messages.at(-1);
        const text=typeof last?.content==="string"?last.content:last?.content.filter(b=>b.type==="text").map(b=>b.text).join("\\n");
        const encoded=last?.role==="user"?/FIXTURE:([A-Za-z0-9+/=]+)/.exec(text??""):null;
        if(encoded){const request=JSON.parse(Buffer.from(encoded[1],"base64").toString());return {content:[{type:"toolCall",name:request.name,arguments:request.args}]};}
        if(last?.role==="user")return {content:[${JSON.stringify("```mermaid\nflowchart LR\nA[Start] --> B[Complete]\n```")}]};
        return {content:["Complete"]};
      }});
      const created=await createAgentSession({cwd:process.env.HOME,agentDir:process.env.PI_CODING_AGENT_DIR,
        settings:Settings.isolated({"advisor.enabled":false,"memory.backend":"off","providers.cacheWarming":"off"}),
        sessionManager:SessionManager.inMemory(process.env.HOME),model,preloadedExtensions:loaded,disableExtensionDiscovery:true,
        skills:[],rules:[],contextFiles:[],noContextFiles:true,promptTemplates:[],slashCommands:[],enableMCP:false,enableLsp:false,enableIrc:false,
        skipPythonPreflight:true,bindProcessState:false,cacheWarming:"off",autoTitle:false,hasUI:true,
        toolNames:["visual_show","visual_compare","visual_events","visual_close"],requireYieldTool:false,systemPrompt:"Use only fixture operations",autoApprove:true,
        disableModelFallback:true,disableServerSideFallback:true});
      created.session.agent.streamFn=model.stream;
      await runRpcMode(created.session,{setToolUIContext:created.setToolUIContext});
    `);
    type Frame = Record<string, any>;
    const frames: Frame[] = [];
    const waiters = new Set<{ predicate: (frame: Frame) => boolean; resolve: (frame: Frame) => void; reject: (error: Error) => void; timer: Timer }>();
    const child = Bun.spawn([process.execPath, script], { cwd: home, env, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 30000 });
    const stderr = new Response(child.stderr).text();
    const send = (value: object) => { child.stdin.write(JSON.stringify(value) + "\n"); child.stdin.flush(); };
    const reading = (async () => {
      for await (const frame of readJsonl<Frame>(child.stdout)) {
        frames.push(frame);
        if (frame.type === "extension_ui_request" && frame.method === "confirm") send({ type: "extension_ui_response", id: frame.id, confirmed: true });
        for (const waiter of waiters) if (waiter.predicate(frame)) { clearTimeout(waiter.timer); waiters.delete(waiter); waiter.resolve(frame); }
      }
    })();
    const waitFor = (predicate: (frame: Frame) => boolean) => {
      const found = frames.find(predicate); if (found) return Promise.resolve(found);
      const pending = Promise.withResolvers<Frame>();
      // Таймер ограничивает сбой дочернего RPC, успешный путь ждёт настоящий кадр
      const waiter = { predicate, resolve: pending.resolve, reject: pending.reject, timer: setTimeout(() => { waiters.delete(waiter); pending.reject(new Error("Isolated OMP response deadline")); }, 10000) };
      waiters.add(waiter); return pending.promise;
    };
    void child.exited.then(async code => { if (code !== 0) { const error = new Error(`OMP exited ${code}: ${await stderr}`); for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.reject(error); } waiters.clear(); } });
    let sequence = 0;
    const prompt = async (message: string) => { const id = "prompt-" + ++sequence; send({ type: "prompt", id, message }); await waitFor(frame => frame.type === "prompt_result" && frame.id === id); };
    try {
      await waitFor(frame => frame.type === "ready");
      await run({
        prompt,
        async call(name, args = {}) {
          const start = frames.length;
          await prompt("FIXTURE:" + Buffer.from(JSON.stringify({ name, args })).toString("base64"));
          const event = frames.slice(start).find(frame => frame.type === "tool_execution_end" && frame.toolName === name);
          if (!event) throw new Error("Missing actual registered tool result");
          expect(event.isError).toBe(false); return event.result.details;
        },
        link(channel) {
          const widget = frames.findLast(frame => frame.type === "extension_ui_request" && frame.method === "setWidget" && frame.widgetKey === "visual-companion-" + channel && Array.isArray(frame.widgetLines));
          const link = widget?.widgetLines.find((line: unknown) => typeof line === "string" && line.startsWith("http://127.0.0.1:"));
          if (!link) throw new Error("Missing user-only launch link"); return link;
        },
        async messages() { const id = "messages-" + ++sequence; send({ type: "get_messages", id }); return await waitFor(frame => frame.type === "response" && frame.id === id); },
      });
    } finally {
      child.stdin.end(); await child.exited; await reading;
      for (const waiter of waiters) clearTimeout(waiter.timer);
      expect(await stderr).not.toContain("error:");
    }
  });
}

test("installed OMP launches packaged diagrams and QuickJS feedback offline without global runtime assets", async () => {
  await withSession(async session => {
    await session.prompt("Draw a diagram");
    await session.prompt("/diagram");
    await withPreview(async page => {
      await browserExpect(page.locator("#history option")).toHaveCount(1);
      await browserExpect(page.locator("svg")).toBeVisible();
      expect(previewExternalRequests(page)).toEqual([]);
    }, { url: session.link("diagrams") });
    const shown = await session.call("visual_show", { title: "Choice", html: `<output id="count">0</output><button id="act">Choose</button><script>let n=41;ui.text('count',n);ui.on('act','click',()=>{ui.text('count',++n);ui.choice('picked')});</script>` });
    await withPreview(async page => {
      const live = page.frameLocator("#live iframe");
      await browserExpect(live.locator("#count")).toHaveText("41");
      await live.locator("#act").click();
      await browserExpect(live.locator("#count")).toHaveText("42");
      await browserExpect.poll(() => session.call("visual_events", { screenId: shown.screenId })).toEqual({ event: { screenId: shown.screenId, selectedChoices: ["picked"], choice: "picked" } });
      expect(page.workers()).toHaveLength(1);
      expect(new URL(page.url()).hash).toBe("");
      const compared = await session.call('visual_compare', { title: 'Independent layouts', variants: [
        { id: 'v1', title: 'Compact', html: '<h1>Compact layout</h1>' },
        { id: 'v2', title: 'Balanced', html: '<h1>Balanced layout</h1>' },
        { id: 'v3', title: 'Spacious', html: '<h1>Spacious layout</h1>' },
      ] });
      await page.locator('#live [data-variant="v2"]').getByRole('combobox').selectOption('v3');
      const choose = page.locator('#live [data-variant="v3"]').getByRole('button', { name: 'Choose', exact: true });
      await choose.click();
      await browserExpect.poll(() => session.call('visual_events', { screenId: compared.screenId })).toEqual({ event: { screenId: compared.screenId, selectedChoices: ['v3'] } });
      await choose.click();
      await browserExpect.poll(() => session.call('visual_events', { screenId: compared.screenId })).toEqual({ event: { screenId: compared.screenId, selectedChoices: [] } });
      expect(page.workers()).toHaveLength(3);
      expect(await session.call("visual_close")).toEqual({ closed: true });
      await browserExpect(page.locator("iframe")).toHaveCount(0);
      expect(previewExternalRequests(page)).toEqual([]);
    }, { channel: "brainstorming", url: session.link("brainstorming") });
    expect(JSON.stringify(await session.messages())).not.toMatch(/http:\/\/127\.0\.0\.1|#[a-f0-9]{64}/);
  });
}, 120000);
