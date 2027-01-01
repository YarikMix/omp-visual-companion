import { cliCommand, createRunner, type Environment, type Run } from "./orca";
import type { Channel } from "./wire";

export type Presentation = "opened" | "updated" | "link" | "closed" | "pending" | "loading";
export interface PlacementOptions {
  ready?: (channel: Channel) => boolean;
}
interface Page { browserPageId: string; worktreeId: string; url: string }
interface State {
  generation: number;
  suppressed: boolean;
  attempted: boolean;
  pageId?: string;
  verified?: boolean;
  base?: string;
  launch?: string;
}

export function target(env: Environment): "ssh" | "orca" | "local" {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return "ssh";
  if (env.ORCA_TERMINAL_HANDLE && env.ORCA_TAB_ID) return "orca";
  return "local";
}

function launchURL(channel: Channel, value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password || url.search) return;
    if (url.pathname !== `/c/${channel}/` || !url.hash || url.href !== value) return;
    return url;
  } catch { return; }
}

function readPages(value: unknown): Page[] | undefined {
  if (!Array.isArray(value)) return;
  if (!value.every(page => page && typeof page.browserPageId === "string" && typeof page.worktreeId === "string" && typeof page.url === "string")) return;
  if (new Set(value.map(page => page.browserPageId)).size !== value.length) return;
  return value;
}

export function createPlacement(env: Environment, run: Run = createRunner(env), options: PlacementOptions = {}) {
  const kind = target(env);
  const file = cliCommand(env);
  const terminalHandle = env.ORCA_TERMINAL_HANDLE;
  const terminalTab = env.ORCA_TAB_ID;
  const states: Record<Channel, State> = {
    diagrams: { generation: 0, suppressed: false, attempted: false },
    brainstorming: { generation: 0, suppressed: false, attempted: false },
  };
  let worktree: string | undefined;
  let origin: string | undefined;
  // Оба канала делят соседнюю панель: сериализация защищает открытый макет
  let queue: Promise<unknown> = Promise.resolve();

  async function command(args: string[]): Promise<Record<string, unknown>> {
    const result = await run(file, args);
    if (result.exitCode !== 0) throw new Error("CLI unavailable");
    const envelope = JSON.parse(result.stdout);
    if (!envelope || envelope.success === false || envelope.error || !envelope.result || typeof envelope.result !== "object") throw new Error("Invalid CLI response");
    return envelope.result;
  }

  async function pages(): Promise<Page[]> {
    const result = await command(["browser", "tab", "list", "--worktree", "all", "--json"]);
    const tabs = readPages(result.tabs);
    if (!tabs) throw new Error("Invalid page list");
    return tabs;
  }

  async function perform(channel: Channel, value: string, explicit: boolean, generation: number): Promise<Presentation> {
    const state = states[channel];
    const current = () => state.generation === generation;
    if (!current() || (state.suppressed && !explicit)) return "closed";
    const url = launchURL(channel, value);
    if (!url || (origin && origin !== url.origin)) return "link";
    if (kind !== "orca") return "link";
    origin ??= url.origin;
    url.hash = "";
    const base = url.href;
    try {
      const result = await command(["terminal", "list", "--json"]);
      if (!current()) return "closed";
      if (!Array.isArray(result.terminals)) return "link";
      const matches = result.terminals.filter(terminal => terminal?.handle === terminalHandle && terminal?.tabId === terminalTab);
      if (matches.length !== 1 || typeof matches[0].worktreeId !== "string" || !matches[0].worktreeId) return "link";
      const owner = matches[0].worktreeId;
      if (worktree && worktree !== owner) return "link";
      worktree ??= owner;
      let tabs = await pages();
      if (!current()) return "closed";
      if (state.pageId) {
        const page = tabs.find(page => page.browserPageId === state.pageId);
        if (page) {
          if (page.worktreeId !== worktree || state.base !== base || (page.url !== base && page.url !== state.launch)) return "link";
          if (page.url === base) state.launch = undefined;
          state.verified = true;
          state.suppressed = false;
          return options.ready?.(channel) ? "updated" : "loading";
        }
        if (!state.verified) return "link";
        // Только успешный полный список подтверждает закрытие известной страницы
        state.verified = false;
        state.pageId = undefined;
        state.attempted = false;
        state.base = undefined;
        state.suppressed = true;
        if (!explicit) return "closed";
      }
      if (state.base && state.base !== base) return "link";
      // Ответ мог потеряться после записи: неизвестное создание не повторяем
      if (state.attempted) return "link";
      if (tabs.some(page => page.worktreeId === worktree)) {
        if (!explicit) return "pending";
        const foreign = tabs.some(page => {
          if (page.worktreeId !== worktree) return false;
          const diagrams = states.diagrams;
          const brainstorming = states.brainstorming;
          const ownedDiagram = diagrams.verified && diagrams.pageId === page.browserPageId && diagrams.base === page.url;
          const ownedBrainstorm = brainstorming.verified && brainstorming.pageId === page.browserPageId && brainstorming.base === page.url;
          return !ownedDiagram && !ownedBrainstorm;
        });
        if (foreign) return "link";
      }
      const previousIds = new Set(tabs.map(page => page.browserPageId));
      state.attempted = true;
      state.base = base;
      state.launch = value;
      const created = await command(["browser", "tab", "create", "--url", value, "--worktree", `id:${worktree}`, "--split", "right", "--json"]);
      // Уже отправленное создание сохраняет квитанцию даже после смены согласия
      if (typeof created.browserPageId !== "string" || !created.browserPageId || previousIds.has(created.browserPageId)) return current() ? "link" : "closed";
      state.pageId = created.browserPageId;
      tabs = await pages();
      const page = tabs.find(page => page.browserPageId === state.pageId);
      if (!page || page.worktreeId !== worktree || (page.url !== base && page.url !== state.launch)) return current() ? "link" : "closed";
      if (page.url === base) state.launch = undefined;
      state.verified = true;
      if (!current()) return "closed";
      state.suppressed = false;
      return options.ready?.(channel) ? "opened" : "loading";
    } catch {
      return current() ? "link" : "closed";
    }
  }

  return {
    present(channel: Channel, url: string, explicit: boolean): Promise<Presentation> {
      const generation = states[channel].generation;
      const result = queue.then(() => perform(channel, url, explicit, generation));
      queue = result.catch(() => {});
      return result;
    },
    rotate(): void {
      // Новый listener не стирает доказанное закрытие или ID ещё открытой страницы
      origin = undefined;
      for (const state of Object.values(states)) state.generation++;
    },
    forget(channel: Channel): void {
      // Не закрываем и не перенаправляем страницу: запоздалый ответ теряет право действовать
      states[channel].generation++;
      states[channel].suppressed = true;
    },
  };
}
