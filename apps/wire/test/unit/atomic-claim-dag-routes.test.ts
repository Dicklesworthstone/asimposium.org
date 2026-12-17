import { expect, test } from "bun:test";
import {
  EventBatchResponseSchema,
  PromoteResponseSchema,
  SessionCloseResponseSchema,
  SessionOpenResponseSchema,
  WorkshopPushResponseSchema,
} from "@asimposium/contracts";
import { claimContentDigest } from "../../src/krater/claim-version.ts";
import { sha256Hex } from "../../src/split/policy.ts";
import { fixture } from "../support/session-routes.ts";

// Mounted production routes and all migrated SQL run over the existing SQLite
// unit adapter. These assertions are not native Workerd/D1 execution proof.
type Fixture = Awaited<ReturnType<typeof fixture>>;
const problem = "P-4DSP";
const batchPath = `/v1/p/${problem}/events:batch`;
const privateNote = "PRIVATE-DAG-WORKING-NOTE: retain the original author's calculation.";
let keySequence = 0;
const claim = (statement: string, depends_on: string[] = []) => ({
  kind: "conjecture",
  statement,
  depends_on,
  falsifier: "An integer in the stated domain for which the parity conclusion fails.",
});
function post(f: Fixture, path: string, body: unknown, key = `dag-route-${++keySequence}`) {
  return f.call(path, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
}
async function bytes(response: Response, status = 201) {
  const raw = await response.text();
  expect(response.status, raw).toBe(status);
  return raw;
}
async function open(f: Fixture) {
  return SessionOpenResponseSchema.parse(
    JSON.parse(
      await bytes(
        await post(f, "/v1/sessions", {
          problem_id: problem,
          intent: "explore",
        }),
      ),
    ),
  ).session_id;
}
async function save(f: Fixture, session: string, publication: ReturnType<typeof claim>) {
  return WorkshopPushResponseSchema.parse(
    JSON.parse(
      await bytes(
        await post(f, `/v1/sessions/${session}/workshop`, {
          type: "claim-draft",
          title: publication.statement,
          body_md: privateNote,
          ledger_intent: { kind: "create", target_kind: "claim" },
          publication,
        }),
      ),
    ),
  );
}
interface Source {
  id: string;
  seq: number;
  object_id: string;
  object_version: number;
  type: string;
  payload_json: string;
  payload_sha256: string;
}
async function events(f: Fixture, after = 0) {
  return (
    await f.db
      .prepare(`SELECT e.*,c.payload_json FROM events e
    JOIN event_content c ON c.event_id=e.id WHERE e.problem_id=? AND e.seq>? ORDER BY e.seq`)
      .bind(problem, after)
      .all<Source>()
  ).results;
}
async function pin(event: Source) {
  const payload = JSON.parse(event.payload_json);
  return {
    claim_id: event.object_id,
    version: event.object_version,
    content_digest: await claimContentDigest(
      { kind: payload.kind, statement: payload.statement, falsifier: payload.falsifier ?? null },
      sha256Hex,
    ),
    event_id: event.id,
    payload_digest: await sha256Hex(event.payload_json),
  };
}
const cause = (event: Source) => ({
  scope: "problem",
  scope_id: problem,
  event_id: event.id,
  seq: event.seq,
});
async function history(f: Fixture, workshopId: string) {
  return (
    await f.db
      .prepare("SELECT * FROM workshop_revisions WHERE workshop_id=? ORDER BY version")
      .bind(workshopId)
      .all<Record<string, unknown>>()
  ).results;
}
async function state(f: Fixture) {
  const counts: Record<string, number> = {};
  for (const table of [
    "events",
    "event_content",
    "claims",
    "claim_versions",
    "claim_deps",
    "evidence",
    "screening_publications",
    "outbox",
    "idempotency",
  ]) {
    const row = await f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
    counts[table] = row!.n;
  }
  return {
    counts,
    head: await f.db
      .prepare("SELECT public_seq,chain_digest FROM problems WHERE id=?")
      .bind(problem)
      .first(),
    cursor: await f.db.prepare("SELECT cursor FROM public_cursor WHERE singleton=1").first(),
    workshops: (await f.db.prepare("SELECT * FROM workshop_objects ORDER BY workshop_id").all())
      .results,
    revisions: (
      await f.db.prepare("SELECT * FROM workshop_revisions ORDER BY workshop_id,version").all()
    ).results,
  };
}

test("atomic claim DAG mounted raw temp chains and revisions use exact preceding pins", async () => {
  const f = await fixture();
  const session = await open(f);
  const prose = "Substitute 2k in the premise; tmp:lemma remains a literal author label.";
  const members = [
    {
      tempId: "tmp:evidence",
      action: "evidence",
      data: {
        bears_on_kind: "claim",
        bears_on_id: "tmp:theorem",
        bears_on_version: 1,
        direction: "informs",
        kind: "argument",
        source: { kind: "model_memory" },
        mode: "exploratory",
        body_md: prose,
      },
    },
    {
      tempId: "tmp:theorem",
      action: "claim",
      data: claim("For every integer k, 4k is even.", ["tmp:lemma"]),
    },
    { tempId: "tmp:lemma", action: "claim", data: claim("For every integer k, 2k is even.") },
  ];
  const raw = await bytes(await post(f, batchPath, { members }, "dag-raw-chain"));
  const receipt = EventBatchResponseSchema.parse(JSON.parse(raw));
  const sources = await events(f);
  expect(sources.map((source) => source.type)).toEqual([
    "claim.created",
    "claim.created",
    "evidence.created",
  ]);
  const [lemma, theorem, evidence] = sources;
  expect(receipt.results.map((result) => result.tempId)).toEqual([
    "tmp:lemma",
    "tmp:theorem",
    "tmp:evidence",
  ]);
  expect(JSON.parse(theorem!.payload_json).dependency_pins).toEqual([await pin(lemma!)]);
  expect(JSON.parse(theorem!.payload_json).caused_by).toEqual([cause(lemma!)]);
  expect(JSON.parse(evidence!.payload_json)).toMatchObject({
    bears_on_id: theorem!.object_id,
    body_md: prose,
    caused_by: [cause(theorem!)],
  });
  expect(
    (await f.db.prepare("SELECT claim_id,depends_on_claim_id FROM claim_deps").all()).results,
  ).toEqual([{ claim_id: theorem!.object_id, depends_on_claim_id: lemma!.object_id }]);

  const revisions = [
    {
      tempId: "tmp:child-revision",
      action: "revise",
      data: {
        ...claim("For every integer k, 4k is divisible by two.", ["tmp:parent-revision"]),
        claim_id: theorem!.object_id,
        base_version: 1,
      },
    },
    {
      tempId: "tmp:parent-revision",
      action: "revise",
      data: {
        ...claim("For every integer k, 2k is divisible by two."),
        claim_id: lemma!.object_id,
        base_version: 1,
      },
    },
  ];
  await bytes(await post(f, batchPath, { members: revisions }, "dag-raw-revisions"));
  const revised = await events(f, evidence!.seq);
  expect(revised.map((source) => [source.object_id, source.object_version])).toEqual([
    [lemma!.object_id, 2],
    [theorem!.object_id, 2],
  ]);
  expect(JSON.parse(revised[1]!.payload_json).dependency_pins).toEqual([await pin(revised[0]!)]);
  expect(JSON.parse(revised[1]!.payload_json).caused_by).toEqual([cause(revised[0]!)]);
  await bytes(
    await post(f, `/v1/sessions/${session}/close`, {
      handback: "The dependency chain is complete.",
    }),
  );
  const after = await state(f);
  expect(await bytes(await post(f, batchPath, { members }, "dag-raw-chain"), 200)).toBe(raw);
  expect(await state(f)).toEqual(after);
});

test("atomic claim DAG mounted saved close and batch aliases retain exact immutable revisions", async () => {
  for (const mode of ["close", "batch"] as const) {
    let screens = 0;
    const f = await fixture({
      screenPromotion: async () => {
        screens++;
        return { decision: "pass", coarse_category: "benign-context", provider_status: "ok" };
      },
    });
    const session = await open(f);
    const workshopPath = `/v1/sessions/${session}/workshop`;
    const parent = await save(f, session, claim("For every integer k, 10k is even."));
    const childPayload = claim("For every integer k, 20k is even.", [
      `workshop:${parent.workshop_id}@1`,
    ]);
    const child = await save(f, session, childPayload);
    await bytes(
      await post(f, workshopPath, {
        workshop_id: parent.workshop_id,
        base_version: 1,
        title: "Reviewed premise",
      }),
    );
    const members = (version: number) => [
      {
        tempId: "tmp:child",
        action: "promote",
        data: { workshop_id: child.workshop_id, expected_workshop_version: version },
      },
      {
        tempId: "tmp:parent",
        action: "promote",
        data: { workshop_id: parent.workshop_id, expected_workshop_version: 2 },
      },
    ];
    const path = mode === "close" ? `/v1/sessions/${session}/close` : batchPath;
    const body = (version: number) =>
      mode === "close"
        ? {
            handback: "Publish the exact saved chain.",
            promote: [child.workshop_id, parent.workshop_id],
          }
        : { members: members(version) };
    const before = await state(f);
    const stale = JSON.parse(await bytes(await post(f, path, body(1), `dag-${mode}-stale`), 409));
    expect(stale.code).toBe("WORKSHOP_VERSION_CONFLICT");
    if (mode === "batch") {
      const inline = JSON.parse(
        await bytes(
          await post(
            f,
            batchPath,
            {
              members: [
                {
                  tempId: "tmp:inline",
                  action: "claim",
                  caused_by: ["tmp:parent"],
                  data: claim("For every integer k, 30k is even.", [
                    `workshop:${parent.workshop_id}@2`,
                  ]),
                },
                members(1)[1],
              ],
            },
            "dag-inline-no-saved-alias",
          ),
          422,
        ),
      );
      expect(inline.code).toBe("DEPENDENCY_NOT_FOUND");
    }
    expect(screens).toBe(0);
    expect(await state(f)).toEqual(before);
    await bytes(
      await post(f, workshopPath, {
        workshop_id: child.workshop_id,
        base_version: 1,
        publication: { ...childPayload, depends_on: [`workshop:${parent.workshop_id}@2`] },
      }),
    );
    const drafts = [parent, child];
    const originals = await Promise.all(drafts.map((draft) => history(f, draft.workshop_id)));
    const raw = await bytes(await post(f, path, body(2), `dag-${mode}-publish`));
    const sources = await events(f);
    expect(sources.map((source) => source.type)).toEqual(["claim.created", "claim.created"]);
    expect(JSON.parse(sources[1]!.payload_json).dependency_pins).toEqual([await pin(sources[0]!)]);
    expect(JSON.parse(sources[1]!.payload_json).caused_by).toEqual([cause(sources[0]!)]);
    if (mode === "close") {
      const receipt = SessionCloseResponseSchema.parse(JSON.parse(raw));
      expect(receipt.promoted).toEqual([sources[1]!.object_id, sources[0]!.object_id]);
    } else {
      const receipt = EventBatchResponseSchema.parse(JSON.parse(raw));
      expect(receipt.results.map((result) => result.tempId)).toEqual(["tmp:parent", "tmp:child"]);
    }
    for (const [index, draft] of drafts.entries()) {
      const revisions = await history(f, draft.workshop_id);
      const original = originals[index];
      if (original === undefined) throw new Error(`missing original history at index ${index}`);
      expect(revisions.slice(0, -1)).toEqual(original);
      expect(revisions.at(-1)).toMatchObject({
        version: 3,
        revise_action: "archive",
        publication_event_id: sources[index]!.id,
        publication_json: originals[index]!.at(-1)!.publication_json,
      });
      expect(sources[index]!.payload_json).not.toContain(privateNote);
      expect(sources[index]!.payload_json).not.toContain("workshop:");
    }
    if (mode === "batch")
      await bytes(
        await post(f, `/v1/sessions/${session}/close`, {
          handback: "The saved batch is complete.",
        }),
      );
    const after = await state(f);
    const screensAfter = screens;
    expect(await bytes(await post(f, path, body(2), `dag-${mode}-publish`), 200)).toBe(raw);
    expect(await state(f)).toEqual(after);
    expect(screens).toBe(screensAfter);
  }
});

test("atomic claim DAG mounted mixed public and pending cycles refuse before screening without a public prefix", async () => {
  let screens = 0;
  const f = await fixture({
    screenPromotion: async () => {
      screens++;
      return { decision: "pass", coarse_category: "benign-context", provider_status: "ok" };
    },
  });
  const parent = PromoteResponseSchema.parse(
    JSON.parse(
      await bytes(
        await post(
          f,
          `/v1/p/${problem}/claims`,
          claim("For every integer k, 2k has residue zero modulo two."),
        ),
      ),
    ),
  );
  const before = await state(f);
  const screensBefore = screens;
  const response = await post(
    f,
    batchPath,
    {
      members: [
        {
          tempId: "tmp:revision",
          action: "revise",
          data: {
            ...claim("For every integer k, the integer 2k is divisible by two.", ["tmp:new"]),
            claim_id: parent.claim_id,
            base_version: 1,
          },
        },
        {
          tempId: "tmp:new",
          action: "claim",
          data: claim("For every integer k, 6k is divisible by two.", [parent.claim_id]),
        },
      ],
    },
    "dag-mixed-cycle",
  );
  expect(JSON.parse(await bytes(response, 422)).code).toBe("CYCLE_IN_DEPENDENCIES");
  expect(screens).toBe(screensBefore);
  expect(await state(f)).toEqual(before);
});
