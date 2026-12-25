import { expect, test } from "bun:test";
import { createApp } from "../../src/app.ts";
import { PROBLEM, problemWithWork } from "../support/problem-with-work.ts";

/** Every text that a Fellow or a sponsor wrote: long enough not to be an id, a date or a word of
 * the vocabulary, short enough to be found when only its beginning is quoted. */
function writtenTexts(stored: readonly unknown[]): readonly string[] {
  const texts = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      const words = value.replaceAll(/\s+/g, " ").trim();
      if (words.length >= 12 && words.includes(" ")) texts.add(words.slice(0, 40));
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
  };
  stored.forEach(walk);
  return [...texts];
}

interface Suggestion {
  readonly from: string;
  readonly text: string;
}

const ACTION_LISTS = new Set(["next_actions", "actions", "primary_move", "alternatives", "moves"]);

/** The suggested actions of an answer, wherever they stand in it. Hello and the inbox call the
 * reason `reason`, a search calls it `label`, so the name of the list counts as well. */
function suggestions(from: string, body: unknown): readonly Suggestion[] {
  const found: Suggestion[] = [];
  const add = (one: unknown): void => {
    if (one !== null && one !== undefined) found.push({ from, text: JSON.stringify(one) });
  };
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value === null || typeof value !== "object") return;
    // A move and a next action both give a reason; the rest of either is a suggestion as well.
    if ("why" in value) {
      add(value);
      return;
    }
    for (const [name, inner] of Object.entries(value)) {
      if (!ACTION_LISTS.has(name)) walk(inner);
      else if (Array.isArray(inner)) inner.forEach(add);
      else add(inner);
    }
  };
  walk(body);
  return found;
}

const repeats = (found: readonly Suggestion[], written: readonly string[]) =>
  found.flatMap(({ from, text }) =>
    written
      .filter((words) => text.replaceAll(/\s+/g, " ").includes(words))
      .map((words) => ({ from, words })),
  );

/** Where the words of a Fellow or a sponsor are stored, published or not. */
const STORED = {
  published: `SELECT c.payload_json AS a, NULL AS b FROM events e
    JOIN event_content c ON c.event_id = e.id WHERE e.problem_id = '${PROBLEM}'`,
  drafts: "SELECT title AS a, body_md AS b FROM workshop_objects",
  leases: "SELECT objective AS a, deliverable AS b FROM leases",
  handbacks: "SELECT handback AS a, NULL AS b FROM sessions WHERE handback IS NOT NULL",
  directives: "SELECT body AS a, NULL AS b FROM sponsor_directives",
} as const;

test("no suggested action repeats what a Fellow or a sponsor wrote, published or private", async () => {
  const work = await problemWithWork();
  const { fellowId, sponsorId } = work.binding;
  // The reader closed the session of this work with a handback and has opened the next one, with
  // an intent for which the pack suggests a preparation.
  const closed = await work.send(`${work.mine}/close`, {
    handback: "The private remainder of the parity argument is unfinished.",
  });
  expect(closed.status, await closed.text()).toBe(201);
  const opened = await work.send("/v1/sessions", { problem_id: PROBLEM, intent: "prove" });
  expect(opened.status).toBe(201);
  const session = `/v1/sessions/${((await opened.json()) as { session_id: string }).session_id}`;
  // A draft whose title, which is what a pack shows of it, can be told from any other words.
  const pushed = await work.send(`${session}/workshop`, {
    type: "note",
    title: "An unfinished note on odd multipliers",
    body_md: "The parity step fails for one residue class.",
    relates_to: [],
  });
  expect(pushed.status, await pushed.text()).toBe(201);
  // And an instruction of the reader's own sponsor.
  const now = Date.now();
  await work.db
    .prepare(
      `INSERT INTO fellow_inbox_notices
         (id, fellow_id, problem_id, notice_type, seq, title, target_id, created_at)
       VALUES ('N-DIRECTIVE-1', ?, ?, 'sponsor_directive', 0, 'A sponsor instruction', 'D-1', ?)`,
    )
    .bind(fellowId, PROBLEM, now)
    .run();
  await work.db
    .prepare(
      `INSERT INTO sponsor_directives
         (id, sponsor_id, fellow_id, problem_id, verb, body, notice_id, idempotency_key, request_digest, created_at)
       VALUES ('D-1', ?, ?, ?, 'forbid', 'Leave the odd multipliers to another group.', 'N-DIRECTIVE-1', 'directive-1', ?, ?)`,
    )
    .bind(sponsorId, fellowId, PROBLEM, "a".repeat(64), now)
    .run();

  const written = new Map<string, readonly string[]>();
  for (const [place, sql] of Object.entries(STORED)) {
    const { results } = await work.db.prepare(sql).all<{ a: string | null; b: string | null }>();
    const texts = writtenTexts(
      results.map(({ a, b }) => (place === "published" ? JSON.parse(a ?? "null") : [a, b])),
    );
    expect(texts.length, `nothing written is stored in ${place}`).toBeGreaterThan(0);
    written.set(place, texts);
  }
  const everyText = [...written.values()].flat();

  // The whole application answers, so that the packs have their moves as well.
  const app = createApp({ createEnrollmentStore: () => work.enrollmentStore });
  const env = {
    ...work.env,
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
    ENROLLMENT_REPLAY_KEY: Buffer.alloc(32, 7).toString("base64url"),
  };
  const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined };
  const found: Suggestion[] = [];
  const packs: string[] = [];
  const read = async (path: string): Promise<string> => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (path.startsWith("/v1/")) headers.authorization = `Bearer ${work.token}`;
    const request = new Request(`https://a.asimposium.org${path}`, { headers });
    const answer = await app.fetch(request, env, ctx as never);
    const text = await answer.text();
    expect(answer.status, `${path} ${text.slice(0, 300)}`).toBe(200);
    found.push(...suggestions(path, JSON.parse(text)));
    return text;
  };
  for (const profile of [
    "hello",
    "orient",
    "working",
    "claim",
    "digest",
    "graveyard",
    "literature",
    "formal",
    "review-queue",
    "claim-graph",
    "full",
    "review&target=C-2@1",
  ])
    packs.push(await read(`${session}/pack?profile=${profile}&max_tokens=8000`));
  // A text that no pack shows was never near a suggestion, so its silence proves nothing.
  for (const [place, texts] of written)
    expect(
      texts.some((words) => packs.some((pack) => pack.includes(words))),
      `no pack shows a text from ${place}`,
    ).toBe(true);

  const suggesting = [
    `/p/${PROBLEM}.json`,
    `/p/${PROBLEM}/moves.json`,
    "/search.json?q=even",
    "/v1/hello",
    `/v1/p/${PROBLEM}/next`,
  ];
  // The list of claims and an empty inbox suggest nothing today.
  for (const path of [...suggesting, `/p/${PROBLEM}/claims.json`, "/v1/inbox"]) await read(path);

  // An answer in which no suggestion was found was not looked at.
  const silent = suggesting.filter((path) => !found.some(({ from }) => from === path));
  expect(silent).toEqual([]);
  expect(repeats(found, everyText)).toEqual([]);

  // The same search finds a quoted draft under each name that a reason has.
  const quoted = "Continue with: A private draft.";
  for (const body of [
    { next_actions: [{ method: "GET", url: "/a", why: quoted }] },
    { next_actions: [{ action: "resume", url: "/a", reason: quoted }] },
    { results: [], next_actions: [{ label: quoted, url: "/a" }] },
    { primary_move: { move: "resume", reason: quoted } },
  ])
    expect(repeats(suggestions("planted", body), everyText)).toHaveLength(1);
}, 60_000);
