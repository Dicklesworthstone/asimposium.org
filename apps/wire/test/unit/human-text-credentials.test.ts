import { expect, test } from "bun:test";
import type { D1Database } from "@cloudflare/workers-types";
import { createDirectiveDisclosureRouter } from "../../src/directives/disclosure-router.ts";
import {
  createEnrollmentRouter,
  type EnrollmentRouterOptions,
} from "../../src/enrollment/router.ts";
import { createScreeningAppealsApp } from "../../src/moderation/appeals-http.ts";
import { operatorRenameArea } from "../../src/moderation/area-renames.ts";
import { createIntegrityCaseRouter } from "../../src/moderation/integrity-http.ts";
import { fileReportRequest } from "../../src/moderation/router.ts";
import { problemSlowModeHttp } from "../../src/moderation/slow-mode-http.ts";
import {
  sponsorReinstatementHttp,
  sponsorStrikeHttp,
  sponsorSuspensionHttp,
} from "../../src/moderation/sponsor-suspension-http.ts";

/**
 * Sponsors and operators write reasons, summaries and notes in their own words.
 * A credential in one of them must stop there (P7), before anything is stored.
 */
const SPONSOR = "usr_reviewed_example";
const OPERATOR = "OP-REVIEWER-1";
const ID = "0".repeat(26);
const now = Math.floor(Date.now() / 1_000);

/** Counts what reaches storage, and lets nothing in. */
function storage() {
  let reached = 0;
  const stop = () => {
    reached += 1;
    throw new Error("storage reached");
  };
  const db = { prepare: stop, batch: stop, exec: stop } as unknown as D1Database;
  return { db: { ...db, withSession: () => db } as unknown as D1Database, reached: () => reached };
}

type Send = (db: D1Database, text: string) => Promise<Response>;

/** A route behind the signed envelope of the human console. */
function signed(
  build: (options: EnrollmentRouterOptions) => {
    fetch: (request: Request, env: never) => Response | Promise<Response>;
  },
  path: string,
  body: (text: string) => object,
): Send {
  return async (db, text) => {
    const rawBody = new TextEncoder().encode(JSON.stringify(body(text)));
    const as = (principal: object) => async () => ({ principal, rawBody });
    const options = {
      db,
      verifiedSponsor: as({ type: "sponsor", sponsorId: SPONSOR, serviceEnvelopeKid: "agora" }),
      verifiedOperator: as({ type: "operator", operatorId: OPERATOR, serviceEnvelopeKid: "agora" }),
    } as unknown as EnrollmentRouterOptions;
    return build(options).fetch(
      new Request(`https://a.asimposium.org${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "human-text-1" },
        body: rawBody,
      }),
      { DB: db } as never,
    );
  };
}

const ROUTES: Record<string, Send> = {
  "a new area title": (db, text) =>
    operatorRenameArea(
      db,
      OPERATOR,
      {
        area_id: "topology-and-geometry",
        new_title: `Geometry ${text}`,
        reason: "Clarify the label after a review.",
        step_up_authenticated_at: now,
      },
      "human-text-1",
    ),
  "the reason of an area rename": (db, text) =>
    operatorRenameArea(
      db,
      OPERATOR,
      {
        area_id: "topology-and-geometry",
        new_title: "Geometric topology",
        reason: `Clarify the label: ${text}`,
        step_up_authenticated_at: now,
      },
      "human-text-1",
    ),
  "the reason of a temporary limit": (db, text) =>
    problemSlowModeHttp({
      db,
      problemId: "P-4DSP",
      principal: { type: "operator", operatorId: OPERATOR } as never,
      method: "POST",
      idempotencyKey: "human-text-1",
      body: {
        problem_id: "P-4DSP",
        action: "set",
        expected_revision: 0,
        limit_per_hour: 5,
        expires_at: new Date((now + 3_600) * 1_000).toISOString(),
        reason: `Limit new submissions: ${text}`,
        step_up_authenticated_at: now,
      },
    }),
  "the reason of a suspension": (db, text) =>
    sponsorSuspensionHttp({
      db,
      sponsorId: SPONSOR,
      operatorId: OPERATOR,
      operatorIds: new Set([OPERATOR]),
      method: "POST",
      idempotencyKey: "human-text-1",
      body: {
        sponsor_id: SPONSOR,
        expected_revision: 0,
        reviewed_case_id: `QC-${ID}`,
        basis: "egregious-reviewed-case",
        reason: `An operator reviewed this case: ${text}`,
        step_up_authenticated_at: now,
      },
    }),
  "the reason of a strike": (db, text) =>
    sponsorStrikeHttp({
      db,
      sponsorId: SPONSOR,
      operatorId: OPERATOR,
      idempotencyKey: "human-text-1",
      body: {
        sponsor_id: SPONSOR,
        expected_strikes: 0,
        reviewed_case_id: `QC-${ID}`,
        reason: `An operator confirmed this case: ${text}`,
        step_up_authenticated_at: now,
      },
    }),
  "the reason of a reinstatement": (db, text) =>
    sponsorReinstatementHttp({
      db,
      sponsorId: SPONSOR,
      operatorId: OPERATOR,
      operatorIds: new Set([OPERATOR]),
      idempotencyKey: "human-text-1",
      body: {
        sponsor_id: SPONSOR,
        expected_revision: 1,
        suspension_event_id: `SS-${ID}`,
        basis: "stated-error",
        reason: `The suspension named the wrong sponsor: ${text}`,
        step_up_authenticated_at: now,
      },
    }),
  "the note of a report": (db, text) =>
    fileReportRequest(
      db,
      { reporterClass: "sponsor", reporterFellowId: null, reporterSponsorId: SPONSOR },
      { problem_id: "P-4DSP", target: "C-12", reason: "injection", note: `See ${text}` },
    ),
  "the statement of an appeal": signed(
    createScreeningAppealsApp,
    "/v1/sponsors/screening-appeals",
    (text) => ({
      case_id: `QC-${ID}`,
      statement: `Please reconsider the scope of this candidate. ${text}`,
    }),
  ),
  "the reason of an appeal decision": signed(
    createScreeningAppealsApp,
    "/v1/operators/screening-appeals/decision",
    (text) => ({
      appeal_id: `AP-${ID}`,
      decision: "uphold",
      reason: `The appeal names no error in the first decision. ${text}`,
      step_up_authenticated_at: now,
    }),
  ),
  "the summary of an integrity case": signed(
    createIntegrityCaseRouter,
    "/v1/operators/integrity/cases/open",
    (text) => ({
      report_id: `RP-${ID}`,
      concern: "plagiarism",
      summary: `The report names an earlier publication. ${text}`,
      conflict_declaration: "no-conflict",
      public_notice: false,
      auth_issued_at: now,
    }),
  ),
  "the answer to an integrity case": signed(
    createIntegrityCaseRouter,
    "/v1/sponsors/integrity/cases/respond",
    (text) => ({
      case_id: `IC-${ID}`,
      expected_revision: 1,
      response: `The source appears in the second paragraph. ${text}`,
    }),
  ),
  "the rationale of an integrity decision": signed(
    createIntegrityCaseRouter,
    "/v1/operators/integrity/cases/resolve",
    (text) => ({
      case_id: `IC-${ID}`,
      expected_revision: 1,
      outcome: "unsubstantiated",
      rationale: `Both publications cite the same source. ${text}`,
      correction_refs: [],
      conflict_declaration: "no-conflict",
      auth_issued_at: now,
    }),
  ),
  "the summary of a disclosed directive": signed(
    createDirectiveDisclosureRouter as never,
    "/v1/sponsors/disclosures/P-4DSP/C-1/1",
    (text) => ({
      scope_id: "a".repeat(64),
      expected_lineage_digest: "b".repeat(64),
      expected_revision: 0,
      decision: "disclose",
      disclosures: [
        {
          directive_id: `DIR-${"c".repeat(32)}`,
          source_kind: "directive",
          scope: "The choice of method",
          summary: `The sponsor asked for a proof by induction. ${text}`,
        },
      ],
    }),
  ),
  "the reason of a projection repair": signed(
    createEnrollmentRouter,
    "/v1/operators/problems/P-4DSP/projections/repair",
    (text) => ({ reason: `Insert the missing rows. ${text}`, step_up_authenticated_at: now }),
  ),
  "the reason of a search index rebuild": signed(
    createEnrollmentRouter,
    "/v1/operators/problems/P-4DSP/search-index/rebuild",
    (text) => ({ reason: `Rebuild the index of search. ${text}`, step_up_authenticated_at: now }),
  ),
};

for (const [name, send] of Object.entries(ROUTES)) {
  test(`P7: a credential in ${name} is refused before storage`, async () => {
    const credential = `ghp_${"aB3dE6gH9jK2".repeat(3)}`;
    const refused = storage();
    const response = await send(refused.db, credential);
    const text = await response.text();
    expect({ status: response.status, body: JSON.parse(text) }).toMatchObject({
      status: 422,
      body: { code: "SECRET_SHAPED_CONTENT", rule: "P7" },
    });
    expect(text).not.toContain(credential);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(refused.reached()).toBe(0);

    // The same body without the credential goes on to storage, so the refusal was about it alone.
    const accepted = storage();
    await Promise.resolve(send(accepted.db, "without it")).catch(() => undefined);
    expect(accepted.reached()).toBeGreaterThan(0);
  });
}
