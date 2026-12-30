import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, readFile, copyFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";

export const root = fileURLToPath(new URL("../", import.meta.url));
const bun = process.execPath;
const git = Bun.which("git")!;
const tar = Bun.which("tar")!;
const publicCache = await mkdtemp(join(tmpdir(), "visual-public-cache-"));
process.on("exit", () => rmSync(publicCache, { recursive: true, force: true }));
let prewarm: Promise<void> | undefined;

export async function run(args: string[], cwd: string, env?: Record<string, string | undefined>, input?: string) {
  const child = Bun.spawn(args, { cwd, env, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe", timeout: 15000 });
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(`${args[0]} exited ${exit}\n${stderr}\n${stdout}`);
  return stdout;
}

export async function withPackage<T>(use: (fixture: { home: string; paths: string[]; packageDir: string; env: Record<string, string> }) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "visual-package-"));
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), PI_CODING_AGENT_DIR: join(home, "omp"), PATH: `${dirname(bun)}:/usr/bin:/bin`, npm_config_registry: "https://registry.npmjs.org", BUN_INSTALL_CACHE_DIR: publicCache, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  try {
    const archive = join(home, "plugin.tgz");
    await run([bun, "pm", "pack", "--ignore-scripts", "--filename", archive], root, env);
    const paths = (await run([tar, "-tzf", archive], home, env)).trim().split("\n").filter(path => !path.endsWith("/"));
    await run([tar, "-xzf", archive], home, env);
    return await use({ home, paths, packageDir: join(home, "package"), env });
  } finally { await rm(home, { recursive: true, force: true }); }
}

export async function withInstalled<T>(use: (fixture: { home: string; installed: string; env: Record<string, string>; sha: string }) => Promise<T>): Promise<T> {
  return withPackage(async ({ home, paths, packageDir, env }) => {
    // Пакет должен работать без исходной рабочей копии и её node_modules
    expect(paths).toContain("package/web/runtime.worker.js");
    if (!prewarm) prewarm = (async () => {
      const seed = join(publicCache, "seed");
      await mkdir(seed);
      await copyFile(join(root, "package.json"), join(seed, "package.json"));
      await copyFile(join(root, "bun.lock"), join(seed, "bun.lock"));
      if (process.env.PUBLIC_NPM_CACHE_ARCHIVE) await run([bun, "pm", "cache", "unpack", process.env.PUBLIC_NPM_CACHE_ARCHIVE], seed, env);
      await run([bun, "install", "--production", "--ignore-scripts", "--frozen-lockfile", "--registry", "https://registry.npmjs.org"], seed, env);
    })();
    await prewarm;
    const repo = join(home, "snapshot", "plugin.git");
    await mkdir(dirname(repo), { recursive: true });
    await run([git, "init", "--bare", repo], home, env);
    let stream = "commit refs/heads/main\ncommitter Package Test <test@users.noreply.github.com> 1 +0000\ndata 16\nPackage snapshot\n";
    for (const path of paths) {
      const relative = path.slice("package/".length);
      const text = await readFile(join(packageDir, relative), "utf8");
      stream += `M 100644 inline ${relative}\ndata ${Buffer.byteLength(text)}\n${text}\n`;
    }
    stream += "\ndone\n";
    await run([git, "--git-dir", repo, "fast-import", "--quiet"], home, env, stream);
    const sha = (await run([git, "--git-dir", repo, "rev-parse", "refs/heads/main"], home, env)).trim();
    const listener = createServer();
    const listening = Promise.withResolvers<void>();
    listener.listen(0, "127.0.0.1", listening.resolve);
    await listening.promise;
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Missing disposable port");
    const closed = Promise.withResolvers<void>();
    listener.close(error => error ? closed.reject(error) : closed.resolve());
    await closed.promise;
    const daemon = Bun.spawn([git, "daemon", "--verbose", "--export-all", "--reuseaddr", "--listen=127.0.0.1", `--port=${address.port}`, `--base-path=${home}`, home], { cwd: home, env, stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 30000 });
    const ready = Promise.withResolvers<void>();
    const daemonOutput = (async () => {
      let text = "";
      for await (const chunk of daemon.stderr) {
        text += new TextDecoder().decode(chunk);
        if (text.includes("Ready to rumble")) ready.resolve();
      }
      ready.reject(new Error("Disposable Git daemon stopped before readiness"));
      return text;
    })();
    try {
      await ready.promise;
      const manager = import.meta.resolve("@oh-my-pi/pi-coding-agent/extensibility/plugins/manager");
      // Сохраняем настоящие дочерние процессы установщика и завершаем их при тайм-ауте теста
      const code = `import { PluginManager } from ${JSON.stringify(manager)};
        const spawn = Bun.spawn;
        const children = new Set();
        Bun.spawn = (...args) => {
          const child = spawn(...args); children.add(child);
          void child.exited.finally(() => children.delete(child));
          return child;
        };
        process.on("SIGTERM", () => { for(const child of children) child.kill(); process.exit(143); });
        const plugin = await new PluginManager(process.env.HOME).install(${JSON.stringify(`git://127.0.0.1:${address.port}/snapshot/plugin.git#${sha}`)});
        await Bun.write(${JSON.stringify(join(home, "installed.json"))}, JSON.stringify({path:plugin.path,name:plugin.name}));
        process.exit(0);`;
      await run([bun, "-e", code], home, env);
      const installed = await Bun.file(join(home, "installed.json")).json();
      expect(installed.name).toBe("@yarikmix/omp-visual-companion");
      expect(installed.path.startsWith(home + "/")).toBe(true);
      return await use({ home, installed: installed.path, env, sha });
    } finally { daemon.kill(); await daemon.exited; await daemonOutput; }
  });
}

test("a packed Git SHA installs into a clean pinned OMP profile and loads its real tools", async () => {
  expect((await Bun.file(new URL("../node_modules/@oh-my-pi/pi-coding-agent/package.json", import.meta.url)).json()).version).toBe("19.8.14");
  await withInstalled(async ({ home, installed, env, sha }) => {
    const loader = import.meta.resolve("@oh-my-pi/pi-coding-agent/extensibility/extensions/loader");
    const output = await run([bun, "-e", `import {loadExtensions} from ${JSON.stringify(loader)};
      const loaded = await loadExtensions([${JSON.stringify(join(installed, "src/extension.ts"))}], process.env.HOME);
      if(loaded.errors.length) throw new Error(JSON.stringify(loaded.errors));
      const entry=loaded.extensions[0];
      console.log(JSON.stringify({tools:[...entry.tools.keys()].sort(),commands:[...entry.commands.keys()]}));`], home, env);
    expect(JSON.parse(output)).toEqual({ tools: ["visual_close", "visual_compare", "visual_events", "visual_show"], commands: ["diagram"] });
    expect(await Bun.file(join(installed, "../../../bun.lock")).text()).toContain(sha);
    for (const notice of ["mermaid/LICENSE", "dompurify/LICENSE", "dompurify/LICENSE-MPL", "quickjs-emscripten-core/LICENSE", "@jitl/quickjs-ffi-types/LICENSE", "@jitl/quickjs-wasmfile-release-sync/LICENSE"]) {
      expect(await Bun.file(join(installed, "../../", notice)).size).toBeGreaterThan(0);
    }
  });
}, 90000);
