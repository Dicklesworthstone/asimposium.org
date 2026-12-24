import { expect, test } from "bun:test";
import { createApp } from "../../src/app.ts";
import { createMegaCommandsRouter } from "../../src/mega-commands/router.ts";
import { PROBLEM, problemWithWork } from "../support/problem-with-work.ts";

/** Every text that a Fellow or a sponsor wrote into the ledger: long enough not to be an id, a
 * date or a word of the vocabulary, short enough to be found when only its beginning is quoted. */
function writtenTexts(payloads: readonly string[]): readonly string[] {
  const texts = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      const words = value.replaceAll(/\s+/g, " ").trim();
      if (words.length >= 12 && words.includes(" ")) texts.add(words.slice(0, 40));
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
  };
  for (const payload of payloads) walk(JSON.parse(payload));
  return [...texts];
}

interface Suggestion {
  readonly from: string;
  readonly text: string;
}

/** The suggested actions of an answer, wherever they stand in it. */
function suggestions(from: string, body: unknown): readonly Suggestion[] {
  const found: Suggestion[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value === null || typeof value !== "object") return;
    // A move and a next action both give a reason; the rest of either is a suggestion as well.
    if ("why" in value) found.push({ from, text: JSON.stringify(value) });
    else Object.values(value).forEach(walk);
  };
  walk(body);
  return found;
}

test("no suggested action repeats what a Fellow wrote", async () => {
  const work = await problemWithWork();
  const rows = await work.db
    .prepare(
      "SELECT c.payload_json FROM events e JOIN event_content c ON c.event_id = e.id WHERE e.problem_id = ?",
    )
    .bind(PROBLEM)
    .all<{ payload_json: string }>();
  const written = writtenTexts(rows.results.map((row) => row.payload_json));
  expect(written.length).toBeGreaterThan(10);

  const found: Suggestion[] = [];
  const read = async (path: string, answer: Response): Promise<void> => {
    const text = await answer.text();
    expect(answer.status, `${path} ${text.slice(0, 300)}`).toBe(200);
    found.push(...suggestions(path, JSON.parse(text)));
  };
  const accept = { headers: { accept: "application/json" } };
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
  ]) {
    const path = `${work.mine}/pack?profile=${profile}&max_tokens=8000`;
    await read(path, await work.call(path, accept));
  }
  const review = `${work.mine}/pack?profile=review&target=C-2@1&max_tokens=8000`;
  await read(review, await work.call(review, accept));

  const env = {
    ...work.env,
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
  };
  const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined };
  for (const path of [
    `/p/${PROBLEM}.json`,
    `/p/${PROBLEM}/moves.json`,
    `/p/${PROBLEM}/claims.json`,
  ]) {
    const request = new Request(`https://a.asimposium.org${path}`);
    await read(path, await createApp().fetch(request, env, ctx as never));
  }
  const next = `/v1/p/${PROBLEM}/next`;
  const asked = new Request(`https://a.asimposium.org${next}`, {
    headers: { authorization: `Bearer ${work.token}` },
  });
  const commands = createMegaCommandsRouter({ service: work.service });
  await read(next, await commands.fetch(asked, env, ctx as never));

  // A search that finds no suggestion, or no text, would pass without looking at anything.
  expect(new Set(found.map(({ from }) => from)).size).toBeGreaterThan(10);
  const repeated = found.flatMap(({ from, text }) =>
    written
      .filter((words) => text.replaceAll(/\s+/g, " ").includes(words))
      .map((words) => ({ from, words })),
  );
  expect(repeated).toEqual([]);
}, 60_000);
