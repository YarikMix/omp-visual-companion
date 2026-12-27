import { createChannelServer } from "./server";
import type { Selection, Session, SessionOptions } from "./wire";

export type { Session, SessionOptions } from "./wire";

const sessions = new Map<string, Session>();

// До первой точки ожидания владелец получает единственный listener
export async function startSession(owner: string, onSelection: (selection: Selection) => void, options: SessionOptions = {}): Promise<Session> {
  const existing = sessions.get(owner);
  if (existing) return existing;
  const session = createChannelServer(onSelection, options, () => {
    if (sessions.get(owner) === session) sessions.delete(owner);
  });
  sessions.set(owner, session);
  return session;
}
