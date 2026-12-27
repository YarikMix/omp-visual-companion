import { chromium, type Page } from "@playwright/test";
import { startSession, type Session } from "../src/session";
import type { BrowserBundle, Channel, Selection } from "../src/wire";

const sessions = new WeakMap<Page, Session>();
const requests = new WeakMap<Page, string[]>();

export function previewSession(page: Page): Session {
  const session = sessions.get(page);
  if (!session) throw new Error("Page is not an active preview");
  return session;
}
export function previewExternalRequests(page: Page): string[] {
  return requests.get(page) ?? [];
}

export async function diagramBundle(): Promise<BrowserBundle> {
  const assets: BrowserBundle["assets"] = {};
  for (const id of ["diagrams.js", "channel.js", "diagrams.css", "diagrams.html"]) {
    const file = Bun.file(new URL("../web/" + id, import.meta.url));
    assets[id] = { body: new Uint8Array(await file.arrayBuffer()), type: file.type };
  }
  for (const [id, path] of [
    ["mermaid.min.js", "mermaid/dist/mermaid.min.js"],
    ["purify.min.js", "dompurify/dist/purify.min.js"],
  ]) {
    assets[id!] = { body: new Uint8Array(await Bun.file(new URL(import.meta.resolve(path!))).arrayBuffer()), type: "text/javascript" };
  }
  return { entry: "diagrams.js", assets };
}

export async function withPreview(
  run: (page: Page) => Promise<void>,
  options: { channel?: Channel; bundle?: BrowserBundle; onSelection?: (selection: Selection) => void; url?: string; locale?: string; colorScheme?: "dark" | "light" } = {},
): Promise<void> {
  const channel = options.channel ?? "diagrams";
  let session: Session | undefined;
  if (!options.url) {
    const bundle = options.bundle ?? await diagramBundle();
    session = await startSession(crypto.randomUUID(), options.onSelection ?? (() => {}), { browserAssets: { [channel]: bundle } });
  }
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 490, height: 800 }, locale: options.locale ?? "en-US", colorScheme: options.colorScheme ?? "light" });
    const link = options.url ?? session!.url(channel);
    const address = new URL(link);
    if (address.protocol !== "http:" || address.hostname !== "127.0.0.1" || !address.port || address.username || address.password || address.search || address.pathname !== `/c/${channel}/`) throw new Error("Local preview URL required");
    const origin = address.origin;
    const external: string[] = [];
    await context.route("**/*", route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      external.push(route.request().url());
      return route.abort();
    });
    const page = await context.newPage();
    if (session) sessions.set(page, session);
    requests.set(page, external);
    await page.goto(link);
    await run(page);
  } finally {
    try { await browser?.close(); } finally { await session?.stop(); }
  }
}
