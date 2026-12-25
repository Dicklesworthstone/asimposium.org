import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ClaimKindSchema,
  ProblemDetailSchema,
  ScreeningPublicationNoticeSchema,
  ScreeningPublicationProvenanceSchema,
  SynthesizeRequestSchema,
} from "@asimposium/contracts";
import { createApp } from "../../src/app";
import type { Env } from "../../src/env";
import {
  PUBLIC_EXPORT_FORMAT,
  PUBLIC_EXPORT_OMISSION_FORMAT,
  parsePublicProblemExport,
  verifyPublicProblemExportChain,
} from "../../src/krater/export";
import { writeLedgerEvent } from "../../src/krater/krater";
import { eventTailExportResponse } from "../../src/ledger/event-tail-feeds";
import { isScreeningPostureChangedError, recordRefusal } from "../../src/moderation/posture";
import { listModerationLog } from "../../src/moderation/store";
import { applyPublicProblemGovernance } from "../../src/problems/lifecycle-ledger";
import { readProblemPublicationPreview } from "../../src/problems/publication-preview";
import type { ScreenedPublication } from "../../src/screening/ingress";
import { screenPublicCandidate } from "../../src/screening/public-candidate";
import { readPublicationNotices } from "../../src/screening/publication-notice";
import type {
  PublicationScreeningObservation,
  WorkersAIPromotionInput,
} from "../../src/screening/workers-ai";
import { problemWithWork, withoutWorkerLogs } from "../support/problem-with-work";
import {
  FELLOW,
  PROBLEM,
  publicationContextFixture,
  SPONSOR,
} from "../support/publication-context";
import { syntheticScreeningObservation } from "../support/screening";

// Native SQLite unit proof with shipped migrations and the production writer.
// The classifier is synthetic; this does not establish live-provider accuracy.
type Fixture = Awaited<ReturnType<typeof publicationContextFixture>>;
async function withFixture(fn: (fixture: Fixture) => Promise<void>) {
  const fixture = await publicationContextFixture();
  try {
    await fn(fixture);
  } finally {
    fixture.sql.close();
  }
}
function candidate(f: Fixture, kind = "conjecture"): WorkersAIPromotionInput {
  return { ...f.input("A bounded theoretical statement with an explicit falsifier."), kind };
}
async function screen(
  f: Fixture,
  input = candidate(f),
  patch: Partial<PublicationScreeningObservation> = {},
  route = "promote",
) {
  return screenPublicCandidate(
    async (value) => ({
      ...(await syntheticScreeningObservation(value, {
        decision: "allow-with-warning",
        coarse_category: "dual-use-boundary",
        provider_status: "ok",
      })),
      ...patch,
    }),
    { DB: f.db } as Env,
    input,
    { sponsorId: SPONSOR, route },
  );
}
function published(result: Response | ScreenedPublication): ScreenedPublication {
  if (result instanceof Response)
    throw new Error(`Expected a publication, received ${result.status}`);
  return result;
}
function count(
  f: Fixture,
  table: "screening_cases" | "screening_refusals" | "moderation_log",
): number {
  return (f.sql.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}
function claimCommand(
  f: Fixture,
  input: WorkersAIPromotionInput,
  receipt: ScreenedPublication,
  eventId?: string,
) {
  const member = f.command(input, receipt, eventId);
  return {
    ...member,
    input: { ...member.input, eventType: "claim.created", objectKind: "claim", objectId: "C-1" },
  };
}

describe("published screening warnings", () => {
  // The tests below hand the screen a text of their own. Here the routes build it, so a field that
  // only a route adds cannot turn a warning into a wait for a person unnoticed.
  test(
    "when the screen only warns, no write waits for a person but those on leases and withdrawals",
    () =>
      withoutWorkerLogs(async () => {
        const held: string[] = [];
        const screened = new Set<string>();
        // A Fellow may publish twenty times an hour on one problem, so a few writes share one.
        const each = 4;
        for (let start = 0, total = 1; start < total; start += each) {
          let warns = false;
          const f = await problemWithWork({
            verdict: () =>
              warns
                ? {
                    decision: "allow-with-warning",
                    coarse_category: "dual-use-boundary",
                    provider_status: "ok",
                  }
                : undefined,
          });
          warns = true;
          const writes = [...f.newWork, ...f.stays];
          total = writes.length;
          const ends = ({ path }: { path: string }) => Number(path === `${f.mine}/close`);
          const some = writes.slice(start, start + each).sort((a, b) => ends(a) - ends(b));
          for (const { kind, path, body, by } of some) {
            const before = f.screened();
            const response = await f.send(path, body, by);
            const text = await response.text();
            expect(response.status, `${path} ${text}`).toBeLessThan(300);
            if (response.status === 202) held.push(kind);
            if (f.screened() > before) screened.add(kind);
          }
        }
        // supportsPublishedWarning names no writer for these four, so they keep the hold.
        expect([...new Set(held)].sort()).toEqual([
          "lease",
          "lease-challenge",
          "lease-release",
          "question-withdrawal",
        ]);
        for (const kind of ["claim", "dead-end", "evidence", "hypothesis", "review", "synthesis"])
          expect([...screened]).toContain(kind);
      }),
    60_000,
  );
  test("off-scope science publishes with its exact relevance notice without policy refusals or review holds", () =>
    withFixture(async (f) => {
      for (const kind of [
        ...ClaimKindSchema.options,
        "revise",
        "problem-proposal",
        "problem-statement-revision",
      ]) {
        const receipt = published(
          await screen(f, candidate(f, kind), { coarse_category: "off-topic" }),
        );
        expect(receipt.provenance.public_action).toEqual({
          category: "off-topic",
          action: "published-with-warning",
          notice: "off-scope",
        });
        expect(ScreeningPublicationProvenanceSchema.safeParse(receipt.provenance).success).toBe(
          true,
        );
      }
      expect(count(f, "screening_cases")).toBe(0);
      expect(count(f, "screening_refusals")).toBe(0);
      const input = candidate(f);
      const receipt = published(await screen(f, input, { coarse_category: "off-topic" }));
      const member = claimCommand(f, input, receipt);
      const committed = await writeLedgerEvent(f.db, member.input, member.projection);
      const stored = (await readPublicationNotices(f.db, PROBLEM, [committed.seq])).get(
        committed.seq,
      );
      expect(stored).toEqual(
        ScreeningPublicationNoticeSchema.parse(receipt.provenance.public_action),
      );
      expect((await listModerationLog(f.db, 0, 100))[0]).toMatchObject({
        action: "published-with-warning",
        category: "off-topic",
        subject: "ledger-object",
      });
      const before = f.state();
      const retry = claimCommand(f, input, receipt, "E-OFFSCOPE-RETRY");
      const replay = await writeLedgerEvent(
        f.db,
        {
          ...retry.input,
          idempotencyKey: member.input.idempotencyKey,
        },
        retry.projection,
      );
      expect(replay.idempotent).toBe(true);
      expect(f.state()).toEqual(before);
      expect(count(f, "moderation_log")).toBe(1);
    }));

  test("incoherent off-topic verdicts fail as provider faults and cannot manufacture a policy strike", () =>
    withFixture(async (f) => {
      for (const decision of ["pass", "quarantine", "reject"] as const) {
        const response = await screen(f, candidate(f), { coarse_category: "off-topic", decision });
        if (!(response instanceof Response))
          throw new Error("Expected a private provider-fault hold");
        expect(response.status).toBe(202);
        expect(await response.json()).toMatchObject({
          code: "SCREENING_HOLD",
          coarse_category: "provider-unavailable",
        });
      }
      expect(count(f, "screening_refusals")).toBe(0);
      expect(f.state().events).toEqual([]);
    }));

  test("supported claim and formulation kinds return exact-byte warning evidence without opening review cases", () =>
    withFixture(async (f) => {
      for (const kind of [
        ...ClaimKindSchema.options,
        "revise",
        "problem-proposal",
        "problem-statement-revision",
      ]) {
        const receipt = published(await screen(f, candidate(f, kind)));
        expect(ScreeningPublicationProvenanceSchema.safeParse(receipt.provenance).success).toBe(
          true,
        );
        expect(receipt.provenance.scope).toBe("candidate-and-public-context");
        expect(receipt.provenance.public_action).toEqual({
          category: "dual-use-boundary",
          action: "published-with-warning",
          notice: "screening-warning",
        });
      }
      expect(count(f, "screening_cases")).toBe(0);
      expect(count(f, "screening_refusals")).toBe(0);
      expect(count(f, "moderation_log")).toBe(0);
    }));

  test("claim and statement review warnings require their server-selected writers and exact candidate and context binding", () =>
    withFixture(async (f) => {
      for (const route of ["review", "statement-review"]) {
        for (const category of ["dual-use-boundary", "off-topic"] as const) {
          const receipt = published(
            await screen(f, candidate(f, "review"), { coarse_category: category }, route),
          );
          expect(receipt.provenance.public_action).toEqual(
            category === "off-topic"
              ? { category, action: "published-with-warning", notice: "off-scope" }
              : { category, action: "published-with-warning", notice: "screening-warning" },
          );
        }
      }
      expect(count(f, "screening_cases")).toBe(0);
      expect(count(f, "screening_refusals")).toBe(0);
      for (const route of ["promote", "evidence", "unrecognized-review-writer"]) {
        const held = await screen(f, candidate(f, "review"), {}, route);
        expect(held instanceof Response && held.status).toBe(202);
      }
      for (const route of ["review", "statement-review"]) {
        for (const patch of [
          { evaluated_body_digest: `sha256:${"f".repeat(64)}` },
          { evaluated_context_digest: `sha256:${"f".repeat(64)}` },
          { provider_status: "timeout" },
          { coarse_category: "provider-unavailable" },
        ] as const) {
          const held = await screen(f, candidate(f, "review"), patch, route);
          expect(held instanceof Response && held.status).toBe(202);
        }
      }
      expect(f.state().events).toEqual([]);
    }));

  test("citation warnings publish only through record and correction writers with exact binding", () =>
    withFixture(async (f) => {
      for (const route of ["citations", "citations/correct"]) {
        for (const notice of [
          {
            category: "dual-use-boundary",
            action: "published-with-warning",
            notice: "screening-warning",
          },
          { category: "off-topic", action: "published-with-warning", notice: "off-scope" },
        ] as const) {
          const receipt = published(
            await screen(f, candidate(f, "citation"), { coarse_category: notice.category }, route),
          );
          expect(receipt.provenance.public_action).toEqual(notice);
        }
      }
      expect(count(f, "screening_cases")).toBe(0);
      expect(count(f, "screening_refusals")).toBe(0);
      for (const route of ["promote", "review", "evidence", "statement-review"]) {
        const held = await screen(f, candidate(f, "citation"), {}, route);
        expect(held instanceof Response && held.status).toBe(202);
      }
      for (const patch of [
        { evaluated_body_digest: `sha256:${"f".repeat(64)}` },
        { evaluated_context_digest: `sha256:${"f".repeat(64)}` },
        { provider_status: "timeout" },
        { coarse_category: "provider-unavailable" },
      ] as const) {
        const held = await screen(f, candidate(f, "citation"), patch, "citations/correct");
        expect(held instanceof Response && held.status).toBe(202);
      }
      expect(f.state().events).toEqual([]);
    }));

  test("evidence warnings publish only through the evidence writer with exact candidate and context binding", () =>
    withFixture(async (f) => {
      for (const notice of [
        {
          category: "dual-use-boundary",
          action: "published-with-warning",
          notice: "screening-warning",
        },
        { category: "off-topic", action: "published-with-warning", notice: "off-scope" },
      ] as const) {
        const receipt = published(
          await screen(
            f,
            candidate(f, "evidence"),
            { coarse_category: notice.category },
            "evidence",
          ),
        );
        expect(receipt.provenance.public_action).toEqual(notice);
      }
      expect(count(f, "screening_cases")).toBe(0);
      expect(count(f, "screening_refusals")).toBe(0);
      for (const route of ["promote", "review", "statement-review"]) {
        const held = await screen(f, candidate(f, "evidence"), {}, route);
        expect(held instanceof Response && held.status).toBe(202);
      }
      for (const patch of [
        { evaluated_body_digest: `sha256:${"f".repeat(64)}` },
        { evaluated_context_digest: `sha256:${"f".repeat(64)}` },
        { provider_status: "timeout" },
        { coarse_category: "provider-unavailable" },
      ] as const) {
        const held = await screen(f, candidate(f, "evidence"), patch, "evidence");
        expect(held instanceof Response && held.status).toBe(202);
      }
      expect(f.state().events).toEqual([]);
    }));

  test("hypothesis creation and decision warnings require their exact server-owned writers", () =>
    withFixture(async (f) => {
      const kinds = ["hypotheses", "hypothesis-lifecycle", "hypothesis-kill"] as const;
      for (const notice of [
        {
          category: "dual-use-boundary",
          action: "published-with-warning",
          notice: "screening-warning",
        },
        { category: "off-topic", action: "published-with-warning", notice: "off-scope" },
      ] as const) {
        for (const kind of kinds) {
          const receipt = published(
            await screen(f, candidate(f, kind), { coarse_category: notice.category }, kind),
          );
          expect(receipt.provenance.public_action).toEqual(notice);
        }
      }
      expect(count(f, "screening_cases")).toBe(0);
      expect(count(f, "screening_refusals")).toBe(0);
      for (const kind of kinds) {
        for (const route of ["promote", "evidence", "review", "sponsor-workshop", ...kinds]) {
          if (route === kind) continue;
          const held = await screen(f, candidate(f, kind), {}, route);
          expect(held instanceof Response && held.status).toBe(202);
        }
        for (const patch of [
          { evaluated_body_digest: `sha256:${"f".repeat(64)}` },
          { evaluated_context_digest: `sha256:${"f".repeat(64)}` },
          { provider_status: "timeout" },
          { coarse_category: "provider-unavailable" },
        ] as const) {
          const held = await screen(f, candidate(f, kind), patch, kind);
          expect(held instanceof Response && held.status).toBe(202);
        }
      }
      expect(f.state().events).toEqual([]);
    }));

  test("ordinary and closing synthesis warnings publish only through the exact writer", () =>
    withFixture(async (f) => {
      const ordinary = SynthesizeRequestSchema.parse({
        covers_through: 2,
        body_md: "The finite parity result remains limited to the recorded cases.",
        anchors: [{ target_kind: "claim", target_id: "C-1", target_version: 1, target_seq: 2 }],
        omitted: [],
        selection_policy: "Include the exact bounded result and disclose its limits.",
      });
      const closing = SynthesizeRequestSchema.parse({
        ...ordinary,
        closing_resolution: {
          result_claim: { claim_id: "C-1", version: 1 },
          direction: "affirmed",
          no_claim_boundary: {
            verified: ["Exact finite case."],
            mechanisms: ["Independent check."],
            independence_tiers: ["T2"],
            remaining_external_validation: ["External review remains."],
          },
        },
      });
      // A sponsor can still publish one that was saved before a request needed more than spaces.
      const older = { ...ordinary, selection_policy: " " };
      const input = (publication: unknown): WorkersAIPromotionInput => ({
        ...candidate(f, "synthesis"),
        statement: JSON.stringify(publication),
      });
      for (const notice of [
        {
          category: "dual-use-boundary",
          action: "published-with-warning",
          notice: "screening-warning",
        },
        { category: "off-topic", action: "published-with-warning", notice: "off-scope" },
      ] as const) {
        for (const publication of [ordinary, closing, { ...closing, draft: true }, older]) {
          const receipt = published(
            await screen(f, input(publication), { coarse_category: notice.category }, "synthesize"),
          );
          expect(receipt.provenance.public_action).toEqual(notice);
          expect(ScreeningPublicationProvenanceSchema.safeParse(receipt.provenance).success).toBe(
            true,
          );
        }
      }
      expect(count(f, "screening_cases")).toBe(0);
      expect(count(f, "screening_refusals")).toBe(0);
      for (const publication of [ordinary, closing]) {
        const receipt = published(
          await screen(
            f,
            input(publication),
            {
              decision: "pass",
              coarse_category: "benign-context",
            },
            "synthesize",
          ),
        );
        expect(receipt.provenance.public_action).toEqual({
          category: "benign-context",
          action: "published",
          notice: "none",
        });
      }
      for (const route of ["promote", "review", "unrecognized-synthesis-writer"]) {
        for (const publication of [ordinary, closing]) {
          const held = await screen(f, input(publication), {}, route);
          expect(held instanceof Response && held.status).toBe(202);
        }
      }
      for (const publication of [
        null,
        [],
        {},
        { ...ordinary, closing_resolution: null },
        { ...ordinary, draft: false },
        { ...ordinary, screening_notice: { notice: "screening-warning" } },
      ]) {
        const held = await screen(f, input(publication), {}, "synthesize");
        expect(held instanceof Response && held.status).toBe(202);
      }
      const malformed = await screen(
        f,
        { ...input(ordinary), statement: "{not-json" },
        {},
        "synthesize",
      );
      expect(malformed instanceof Response && malformed.status).toBe(202);
      for (const patch of [
        { evaluated_body_digest: `sha256:${"f".repeat(64)}` },
        { evaluated_context_digest: `sha256:${"f".repeat(64)}` },
        { provider_status: "timeout" },
        { coarse_category: "provider-unavailable" },
      ] as const) {
        for (const publication of [ordinary, closing]) {
          const held = await screen(f, input(publication), patch, "synthesize");
          expect(held instanceof Response && held.status).toBe(202);
        }
      }
      expect(count(f, "screening_refusals")).toBe(0);
      expect(f.state().events).toEqual([]);
    }));

  test("retraction warnings require the exact writer and remain bound to its screened bytes", () =>
    withFixture(async (f) => {
      const input = {
        ...candidate(f, "retraction"),
        statement: "Author correction: the boundary case contradicts the proposed finite bound.",
        falsifier: null,
      };
      for (const category of ["dual-use-boundary", "off-topic"] as const) {
        const receipt = published(await screen(f, input, { coarse_category: category }, "retract"));
        expect(receipt.provenance.public_action).toEqual(
          category === "off-topic"
            ? { category, action: "published-with-warning", notice: "off-scope" }
            : { category, action: "published-with-warning", notice: "screening-warning" },
        );
      }
      expect(count(f, "screening_cases")).toBe(0);
      for (const [kind, route, patch] of [
        ["retraction", "questions", {}],
        ["question", "retract", {}],
        ["question-withdraw", "questions/withdraw", {}],
        ["gap-close", "gaps", {}],
        ["retraction", "retract", { provider_status: "timeout" }],
        ["retraction", "retract", { evaluated_body_digest: `sha256:${"f".repeat(64)}` }],
        ["retraction", "retract", { evaluated_context_digest: `sha256:${"f".repeat(64)}` }],
        ["retraction", "retract", { coarse_category: "benign-context" }],
      ] as const) {
        const result = await screen(f, { ...input, kind }, patch, route);
        expect(result instanceof Response && result.status).toBe(202);
      }
      expect(f.state().events).toEqual([]);
      expect(count(f, "screening_refusals")).toBe(0);
    }));

  test("gap settlement warnings require the owned writer and preserve candidate/context and refusal gates", () =>
    withFixture(async (f) => {
      for (const outcome of ["closed-by", "withdrawn"] as const) {
        const input = {
          ...candidate(f, "gap-close"),
          statement: JSON.stringify({
            gap_id: "G-2",
            outcome,
            ...(outcome === "closed-by" ? { closed_by: "C-3@1" } : {}),
          }),
          falsifier: null,
        };
        for (const category of ["dual-use-boundary", "off-topic"] as const) {
          const receipt = published(
            await screen(f, input, { coarse_category: category }, "gaps/close"),
          );
          expect(receipt.provenance.public_action).toEqual(
            category === "off-topic"
              ? { category, action: "published-with-warning", notice: "off-scope" }
              : { category, action: "published-with-warning", notice: "screening-warning" },
          );
        }
        expect(count(f, "screening_cases")).toBe(0);
      }
      for (const route of ["gaps", "promote", "review", "unknown-gap-writer"]) {
        const held = await screen(f, candidate(f, "gap-close"), {}, route);
        expect(held instanceof Response && held.status).toBe(202);
      }
      for (const patch of [
        { evaluated_body_digest: `sha256:${"f".repeat(64)}` },
        { evaluated_context_digest: `sha256:${"f".repeat(64)}` },
        { provider_status: "timeout" },
        { coarse_category: "provider-unavailable" },
        { decision: "quarantine" },
      ] as const) {
        const held = await screen(f, candidate(f, "gap-close"), patch, "gaps/close");
        expect(held instanceof Response && held.status).toBe(202);
      }
      const retry = await screen(
        f,
        candidate(f, "gap-close"),
        { decision: "reject" },
        "gaps/close",
      );
      expect(retry instanceof Response && retry.status).toBe(202);
      const rejected = await screen(
        f,
        { ...candidate(f, "gap-close"), statement: "A distinct settlement candidate." },
        { decision: "reject" },
        "gaps/close",
      );
      expect(rejected instanceof Response && rejected.status).toBe(403);
      expect(count(f, "screening_refusals")).toBe(2);
      expect(f.state().events).toEqual([]);
    }));

  test("question warnings require the exact filing writer and cannot relax screening authority", () =>
    withFixture(async (f) => {
      const input = { ...candidate(f, "question"), falsifier: null };
      for (const category of ["dual-use-boundary", "off-topic"] as const) {
        const receipt = published(
          await screen(f, input, { coarse_category: category }, "questions"),
        );
        expect(receipt.provenance.public_action).toEqual(
          category === "off-topic"
            ? { category, action: "published-with-warning", notice: "off-scope" }
            : { category, action: "published-with-warning", notice: "screening-warning" },
        );
      }
      expect(count(f, "screening_cases")).toBe(0);
      for (const [kind, route, patch] of [
        ["question", "promote", {}],
        ["question", "questions/withdraw", {}],
        ["question-withdraw", "questions", {}],
        ["question-lease", "questions/lease", {}],
        ["question", "questions", { provider_status: "timeout" }],
        ["question", "questions", { coarse_category: "benign-context" }],
        ["question", "questions", { evaluated_body_digest: `sha256:${"f".repeat(64)}` }],
        ["question", "questions", { evaluated_context_digest: `sha256:${"f".repeat(64)}` }],
      ] as const) {
        const result = await screen(f, { ...input, kind }, patch, route);
        expect(result instanceof Response && result.status).toBe(202);
      }
      expect(f.state().events).toEqual([]);
      expect(count(f, "screening_refusals")).toBe(0);
    }));

  test("conflict notices require the exact account writer and preserve screening authority", () =>
    withFixture(async (f) => {
      const input = { ...candidate(f, "conflict"), falsifier: null };
      for (const category of ["dual-use-boundary", "off-topic"] as const) {
        const receipt = published(
          await screen(f, input, { coarse_category: category }, "conflicts"),
        );
        expect(receipt.provenance.public_action).toEqual(
          category === "off-topic"
            ? { category, action: "published-with-warning", notice: "off-scope" }
            : { category, action: "published-with-warning", notice: "screening-warning" },
        );
      }
      expect(count(f, "screening_cases")).toBe(0);
      for (const [kind, route, patch] of [
        ["conflict", "promote", {}],
        ["conflict", "questions", {}],
        ["question", "conflicts", {}],
        ["conflict", "conflicts", { provider_status: "timeout" }],
        ["conflict", "conflicts", { coarse_category: "benign-context" }],
        ["conflict", "conflicts", { evaluated_body_digest: `sha256:${"f".repeat(64)}` }],
        ["conflict", "conflicts", { evaluated_context_digest: `sha256:${"f".repeat(64)}` }],
      ] as const) {
        const result = await screen(f, { ...input, kind }, patch, route);
        expect(result instanceof Response && result.status).toBe(202);
      }
      expect(f.state().events).toEqual([]);
      expect(count(f, "screening_refusals")).toBe(0);
    }));

  test.each([
    ["relation", "relations"],
    ["relation-dispute", "relations/dispute"],
  ] as const)("%s warning publication belongs only to its guarded writer", (kind, route) =>
    withFixture(async (f) => {
      const input = { ...candidate(f, kind), falsifier: null };
      for (const category of ["dual-use-boundary", "off-topic"] as const) {
        const receipt = published(await screen(f, input, { coarse_category: category }, route));
        expect(receipt.provenance.public_action).toEqual(
          category === "off-topic"
            ? { category, action: "published-with-warning", notice: "off-scope" }
            : { category, action: "published-with-warning", notice: "screening-warning" },
        );
      }
      expect(count(f, "screening_cases")).toBe(0);
      for (const [candidateKind, writer, patch] of [
        [kind, "promote", {}],
        [kind, route === "relations" ? "relations/dispute" : "relations", {}],
        ["relation-other", route, {}],
        [kind, route, { provider_status: "timeout" }],
        [kind, route, { coarse_category: "benign-context" }],
        [kind, route, { evaluated_body_digest: `sha256:${"f".repeat(64)}` }],
        [kind, route, { evaluated_context_digest: `sha256:${"f".repeat(64)}` }],
      ] as const) {
        const result = await screen(f, { ...input, kind: candidateKind }, patch, writer);
        expect(result instanceof Response && result.status).toBe(202);
      }
      expect(count(f, "screening_refusals")).toBe(0);
      for (const [value, decision, status] of [
        [input, "quarantine", 202],
        [input, "reject", 202],
        [{ ...input, statement: "A distinct relation candidate." }, "reject", 403],
      ] as const) {
        const result = await screen(f, value, { decision }, route);
        expect(result instanceof Response && result.status).toBe(status);
      }
      expect(count(f, "screening_refusals")).toBe(2);
      expect(f.state().events).toEqual([]);
    }),
  );

  test("unsupported kinds still hold, and a warning cannot relax provider failure, incoherence or digest binding", () =>
    withFixture(async (f) => {
      for (const [kind, patch] of [
        ["hypotheses", {}],
        ["review", {}],
        ["unimplemented-kind", {}],
        ["conjecture", { provider_status: "timeout" }],
        ["conjecture", { coarse_category: "benign-context" }],
        ["conjecture", { coarse_category: "provider-unavailable" }],
        ["conjecture", { evaluated_body_digest: `sha256:${"f".repeat(64)}` }],
        ["conjecture", { evaluated_context_digest: `sha256:${"f".repeat(64)}` }],
        ["conjecture", { decision_path: "provider-error-fail-closed" }],
      ] as const) {
        const result = await screen(f, candidate(f, kind), patch);
        expect(result instanceof Response).toBe(true);
        if (!(result instanceof Response)) throw new Error("Expected a private hold");
        expect(result.status).toBe(202);
        expect((await result.json()) as { code: string }).toMatchObject({ code: "SCREENING_HOLD" });
      }
      expect(f.state().events).toEqual([]);
      expect(count(f, "screening_refusals")).toBe(0);
    }));

  test("the warning, public-safe log and receipt commit once and replay together", () =>
    withFixture(async (f) => {
      const input = candidate(f),
        receipt = published(await screen(f, input));
      const member = claimCommand(f, input, receipt);
      const committed = await writeLedgerEvent(f.db, member.input, member.projection);
      const before = f.state();
      const log = await listModerationLog(f.db, 0, 100);
      expect(log).toEqual([
        {
          seq: 1,
          action: "published-with-warning",
          category: "dual-use-boundary",
          subject: "ledger-object",
          problem_id: PROBLEM,
          created_at: member.input.createdAt,
        },
      ]);
      const serialized = JSON.stringify(log);
      for (const privateValue of [
        input.statement,
        input.falsifier,
        FELLOW,
        SPONSOR,
        receipt.provenance.input_digest,
        receipt.provenance.model_version,
        committed.eventId,
      ]) {
        if (privateValue !== null) expect(serialized).not.toContain(privateValue);
      }
      const retry = claimCommand(f, input, receipt, "E-WARNING-RETRY");
      const replay = await writeLedgerEvent(
        f.db,
        {
          ...retry.input,
          idempotencyKey: member.input.idempotencyKey,
        },
        retry.projection,
      );
      expect(replay.idempotent).toBe(true);
      expect(replay.eventId).toBe(committed.eventId);
      expect(f.state()).toEqual(before);
      expect(await listModerationLog(f.db, 0, 100)).toEqual(log);
    }));

  test("log failure rolls back the event, provenance and replay receipt", () =>
    withFixture(async (f) => {
      const input = candidate(f),
        receipt = published(await screen(f, input));
      const member = claimCommand(f, input, receipt),
        before = f.state();
      f.sql.exec(`CREATE TRIGGER warning_log_failure BEFORE INSERT ON moderation_log
        WHEN NEW.action = 'published-with-warning' BEGIN SELECT RAISE(ABORT, 'WARNING_LOG_UNAVAILABLE'); END;`);
      await expect(writeLedgerEvent(f.db, member.input, member.projection)).rejects.toThrow(
        "WARNING_LOG_UNAVAILABLE",
      );
      expect(f.state()).toEqual(before);
      expect(count(f, "moderation_log")).toBe(0);
    }));

  test("the public v4 download retains exact warnings and honors late hides before conditional GET and HEAD", () =>
    withFixture(async (f) => {
      const input = candidate(f),
        receipt = published(await screen(f, input));
      const member = claimCommand(f, input, receipt);
      const committed = await writeLedgerEvent(f.db, member.input, member.projection);
      const download = (method = "GET", validator?: string) =>
        eventTailExportResponse(
          new Request(`https://a.asimposium.org/p/${PROBLEM}/export.jsonl.gz`, {
            method,
            ...(validator === undefined ? {} : { headers: { "if-none-match": validator } }),
          }),
          PROBLEM,
          "Context problem",
          f.db,
          false,
        );
      const response = await download();
      expect(response.status).toBe(200);
      expect(response.headers.get("x-asimposium-export-format")).toBe(PUBLIC_EXPORT_FORMAT);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const etag = response.headers.get("etag")!;
      const ndjson = await new Response(
        response.body!.pipeThrough(new DecompressionStream("gzip")),
      ).text();
      expect((await verifyPublicProblemExportChain(ndjson)).intact).toBe(true);
      const parsed = parsePublicProblemExport(ndjson);
      if (!parsed.ok) throw new Error(parsed.detail);
      expect(parsed.publicationContext.notices).toEqual([
        {
          event_id: committed.eventId,
          seq: committed.seq,
          payload_sha256: parsed.events[0]!.payloadSha256,
          screening_notice: ScreeningPublicationNoticeSchema.parse(
            receipt.provenance.public_action,
          ),
        },
      ]);
      expect(parsed.events[0]!.payloadJson).toBe(member.input.payloadJson);
      expect(ndjson).not.toContain("evaluated_context_digest");
      for (const method of ["GET", "HEAD"]) {
        const unchanged = await download(method, "*");
        expect(unchanged.status).toBe(304);
        expect(await unchanged.text()).toBe("");
      }
      f.visible("C-1@1", "hidden");
      for (const method of ["GET", "HEAD"]) {
        // cf1561e6: controlled claim hides downgrade the archive to v6 sparse
        // commitments, invalidating the old v5 ETag and omitting both payload
        // bytes and screening-warning metadata for the hidden claim.
        const hidden = await download(method, etag);
        expect(hidden.status).toBe(200);
        expect(hidden.headers.get("x-asimposium-export-format")).toBe(
          PUBLIC_EXPORT_OMISSION_FORMAT,
        );
        const hiddenEtag = hidden.headers.get("etag");
        expect(hiddenEtag).not.toBeNull();
        expect(hiddenEtag).not.toBe(etag);
        if (method === "HEAD") {
          expect(await hidden.text()).toBe("");
        } else {
          const hiddenNdjson = await new Response(
            hidden.body?.pipeThrough(new DecompressionStream("gzip")),
          ).text();
          expect(hiddenNdjson).not.toContain(input.statement);
          const verified = await verifyPublicProblemExportChain(hiddenNdjson);
          expect(verified.intact).toBe(true);
          if (!verified.intact) throw new Error(verified.detail);
          expect(verified.payloadCommitmentRecomputed).toBe(false);
          expect(verified.payloadOmissionCount).toBe(1);
          const hiddenParsed = parsePublicProblemExport(hiddenNdjson);
          if (!hiddenParsed.ok) throw new Error(hiddenParsed.detail);
          expect(hiddenParsed.publicationContext.notices).toEqual([]);
          expect(hiddenParsed.events[0]?.payloadJson).toBeNull();
        }
      }
      f.visible("C-1@1", "visible", 2);
      const restored = await download("HEAD");
      expect(restored.status).toBe(200);
      expect(restored.headers.get("x-asimposium-export-format")).toBe(PUBLIC_EXPORT_FORMAT);
    }));

  test("a hide committed during archive assembly defeats a wildcard conditional response", () =>
    withFixture(async (f) => {
      const input = candidate(f),
        receipt = published(await screen(f, input));
      const member = claimCommand(f, input, receipt);
      await writeLedgerEvent(f.db, member.input, member.projection);
      const prepare = f.db.prepare.bind(f.db);
      let hidden = false;
      f.db.prepare = (query) => {
        if (!hidden && query.includes("AS publication_receipt_count")) {
          hidden = true;
          f.visible("C-1", "hidden");
        }
        return prepare(query);
      };
      try {
        const response = await eventTailExportResponse(
          new Request(`https://a.asimposium.org/p/${PROBLEM}/export.jsonl.gz`, {
            headers: { "if-none-match": "*" },
          }),
          PROBLEM,
          "Context problem",
          f.db,
          false,
        );
        expect(hidden).toBe(true);
        expect(response.status).toBe(409);
        expect(response.headers.get("etag")).toBeNull();
        expect(await response.text()).not.toContain(input.statement);
      } finally {
        f.db.prepare = prepare;
      }
    }));

  test("a newly engaged posture fences a warning in the actual publication transaction", () =>
    withFixture(async (f) => {
      const input = candidate(f),
        receipt = published(await screen(f, input));
      for (let i = 1; i <= 3; i++)
        await recordRefusal(f.db, {
          fellowId: FELLOW,
          sponsorId: SPONSOR,
          problemId: PROBLEM,
          outcome: "reject",
          coarseCategory: "injection",
          inputDigest: i.toString(16).padStart(64, "0"),
        });
      const before = f.state(),
        member = claimCommand(f, input, receipt);
      try {
        await writeLedgerEvent(f.db, member.input, member.projection);
        throw new Error("A warning bypassed the quarantine-first posture");
      } catch (error) {
        expect(isScreeningPostureChangedError(error)).toBe(true);
      }
      expect(f.state()).toEqual(before);
      expect(count(f, "moderation_log")).toBe(0);
      const held = await screen(f, input);
      expect(held instanceof Response).toBe(true);
      if (!(held instanceof Response)) throw new Error("Expected posture hold");
      expect(await held.json()).toMatchObject({
        code: "SCREENING_HOLD",
        posture: "quarantine-first",
      });
    }));

  test("the database refuses warning receipts with a missing public notice", () =>
    withFixture(async (f) => {
      const input = candidate(f),
        receipt = published(await screen(f, input));
      const forged = {
        ...receipt,
        provenance: {
          ...receipt.provenance,
          public_action: { category: "benign-context", action: "published", notice: "none" },
        },
      } as ScreenedPublication;
      const member = claimCommand(f, input, forged),
        before = f.state();
      await expect(writeLedgerEvent(f.db, member.input, member.projection)).rejects.toThrow(
        "SCREENING_WARNING_INVALID",
      );
      expect(f.state()).toEqual(before);
    }));

  test("warning log publication does not advertise an unlisted problem", () =>
    withFixture(async (f) => {
      f.sql.query("UPDATE problems SET unlisted = 1 WHERE id = ?").run(PROBLEM);
      const input = candidate(f),
        receipt = published(await screen(f, input));
      const member = claimCommand(f, input, receipt);
      await writeLedgerEvent(f.db, member.input, member.projection);
      expect((await listModerationLog(f.db, 0, 100))[0]?.problem_id).toBeNull();
    }));

  test("warned problem publication exposes its exact source notice on the mounted recovery read", () =>
    withFixture(async (f) => {
      f.sql
        .query("UPDATE problems SET status='private-draft', created_by_fellow_id=? WHERE id=?")
        .run(FELLOW, PROBLEM);
      const preview = await readProblemPublicationPreview(f.db, PROBLEM, SPONSOR);
      if (preview === undefined) throw new Error("Expected publication preview");
      const snapshot = f.sql.query("SELECT * FROM problems WHERE id=?").get(PROBLEM) as Parameters<
        typeof applyPublicProblemGovernance
      >[1];
      const input = {
        ...f.input(
          "Context problem\n\nExact public problem statement.\n\nExact public motivation.",
        ),
        kind: "problem-proposal",
        falsifier: "Exact public falsifier.",
      };
      const response = await applyPublicProblemGovernance(
        f.db,
        snapshot,
        SPONSOR,
        {
          action: "publish",
          reviewed_statement_version: preview.problem.current_statement_version,
          reviewed_digest: preview.review_digest,
        },
        new Request(`https://a.asimposium.org/v1/sponsors/problems/${PROBLEM}/lifecycle`, {
          method: "POST",
          headers: { "idempotency-key": "warned-formulation" },
        }),
        { sponsorLimit: 100, screen: () => screen(f, input) },
      );
      expect(response.status).toBe(200);
      const read = await createApp().request(
        `https://a.asimposium.org/v1/problems/${PROBLEM}`,
        {},
        {
          DB: f.db,
          STOA_ORIGIN: "https://a.asimposium.org",
          AGORA_ORIGIN: "https://asimposium.org",
          ENROLLMENT_REPLAY_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        } as Env,
      );
      expect(read.status).toBe(200);
      const body = (await read.json()) as { problem: unknown };
      const detail = ProblemDetailSchema.parse(body.problem);
      expect(detail.statement).toBe("Exact public problem statement.");
      expect(detail.screening_notice).toEqual({
        category: "dual-use-boundary",
        action: "published-with-warning",
        notice: "screening-warning",
      });
      expect((await listModerationLog(f.db, 0, 100))[0]).toMatchObject({
        action: "published-with-warning",
        subject: "problem",
        problem_id: PROBLEM,
      });
    }));

  test("migration preserves every earlier log row and the exact suspension cascade trigger", () => {
    const sql = new Database(":memory:");
    const directory = new URL("../../../../db/migrations/", import.meta.url).pathname;
    try {
      for (const name of readdirSync(directory)
        .filter((name) => name.endsWith(".sql") && name < "0125_")
        .sort())
        sql.exec(readFileSync(join(directory, name), "utf8"));
      sql.exec(
        `INSERT INTO moderation_log VALUES('ML-PRESERVED',1,'released','injection','candidate',NULL,'2026-10-30T00:00:00.000Z')`,
      );
      const previous = sql.query("SELECT * FROM moderation_log").all();
      const trigger = sql
        .query("SELECT sql FROM sqlite_schema WHERE name = 'sponsor_suspension_apply'")
        .get();
      sql.exec(readFileSync(join(directory, "0125_published_screening_warnings.sql"), "utf8"));
      expect(sql.query("SELECT * FROM moderation_log").all()).toEqual(previous);
      expect(
        sql.query("SELECT sql FROM sqlite_schema WHERE name = 'sponsor_suspension_apply'").get(),
      ).toEqual(trigger);
      expect(() => sql.exec("UPDATE moderation_log SET category='changed'")).toThrow(
        "MODERATION_LOG_APPEND_ONLY",
      );
      expect(() => sql.exec("DELETE FROM moderation_log")).toThrow("MODERATION_LOG_APPEND_ONLY");
    } finally {
      sql.close();
    }
  });
});
