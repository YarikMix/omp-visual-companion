import { afterEach, expect, test } from "bun:test";
import { startSession, type Session } from "../src/session";

const sessions: Session[] = [];
afterEach(async () => { await Promise.all(sessions.splice(0).map(s => s.stop())); });
const owner = () => crypto.randomUUID();

// Удаление single-flight создаст несколько listener для одного владельца
test("concurrent starts share a listener and stopped owners can restart", async () => {
  const id = owner();
  const results = await Promise.all(Array.from({ length: 12 }, () => startSession(id, () => {})));
  sessions.push(...results);
  expect(new Set(results).size).toBe(1);
  expect(await results[0]!.healthy()).toBe(true);
  await Promise.all(results.map(s => s.stop()));
  expect(await results[0]!.healthy()).toBe(false);
  const next = await startSession(id, () => {});
  sessions.push(next);
  expect(next).not.toBe(results[0]);
  expect(await next.healthy()).toBe(true);
});

test("independent owners in the same directory never share an origin", async () => {
  const a = await startSession(owner(), () => {});
  const b = await startSession(owner(), () => {});
  sessions.push(a, b);
  expect(new URL(a.url("diagrams")).origin).not.toBe(new URL(b.url("diagrams")).origin);
});

test("four hour inactivity expires access even after browser refresh", async () => {
  let now = 100;
  const session = await startSession(owner(), () => {}, { now: () => now });
  sessions.push(session);
  const link = new URL(session.url("diagrams"));
  now += 4 * 60 * 60 * 1000 - 1;
  expect((await fetch(link)).status).toBe(200);
  expect(await session.healthy()).toBe(true);
  now++;
  expect(await session.healthy()).toBe(false);
  expect(() => session.publish({ channel: "diagrams", items: [] })).toThrow("stopped");
});

test("publishing real work extends idle lifetime but health probes do not", async () => {
  let now = 0;
  const session = await startSession(owner(), () => {}, { now: () => now });
  sessions.push(session);
  now = 3 * 60 * 60 * 1000;
  session.publish({ channel: "diagrams", items: [] });
  now = 6 * 60 * 60 * 1000;
  expect(await session.healthy()).toBe(true);
  now = 7 * 60 * 60 * 1000;
  expect(await session.healthy()).toBe(false);
});
