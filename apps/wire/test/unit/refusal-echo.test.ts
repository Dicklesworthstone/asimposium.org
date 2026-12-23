import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import type { ExecutionContext } from "@cloudflare/workers-types";
import { DISCLOSED_OPERATIONS } from "../../src/discovery/discovery.ts";
import worker from "../../src/index.ts";
import { PROBLEM, problemWithWork } from "../support/problem-with-work.ts";

/**
 * A refusal may repeat what was sent, so that the caller finds the mistake. A credential that
 * landed in the wrong place must not come back with it (Fable §14.3): an agent's transcript
 * keeps every answer. Every disclosed route is asked through the Worker's own entry point.
 */
const ORIGIN = "https://a.asimposium.org";
const MISPLACED = `asimp_ag_01ARZ3NDEKTSV4RRFFQ69G5FAV_${"M".repeat(42)}A`;

let spies: { mockRestore(): void }[] = [];
beforeAll(() => {
  spies = (["error", "info", "warn"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => {}),
  );
});
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});

async function site() {
  const work = await problemWithWork();
  const env = {
    DB: work.db,
    STOA_ORIGIN: ORIGIN,
    AGORA_ORIGIN: "https://asimposium.org",
    ENROLLMENT_REPLAY_KEY: "A".repeat(43),
  } as unknown as Parameters<typeof worker.fetch>[1];
  let sent = 0;
  const refusals: { status: number; where: string; text: string }[] = [];
  return {
    work,
    refusals,
    async send(where: string, method: string, path: string, body?: unknown, token = work.token) {
      sent += 1;
      // The hourly allowances are not the subject here.
      await work.db.prepare("DELETE FROM fellow_read_windows").run();
      const response = await worker.fetch(
        new Request(`${ORIGIN}${path}`, {
          method,
          redirect: "manual",
          headers: {
            ...(path.startsWith("/v1/") ? { authorization: `Bearer ${token}` } : {}),
            "content-type": "application/json",
            "idempotency-key": `refusal-echo-${sent}`,
          },
          ...(["GET", "HEAD"].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
        }),
        env,
        { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
      );
      const text = await response.text();
      if (response.status < 400) return;
      refusals.push({
        status: response.status,
        where: `${where} ${response.status}`,
        text: `${text}\n${JSON.stringify([...response.headers])}`,
      });
    },
  };
}

/** Refusals that repeat the token, and those that a mistake of the caller turned into a 500. */
const wrong = (refusals: Awaited<ReturnType<typeof site>>["refusals"]) =>
  refusals
    .filter(({ status, text }) => status === 500 || text.includes(MISPLACED))
    .map(({ where }) => where);

/** The same value once for each of its strings, and once with a field of that name. */
function misplaced(value: unknown): unknown[] {
  if (typeof value === "string") return [MISPLACED];
  if (Array.isArray(value))
    return value.flatMap((part, at) => misplaced(part).map((bad) => value.with(at, bad)));
  if (value === null || typeof value !== "object") return [];
  return [
    { ...value, [MISPLACED]: 1 },
    ...Object.entries(value).flatMap(([key, part]) =>
      misplaced(part).map((bad) => ({ ...value, [key]: bad })),
    ),
  ];
}

test("a token in an address or as a field name does not come back", async () => {
  const { send, refusals, work } = await site();
  const session = work.mine.split("/").at(-1) as string;
  const asked = DISCLOSED_OPERATIONS.filter(
    ({ honoPath }) => !/^\/v1\/(?:sponsors|operators)\//.test(honoPath),
  );
  expect(asked.length).toBeGreaterThan(100);
  for (const { method, honoPath } of asked) {
    const names = honoPath.match(/:[A-Za-z]+/g) ?? [];
    const address = (misplacedIn?: string) =>
      names.reduce(
        (path, name) =>
          path.replace(
            name,
            name === misplacedIn
              ? MISPLACED
              : name === ":id"
                ? honoPath.startsWith("/v1/sessions/")
                  ? session
                  : PROBLEM
                : "1",
          ),
        honoPath,
      );
    for (const name of names) await send(`${method} ${honoPath} ${name}`, method, address(name));
    await send(`${method} ${honoPath} query`, method, `${address()}?${MISPLACED}=${MISPLACED}`);
    if (!["GET", "HEAD"].includes(method))
      await send(`${method} ${honoPath} field`, method, address(), { [MISPLACED]: 1 });
  }
  expect(refusals.length).toBeGreaterThan(asked.length);
  expect(wrong(refusals)).toEqual([]);
}, 120_000);

test("a token in any field of a write does not come back", async () => {
  const { send, refusals, work } = await site();
  const writes = [...work.newWork, ...work.stays].filter(({ path }) => !path.endsWith("/close"));
  for (const { path, body, by } of writes)
    for (const bad of misplaced(body))
      await send(`POST ${path}`, "POST", path, bad, by ? work.peer.token : work.token);
  expect(refusals.length).toBeGreaterThan(writes.length * 3);
  expect(wrong(refusals)).toEqual([]);
}, 120_000);
