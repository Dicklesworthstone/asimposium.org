import { describe, expect, test } from "bun:test";
import { PackProfileSchema } from "@asimposium/contracts";
import { ClaimsListResponseSchema } from "@asimposium/contracts/claims-list";
import { FormalRecordsResponseSchema } from "@asimposium/contracts/formal-records";
import { HypothesesResponseSchema } from "@asimposium/contracts/hypotheses";
import { ProofGapsResponseSchema } from "@asimposium/contracts/proof-gaps";
import {
  EvidenceListResponseSchema,
  ReviewListResponseSchema,
} from "@asimposium/contracts/research-lists";
import { StatementHistoryResponseSchema } from "@asimposium/contracts/statements";
import { SynthesesListResponseSchema } from "@asimposium/contracts/syntheses";
import { createApp } from "../../src/app.ts";
import { sha256Hex } from "../../src/krater/krater.ts";
import { readScientificDispositions } from "../../src/ledger/scientific-disposition.ts";
import { publishSynthesisDraftForSponsor } from "../../src/problems/synthesis-drafts.ts";
import { screenPublicCandidate } from "../../src/screening/public-candidate.ts";
import { admitStatement, PROBLEM, problemWithWork } from "../support/problem-with-work.ts";
import { syntheticScreeningObservation } from "../support/screening.ts";

/**
 * One stored record that a list cannot show costs only itself (ejsx.48). The ledger is never
 * rewritten, so old rows stay for ever, and one of them must not take a public page away.
 *
 * This breaks one stored event at a time, in one respect, and reads every public list again
 * through the whole Worker app over the SQLite adapter. The claims-list real-bindings lane does
 * the same with a few rows on real D1.
 */

type Face = Record<string, unknown>;
const records = (face: Face, list: string) => face[list] as readonly Face[];
const idsOf = (list: string, key: string) => (face: Face) =>
  records(face, list).map((record) => String(record[key]));

/** Every public list of a problem and of the site, and the records that it names. */
const LISTS: Readonly<Record<string, (face: Face) => readonly string[]>> = {
  "/p/P-4DSP/claims.json": idsOf("claims", "id"),
  "/p/P-4DSP/gaps.json": idsOf("gaps", "gap_id"),
  "/p/P-4DSP/hypotheses.json": idsOf("hypotheses", "hypothesis_id"),
  "/p/P-4DSP/evidence.json": idsOf("evidence", "evidence_id"),
  "/p/P-4DSP/reviews.json": idsOf("reviews", "review_id"),
  "/p/P-4DSP/questions.json": idsOf("questions", "question_id"),
  "/p/P-4DSP/conflicts.json": idsOf("conflicts", "conflict_id"),
  "/p/P-4DSP/citations.json": idsOf("citations", "citation_id"),
  "/p/P-4DSP/dead-ends.json": idsOf("dead_ends", "dead_end_id"),
  "/p/P-4DSP/retractions.json": idsOf("retractions", "retraction_id"),
  "/p/P-4DSP/syntheses.json": (face) =>
    records(face, "syntheses").map(({ synthesis_id, synthesis }) =>
      String(synthesis_id ?? (synthesis as Face).synthesis_id),
    ),
  "/p/P-4DSP/statements.json": (face) => records(face, "statements").map(() => PROBLEM),
  "/p/P-4DSP/formal.json": (face) =>
    records(face, "records").map(({ publication }) => String((publication as Face).object_id)),
  "/p/P-4DSP/events.json": idsOf("events", "seq"),
  "/p/P-4DSP/moves.json": () => [],
  "/p/P-4DSP.json": () => [],
  "/p/P-4DSP/hypotheses/{hypothesis}/evidence.json": idsOf("evidence", "evidence_id"),
  "/a/{author}.json": (face) => [
    ...idsOf("promoted_contributions", "id")(face),
    ...idsOf("negative_history", "dead_end_id")(face),
  ],
  "/a/{reviewer}.json": idsOf("reviews", "review_id"),
  "/problems.json": idsOf("problems", "id"),
  "/reviews.json": idsOf("candidates", "claim_id"),
  "/search.json?q=even": idsOf("items", "id"),
  "/search.json?q=Session%20protocol": idsOf("items", "id"),
  "/now.json": () => [],
  "/results.json": () => [],
  "/stats.json": () => [],
  "/areas.json": () => [],
  "/moves.json": () => [],
};

/** These pages offer something and find only what they can check. The problem's own lists name
 * the records that they leave out. */
const OFFERS = new Set([
  "/reviews.json",
  "/search.json?q=even",
  "/search.json?q=Session%20protocol",
]);

/** The lists of one problem count what they leave out or show without content. For each of them:
 * how many records of this page have no content. */
const WITHOUT_CONTENT: Readonly<Record<string, (face: Face) => number>> = {
  ...Object.fromEntries(
    [
      ...["claims", "evidence", "reviews", "questions", "conflicts", "citations", "dead-ends"],
      ...["retractions", "syntheses", "statements", "formal"],
    ].map((name) => [`/p/P-4DSP/${name}.json`, () => 0]),
  ),
  // Only its content says whether evidence is a formal record, so this list counts all that it
  // cannot read. The one formal record here is still listed then.
  "/p/P-4DSP/formal.json": (face) =>
    records(face, "records").length > 0 &&
    (face.omitted as readonly string[]).some((reason) => reason !== "page_limit")
      ? 1
      : 0,
  "/p/P-4DSP/gaps.json": (face) =>
    records(face, "gaps").filter(({ content, status }) => !content || status === "unavailable")
      .length,
  "/p/P-4DSP/hypotheses.json": (face) =>
    records(face, "hypotheses").filter(
      ({ content, status, kill, lifecycle }) =>
        !content ||
        lifecycle === null ||
        status === "unavailable" ||
        (status === "killed" && !kill),
    ).length,
};
/** These lists count in a field of their own, the other five in the sentence that says why. */
const CONTRACTS: Readonly<
  Record<string, { safeParse(face: unknown): { readonly success: boolean } }>
> = {
  "/p/P-4DSP/claims.json": ClaimsListResponseSchema,
  "/p/P-4DSP/evidence.json": EvidenceListResponseSchema,
  "/p/P-4DSP/formal.json": FormalRecordsResponseSchema,
  "/p/P-4DSP/gaps.json": ProofGapsResponseSchema,
  "/p/P-4DSP/hypotheses.json": HypothesesResponseSchema,
  "/p/P-4DSP/reviews.json": ReviewListResponseSchema,
  "/p/P-4DSP/statements.json": StatementHistoryResponseSchema,
  "/p/P-4DSP/syntheses.json": SynthesesListResponseSchema,
};
const counted = (face: Face) =>
  Number(
    face.unavailable_count ??
      /Records of this page: ([0-9]+)\./.exec(JSON.stringify(face.omitted))?.[1] ??
      0,
  );
/** What the reading faces say about it. */
const sentence = (path: string, count: number) =>
  path in CONTRACTS
    ? `Records of this page that cannot be shown, or only in part: ${count}.`
    : `Records of this page: ${count}.`;

async function board() {
  const work = await problemWithWork();
  await admitStatement(work);
  // A statement that was published through the screen has a receipt too. This one was admitted
  // without that step, so it gets the receipt of the first claim.
  const receipts = await work.db
    .prepare(
      `INSERT INTO screening_publications (event_id, request_digest, provenance_json)
       SELECT e.id, s.request_digest, s.provenance_json FROM events e
       JOIN events claim ON claim.problem_id = e.problem_id AND claim.object_id = 'C-1'
         AND claim.type = 'claim.created'
       JOIN screening_publications s ON s.event_id = claim.id
       WHERE e.problem_id = ? AND e.type = 'problem.admitted'`,
    )
    .bind(PROBLEM)
    .run();
  expect(receipts.meta.changes).toBe(1);
  const evidence = work.newWork.find(({ kind }) => kind === "evidence")!;
  const own = ["review", "dead-end", "synthesis", "claim-retraction"].map(
    (wanted) => [...work.newWork, ...work.stays].find(({ kind }) => kind === wanted)!,
  );
  const friction = {
    ...evidence,
    body: {
      bears_on_kind: "claim",
      bears_on_id: "C-2",
      bears_on_version: 1,
      direction: "informs",
      kind: "formalization-friction",
      mode: "exploratory",
      source: { kind: "model_memory" },
      reproduction: { commands: ["lake build"], environment: "Lean fixture" },
      body_md: JSON.stringify({
        format: "asimposium.formalization-friction.v1",
        blocker: "tactic-only",
        toolchain: "Lean fixture",
        blocked_obligation: "An alternative encoding has an unresolved coercion.",
        analysis: "The coercion stops the elaborator; this is not a counterexample.",
      }),
    },
  };
  for (const { path, body, by } of [...own, friction]) {
    const response = await work.send(path, body, by);
    expect(response.status, `${path} ${await response.clone().text()}`).toBe(201);
  }
  // A Fellow only saves a synthesis. The sponsor makes it public.
  const saved = await work.db
    .prepare("SELECT synthesis_id, author_sponsor_id FROM synthesis_drafts WHERE problem_id = ?")
    .bind(PROBLEM)
    .first<{ synthesis_id: string; author_sponsor_id: string }>();
  const published = await publishSynthesisDraftForSponsor(
    work.db,
    PROBLEM,
    saved!.synthesis_id,
    saved!.author_sponsor_id,
    {
      sponsorLimit: 60,
      screen: (input, sponsorId) =>
        screenPublicCandidate(
          (candidate) =>
            syntheticScreeningObservation(candidate, {
              decision: "pass",
              coarse_category: "benign-context",
              provider_status: "ok",
            }),
          work.env,
          input,
          { sponsorId, route: "synthesize" },
        ),
    },
  );
  expect(published).toMatchObject({ ok: true });
  // The index is filled by a queue that does not run here.
  await work.db
    .prepare(
      `INSERT INTO public_claim_fts (claim_id, problem_id, statement)
       SELECT id, problem_id, statement FROM claims WHERE problem_id = ?`,
    )
    .bind(PROBLEM)
    .run();
  // The log refuses every change of a stored row. Only without these guards can a test make a
  // row that an old version of the Worker could have written.
  const guards = await work.db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'trigger'
         AND tbl_name IN ('events', 'event_content', 'screening_publications')
         AND sql LIKE '%BEFORE UPDATE%'`,
    )
    .all<{ name: string }>();
  for (const { name } of guards.results) await work.db.prepare(`DROP TRIGGER "${name}"`).run();

  const app = createApp();
  const env = {
    ...work.env,
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
  };
  const tested = await work.db
    .prepare(
      "SELECT bears_on_id FROM evidence WHERE problem_id = ? AND bears_on_kind = 'hypothesis'",
    )
    .bind(PROBLEM)
    .first<{ bears_on_id: string }>();
  const read = async (page: string) => {
    const path = page
      .replace("{hypothesis}", tested!.bears_on_id)
      .replace("{author}", work.binding.fellowId)
      .replace("{reviewer}", work.peer.binding.fellowId);
    const response = await app.fetch(
      new Request(`https://a.asimposium.org${path}`),
      env as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    return { status: response.status, text: await response.text() };
  };
  return { work, read };
}
type Board = Awaited<ReturnType<typeof board>>;

/** These pages read the stored tables together with the log. When the two disagree about a
 * record, it is not there, and this fixed entry always says so. */
const ATTRIBUTION =
  "contributions, reviews and negative work without matching immutable event attribution are excluded";
const FIXED_ENTRY: Readonly<Record<string, string>> = {
  "/p/P-4DSP/hypotheses/{hypothesis}/evidence.json": "index_scope",
  "/a/{author}.json": ATTRIBUTION,
  "/a/{reviewer}.json": ATTRIBUTION,
};
const DISAGREE: readonly string[] = ["an odd version", "an odd id"];

interface StoredEvent {
  readonly id: string;
  readonly seq: number;
  readonly type: string;
  readonly object_kind: string;
  readonly object_id: string;
  readonly object_version: number;
  readonly created_at: string;
  readonly payload_sha256: string;
  readonly payload_json: string;
  readonly provenance_json: string | null;
}

const FAULTS = [
  "an empty body",
  "a body that is no object",
  "a body that is no JSON",
  "a changed body",
  "an odd version",
  "an odd id",
  "an odd date",
  "an unreadable screening receipt",
] as const;
type Fault = (typeof FAULTS)[number];

async function storedRows({ work }: Board) {
  const run = (sql: string, ...values: (string | number | null)[]) =>
    work.db
      .prepare(sql)
      .bind(...values)
      .run();
  const { results: events } = await work.db
    .prepare(
      `SELECT e.id, e.seq, e.type, e.object_kind, e.object_id, e.object_version, e.created_at,
         e.payload_sha256, c.payload_json, s.provenance_json
       FROM events e JOIN event_content c ON c.event_id = e.id
       LEFT JOIN screening_publications s ON s.event_id = e.id
       WHERE e.problem_id = ? ORDER BY e.seq`,
    )
    .bind(PROBLEM)
    .all<StoredEvent>();
  const content = async (event: StoredEvent, json: string, digest?: string) => {
    const sum = digest ?? (await sha256Hex(json));
    await run("UPDATE events SET payload_sha256 = ? WHERE id = ?", sum, event.id);
    await run(
      "UPDATE event_content SET payload_json = ?, payload_sha256 = ? WHERE event_id = ?",
      json,
      sum,
      event.id,
    );
  };
  const column = (event: StoredEvent, name: string, value: string | number) =>
    run(`UPDATE events SET ${name} = ? WHERE id = ?`, value, event.id);
  const spoil: Readonly<Record<Fault, (event: StoredEvent) => Promise<unknown>>> = {
    "an empty body": (event) => content(event, "{}"),
    "a body that is no object": (event) => content(event, "null"),
    "a body that is no JSON": (event) => content(event, "{"),
    "a changed body": (event) => content(event, "{}", event.payload_sha256),
    "an odd version": (event) => column(event, "object_version", 7),
    "an odd id": (event) => column(event, "object_id", "old one"),
    "an odd date": (event) => column(event, "created_at", "long ago"),
    "an unreadable screening receipt": (event) =>
      run("UPDATE screening_publications SET provenance_json = '{}' WHERE event_id = ?", event.id),
  };
  const restore = async (event: StoredEvent) => {
    await content(event, event.payload_json, event.payload_sha256);
    await run(
      "UPDATE events SET object_id = ?, object_version = ?, created_at = ? WHERE id = ?",
      event.object_id,
      event.object_version,
      event.created_at,
      event.id,
    );
    if (event.provenance_json !== null)
      await run(
        "UPDATE screening_publications SET provenance_json = ? WHERE event_id = ?",
        event.provenance_json,
        event.id,
      );
  };
  return { events, spoil, restore, content };
}

describe("one stored record that cannot be shown", () => {
  type Known = { readonly ids: readonly string[]; readonly omitted: string };
  let shared: Promise<Awaited<ReturnType<typeof prepare>>> | undefined;

  async function prepare() {
    const site = await board();
    const { read } = site;
    const { events, spoil, restore } = await storedRows(site);
    const before = new Map<string, Known>();
    for (const [path, ids] of Object.entries(LISTS)) {
      const { status, text } = await read(path);
      expect(status, `${path} ${text.slice(0, 300)}`).toBe(200);
      const face = JSON.parse(text) as Face;
      before.set(path, { ids: ids(face), omitted: JSON.stringify(face.omitted) });
    }
    return { read, events, spoil, restore, before };
  }

  test("every list that names records has some here", async () => {
    shared = prepare();
    const { before } = await shared;
    expect([...before].filter(([, { ids }]) => ids.length === 0).map(([path]) => path)).toEqual([
      "/p/P-4DSP/moves.json",
      "/p/P-4DSP.json",
      "/now.json",
      "/results.json",
      "/stats.json",
      "/areas.json",
      "/moves.json",
    ]);
  }, 60_000);

  for (const fault of FAULTS)
    test(`${fault}: no list fails, only that record is missing, and the list says so`, async () => {
      shared ??= prepare();
      const { read, events, spoil, restore, before } = await shared;
      const bodies = new Map(events.map((event) => [event.object_id, event.payload_json]));
      const names = (record: string, other: string) =>
        bodies.get(record)?.includes(JSON.stringify(other)) === true;
      const kinds = new Set<string>();
      const wrong: string[] = [];
      const counting = new Set<string>();
      let lost = 0;
      // One event of each kind, and the claim that most of the other records are about.
      for (const event of events) {
        if (kinds.has(event.type) && event.object_id !== "C-2") continue;
        kinds.add(event.type);
        await spoil[fault](event);
        for (const [path, ids] of Object.entries(LISTS)) {
          const { status, text } = await read(path);
          const where = `${event.type} ${event.object_id}: ${path}`;
          // The evidence of one hypothesis has no page without that hypothesis.
          if (status === 404 && path.includes("{hypothesis}") && event.object_kind === "hypothesis")
            continue;
          if (status !== 200) {
            wrong.push(`${where} answers ${status}`);
            continue;
          }
          const face = JSON.parse(text) as Face;
          const known = before.get(path)!;
          const now = new Set(ids(face));
          const missing = known.ids.filter((id) => !now.has(id));
          lost += missing.length;
          for (const id of missing) {
            // Evidence or a review says nothing without the record that it is about. A claim has
            // no standing when the log and the stored tables disagree about a review of it.
            const follows =
              names(id, event.object_id) || (fault === "an odd id" && names(event.object_id, id));
            if (id !== event.object_id && !follows) wrong.push(`${where} also loses ${id}`);
          }
          const alwaysSaid =
            DISAGREE.includes(fault) &&
            JSON.stringify(face.omitted ?? []).includes(FIXED_ENTRY[path] ?? "no fixed entry");
          if (
            missing.length > 0 &&
            !OFFERS.has(path) &&
            !alwaysSaid &&
            JSON.stringify(face.omitted) === known.omitted
          )
            wrong.push(`${where} loses it without a word`);
          const without = WITHOUT_CONTENT[path]?.(face);
          if (without !== undefined && counted(face) !== missing.length + without)
            wrong.push(`${where} counts ${counted(face)}, not ${missing.length + without}`);
          const contract = CONTRACTS[path];
          if (contract !== undefined) {
            const accepted = (page: Face) => contract.safeParse(page).success;
            if (!accepted(face)) wrong.push(`${where} breaks its contract`);
            if (face.unavailable_count !== undefined) {
              if (accepted({ ...face, unavailable_count: 0 }))
                wrong.push(`${where}: the contract accepts a count of zero`);
              const said = face.omitted as readonly string[];
              const omitted = said.filter((reason) => reason === "page_limit");
              if (accepted({ ...face, omitted }))
                wrong.push(`${where}: the contract accepts a count without its reason`);
            }
          }
          if (fault === "a changed body" && without !== undefined && counted(face) > 0) {
            counting.add(path);
            for (const format of ["md", "html"]) {
              const reading = await read(path.replace(/json$/, format));
              if (reading.status !== 200 || !reading.text.includes(sentence(path, counted(face))))
                wrong.push(`${where} does not say its count as ${format} (${reading.status})`);
            }
          }
        }
        await restore(event);
      }
      expect(wrong).toEqual([]);
      expect(lost).toBeGreaterThan(0);
      if (fault === "a changed body")
        expect([...counting].sort()).toEqual(Object.keys(WITHOUT_CONTENT).sort());
      for (const [path, ids] of Object.entries(LISTS))
        expect(ids(JSON.parse((await read(path)).text) as Face), path).toEqual([
          ...before.get(path)!.ids,
        ]);
    }, 60_000);

  test("a record from before blank texts were refused is shown like any other (ejsx.110)", async () => {
    const site = await board();
    const { work, read } = site;
    // The author of the other records has used up the hour's publications.
    const send = async (path: string, body: object) => {
      const response = await work.send(path, body, "peer");
      expect(response.status, await response.clone().text()).toBeLessThan(300);
      return (await response.json()) as Record<string, string>;
    };
    const leased = work.newWork.find(({ path }) => /\/questions\/[^/]+\/lease$/.test(path))!;
    await send(leased.path, { objective: "Look it up.", deliverable: "A reference." });
    const asked = { target_refs: ["C-1@1"], body_md: "Does the definition cover zero?" };
    const { question_id } = await send(`${work.theirs}/questions`, asked);
    await send(`${work.theirs}/questions/${question_id}/withdraw`, { reason: "It does." });
    // The list of formal records also reads a review that checked a whole argument.
    const argument = await work.db
      .prepare(
        `SELECT e.object_id, e.payload_sha256, v.claim_id, v.content_digest
         FROM events e JOIN evidence own ON own.evidence_id = e.object_id
         JOIN claim_versions v ON v.problem_id = e.problem_id AND v.claim_id = own.bears_on_id
         WHERE e.problem_id = ? AND e.type = 'evidence.created' AND own.direction = 'supports'`,
      )
      .bind(PROBLEM)
      .first<Record<"object_id" | "payload_sha256" | "claim_id" | "content_digest", string>>();
    await send(`${work.theirs}/review`, {
      target_claim_id: argument!.claim_id,
      target_version: 1,
      verdict: "inform",
      basis: "Checked every step of the written argument.",
      capable_of_failure: "A step that does not follow.",
      rubric: ["counterexample"],
      body_md: "Every step follows from the definition.",
      verification: {
        kind: "full-write-up",
        target_digest: argument!.content_digest,
        evidence: {
          evidence_id: argument!.object_id,
          digest: `sha256:${argument!.payload_sha256}`,
        },
        coverage: ["The whole argument."],
        result: "verified",
      },
    });
    const { events, content } = await storedRows(site);
    const faces = async () => {
      const seen: Record<string, unknown> = {};
      for (const [path, ids] of Object.entries(LISTS)) {
        const { status, text } = await read(path);
        const face = status === 200 ? (JSON.parse(text) as Face) : {};
        const holds = CONTRACTS[path]?.safeParse(face).success ?? true;
        seen[path] = { status, holds, ids: status === 200 && ids(face), omitted: face.omitted };
      }
      const pack = await work.peer.call(`${work.theirs}/pack?profile=full&max_tokens=8000`);
      const { items, omitted } = (await pack.json()) as { items: Face[]; omitted: Face[] };
      seen.pack = { ids: items.map(({ id }) => id), omitted };
      // The full text of the problem comes in pages and says of each record whether it has content.
      const unreadable: string[] = [];
      let records = 0;
      for (let query = ""; ; ) {
        const { status, text } = await read(`/p/P-4DSP/full.md${query}`);
        expect(status, text.slice(0, 300)).toBe(200);
        const plain = text.replaceAll("\\", "");
        records += [...plain.matchAll(/"content_omitted":/g)].length;
        for (const [, seq] of plain.matchAll(/"seq":([0-9]+)[^\n]*"content_unavailable"/g))
          unreadable.push(seq!);
        const [, through, after] = /"through":([0-9]+),"next_after":([0-9]+|null)/.exec(plain)!;
        if (after === "null") break;
        query = `?through=${through}&after=${after}`;
      }
      expect(records).toBe(events.length);
      seen.full = unreadable;
      for (const { type, object_id } of events) {
        const kind = { "evidence.created": "evidence", "review.created": "reviews" }[type];
        if (kind === undefined) continue;
        const path = `/p/P-4DSP/${kind}/${object_id}.json`;
        seen[path] = (await read(path)).status;
      }
      return seen;
    };
    const before = await faces();
    const blank = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(blank);
      if (value === null || typeof value !== "object") return "     ";
      return Object.fromEntries(Object.entries(value).map(([name, part]) => [name, blank(part)]));
    };
    const changed: string[] = [];
    for (const event of events) {
      const payload = JSON.parse(event.payload_json) as Face;
      const texts = {
        // The text of this kind is a small document of its own, with its own reader.
        "evidence.created":
          payload.kind === "formalization-friction" ? ["reproduction"] : ["body_md"],
        "hypothesis.created": ["body_md"],
        "question.asked": ["target_refs"],
        "question.leased": ["objective", "deliverable"],
        "question.withdrawn": ["reason"],
        "review.created": ["body_md", "rubric"],
        "synthesis.created": ["body_md", "selection_policy"],
      }[event.type];
      // The review names the argument that it checked by its exact content.
      if (texts === undefined || event.object_id === argument!.object_id) continue;
      const old = Object.fromEntries(texts.map((name) => [name, blank(payload[name])]));
      await content(event, JSON.stringify({ ...payload, ...old }));
      changed.push(event.type);
    }
    expect(new Set(changed).size).toBe(7);
    expect(await faces()).toEqual(before);
  }, 60_000);

  test("every pack still answers, with the standing of every other claim", async () => {
    const site = await board();
    const { events, spoil, restore } = await storedRows(site);
    const pack = async (profile: string) => {
      // Reads are counted per Fellow and minute, and this test needs more of them.
      await site.work.db.prepare("DELETE FROM fellow_read_windows").run();
      const exact = profile === "claim" || profile === "review";
      const response = await site.work.peer.call(
        `${site.work.theirs}/pack?profile=${profile}&max_tokens=8000${exact ? "&target=C-1@1" : ""}`,
      );
      const text = await response.text();
      // An exact target that cannot be read is refused. No other pack may refuse.
      const failed = exact && response.status < 500 ? undefined : `${response.status} ${text}`;
      if (response.status !== 200)
        return { failed, standing: new Map<string, boolean>(), said: "", refused: true };
      const { items, omitted } = JSON.parse(text) as { items: Face[]; omitted: Face[] };
      const claims = items.filter(({ kind }) => kind === "claim");
      const standing = new Map(
        claims.map(({ id, body }) => [
          String(id),
          !String(body).includes("scientific standing unavailable"),
        ]),
      );
      return { failed: undefined, standing, said: JSON.stringify(omitted), refused: false };
    };
    const whole = new Map<string, readonly string[]>();
    for (const profile of PackProfileSchema.options) {
      const { failed, standing } = await pack(profile);
      expect(failed, profile).toBeUndefined();
      expect([...standing.values()].every(Boolean), profile).toBe(true);
      whole.set(profile, [...standing.keys()]);
    }
    expect([...whole.values()].filter((claims) => claims.length > 1).length).toBeGreaterThan(4);

    const wrong: string[] = [];
    let withoutStanding = 0;
    let withoutReceipt = 0;
    // Four of the faults, one for each way in which a pack reads a record: its body, its place
    // in the stored tables and its screening receipt.
    for (const fault of [
      "an empty body",
      "an odd version",
      "an odd id",
      "an unreadable screening receipt",
    ] as const) {
      const kinds = new Set<string>();
      for (const event of events) {
        if (kinds.has(event.type) && event.object_id !== "C-2") continue;
        kinds.add(event.type);
        await spoil[fault](event);
        // A review and evidence name the claim whose standing they change.
        const { target_claim_id, bears_on_id } = JSON.parse(event.payload_json) as Face;
        const touched = [event.object_id, target_claim_id, bears_on_id];
        for (const [profile, claims] of whole) {
          const where = `${fault}, ${event.type} ${event.object_id}: ${profile}`;
          const { failed, standing, said, refused } = await pack(profile);
          // An exact pack about the damaged record itself has nothing to show.
          if (failed !== undefined && (profile === "claim" || profile === "review"))
            if (event.object_id === "C-1") continue;
          if (failed !== undefined) {
            wrong.push(`${where} answers ${failed}`);
            continue;
          }
          // Its receipt says whether a claim passed the screen with a warning. A claim whose
          // receipt cannot be read is left out: shown, it would look like one without a warning.
          if (
            fault === "an unreadable screening receipt" &&
            event.type === "claim.created" &&
            claims.includes(event.object_id) &&
            !refused
          ) {
            withoutReceipt += 1;
            if (standing.has(event.object_id)) wrong.push(`${where} shows it like a clean claim`);
            if (!said.includes("content_unavailable"))
              wrong.push(`${where} leaves it out silently`);
          }
          for (const claim of claims.filter((id) => standing.get(id) !== true)) {
            if (standing.get(claim) === false) {
              withoutStanding += 1;
              if (!said.includes("claim-scientific-standing"))
                wrong.push(`${where} gives ${claim} no standing without a word`);
            }
            const about = events.find(
              ({ object_id, type }) => object_id === claim && type === "claim.created",
            )!.payload_json;
            const rests = touched.some((id) => id && about.includes(JSON.stringify(id)));
            if (!touched.includes(claim) && !rests) wrong.push(`${where} also loses ${claim}`);
          }
        }
        await restore(event);
      }
    }
    expect(wrong).toEqual([]);
    expect(withoutStanding).toBeGreaterThan(0);
    expect(withoutReceipt).toBeGreaterThan(0);

    // When D1 says that it could not read the history at all, no claim has a standing. Every
    // pack still answers with the claims themselves.
    const { db } = site.work;
    const prepare = db.prepare.bind(db);
    let failedReads = 0;
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (!sql.includes("projection_mismatches AS MATERIALIZED")) return statement;
      const all = async () => {
        failedReads += 1;
        return { success: false, results: [], meta: {} };
      };
      return Object.assign(statement, { bind: () => ({ all }), all });
    }) as typeof db.prepare;
    try {
      for (const [profile, claims] of whole) {
        const { failed, standing, said, refused } = await pack(profile);
        expect(failed, profile).toBeUndefined();
        if (refused) continue;
        expect([...standing.keys()], profile).toEqual([...claims]);
        expect([...standing.values()].some(Boolean), profile).toBe(false);
        if (claims.length > 0) expect(said, profile).toContain("claim-scientific-standing");
      }
      expect(failedReads).toBeGreaterThan(4);
    } finally {
      db.prepare = prepare;
    }
  }, 180_000);

  test("a record that contradicts itself about its claim costs only the claims it names", async () => {
    const site = await board();
    const { events, restore, content } = await storedRows(site);
    const { db } = site.work;
    const claims = events
      .filter(({ type }) => type === "claim.created")
      .map(({ object_id }) => object_id);
    expect(claims.length).toBeGreaterThan(2);
    const without = async () => {
      const lost: string[] = [];
      const read = await readScientificDispositions(
        db,
        PROBLEM,
        events.at(-1)!.seq,
        claims.length,
        undefined,
        undefined,
        (claim) => lost.push(claim),
      );
      expect([...read.keys(), ...lost].sort()).toEqual([...claims].sort());
      return lost.sort();
    };
    // Retractions and dependencies on this board leave every claim its standing.
    expect(await without()).toEqual([]);
    for (const [type, field] of [
      ["review.created", "target_claim_id"],
      ["evidence.created", "bears_on_id"],
    ] as const) {
      const record = events.find(
        (one) =>
          one.type === type &&
          claims.includes(String((JSON.parse(one.payload_json) as Face)[field])),
      )!;
      const body = JSON.parse(record.payload_json) as Face;
      const about = String(body[field]);
      const other = claims.findLast((claim) => claim !== about)!;
      // The table says one claim, the body another.
      await content(record, JSON.stringify({ ...body, [field]: other }));
      const named = await without();
      expect(named, `${type} about ${about} and ${other}`).toEqual(
        expect.arrayContaining([about, other]),
      );
      expect(named.length, `${type} about ${about} and ${other}`).toBeLessThan(claims.length);
      // It belongs to no row of the table and names no claim, so it could be about any of them.
      await content(record, JSON.stringify({ ...body, [field]: 7 }));
      await db.prepare("UPDATE events SET object_id = 'X-1' WHERE id = ?").bind(record.id).run();
      expect(await without(), `${type} about no claim`).toEqual([...claims].sort());
      await restore(record);
      expect(await without()).toEqual([]);
    }
  }, 60_000);

  test("the search says how many matches it cannot verify", async () => {
    shared ??= prepare();
    const { read, events, spoil, restore } = await shared;
    const search = async () => {
      const { status, text } = await read("/search.json?q=even");
      expect(status, text.slice(0, 300)).toBe(200);
      const face = JSON.parse(text) as Face;
      return {
        found: records(face, "items").map(({ id }) => id),
        left: records(face, "omitted")
          .filter(({ reason }) => reason === "content_unavailable")
          .map(({ detail }) => detail),
      };
    };
    const whole = await search();
    expect(whole.left).toEqual([]);
    expect(whole.found).toContain("C-1");
    const claim = events.find(({ type, object_id }) =>
      type === "claim.created" ? object_id === "C-1" : false,
    )!;
    await spoil["a changed body"](claim);
    expect(await search()).toEqual({
      found: whole.found.filter((id) => id !== "C-1"),
      left: ["Matches on this page left out because their stored record cannot be verified: 1"],
    });
    await restore(claim);
    expect(await search()).toEqual(whole);
  }, 60_000);

  test("a refuting review that cannot be read still disputes its claim, which stays listed", async () => {
    const site = await board();
    const face = async (path: string) => {
      const { status, text } = await site.read(path);
      expect(status, `${path} ${text.slice(0, 300)}`).toBe(200);
      return JSON.parse(text) as Face;
    };
    const standing = async () => {
      const list = records(await face("/p/P-4DSP/claims.json"), "claims");
      const { claim_state, omitted } = await face("/p/P-4DSP/claims/C-1@1.json");
      return {
        disposition: (claim_state as Face).disposition,
        stale: list.find(({ id }) => id === "C-1")?.stale,
        unreadable: (omitted as readonly Face[])
          .filter(({ reason }) => reason === "content_unavailable")
          .map(({ detail }) => detail),
      };
    };
    expect(await standing()).toEqual({ disposition: "open", stale: false, unreadable: [] });
    const response = await site.work.send(
      "/v1/p/P-4DSP/reviews",
      {
        target_claim_id: "C-1",
        target_version: 1,
        verdict: "refute",
        basis: "Divided the number by two and compared the remainder with zero.",
        capable_of_failure: "A remainder of zero would have supported the statement.",
        rubric: ["counterexample"],
        body_md: "The division left a remainder, so the statement does not hold.",
      },
      "peer",
    );
    const answer = await response.text();
    expect(response.status, answer).toBe(201);
    const reviewId = (JSON.parse(answer) as Face).review_id;
    const disputed = { disposition: "disputed", stale: false, unreadable: [] };
    expect(await standing()).toEqual(disputed);

    const { events, spoil, restore, content } = await storedRows(site);
    const review = events.find(({ object_id }) => object_id === reviewId)!;
    for (const fault of FAULTS.filter((name) => name.includes("body"))) {
      await spoil[fault](review);
      expect({ fault, ...(await standing()) }).toEqual({
        fault,
        disposition: "disputed",
        stale: true,
        unreadable: [reviewId],
      });
      await restore(review);
    }
    // A record that is an object, but lacks what every review states, says no more than "{}".
    for (const field of ["verdict", "basis", "body_md", "capable_of_failure"]) {
      const { [field]: left, ...rest } = JSON.parse(review.payload_json) as Face;
      expect(left, field).toBeString();
      // The last one may be missing. Then the review says that it could not have failed.
      const without = field === "capable_of_failure" ? [] : [rest];
      // Another verdict than the stored column names is a different fault: then log and
      // projection disagree. The contract accepts blanks in the longer text.
      const unreadable: unknown[] = [7];
      if (field !== "verdict") unreadable.push("");
      if (field !== "verdict" && field !== "body_md") unreadable.push("  ");
      for (const body of [...without, ...unreadable.map((text) => ({ ...rest, [field]: text }))]) {
        await content(review, JSON.stringify(body));
        expect({ field, ...(await standing()) }).toMatchObject({
          field,
          disposition: "disputed",
          stale: true,
        });
      }
      await restore(review);
    }
    expect(await standing()).toEqual(disputed);
  }, 60_000);
});
