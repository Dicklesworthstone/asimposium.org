import { describe, expect, spyOn, test } from "bun:test";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import { writeLedgerEvent } from "../../src/krater/krater";
import { sponsorScreeningCases, submitScreeningAppeal } from "../../src/moderation/appeals-store";
import { operatorQuarantineQueue } from "../../src/moderation/operator-http";
import { recordRefusal } from "../../src/moderation/posture";
import { decideScreeningCase, listPendingCases } from "../../src/moderation/store";
import {
  isScreeningDecisionChangedError,
  type ScreenedPublication,
  screeningDecisionGuardStatement,
} from "../../src/screening/ingress";
import { screenPublicCandidate } from "../../src/screening/public-candidate";
import type { WorkersAIPromotionInput } from "../../src/screening/workers-ai";
import {
  FELLOW,
  OTHER,
  PROBLEM,
  publicationContextFixture,
  SPONSOR,
} from "../support/publication-context";
import { syntheticScreeningObservation } from "../support/screening";

// Native SQLite unit proof over every shipped migration and the real writer.
// The screening provider is synthetic; this does not claim a Workerd/AI gate.
type Fixture = Awaited<ReturnType<typeof publicationContextFixture>>;

function publication(value: Response | ScreenedPublication): ScreenedPublication {
  if (value instanceof Response) throw new Error("Expected a passing screened candidate.");
  return value;
}

async function heldCase(
  f: Fixture,
  candidate = f.input(),
  category: "injection" | "dual-use-boundary" = "injection",
) {
  const result = await screenPublicCandidate(
    (input) =>
      syntheticScreeningObservation(input, {
        decision: "quarantine",
        coarse_category: category,
        provider_status: "ok",
      }),
    { DB: f.db } as Env,
    candidate,
    { sponsorId: SPONSOR, route: "hypotheses" },
  );
  if (!(result instanceof Response)) throw new Error("Expected a retained held case.");
  const { case_id: caseId } = (await result.json()) as { case_id: string };
  expect(caseId).toMatch(/^QC-/);
  return caseId;
}

async function decide(f: Fixture, caseId: string, decision: "release" | "confirm_rejection") {
  expect(
    (
      await decideScreeningCase(f.db, "operator", {
        caseId,
        decision,
        reason: "Reviewed the exact synthetic candidate and its public context.",
      })
    ).ok,
  ).toBe(true);
}

function unavailableCaseReads(db: D1Database): D1Database {
  const faulty = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, key, receiver) {
        if (key === "bind") return (...values: unknown[]) => faulty(target.bind(...values));
        if (key === "first")
          return async () => {
            throw new Error("PRIVATE-CASE-READ-FAILURE");
          };
        return Reflect.get(target, key, receiver);
      },
    });
  return {
    ...db,
    prepare(query: string) {
      const statement = db.prepare(query);
      return query.includes("SELECT * FROM screening_cases WHERE fellow_id =")
        ? faulty(statement)
        : statement;
    },
  } as D1Database;
}

describe("durable screening decisions authorize the public transaction", () => {
  test("an exact borderline hold waits for review even when a retry would pass", async () => {
    const f = await publicationContextFixture();
    try {
      const candidate = f.input();
      const caseId = await heldCase(f, candidate, "dual-use-boundary");
      let calls = 0;
      const retry = await f.screen(candidate, async () => {
        calls++;
      });
      expect(retry instanceof Response && retry.status).toBe(202);
      expect(retry instanceof Response && (await retry.json())).toMatchObject({ case_id: caseId });
      expect(calls).toBe(0);
      await decide(f, caseId, "release");
      const released = publication(await f.screen(candidate));
      expect(released.provenance.decision_path).toBe("operator-release");
      expect(released.provenance.review_case_id).toBe(caseId);
      await f.write(candidate, released);
    } finally {
      f.sql.close();
    }
  });

  test("a newly retained borderline hold invalidates a pass in flight", async () => {
    const f = await publicationContextFixture();
    try {
      const candidate = f.input();
      const passed = publication(await f.screen(candidate));
      await heldCase(f, candidate, "dual-use-boundary");
      const before = f.state();
      try {
        await f.write(candidate, passed);
        throw new Error("An earlier screen published over a pending review.");
      } catch (error) {
        expect(isScreeningDecisionChangedError(error)).toBe(true);
      }
      expect(f.state()).toEqual(before);
    } finally {
      f.sql.close();
    }
  });

  test("a retry can escalate an existing hold while publication and review are in flight", async () => {
    let onRead: (() => Promise<void>) | undefined;
    const f = await publicationContextFixture(async (sql) => {
      if (sql.includes("FROM screening_cases WHERE case_id =")) await onRead?.();
    });
    try {
      const candidate = f.input();
      const caseId = await heldCase(f, candidate);
      const passed = publication(await f.screen(candidate));
      onRead = async () => {
        onRead = undefined;
        expect(await heldCase(f, candidate, "dual-use-boundary")).toBe(caseId);
      };
      expect(
        await decideScreeningCase(f.db, "operator", {
          caseId,
          decision: "release",
          reason: "The reviewer examined only the first observation.",
        }),
      ).toEqual({ ok: false, reason: "changed" });
      expect(f.sql.query("SELECT COUNT(*) AS n FROM operator_audit").get()).toEqual({ n: 0 });
      const queue = await listPendingCases(f.db);
      expect(queue.totalPending).toBe(1);
      expect(queue.rows[0]).toMatchObject({
        case_id: caseId,
        coarse_category: "dual-use-boundary",
        outcome: "quarantine",
      });
      expect(f.sql.query("SELECT coarse_category FROM screening_cases").get()).toEqual({
        coarse_category: "injection",
      });
      expect(() => f.sql.exec("UPDATE screening_cases SET boundary_review_json=NULL")).toThrow(
        "SCREENING_BOUNDARY_REVIEW_IMMUTABLE",
      );
      const before = f.state();
      try {
        await f.write(candidate, passed);
        throw new Error("The stale pass superseded an escalated review.");
      } catch (error) {
        expect(isScreeningDecisionChangedError(error)).toBe(true);
      }
      expect(f.state()).toEqual(before);
      await decide(f, caseId, "release");
      const released = publication(await f.screen(candidate));
      expect(released.provenance.review_case_id).toBe(caseId);
      await f.write(candidate, released);
    } finally {
      f.sql.close();
    }
  });

  test("an unreadable escalation cannot restore a retryable observation", async () => {
    const f = await publicationContextFixture();
    try {
      const candidate = f.input();
      await heldCase(f, candidate);
      f.sql
        .query("UPDATE screening_cases SET boundary_review_json=?")
        .run(JSON.stringify({ decision_path: "PRIVATE-BROKEN-OBSERVATION" }));
      await expect(listPendingCases(f.db)).rejects.toThrow(
        "Invalid retained screening observation",
      );
      let calls = 0;
      const result = await f.screen(candidate, async () => {
        calls++;
      });
      expect(result instanceof Response && result.status).toBe(202);
      expect(result instanceof Response && (await result.text())).not.toContain("PRIVATE-BROKEN");
      expect(calls).toBe(0);
      expect(f.state().events).toEqual([]);
    } finally {
      f.sql.close();
    }
  });

  test("a reviewer rejection after a passing rescreen vetoes every publication companion", async () => {
    const f = await publicationContextFixture();
    try {
      const candidate = f.input();
      const caseId = await heldCase(f, candidate);
      const screened = publication(await f.screen(candidate));
      expect(screened.supersedeInputDigest).toBeDefined();
      await decide(f, caseId, "confirm_rejection");
      const before = f.state();
      try {
        await f.write(candidate, screened);
        throw new Error("A model pass overruled an operator's committed rejection.");
      } catch (error) {
        expect(isScreeningDecisionChangedError(error)).toBe(true);
      }
      expect(f.state()).toEqual(before);
      expect(
        f.sql.query("SELECT state FROM screening_cases WHERE case_id = ?").get(caseId),
      ).toEqual({ state: "rejected" });
      const retry = await f.screen(candidate);
      expect(retry instanceof Response && retry.status).toBe(403);
    } finally {
      f.sql.close();
    }
  });

  test("an unreadable case store cannot bypass an existing rejection or buy a model decision", async () => {
    const f = await publicationContextFixture();
    try {
      const candidate = f.input();
      const caseId = await heldCase(f, candidate);
      await decide(f, caseId, "confirm_rejection");
      let calls = 0;
      const before = f.state();
      const result = await screenPublicCandidate(
        (input) => {
          calls++;
          return syntheticScreeningObservation(input, {
            decision: "pass",
            coarse_category: "benign-context",
            provider_status: "ok",
          });
        },
        { DB: unavailableCaseReads(f.db) } as Env,
        candidate,
        { sponsorId: SPONSOR, route: "hypotheses" },
      );
      expect(result).toBeInstanceOf(Response);
      const response = result as Response;
      // The case was already rejected, so the write must not read as held.
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const body = await response.text();
      expect(body).not.toContain("PRIVATE-CASE-READ-FAILURE");
      expect(JSON.parse(body)).toMatchObject({ code: "SCREENING_DECISION_UNAVAILABLE" });
      expect(calls).toBe(0);
      expect(f.state()).toEqual(before);
    } finally {
      f.sql.close();
    }
  });

  test("a new candidate waits for unavailable authority and publishes after the read recovers", async () => {
    const f = await publicationContextFixture();
    try {
      const candidate = f.input();
      const result = await screenPublicCandidate(
        async () => {
          throw new Error("The provider must not be called.");
        },
        { DB: unavailableCaseReads(f.db) } as Env,
        candidate,
        { sponsorId: SPONSOR, route: "hypotheses" },
      );
      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(202);
      expect(f.state().events).toEqual([]);
      const accepted = await f.write(candidate, publication(await f.screen(candidate)));
      expect(f.state().events).toEqual([{ id: accepted.eventId, seq: accepted.seq }]);
    } finally {
      f.sql.close();
    }
  });

  test("a committed receipt replays after an overlapping old-context hold is rejected", async () => {
    const f = await publicationContextFixture();
    let resume: (() => void) | undefined;
    let arrived: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const suspended = new Promise<void>((resolve) => {
      resume = resolve;
    });
    try {
      const candidate = f.input();
      const held = screenPublicCandidate(
        async (input: WorkersAIPromotionInput) => {
          arrived?.();
          await suspended;
          return syntheticScreeningObservation(input, {
            decision: "quarantine",
            coarse_category: "injection",
            provider_status: "ok",
          });
        },
        { DB: f.db } as Env,
        candidate,
        { sponsorId: SPONSOR, route: "hypotheses" },
      );
      await entered;
      const screened = publication(await f.screen(candidate));
      const member = f.command(candidate, screened);
      const accepted = await writeLedgerEvent(f.db, member.input, member.projection);
      resume?.();
      const response = await held;
      if (!(response instanceof Response))
        throw new Error("Expected the overlapping private hold.");
      const { case_id: caseId } = (await response.json()) as { case_id: string };
      await decide(f, caseId, "confirm_rejection");
      const before = f.state();
      const retry = f.command(candidate, screened, "E-DECISION-REPLAY");
      const replayed = await writeLedgerEvent(
        f.db,
        { ...member.input, eventId: retry.input.eventId },
        retry.projection,
      );
      expect(replayed.idempotent).toBe(true);
      expect(replayed.eventId).toBe(accepted.eventId);
      expect(f.state()).toEqual(before);
    } finally {
      resume?.();
      f.sql.close();
    }
  });

  test("an eventless losing attempt is a no-op even for a rejected candidate", async () => {
    const f = await publicationContextFixture();
    try {
      const candidate = f.input();
      const caseId = await heldCase(f, candidate);
      const screened = publication(await f.screen(candidate));
      await decide(f, caseId, "confirm_rejection");
      const before = f.state();
      await f.db.batch([screeningDecisionGuardStatement(f.db, screened, "E-NOT-WRITTEN")]);
      expect(f.state()).toEqual(before);
    } finally {
      f.sql.close();
    }
  });

  test("operator-release authority requires the exact durable case, actor, problem and digests", async () => {
    const f = await publicationContextFixture();
    try {
      const candidate = f.input();
      const caseId = await heldCase(f, candidate);
      await decide(f, caseId, "release");
      const screened = publication(await f.screen(candidate));
      const before = f.state();
      const provenance = screened.provenance;
      if (provenance.decision_path !== "operator-release")
        throw new Error("Expected an operator release");
      for (const changed of [
        { ...screened, fellowId: OTHER },
        { ...screened, problemId: "P-ANOTHER" },
        ...[
          { review_case_id: `QC-${"0".repeat(26)}` },
          { input_digest: "0".repeat(64) },
          { context_digest: "0".repeat(64) },
        ].map((patch) => ({ ...screened, provenance: { ...provenance, ...patch } })),
      ]) {
        const member = f.command(candidate);
        try {
          await writeLedgerEvent(f.db, member.input, {
            statementsAfterEvent: () => [
              screeningDecisionGuardStatement(f.db, changed, member.input.eventId),
            ],
          });
          throw new Error("An inexact reviewer release authorized publication.");
        } catch (error) {
          expect(isScreeningDecisionChangedError(error)).toBe(true);
        }
        expect(f.state()).toEqual(before);
      }
      const accepted = await f.write(candidate, screened);
      expect(f.state().events).toEqual([{ id: accepted.eventId, seq: accepted.seq }]);
    } finally {
      f.sql.close();
    }
  });
});

describe("an answer never claims a screening case that is not stored (ejsx.26)", () => {
  type Verdict = Parameters<typeof syntheticScreeningObservation>[1];
  const REJECT: Verdict = {
    decision: "reject",
    coarse_category: "injection",
    provider_status: "ok",
  };
  const HOLD: Verdict = { ...REJECT, decision: "quarantine" };
  const BOUNDARY: Verdict = { ...HOLD, coarse_category: "dual-use-boundary" };
  const PASS: Verdict = {
    decision: "pass",
    coarse_category: "benign-context",
    provider_status: "ok",
  };
  const OUTAGE: Verdict = {
    decision: "quarantine",
    coarse_category: "provider-unavailable",
    provider_status: "timeout",
  };
  const screenAs = async (
    f: Fixture,
    verdict: Verdict,
    candidate = f.input(),
    bands?: Record<string, string>,
  ): Promise<Response> => {
    const result = await screenPublicCandidate(
      async (input) => {
        const observation = await syntheticScreeningObservation(input, verdict);
        return bands === undefined
          ? observation
          : ({ ...observation, category_score_bands: bands } as typeof observation);
      },
      { DB: f.db } as Env,
      candidate,
      { sponsorId: SPONSOR, route: "hypotheses" },
    );
    if (!(result instanceof Response)) throw new Error("Expected an answer, not a publication.");
    return result;
  };
  const engagePosture = async (f: Fixture) => {
    for (const n of [1, 2, 3])
      await recordRefusal(f.db, {
        fellowId: FELLOW,
        sponsorId: SPONSOR,
        problemId: PROBLEM,
        outcome: "reject",
        coarseCategory: "injection",
        inputDigest: String(n).repeat(64),
      });
  };
  const stored = (f: Fixture) => ({
    ...f.state(),
    rows: [
      "screening_cases",
      "screening_refusals",
      "moderation_log",
      "fellow_inbox_notices",
      "operator_audit",
    ].map((table) => [table, f.sql.query(`SELECT * FROM ${table}`).all()]),
  });
  const queued = async (f: Fixture) => {
    const response = await operatorQuarantineQueue(f.db);
    expect(response.status).toBe(200);
    return ((await response.json()) as { items: Record<string, unknown>[] }).items;
  };

  test("whatever the screen says, a failed case store gives one answer and stores nothing", async () => {
    const bodies = new Set<string>();
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [verdict, posture] of [
        [REJECT, false],
        [HOLD, false],
        [OUTAGE, false],
        [PASS, true],
      ] as const)
        for (const table of ["screening_refusals", "screening_cases", "moderation_log"]) {
          // Only a content refusal by a Fellow writes a refusal row.
          if (table === "screening_refusals" && verdict !== REJECT && verdict !== HOLD) continue;
          const f = await publicationContextFixture();
          try {
            if (posture) await engagePosture(f);
            const before = stored(f);
            f.sql.exec(`CREATE TRIGGER store_down BEFORE INSERT ON ${table}
              BEGIN SELECT RAISE(ABORT, 'PRIVATE-STORE-FAILURE'); END`);
            const failed = await screenAs(f, verdict);
            expect(failed.status).toBe(503);
            expect(failed.headers.get("cache-control")).toBe("private, no-store");
            expect(failed.headers.get("retry-after")).toBe("5");
            bodies.add(await failed.text());
            expect(stored(f)).toEqual(before);

            f.sql.exec("DROP TRIGGER store_down");
            const retried = await screenAs(f, verdict);
            expect(retried.status).toBe(verdict === REJECT ? 403 : 202);
            const { case_id: caseId } = (await retried.json()) as { case_id: string };
            expect(f.sql.query("SELECT case_id, state FROM screening_cases").all()).toEqual([
              { case_id: caseId, state: "pending" },
            ]);
          } finally {
            f.sql.close();
          }
        }
      expect(bodies.size).toBe(1);
      const [body = ""] = bodies;
      expect(JSON.parse(body)).toMatchObject({ code: "SCREENING_DECISION_UNAVAILABLE" });
      expect(body).not.toContain("injection");
      const logged = log.mock.calls.flat().join("\n");
      expect(logged).toContain("SCREENING_DECISION_UNAVAILABLE");
      for (const secret of ["Complete candidate", "injection", "PRIVATE-STORE-FAILURE"])
        expect(logged).not.toContain(secret);
    } finally {
      log.mockRestore();
    }
  });

  test("the refusal that reaches the limit is answered as a hold for review first", async () => {
    const f = await publicationContextFixture();
    try {
      for (const n of [1, 2])
        await recordRefusal(f.db, {
          fellowId: FELLOW,
          sponsorId: SPONSOR,
          problemId: PROBLEM,
          outcome: "reject",
          coarseCategory: "injection",
          inputDigest: String(n).repeat(64),
        });
      const held = await screenAs(f, HOLD);
      expect(held.status).toBe(202);
      expect(await held.json()).toMatchObject({ posture: "quarantine-first" });
      expect(f.sql.query("SELECT category FROM moderation_log").all()).toEqual([
        { category: "author-posture" },
      ]);
    } finally {
      f.sql.close();
    }
  });

  test("the first real verdict after an outage reaches the operator and nobody else", async () => {
    for (const [verdict, lookupFails] of [
      [REJECT, false],
      [HOLD, false],
      [BOUNDARY, false],
      [REJECT, true],
      [HOLD, true],
      [BOUNDARY, true],
    ] as const) {
      const f = await publicationContextFixture();
      try {
        // The earlier-decision lookup fails, or the screen is down: both open
        // the case with the reason provider-unavailable.
        const outage = await screenAs(
          lookupFails ? { ...f, db: unavailableCaseReads(f.db) } : f,
          lookupFails ? verdict : OUTAGE,
        );
        expect(outage.status).toBe(202);
        const { case_id: caseId } = (await outage.json()) as { case_id: string };
        expect((await queued(f))[0]).not.toHaveProperty("later_screening");

        const bands = { injection: "high", harassment: "low" };
        const answer = await (await screenAs(f, verdict, f.input(), bands)).text();
        expect(JSON.parse(answer).case_id).toBe(caseId);
        const sponsorView = await sponsorScreeningCases(f.db, SPONSOR, caseId);
        expect(sponsorView.cases).toHaveLength(1);
        for (const face of [answer, JSON.stringify(sponsorView)])
          for (const secret of ["bands", '"high"', "later_screening"])
            expect(face).not.toContain(secret);
        const [item] = await queued(f);
        expect(item).toMatchObject({
          id: caseId,
          // A dual-use observation escalates the case itself, as before.
          coarse_category: verdict === BOUNDARY ? "dual-use-boundary" : "provider-unavailable",
          later_screening: {
            verdict: verdict.decision,
            coarse_category: verdict.coarse_category,
            same_context: true,
            category_score_bands: bands,
          },
        });

        // Only the first one counts: a later try cannot rewrite the record.
        const kept = f.sql.query("SELECT later_screening_json FROM screening_cases").get();
        const again = await screenAs(f, HOLD, f.input(), { injection: "low" });
        expect(again.status).toBe(202);
        expect(await again.json()).toMatchObject({ case_id: caseId });
        expect(f.sql.query("SELECT later_screening_json FROM screening_cases").get()).toEqual(kept);
        for (const change of [
          "later_screening_json = NULL",
          `later_screening_json = '{"verdict":"pass"}'`,
          `category_score_bands = '{"injection":"low"}'`,
        ])
          expect(() => f.sql.exec(`UPDATE screening_cases SET ${change}`)).toThrow(
            "SCREENING_VERDICT_RECORD_IMMUTABLE",
          );
        expect(
          f.sql.query("SELECT COUNT(*) AS n FROM moderation_log WHERE action='quarantined'").get(),
        ).toEqual({ n: 1 });
      } finally {
        f.sql.close();
      }
    }
  });

  test("a case that opens with a verdict keeps its bands and records no later one", async () => {
    const f = await publicationContextFixture();
    try {
      await screenAs(f, HOLD, f.input(), { injection: "elevated" });
      await screenAs(f, REJECT, f.input(), { injection: "high" });
      const [item] = await queued(f);
      expect(item).toMatchObject({ category_score_bands: { injection: "elevated" } });
      expect(item).not.toHaveProperty("later_screening");
    } finally {
      f.sql.close();
    }
  });

  test("a pass whose author's posture cannot be read is retryable, not held", async () => {
    const f = await publicationContextFixture();
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const candidate = f.input();
      const before = stored(f);
      const result = await screenPublicCandidate(
        async (input) => {
          f.sql.exec("ALTER TABLE screening_refusals RENAME TO unreadable_refusals");
          return syntheticScreeningObservation(input, PASS);
        },
        { DB: f.db } as Env,
        candidate,
        { sponsorId: SPONSOR, route: "hypotheses" },
      );
      f.sql.exec("ALTER TABLE unreadable_refusals RENAME TO screening_refusals");
      if (!(result instanceof Response)) throw new Error("Expected an answer, not a publication.");
      expect(result.status).toBe(503);
      expect(await result.json()).toMatchObject({ code: "SCREENING_DECISION_UNAVAILABLE" });
      expect(stored(f)).toEqual(before);
    } finally {
      log.mockRestore();
      f.sql.close();
    }
  });

  test("bytes that a reviewer rejected are refused on every retry, whatever opened the case (ejsx.75)", async () => {
    for (const [opened, posture] of [
      [OUTAGE, false],
      [PASS, true],
      [HOLD, false],
      [BOUNDARY, false],
      [REJECT, false],
    ] as const) {
      const f = await publicationContextFixture();
      try {
        if (posture) await engagePosture(f);
        const first = await screenAs(f, opened);
        const { case_id: caseId } = (await first.json()) as { case_id: string };
        await decide(f, caseId, "confirm_rejection");
        const before = stored(f);
        for (const retry of [PASS, HOLD, REJECT, BOUNDARY, OUTAGE]) {
          const answer = await screenAs(f, retry);
          expect(answer.status).toBe(403);
          expect(answer.headers.get("cache-control")).toBe("private, no-store");
          expect(await answer.json()).toEqual({
            code: "POLICY_DENIED",
            review: "rejected",
            appeal: "SPONSOR_APPEAL_AVAILABLE",
            case_id: caseId,
          });
        }
        expect(stored(f)).toEqual(before);
        const appeal = await submitScreeningAppeal(
          f.db,
          SPONSOR,
          { case_id: caseId, statement: "Please review this exact candidate again." },
          "appeal-after-rejection",
        );
        expect(appeal).toMatchObject({ case_id: caseId, state: "pending" });
      } finally {
        f.sql.close();
      }
    }
  });

  test("an old machine rejection stands until a new screen passes, and is never answered as held", async () => {
    for (const category of ["injection", "provider-unavailable"]) {
      const f = await publicationContextFixture();
      try {
        const caseId = await heldCase(f);
        // The Worker no longer writes such rows; earlier versions did.
        f.sql.exec(`UPDATE screening_cases SET state = 'rejected', coarse_category = '${category}',
          decided_by = 'platform:symposiarch', decided_at = created_at,
          decision_reason = 'Automated rejection.'`);
        const before = stored(f);
        for (const retry of [HOLD, REJECT, BOUNDARY, OUTAGE]) {
          const answer = await screenAs(f, retry);
          if (category === "injection") {
            expect(answer.status).toBe(403);
            expect(await answer.json()).toEqual({
              code: "POLICY_DENIED",
              coarse_category: "injection",
              appeal: "SPONSOR_APPEAL_AVAILABLE",
              case_id: caseId,
            });
          } else expect(answer.status).toBe(503);
        }
        expect(stored(f)).toEqual(before);
        const passed = publication(await f.screen(f.input()));
        await f.write(f.input(), passed);
        expect(f.state().events).toHaveLength(1);
      } finally {
        f.sql.close();
      }
    }
  });

  test("a release that does not bind the write is retryable, not held", async () => {
    const f = await publicationContextFixture();
    try {
      const caseId = await heldCase(f);
      f.sql.exec("DROP TRIGGER screening_cases_binding_immutable");
      f.sql.exec(`UPDATE screening_cases SET context_digest = '${"0".repeat(64)}'`);
      await decide(f, caseId, "release");
      const answer = await screenAs(f, PASS);
      expect(answer.status).toBe(503);
      expect(await answer.json()).toMatchObject({ code: "SCREENING_DECISION_UNAVAILABLE" });
    } finally {
      f.sql.close();
    }
  });

  test("a case that a reviewer closed during the request is never answered as held", async () => {
    const f = await publicationContextFixture();
    try {
      const candidate = f.input();
      const caseId = await heldCase(f, candidate);
      const result = await screenPublicCandidate(
        async (input) => {
          await decide(f, caseId, "confirm_rejection");
          return syntheticScreeningObservation(input, HOLD);
        },
        { DB: f.db } as Env,
        candidate,
        { sponsorId: SPONSOR, route: "hypotheses" },
      );
      expect(result instanceof Response && result.status).toBe(503);
      expect((await screenAs(f, HOLD, candidate)).status).toBe(403);
    } finally {
      f.sql.close();
    }
  });
});
