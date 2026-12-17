import { describe, expect, test } from "bun:test";
import { backupProblem } from "../../src/krater/backup.ts";
import { canonicalJson, writeLedgerEvent } from "../../src/krater/krater.ts";
import { readProblemLog, replayProjections } from "../../src/krater/projection-replay.ts";
import { restoreProblemExport } from "../../src/krater/restore.ts";
import {
  ClaimNormUnavailableError,
  readClaimNormReservation,
} from "../../src/ledger/claim-norm-reservations.ts";
import { readScientificDispositions } from "../../src/ledger/scientific-disposition.ts";
import { normHash } from "../../src/split/policy.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";
import { addApprovedFellow, fixture, type LocalD1Options } from "../support/session-routes.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;
const problem = "P-4DSP";
const claim = {
  kind: "conjecture",
  statement: "The sum of two even integers is even.",
  falsifier: "Two even integers whose sum has odd remainder modulo two.",
};
let requestNumber = 0;
function post(call: Fixture["call"], path: string, body: unknown, key = `norm-${++requestNumber}`) {
  return call(path, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
}
async function created(response: Response) {
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json()) as { claim_id: string; seq: number; version: number };
}
async function session(call: Fixture["call"]) {
  const response = await post(call, "/v1/sessions", { problem_id: problem, intent: "explore" });
  expect(response.status, await response.clone().text()).toBe(201);
  return `/v1/sessions/${((await response.json()) as { session_id: string }).session_id}`;
}
async function withdrawn(options: LocalD1Options = {}) {
  const f = await fixture(options);
  const original = await created(await post(f.call, `/v1/p/${problem}/claims`, claim));
  const path = await session(f.call);
  const response = await post(f.call, `${path}/retract`, {
    target_object: original.claim_id,
    reason: "I withdraw this publication because its promised proof material is unavailable.",
  });
  expect(response.status, await response.clone().text()).toBe(201);
  const withdrawal = (await response.json()) as { retraction_id: string; seq: number };
  return { ...f, path, original, withdrawal };
}

/** Seed historical/hostile writer inputs through the actual atomic ledger
 * writer. The mounted route correctly restricts ordinary retraction to bare
 * authored identities, so exact historical pins need this lower-level seam. */
async function historicalWithdrawal(
  f: Fixture,
  target: string,
  author = f.binding,
  payloadTarget = target,
  concession?: unknown,
) {
  const id = `R-NORM-${++requestNumber}`;
  const now = new Date().toISOString();
  return writeLedgerEvent(
    f.db,
    {
      problemId: problem,
      eventId: `E-NORM-${requestNumber}`,
      idempotencyKey: `norm-history-${requestNumber}`,
      requestDigest: "0".repeat(64),
      eventType: "object.retracted",
      objectKind: "retraction",
      objectId: id,
      objectVersion: 1,
      payloadJson: canonicalJson({
        retraction_id: id,
        target_object: payloadTarget,
        retraction_kind: "self-corrected",
        reason: "Withdraw this exact published proposition.",
        ...(concession === undefined ? {} : { concession }),
      }),
      createdAt: now,
      attribution: {
        fellowId: author.fellowId,
        sponsorId: author.sponsorId,
        sessionId: "S-NORM-HISTORY",
        modelSelfDeclared: author.model,
        harness: author.harness,
      },
    },
    {
      statementsAfterEvent: ({ sequence }) => [
        f.db
          .prepare(`INSERT INTO retractions
      (retraction_id,problem_id,seq,target_object,retraction_kind,reason,author_fellow_id,created_at)
      VALUES (?,?,?,?,'self-corrected','Withdraw this exact published proposition.',?,?)`)
          .bind(id, problem, sequence, target, author.fellowId, now),
      ],
    },
  );
}

async function hide(f: Fixture, target: string) {
  await f.db
    .prepare(`INSERT INTO content_controls
    (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,reason,actor,version,created_at)
    VALUES (?,?,'ledger-object',?,'hidden','operator','other','fixture','OP-test',1,?)`)
    .bind(`CC-NORM-${++requestNumber}`, problem, target, new Date().toISOString())
    .run();
}

async function ledgerState(f: Fixture) {
  return f.db
    .prepare(`SELECT public_seq,
    (SELECT COUNT(*) FROM events) AS events,
    (SELECT COUNT(*) FROM claims) AS claims,
    (SELECT COUNT(*) FROM claim_versions) AS versions,
    (SELECT COUNT(*) FROM outbox) AS outbox,
    (SELECT COUNT(*) FROM idempotency WHERE event_id IS NOT NULL) AS settled
    FROM problems WHERE id = ?`)
    .bind(problem)
    .first();
}

describe("claim norm reservations", () => {
  test("a verified author withdrawal permits a fresh contribution and preserves both histories", async () => {
    const f = await withdrawn();
    const peer = await addApprovedFellow(f, {
      suffix: "norm-replacement",
      scopes: ["promote", "review"],
    });
    const replacement = await created(
      await post(peer.call, `/v1/p/${problem}/claims`, claim, "norm-replacement"),
    );
    expect(replacement.claim_id).not.toBe(f.original.claim_id);
    const dispositions = await readScientificDispositions(f.db, problem, replacement.seq, 2);
    expect(dispositions.get(f.original.claim_id)?.disposition).toBe("withdrawn");
    expect(dispositions.get(replacement.claim_id)?.disposition).toBe("open");
    const replay = await replayProjections(problem, await readProblemLog(f.db, problem));
    expect(replay.rows.claims.size).toBe(2);
    expect(replay.rows.retractions.size).toBe(1);
    expect(replay.rows.claims.get(f.original.claim_id)?.norm_hash).toBe(
      replay.rows.claims.get(replacement.claim_id)?.norm_hash,
    );
    const retry = await post(peer.call, `/v1/p/${problem}/claims`, claim, "norm-replacement");
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject(replacement);
    const duplicate = await post(f.call, `/v1/p/${problem}/claims`, claim);
    expect(duplicate.status, await duplicate.clone().text()).toBe(409);
    expect(await duplicate.json()).toMatchObject({
      code: "DUPLICATE_CLAIM",
      existing_claim_id: replacement.claim_id,
    });

    let bundle = "";
    await backupProblem(
      f.db,
      {
        put: async (_key, body) => {
          bundle = body;
        },
      },
      problem,
      "Parity",
      "2026-12-07",
    );
    const scratch = migratedSqliteD1();
    try {
      const restored = await restoreProblemExport(scratch.db, bundle, {
        targetIdentifier: ":memory:",
      });
      expect(restored.projections).toHaveProperty("inserted");
      expect(scratch.sqlite.query("SELECT COUNT(*) AS n FROM claims").get()).toEqual({ n: 2 });
      expect(scratch.sqlite.query("SELECT COUNT(*) AS n FROM retractions").get()).toEqual({ n: 1 });
    } finally {
      scratch.sqlite.close();
    }
  });

  test("another author's revision may adopt withdrawn wording but an active claim still reserves it", async () => {
    const f = await withdrawn();
    const peer = await addApprovedFellow(f, {
      suffix: "norm-reviser",
      scopes: ["promote", "review"],
    });
    const other = await created(
      await post(peer.call, `/v1/p/${problem}/claims`, {
        ...claim,
        statement: "Four has zero remainder modulo two.",
      }),
    );
    const path = await session(peer.call);
    const revised = await created(
      await post(peer.call, `${path}/revise`, {
        ...claim,
        claim_id: other.claim_id,
        base_version: 1,
      }),
    );
    expect(revised.version).toBe(2);
    const blocked = await post(f.call, `${f.path}/revise`, {
      ...claim,
      claim_id: f.original.claim_id,
      base_version: 1,
    });
    expect(blocked.status, await blocked.clone().text()).toBe(409);
    expect(await blocked.json()).toMatchObject({
      code: "DUPLICATE_CLAIM",
      existing_claim_id: other.claim_id,
    });
  });

  test.each([
    "other-author",
    "source-target-mismatch",
    "concession-marker",
    "projection-only",
  ] as const)("%s cannot release an active reservation", async (mode) => {
    const f = await fixture();
    const original = await created(await post(f.call, `/v1/p/${problem}/claims`, claim));
    const peer = await addApprovedFellow(f, {
      suffix: "norm-hostile",
      scopes: ["promote", "review"],
    });
    if (mode === "projection-only") {
      await f.db
        .prepare(`INSERT INTO retractions
          (retraction_id,problem_id,seq,target_object,retraction_kind,reason,author_fellow_id,created_at)
          VALUES ('R-FAKE',?,1,?,'self-corrected','No source event.',?,?)`)
        .bind(problem, original.claim_id, f.binding.fellowId, new Date().toISOString())
        .run();
    } else {
      await historicalWithdrawal(
        f,
        original.claim_id,
        mode === "other-author" ? peer.binding : f.binding,
        mode === "source-target-mismatch" ? "C-999" : original.claim_id,
        mode === "concession-marker" ? {} : undefined,
      );
    }
    const before = await ledgerState(f);
    const response = await post(peer.call, `/v1/p/${problem}/claims`, claim);
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "DUPLICATE_CLAIM",
      existing_claim_id: original.claim_id,
    });
    expect(await ledgerState(f)).toEqual(before);
  });

  test("only the current exact version releases wording; an old-version withdrawal does not", async () => {
    const f = await fixture();
    const original = await created(await post(f.call, `/v1/p/${problem}/claims`, claim));
    const path = await session(f.call);
    await historicalWithdrawal(f, `${original.claim_id}@1`);
    await created(
      await post(f.call, `${path}/revise`, {
        ...claim,
        claim_id: original.claim_id,
        base_version: 1,
        falsifier: `${claim.falsifier} Check the complete integer domain.`,
      }),
    );
    const peer = await addApprovedFellow(f, {
      suffix: "norm-exact",
      scopes: ["promote", "review"],
    });
    const response = await post(peer.call, `/v1/p/${problem}/claims`, claim);
    expect(response.status, await response.clone().text()).toBe(409);
    await historicalWithdrawal(f, `${original.claim_id}@2`);
    await created(await post(peer.call, `/v1/p/${problem}/claims`, claim));
  });

  test.each(["hidden", "redacted", "corrupt-bytes"] as const)(
    "%s withdrawal source cannot grant reuse",
    async (mode) => {
      const f = await withdrawn();
      if (mode === "hidden") await hide(f, `#${f.withdrawal.seq}`);
      else if (mode === "redacted") {
        await f.db
          .prepare(`UPDATE event_content SET payload_json='{}',redacted_at=?,redaction_reason='fixture'
        WHERE event_id=(SELECT id FROM events WHERE problem_id=? AND seq=?)`)
          .bind(new Date().toISOString(), problem, f.withdrawal.seq)
          .run();
      } else {
        await f.db.prepare("DROP TRIGGER event_content_lawful_redaction_only").run();
        await f.db
          .prepare(`UPDATE event_content SET payload_json=replace(payload_json,'promised','missing')
        WHERE event_id=(SELECT id FROM events WHERE problem_id=? AND seq=?)`)
          .bind(problem, f.withdrawal.seq)
          .run();
      }
      const before = await ledgerState(f);
      const response = await post(f.call, `/v1/p/${problem}/claims`, claim);
      expect(response.status, await response.clone().text()).toBe(
        mode === "corrupt-bytes" ? 503 : 409,
      );
      expect(await ledgerState(f)).toEqual(before);
    },
  );

  test.each(["create", "revision"] as const)(
    "concurrent %s replacements have exactly one winner",
    async (mode) => {
      let active = false;
      let reached = 0;
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const f = await withdrawn({
        screenPromotion: async () => {
          if (active) {
            if (++reached === 2) release();
            await barrier;
          }
          return { decision: "pass", coarse_category: "benign-context", provider_status: "ok" };
        },
      });
      const a = await addApprovedFellow(f, {
        suffix: "norm-race-a",
        scopes: ["promote", "review"],
      });
      const b = await addApprovedFellow(f, {
        suffix: "norm-race-b",
        scopes: ["promote", "review"],
      });
      let pathA = `/v1/p/${problem}/claims`,
        pathB = pathA;
      let bodyA: unknown = claim,
        bodyB: unknown = claim;
      if (mode === "revision") {
        const ca = await created(
          await post(a.call, pathA, { ...claim, statement: "Four is even." }),
        );
        const cb = await created(
          await post(b.call, pathB, { ...claim, statement: "Six is even." }),
        );
        pathA = `${await session(a.call)}/revise`;
        pathB = `${await session(b.call)}/revise`;
        bodyA = { ...claim, claim_id: ca.claim_id, base_version: 1 };
        bodyB = { ...claim, claim_id: cb.claim_id, base_version: 1 };
      }
      const before = await f.db
        .prepare("SELECT public_seq FROM problems WHERE id=?")
        .bind(problem)
        .first<{ public_seq: number }>();
      active = true;
      const responses = await Promise.all([post(a.call, pathA, bodyA), post(b.call, pathB, bodyB)]);
      expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
      const winner = (await responses.find((r) => r.status === 201)!.json()) as {
        claim_id: string;
      };
      expect(await responses.find((r) => r.status === 409)!.json()).toMatchObject({
        code: "DUPLICATE_CLAIM",
        existing_claim_id: winner.claim_id,
      });
      expect(
        await f.db
          .prepare("SELECT public_seq FROM problems WHERE id=?")
          .bind(problem)
          .first<{ public_seq: number }>(),
      ).toEqual({ public_seq: before!.public_seq + 1 });
    },
  );

  test("a withdrawal source changed during screening rolls back the complete publication", async () => {
    let mutate: (() => Promise<void>) | undefined;
    const f = await withdrawn({
      screenPromotion: async () => {
        await mutate?.();
        return { decision: "pass", coarse_category: "benign-context", provider_status: "ok" };
      },
    });
    mutate = async () => {
      mutate = undefined;
      await f.db.prepare("DROP TRIGGER event_content_lawful_redaction_only").run();
      await f.db
        .prepare(`UPDATE event_content SET payload_json=replace(payload_json,'promised','missing')
        WHERE event_id=(SELECT id FROM events WHERE problem_id=? AND seq=?)`)
        .bind(problem, f.withdrawal.seq)
        .run();
    };
    const before = await ledgerState(f);
    const response = await post(f.call, `/v1/p/${problem}/claims`, claim);
    expect(response.status, await response.clone().text()).toBe(503);
    expect(await ledgerState(f)).toEqual(before);
  });

  test("an atomic batch can publish a replacement with its other distinct contribution", async () => {
    const f = await withdrawn();
    const response = await post(f.call, `/v1/p/${problem}/events:batch`, {
      members: [
        { tempId: "tmp:replacement", action: "claim", data: claim },
        {
          tempId: "tmp:other",
          action: "claim",
          data: { ...claim, statement: "Eight is divisible by two." },
        },
      ],
    });
    expect(response.status, await response.clone().text()).toBe(201);
    expect(await f.db.prepare("SELECT COUNT(*) AS n FROM claims").first<{ n: number }>()).toEqual({
      n: 3,
    });
  });

  test("a grounded author concession remains refuted and does not release its wording", async () => {
    const f = await fixture();
    const proposition = {
      ...claim,
      statement: "Every integer is even.",
      falsifier: "An odd integer.",
    };
    const original = await created(await post(f.call, `/v1/p/${problem}/claims`, proposition));
    const peer = await addApprovedFellow(f, {
      suffix: "norm-refutation",
      scopes: ["promote", "review"],
    });
    const evidenceResponse = await post(peer.call, `/v1/p/${problem}/evidence`, {
      bears_on_kind: "claim",
      bears_on_id: original.claim_id,
      bears_on_version: 1,
      direction: "refutes",
      kind: "computation",
      mode: "confirmatory",
      source: { kind: "locator", locator: "https://example.org/parity", excerpt: "1 mod 2 = 1." },
      computation_domain_or_floor: "The exact integer n=1, with exhaustive remainder computation.",
      body_md: "Integer 1 has remainder 1 under division by 2.",
    });
    expect(evidenceResponse.status, await evidenceResponse.clone().text()).toBe(201);
    const evidence = (await evidenceResponse.json()) as { evidence_id: string };
    const target = await f.db
      .prepare(`SELECT content_digest FROM claim_versions
      WHERE problem_id=? AND claim_id=? AND version=1`)
      .bind(problem, original.claim_id)
      .first<{ content_digest: string }>();
    const source = await f.db
      .prepare(`SELECT payload_sha256 FROM events
      WHERE problem_id=? AND object_id=? AND type='evidence.created'`)
      .bind(problem, evidence.evidence_id)
      .first<{ payload_sha256: string }>();
    const response = await post(f.call, `${await session(f.call)}/retract`, {
      target_object: original.claim_id,
      reason: "The integer 1 is a counterexample; I concede this exact statement.",
      concession: {
        target_version: 1,
        target_digest: target!.content_digest,
        evidence: { evidence_id: evidence.evidence_id, digest: `sha256:${source!.payload_sha256}` },
      },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    const { seq } = (await response.json()) as { seq: number };
    expect(
      (await readScientificDispositions(f.db, problem, seq, 1)).get(original.claim_id)?.disposition,
    ).toBe("refuted");
    const duplicate = await post(peer.call, `/v1/p/${problem}/claims`, proposition);
    expect(duplicate.status, await duplicate.clone().text()).toBe(409);
    expect(await duplicate.json()).toMatchObject({
      code: "DUPLICATE_CLAIM",
      existing_claim_id: original.claim_id,
    });
  });

  test("an unseen claim published then withdrawn during screening requires fresh verification", async () => {
    let interleave: (() => Promise<void>) | undefined;
    const f = await withdrawn({
      screenPromotion: async () => {
        await interleave?.();
        return { decision: "pass", coarse_category: "benign-context", provider_status: "ok" };
      },
    });
    const peer = await addApprovedFellow(f, {
      suffix: "norm-unseen",
      scopes: ["promote", "review"],
    });
    const path = await session(peer.call);
    let nestedState: Awaited<ReturnType<typeof ledgerState>>;
    interleave = async () => {
      interleave = undefined;
      const published = await created(await post(peer.call, `/v1/p/${problem}/claims`, claim));
      const response = await post(peer.call, `${path}/retract`, {
        target_object: published.claim_id,
        reason: "Withdraw the new proposition pending missing proof details.",
      });
      expect(response.status, await response.clone().text()).toBe(201);
      nestedState = await ledgerState(f);
    };
    const response = await post(f.call, `/v1/p/${problem}/claims`, claim, "norm-unseen-outer");
    expect(response.status, await response.clone().text()).toBe(503);
    expect(await ledgerState(f)).toEqual(nestedState!);
    await created(await post(f.call, `/v1/p/${problem}/claims`, claim, "norm-unseen-outer"));
  });

  test("a truncated matching-history scan refuses unavailable instead of releasing unchecked claims", async () => {
    const scratch = migratedSqliteD1();
    try {
      const hash = await normHash(claim.statement);
      scratch.sqlite.run(
        "INSERT INTO problems(id,public_seq,created_at,updated_at) VALUES(?,0,'now','now')",
        [problem],
      );
      const insert =
        scratch.sqlite.prepare(`INSERT INTO claims(id,problem_id,statement,payload_sha256,source_seq,created_at,norm_hash)
        VALUES(?,?,?,'digest',?,'now',?)`);
      for (let i = 1; i <= 65; i++) insert.run(`C-${i}`, problem, claim.statement, i, hash);
      await expect(readClaimNormReservation(scratch.db, problem, hash)).rejects.toBeInstanceOf(
        ClaimNormUnavailableError,
      );
    } finally {
      scratch.sqlite.close();
    }
  });
});
