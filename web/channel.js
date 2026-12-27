/**
 * @typedef {import('../src/wire').Channel} Channel
 * @typedef {import('../src/wire').BrowserView} BrowserView
 * @typedef {import('../src/wire').ViewFrame} ViewFrame
 * @typedef {import('../src/wire').Selection} Selection
 * @typedef {(() => void) & {sendSelection: (selection: Selection) => boolean}} Subscription
 */

/**
 * @param {Channel} channel
 * @param {(view: BrowserView, frame: ViewFrame) => void | Promise<void>} onView
 * @param {(selection: Selection) => void} [onSelection]
 * @param {() => void} [onEnd]
 * @returns {Subscription}
 */
export function subscribe(channel, onView, onSelection = () => {}, onEnd = () => {}) {
  if (!["diagrams", "brainstorming"].includes(channel) || location.pathname !== `/c/${channel}/`) {
    throw new Error("Viewer channel mismatch");
  }
  const address = new URL("ws", location.href);
  address.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let socket = null;
  let current = null;
  let applied = false;
  let acknowledged = false;
  let stopped = false;
  let retry;
  let heartbeat;
  let pending;

  function flush() {
    if (!pending || !acknowledged || !current || socket?.readyState !== WebSocket.OPEN) return false;
    if (pending.epoch !== current.epoch || pending.selection.screenId !== current.view.screen?.id) { pending = undefined; return false; }
    socket.send(JSON.stringify({ type: "selection", epoch: current.epoch, sequence: current.sequence, ...pending.selection }));
    return true;
  }

  function end() {
    if (stopped) return;
    stop(); onEnd();
  }

  function connect() {
    if (stopped) return;
    const own = new WebSocket(address);
    socket = own;
    applied = false; acknowledged = false;
    own.addEventListener("message", async event => {
      if (stopped || socket !== own) return;
      let frame;
      try { frame = JSON.parse(event.data); } catch { own.close(); return; }
      if (frame.type === "stopped" && current && frame.epoch === current.epoch) { end(); return; }
      if (frame.type === "view") {
        if (frame.view?.channel !== channel || typeof frame.epoch !== "string" || !Number.isSafeInteger(frame.sequence)) return;
        if (current && frame.epoch === current.epoch && (frame.sequence < current.sequence || (frame.sequence === current.sequence && applied))) return;
        if (pending && (pending.epoch !== frame.epoch || pending.selection.screenId !== frame.view.screen?.id)) pending = undefined;
        current = frame; applied = false; acknowledged = false;
        try {
          await onView(frame.view, frame);
          if (stopped || socket !== own || current !== frame || own.readyState !== WebSocket.OPEN) return;
          applied = true;
          own.send(JSON.stringify({ type: "ready", epoch: frame.epoch, sequence: frame.sequence }));
        } catch {
          // Неудавшийся рендер не подтверждает готовность и не принимает выбор
          if (current === frame) applied = false;
        }
        return;
      }
      if (!current || frame.epoch !== current.epoch || frame.sequence !== current.sequence) return;
      if (frame.type === "ready" && applied) { acknowledged = true; flush(); }
      if (frame.type === "selection" && channel === "brainstorming" && frame.screenId === current.view.screen?.id) {
        const selection = { screenId: frame.screenId, selectedChoices: frame.selectedChoices };
        if (typeof frame.choice === "string") selection.choice = frame.choice;
        if (pending && JSON.stringify(pending.selection) === JSON.stringify(selection)) pending = undefined;
        onSelection(selection);
      }
    });
    own.addEventListener("open", () => {
      heartbeat = setInterval(() => { if (own.readyState === WebSocket.OPEN) own.send('{"type":"heartbeat"}'); }, 30000);
    });
    own.addEventListener("close", event => {
      clearInterval(heartbeat);
      if (socket !== own) return;
      applied = false; acknowledged = false;
      if (event.code === 4001) { end(); return; }
      if (!stopped) retry = setTimeout(connect, 1000);
    });
  }
  const stop = () => {
    stopped = true; current = null; pending = undefined; acknowledged = false;
    clearTimeout(retry); clearInterval(heartbeat); socket?.close();
  };
  stop.sendSelection = selection => {
    if (stopped || channel !== "brainstorming" || !current) return false;
    if (selection.screenId !== current.view.screen?.id || !Array.isArray(selection.selectedChoices) ||
        selection.selectedChoices.some(value => typeof value !== "string" || value.length > 1024) ||
        new Set(selection.selectedChoices).size !== selection.selectedChoices.length ||
        (selection.choice !== undefined && (typeof selection.choice !== "string" || selection.choice.length > 1024))) return false;
    const event = {
      type: "selection", epoch: current.epoch, sequence: current.sequence,
      screenId: selection.screenId, selectedChoices: selection.selectedChoices,
    };
    if (selection.choice !== undefined) event.choice = selection.choice;
    const json = JSON.stringify(event);
    if (new TextEncoder().encode(json).byteLength > 16384) return false;
    pending = { epoch: current.epoch, selection: { screenId: selection.screenId, selectedChoices: [...selection.selectedChoices] } };
    if (selection.choice !== undefined) pending.selection.choice = selection.choice;
    return flush();
  };
  connect();
  return stop;
}
