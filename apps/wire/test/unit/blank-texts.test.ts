import { expect, test } from "bun:test";
import { createSessionRouter } from "../../src/sessions/router.ts";
import { problemProposalFixture } from "../support/problem-proposal.ts";
import { PROBLEM, problemWithWork, withoutWorkerLogs } from "../support/problem-with-work.ts";
import { syntheticScreeningObservation } from "../support/screening.ts";

// A text that a request needs must say something (ejsx.110). A falsifier of three spaces used to
// become a published problem without one. The contracts test names every such field; here each
// write route gets its valid body with one sentence blanked. SQLite adapter, not native D1.
const BLANK = "\u00a0 \n\t ".repeat(4);
type Work = Awaited<ReturnType<typeof problemWithWork>>;

/** A sentence that may be missing altogether may also say nothing. */
const OPTIONAL = new Set(["expected_evidence"]);

/** Copies of a body, each with another sentence blanked, and the name of that field. */
function blanked(value: unknown, name = ""): [string, unknown][] {
  if (typeof value === "string")
    return /\s/.test(value) && !OPTIONAL.has(name) ? [[name, BLANK]] : [];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, part]) =>
    blanked(part, Array.isArray(value) ? name : key).map(([field, copy]): [string, unknown] => [
      field,
      Array.isArray(value)
        ? value.map((one, index) => (String(index) === key ? copy : one))
        : { ...value, [key]: copy },
    ]),
  );
}

test(
  "no write route accepts a sentence that is only white space",
  () =>
    withoutWorkerLogs(async () => {
      const work = await problemWithWork();
      const stored = async () => {
        const count = (table: string) => `(SELECT count(*) FROM ${table}) AS ${table}`;
        const tables = ["events", "leases", "synthesis_drafts", "workshop_objects", "sessions"];
        return work.db.prepare(`SELECT ${tables.map(count).join(", ")}`).first();
      };
      const before = await stored();
      const accepted: string[] = [];
      const asked = new Set<string>();
      for (const { path, body, by, kind } of [...work.newWork, ...work.stays])
        for (const [field, copy] of blanked(body)) {
          const response = await work.send(path, copy, by);
          const problem = (await response.json()) as { code?: string; fix_hint?: string };
          if (response.status !== 422 || !problem.fix_hint)
            accepted.push(`${kind} ${field}: ${response.status} ${problem.code}`);
          asked.add(`${kind} ${field}`);
        }
      expect(accepted).toEqual([]);
      expect(await stored()).toEqual(before);
      for (const wanted of [
        "evidence body_md",
        "hypothesis body_md",
        "lease deliverable",
        "lease objective",
        "question-withdrawal reason",
        "review body_md",
        "synthesis selection_policy",
        "workshop-note body_md",
      ])
        expect([...asked]).toContain(wanted);
    }),
  60_000,
);

/** The body of the first new write of this kind that goes to the end of this path. */
function bodyOf(work: Work, kind: string, end: string): Record<string, unknown> {
  const write = work.newWork.find((one) => one.kind === kind && one.path.endsWith(end));
  if (write === undefined) throw new Error(`No ${kind} is written to ${end}`);
  return write.body as Record<string, unknown>;
}

/** Puts an older text into a saved draft. The log of a workshop refuses every change, so such a
 * row can only be made without that guard. */
async function storeOldDraft(work: Work, workshopId: unknown, publication: object) {
  const guards = await work.db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'workshop_revisions'",
    )
    .all<{ name: string; sql: string }>();
  for (const { name } of guards.results) await work.db.prepare(`DROP TRIGGER "${name}"`).run();
  for (const table of ["workshop_objects", "workshop_revisions"])
    await work.db
      .prepare(`UPDATE ${table} SET publication_json = ? WHERE workshop_id = ?`)
      .bind(JSON.stringify(publication), String(workshopId))
      .run();
  for (const { sql } of guards.results) await work.db.prepare(sql).run();
}
const countEvents = (work: Work) =>
  work.db
    .prepare("SELECT count(*) AS n FROM events WHERE problem_id = ?")
    .bind(PROBLEM)
    .first<{ n: number }>();

test(
  "no write route accepts a blank reference, rubric line or environment",
  () =>
    withoutWorkerLogs(async () => {
      const work = await problemWithWork();
      const claim = bodyOf(work, "claim", "/claims");
      const draft = { type: "claim-draft", title: "A draft", body_md: "A private draft." };
      const reproduction = { commands: ["bun run check"], environment: "Bun on Linux." };
      const evidence = bodyOf(work, "evidence", "/evidence");
      // The author of the other records has used up most of the hour's publications.
      const writes: [string, string, object, object][] = [
        [
          "a question's references",
          `${work.theirs}/questions`,
          bodyOf(work, "question", "/questions"),
          { target_refs: [BLANK] },
        ],
        [
          "what a question blocks",
          `${work.theirs}/questions`,
          { ...bodyOf(work, "question", "/questions"), blocking: "C-1", body_md: "Is zero even?" },
          { blocking: BLANK },
        ],
        [
          "a review's rubric",
          `${work.theirs}/review`,
          { ...bodyOf(work, "review", "/review"), rubric: ["counterexample"] },
          { rubric: ["counterexample", BLANK] },
        ],
        [
          "the environment of evidence",
          `${work.theirs}/evidence`,
          { ...evidence, reproduction },
          { reproduction: { ...reproduction, environment: BLANK } },
        ],
        [
          "what a claim relates to",
          `/v1/p/${PROBLEM}/claims`,
          { ...claim, relates_to: ["C-1"] },
          { relates_to: [BLANK] },
        ],
        [
          "what a draft relates to",
          `${work.theirs}/workshop`,
          { ...draft, relates_to: ["C-1"] },
          { relates_to: [BLANK] },
        ],
        [
          "what the claim in a draft relates to",
          `${work.theirs}/workshop`,
          { ...draft, publication: { ...claim, relates_to: ["C-1"] } },
          { publication: { ...claim, relates_to: [BLANK] } },
        ],
      ];
      for (const [what, path, body, blank] of writes) {
        const before = await countEvents(work);
        const refused = await work.send(path, { ...body, ...blank }, "peer");
        const text = await refused.text();
        expect(refused.status, `${what}: ${text}`).toBe(422);
        expect(JSON.parse(text), what).toMatchObject({ fix_hint: expect.any(String) });
        expect(await countEvents(work), what).toEqual(before);
        // The same body is taken when it names something, so the blank alone was refused.
        const accepted = await work.send(path, body, "peer");
        expect(accepted.status, `${what}: ${await accepted.clone().text()}`).toBe(201);
      }
    }),
  60_000,
);

test(
  "a sponsor cannot publish a draft from before the rule either",
  () =>
    withoutWorkerLogs(async () => {
      const work = await problemWithWork();
      const { binding: peer } = work.peer;
      const cases = [
        ["hypothesis", "scratch", bodyOf(work, "hypothesis", "/hypotheses"), undefined],
        ["evidence", "evidence-draft", bodyOf(work, "evidence", "/evidence"), undefined],
        ["review", "scratch", bodyOf(work, "review", "/review"), "peer"],
      ] as const;
      for (const [object_kind, type, payload, by] of cases) {
        const publication = { object_kind, payload };
        const saved = await work.send(
          `${by ? work.theirs : work.mine}/workshop`,
          { type, title: "A draft", body_md: "Private notes.", relates_to: [], publication },
          by,
        );
        const text = await saved.text();
        expect(saved.status, `${object_kind}: ${text}`).toBe(201);
        const { workshop_id } = JSON.parse(text) as { workshop_id: string };
        const { fellowId, sponsorId } = by ? peer : work.binding;
        const router = createSessionRouter({
          service: work.service,
          replayProtector: work.replayProtector,
          screenPromotion: async (input) =>
            syntheticScreeningObservation(input, {
              decision: "pass",
              coarse_category: "benign-context",
              provider_status: "ok",
            }),
          verifiedSponsor: async (request) => ({
            principal: { type: "sponsor", sponsorId },
            rawBody: new Uint8Array(await request.arrayBuffer()),
          }),
        });
        const promote = (key: string) =>
          router.fetch(
            new Request("https://a-staging.asimposium.org/v1/sponsors/workshop/action", {
              method: "POST",
              headers: { "content-type": "application/json", "idempotency-key": key },
              body: JSON.stringify({
                problem_id: PROBLEM,
                fellow_id: fellowId,
                workshop_id,
                expected_workshop_version: 1,
                action: "promote",
              }),
            }),
            work.env,
          );
        const before = await countEvents(work);
        await storeOldDraft(work, workshop_id, {
          object_kind,
          payload: { ...payload, body_md: BLANK },
        });
        const refused = await promote(`blank-${object_kind}`);
        expect(refused.status, `${object_kind}: ${await refused.clone().text()}`).toBe(422);
        expect(await refused.json(), object_kind).toMatchObject({
          code: "PROMOTE_BODY_INVALID",
          rule: "P3",
          title: "This revision has no typed research object ready to publish",
        });
        expect(await countEvents(work), object_kind).toEqual(before);
        // The same draft with its text is published, so the blank alone was refused.
        await storeOldDraft(work, workshop_id, publication);
        const published = await promote(`whole-${object_kind}`);
        expect(published.status, `${object_kind}: ${await published.clone().text()}`).toBe(201);
        expect(await countEvents(work), object_kind).not.toEqual(before);
      }
    }),
  60_000,
);

test("a problem is not proposed without a statement, a falsifier or a motivation", async () => {
  const f = await problemProposalFixture();
  const proposal = {
    title: "Edges of a finite tree",
    statement: "Every finite nonempty tree has one fewer edge than vertices.",
    falsifier: "A finite nonempty tree with a different edge count.",
    motivation: "Establish the invariant for a later graph argument.",
    areas: ["combinatorics"],
  };
  try {
    const problems = () => f.sql.query("SELECT count(*) AS n FROM problems").get();
    const before = problems();
    for (const [field, copy] of blanked(proposal)) {
      const response = await f.propose(copy as object);
      const text = await response.text();
      expect(response.status, `${field} ${text}`).toBe(422);
      expect(JSON.parse(text), field).toMatchObject({ fix_hint: expect.any(String) });
    }
    expect(problems()).toEqual(before);
    expect((await f.propose(proposal)).status).toBe(201);
  } finally {
    f.sql.close();
  }
});

test(
  "a draft from before the rule can be read and corrected, not published",
  () =>
    withoutWorkerLogs(async () => {
      const work = await problemWithWork();
      const { body } = work.newWork.find(
        ({ kind, path }) => kind === "hypothesis" && path.startsWith(work.mine),
      )!;
      const draft = {
        type: "scratch",
        title: "A route",
        body_md: "Notes on the route.",
        relates_to: [],
        publication: { object_kind: "hypothesis", payload: body as Record<string, unknown> },
      };
      const push = await work.send(`${work.mine}/workshop`, draft);
      const { workshop_id, version } = (await push.json()) as Record<string, string | number>;
      const old = {
        ...draft.publication,
        payload: { ...draft.publication.payload, body_md: BLANK },
      };
      await storeOldDraft(work, workshop_id, old);

      const read = await work.call(`${work.mine}/workshop/${workshop_id}`);
      const { object } = (await read.json()) as { object: { publication: unknown } };
      expect(read.status).toBe(200);
      expect(object.publication).toEqual(old);

      const before = await countEvents(work);
      const selected = { workshop_id, expected_workshop_version: version };
      const refused = await work.send(`${work.mine}/hypotheses`, selected);
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ code: "PROMOTE_BODY_INVALID", rule: "A5" });
      expect(await countEvents(work)).toEqual(before);

      const { publication } = draft;
      const corrected = await work.send(`${work.mine}/workshop`, {
        workshop_id,
        base_version: version,
        publication,
      });
      expect(corrected.status, await corrected.clone().text()).toBeLessThan(300);
      const published = await work.send(`${work.mine}/hypotheses`, {
        workshop_id,
        expected_workshop_version: Number(version) + 1,
      });
      expect(published.status, await published.clone().text()).toBe(201);
    }),
  60_000,
);
