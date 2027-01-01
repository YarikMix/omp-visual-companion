import type { ExtensionContext, ToolCallEvent, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";

export const CONSENT_FORMS = {
  en: {
    question: "Show local visual previews for this discussion?",
    yes: "Yes, show local previews", no: "No, continue in chat",
    html: '<form><p>Local-only previews, no external network access. Selections are feedback, not permission to implement.</p><fieldset><legend>Show local visual previews for this discussion?</legend><label><input type="radio" name="visual_companion" value="yes" required>Yes, show local previews</label><label><input type="radio" name="visual_companion" value="no" required>No, continue in chat</label></fieldset></form>',
  },
  ru: {
    question: "Показать макеты интерфейса через Visual Companion?",
    yes: "Да, открыть Visual Companion", no: "Нет, обсудим текстом в чате",
    html: '<form><p>В Orca макеты откроются в соседней панели, а в обычном терминале появится ссылка для браузера</p><p>Макеты работают без доступа к внешней сети</p><p>Выбор варианта не запускает реализацию</p><fieldset><legend>Показать макеты интерфейса через Visual Companion?</legend><label><input type="radio" name="visual_companion" value="yes" required>Да, открыть Visual Companion</label><label><input type="radio" name="visual_companion" value="no" required>Нет, обсудим текстом в чате</label></fieldset></form>',
  },
} as const;

type Form = typeof CONSENT_FORMS[keyof typeof CONSENT_FORMS];

function consentHtml(input: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(input, "html") || typeof input.html !== "string") return;
  for (const key of Object.keys(input)) {
    if (key !== "html" && (key !== "i" || typeof input.i !== "string")) return;
  }
  return input.html;
}

function consentForm(event: ToolCallEvent, builtin: boolean): Form | undefined {
  if (!builtin || event.toolName !== "ask" || !event.toolCallId) return;
  const html = consentHtml(event.input);
  return Object.values(CONSENT_FORMS).find(form => html === form.html);
}

export function isConsentOffer(event: ToolCallEvent, builtin: boolean): boolean {
  return Boolean(consentForm(event, builtin));
}

export class Consent {
  private status: "unknown" | "granted" | "denied" = "unknown";
  private offer?: { id: string; parent?: string; form: Form };
  private pending?: Promise<boolean>;
  private readonly abort = new AbortController();

  observeCall(event: ToolCallEvent, builtin: boolean): void {
    if (this.status !== "unknown" || this.abort.signal.aborted) return;
    const form = consentForm(event, builtin);
    if (!form) return;
    if (this.offer || this.pending) { this.status = "denied"; this.offer = undefined; return; }
    this.offer = { id: event.toolCallId, parent: event.parentToolCallId, form };
  }

  observeResult(event: ToolResultEvent, builtin: boolean): void {
    const offer = this.offer;
    if (!offer || event.toolName !== "ask" || event.toolCallId !== offer.id) return;
    this.offer = undefined;
    this.status = "denied";
    if (!builtin || this.abort.signal.aborted || event.isError || event.parentToolCallId !== offer.parent) return;
    if (consentHtml(event.input) !== offer.form.html) return;
    const details = event.details;
    if (!details || typeof details !== "object" || !("answers" in details)) return;
    if ("timedOut" in details && details.timedOut !== false) return;
    if (!Array.isArray(details.answers) || details.answers.length !== 1) return;
    const answer: unknown = details.answers[0];
    if (!answer || typeof answer !== "object" || !("name" in answer) || !("question" in answer) || !("answer" in answer)) return;
    if (Object.keys(answer).length !== 3 || answer.name !== "visual_companion" || answer.question !== offer.form.question) return;
    if (answer.answer === offer.form.yes) this.status = "granted";
  }

  async authorize(ctx: ExtensionContext, valid: () => boolean, signal?: AbortSignal): Promise<boolean> {
    if (!ctx.hasUI || this.abort.signal.aborted || signal?.aborted || !valid()) return false;
    if (this.status !== "unknown") return this.status === "granted";
    if (this.offer) return false;
    if (!this.pending) {
      const combined = signal ? AbortSignal.any([this.abort.signal, signal]) : this.abort.signal;
      this.pending = (async () => {
        let approved = false;
        try {
          approved = await ctx.ui.confirm("Local visual previews", "Show local visual previews for this discussion?\nNo external network access\nSelections are feedback, not permission to implement", { signal: combined });
        } catch { /* Отмена диалога не разрешает показ */ }
        this.status = approved === true && this.status === "unknown" && !combined.aborted && valid() ? "granted" : "denied";
        return this.status === "granted";
      })();
    }
    return await this.pending && !signal?.aborted && valid();
  }

  revoke(): void {
    this.abort.abort();
    this.offer = undefined;
    this.status = "denied";
  }

  get denied(): boolean { return this.status === "denied"; }
  get granted(): boolean { return this.status === "granted"; }
}
