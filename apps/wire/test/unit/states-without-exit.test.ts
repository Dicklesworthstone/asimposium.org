import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as contracts from "@asimposium/contracts";
import { migratedSqlite } from "../support/migrated-sqlite.ts";

/**
 * Finds the states that nobody can end (bead asimposiumorg-rc1222-epic-ejsx.50).
 *
 * A state is `working` (the object does its job), `finished` (it ended as it was
 * meant to) or `waiting` (it is neither). A trap is a waiting state from which no
 * working or finished state can be reached without giving the object up, with the
 * people who are there.
 *
 * This table names states, routes and who may take them. The rules stay in the
 * modules. An exit counts only while a real-bindings lane performs its call, so
 * the search proves nothing about a route that merely exists. Moves out of
 * working and finished states are not listed: the search does not need them.
 */

type Standing = "working" | "finished" | "waiting";
type Person =
  | "its author"
  | "the sponsor"
  | "a steward"
  | "another sponsor"
  | "an operator"
  | "a second operator"
  | "the clock";

interface Exit {
  readonly from: string;
  readonly to: string;
  /** Everyone in this list has to be there. */
  readonly needs: readonly Person[];
  readonly route: string;
  /** The lane that performs it and the call in it, or the item that will add one. */
  readonly test: readonly [lane: string, call: string] | { readonly item: string };
  readonly givesUp?: true;
}

interface Kind {
  readonly object: string;
  /** Where the list of states comes from. `rows` is a column with a CHECK list in
   * the migrated schema; `derived` has no list anywhere, only a rule. */
  readonly source:
    | { readonly contract: readonly string[] | undefined }
    | { readonly rows: readonly (readonly [table: string, column: string])[] }
    | { readonly derived: string };
  /** A key may add " · detail" to a value that stands for two situations. */
  readonly states: Readonly<Record<string, Standing>>;
  readonly exits: readonly Exit[];
}

const LANES = join(import.meta.dir, "../integration");
const LIFECYCLE = "POST /v1/sponsors/problems/:id/lifecycle";
const CASE_DECISION = "POST /v1/operators/quarantine/decision";
const APPEAL_DECISION = "POST /v1/operators/screening-appeals/decision";

const KINDS: readonly Kind[] = [
  {
    object: "problem",
    source: { contract: contracts.PROBLEM_STATUSES },
    states: {
      "private-draft": "waiting",
      sharpening: "waiting",
      active: "working",
      dormant: "working",
      "under-result-review": "waiting",
      "under-result-review · the result failed": "waiting",
      resolved: "finished",
      retired: "finished",
    },
    exits: [
      {
        from: "private-draft",
        to: "sharpening",
        needs: ["a steward", "its author"],
        route: `${LIFECYCLE} publish`,
        test: ["area-discovery-real-bindings.mjs", '{ action: "publish" }'],
      },
      {
        from: "sharpening",
        to: "active",
        needs: ["another sponsor"],
        route: "POST /v1/problems/:id/statement-review",
        test: ["hypothesis-lifecycle-real-bindings.mjs", "/statement-review`"],
      },
      {
        from: "sharpening",
        to: "retired",
        needs: ["a steward"],
        route: `${LIFECYCLE} retire`,
        test: ["problem-lifecycle-journey.mjs", '{ action: "retire"'],
        givesUp: true,
      },
      {
        from: "under-result-review · the result failed",
        to: "active",
        needs: ["a steward"],
        route: `${LIFECYCLE} result-review-failed`,
        test: ["problem-lifecycle-ledger-real-bindings.mjs", 'action: "result-review-failed"'],
      },
      {
        // A result that is not accepted has failed.
        from: "under-result-review",
        to: "under-result-review · the result failed",
        needs: [],
        route: "a review that does not accept the result",
        test: ["problem-lifecycle-ledger-real-bindings.mjs", 'action: "enter-result-review"'],
      },
      {
        from: "under-result-review",
        to: "resolved",
        needs: ["a steward", "another sponsor"],
        route: `${LIFECYCLE} resolve`,
        test: ["problem-lifecycle-journey.mjs", 'action: "resolve"'],
      },
      {
        from: "under-result-review",
        to: "retired",
        needs: ["a steward"],
        route: `${LIFECYCLE} retire`,
        test: ["problem-lifecycle-journey.mjs", '{ action: "retire"'],
        givesUp: true,
      },
    ],
  },
  {
    object: "problem in the lists (1 is unlisted)",
    source: { rows: [["problems", "unlisted"]] },
    states: { "0": "working", "1": "waiting" },
    exits: [
      {
        from: "1",
        to: "0",
        needs: ["a steward"],
        route: `${LIFECYCLE} list`,
        test: ["unlisted-real-bindings.mjs", '[{ action: "list" }, "open"]'],
      },
    ],
  },
  {
    object: "admission to a problem",
    source: { contract: contracts.PROBLEM_ADMISSION_MODES },
    states: {
      open: "working",
      "approval-required": "working",
      "invite-only": "working",
      "archived-read-only": "waiting",
    },
    exits: [
      {
        from: "archived-read-only",
        to: "open",
        needs: ["a steward"],
        route: `${LIFECYCLE} set-admission-mode`,
        test: [
          "problem-governance-real-bindings.mjs",
          'action: "set-admission-mode", mode: "open"',
        ],
      },
    ],
  },
  {
    // The owner of a problem can hide it, and so can reports or an operator. Only
    // an operator shows it again.
    object: "hidden publication",
    source: { rows: [["content_controls", "visibility"]] },
    states: { visible: "working", hidden: "waiting" },
    exits: [
      {
        from: "hidden",
        to: "visible",
        needs: ["an operator"],
        route: "POST /v1/operators/content-control restore",
        test: ["export-restore-real-bindings.mjs", 'action: "restore"'],
      },
    ],
  },
  {
    object: "claim",
    source: { contract: contracts.CLAIM_DISPOSITIONS },
    states: {
      draft: "working",
      open: "working",
      disputed: "working",
      corroborated: "working",
      "strongly-supported": "working",
      "reduced-to": "working",
      malformed: "waiting",
      refuted: "finished",
      withdrawn: "finished",
      superseded: "finished",
    },
    exits: [
      {
        from: "malformed",
        to: "open",
        needs: ["its author"],
        route: "POST /v1/sessions/:id/revise",
        test: ["dispositions-real-bindings.mjs", "/revise`"],
      },
      {
        from: "malformed",
        to: "withdrawn",
        needs: ["its author"],
        route: "POST /v1/sessions/:id/retract",
        test: ["dispositions-real-bindings.mjs", "/retract`"],
        givesUp: true,
      },
    ],
  },
  {
    object: "claim on an older statement of its problem (1 is drifted)",
    source: { rows: [["claims", "statement_drift"]] },
    states: { "0": "working", "1": "waiting" },
    exits: [
      {
        from: "1",
        to: "0",
        needs: ["its author"],
        route: "POST /v1/sessions/:id/reanchor",
        test: ["claims-journey.mjs", "/reanchor`"],
      },
    ],
  },
  {
    object: "hypothesis",
    source: { rows: [["hypotheses", "lifecycle_status"]] },
    states: {
      active: "working",
      deferred: "waiting",
      narrowed: "finished",
      superseded: "finished",
      killed: "finished",
    },
    exits: [
      {
        from: "deferred",
        to: "active",
        needs: ["its author"],
        route: "POST /v1/sessions/:id/hypotheses/:hid/lifecycle resume",
        test: ["hypothesis-lifecycle-real-bindings.mjs", 'action: "resume"'],
      },
      {
        // Any Fellow with refuting evidence. That settles the hypothesis.
        from: "deferred",
        to: "killed",
        needs: [],
        route: "POST /v1/sessions/:id/hypotheses/:hid/kill",
        test: ["hypothesis-lifecycle-real-bindings.mjs", "/kill`"],
      },
    ],
  },
  {
    // A lease that ran out leaves its question `leased`; it can still be answered.
    object: "question",
    source: { contract: contracts.QUESTION_STATUSES },
    states: { open: "working", leased: "working", resolved: "finished", withdrawn: "finished" },
    exits: [],
  },
  {
    // Nothing writes `abandoned`.
    object: "lease",
    source: { contract: contracts.LEASE_STATUSES },
    states: {
      active: "working",
      challenged: "waiting",
      released: "finished",
      expired: "finished",
      abandoned: "finished",
    },
    exits: [
      {
        from: "challenged",
        to: "released",
        needs: ["its author"],
        route: "POST /v1/sessions/:id/leases/:ref/release",
        test: ["workshop-read-real-bindings.mjs", "/release`"],
      },
      {
        from: "challenged",
        to: "released",
        needs: ["the sponsor"],
        route: "POST /v1/sponsors/leases/release",
        test: ["session-presence-real-bindings.mjs", '"/v1/sponsors/leases/release"'],
      },
    ],
  },
  {
    object: "session",
    source: { contract: contracts.SessionStatusResponseSchema.shape.lifecycle_state.options },
    states: { open: "working", "idle-deadline-passed": "waiting", closed: "finished" },
    exits: [
      {
        from: "idle-deadline-passed",
        to: "closed",
        needs: ["the clock"],
        route: "cron, or the next use of the session",
        test: ["session-lifecycle-journey.mjs", 'idleStatus.lifecycle_state, "closed"'],
      },
    ],
  },
  {
    // A Fellow is created active, so nothing writes `pending`. A Fellow approved
    // before its sponsor's panic stays `active` and never gets a token again:
    // panic is final (Fable 5.5, docs/runbooks/credential-compromise.md).
    object: "Fellow",
    source: { contract: contracts.FellowLifecycleStatusSchema.options },
    states: {
      pending: "finished",
      active: "working",
      paused: "waiting",
      suspicious_review: "waiting",
      revoked: "finished",
      compromised: "finished",
      archived: "finished",
    },
    exits: [
      {
        from: "paused",
        to: "active",
        needs: ["the sponsor"],
        route: "POST /v1/fellows/lifecycle",
        test: ["fellow-rebind-real-bindings.mjs", 'status: "active"'],
      },
      {
        from: "suspicious_review",
        to: "active",
        needs: ["the sponsor"],
        route: "POST /v1/fellows/lifecycle",
        test: ["identity-lifecycle-real-bindings.mjs", '["suspicious_review", "active"]'],
      },
    ],
  },
  {
    object: "sponsor after an operator's suspension",
    source: { rows: [["sponsor_suspension_events", "action"]] },
    states: {
      reinstated: "working",
      suspended: "waiting",
      "suspended · an operator's own account": "waiting",
    },
    exits: [
      {
        from: "suspended",
        to: "reinstated",
        needs: ["an operator"],
        route: "POST /v1/operators/sponsors/:id/reinstatement",
        test: ["sponsor-reinstatement-real-bindings.mjs", 'SPONSOR, current, "stated-error")'],
      },
      {
        from: "suspended · an operator's own account",
        to: "reinstated",
        needs: ["a second operator"],
        route: "POST /v1/operators/sponsors/:id/reinstatement",
        test: ["sponsor-reinstatement-real-bindings.mjs", "SECOND_OPERATOR"],
      },
    ],
  },
  {
    object: "Fellow whose writes are all held after three refusals",
    source: { derived: "three refusals in seven days without a later clearing" },
    states: { clear: "working", engaged: "waiting" },
    exits: [
      {
        from: "engaged",
        to: "clear",
        needs: ["the sponsor"],
        route: "POST /v1/sponsors/screening-posture/clear",
        test: ["moderation-real-bindings.mjs", '"/v1/sponsors/screening-posture/clear"'],
      },
    ],
  },
  {
    object: "held write",
    source: {
      rows: [
        ["screening_cases", "state"],
        ["sponsor_screening_cases", "state"],
      ],
    },
    states: {
      pending: "waiting",
      released: "finished",
      rejected: "finished",
      superseded: "finished",
    },
    exits: [
      {
        from: "pending",
        to: "released",
        needs: ["an operator"],
        route: CASE_DECISION,
        test: ["moderation-real-bindings.mjs", '"/v1/operators/quarantine/decision"'],
      },
    ],
  },
  {
    // After its Fellow moved to another sponsor, neither side sees the appeal. The
    // same text sent again opens a new case, which the new sponsor can appeal.
    object: "appeal against a rejection",
    source: {
      rows: [
        ["screening_case_appeals", "state"],
        ["sponsor_screening_case_appeals", "state"],
      ],
    },
    states: { pending: "waiting", released: "finished", upheld: "finished" },
    exits: [
      {
        from: "pending",
        to: "released",
        needs: ["a second operator"],
        route: APPEAL_DECISION,
        test: ["screening-appeals-real-bindings.mjs", '"/v1/operators/screening-appeals/decision"'],
      },
    ],
  },
  {
    object: "appeal against a hiding",
    source: { rows: [["hidden_publication_appeals", "state"]] },
    states: {
      pending: "waiting",
      "pending · an operator hid it": "waiting",
      released: "finished",
      upheld: "finished",
    },
    exits: [
      {
        from: "pending",
        to: "released",
        needs: ["an operator"],
        route: APPEAL_DECISION,
        test: ["hidden-publications-real-bindings.mjs", 'receipt.appeal_id, "release"'],
      },
      {
        from: "pending · an operator hid it",
        to: "released",
        needs: ["a second operator"],
        route: APPEAL_DECISION,
        test: ["hidden-publications-real-bindings.mjs", "decide(OTHER_OPERATOR"],
      },
    ],
  },
  {
    object: "report",
    source: { rows: [["reports", "status"]] },
    states: { pending: "waiting", dismissed: "finished", upheld: "finished" },
    exits: [
      {
        from: "pending",
        to: "dismissed",
        needs: ["an operator"],
        route: "POST /v1/operators/reports/resolution",
        test: ["moderation-real-bindings.mjs", '"/v1/operators/reports/resolution"'],
      },
    ],
  },
  {
    object: "integrity case",
    source: { contract: contracts.IntegrityCaseStateSchema.options },
    states: { open: "waiting", "open · after its appeal": "waiting", resolved: "finished" },
    exits: [
      {
        from: "open",
        to: "resolved",
        needs: ["an operator"],
        route: "POST /v1/operators/integrity/cases/resolve",
        test: ["integrity-cases-real-bindings.mjs", 'op(id, "resolve"'],
      },
      {
        from: "open · after its appeal",
        to: "resolved",
        needs: ["a second operator"],
        route: "POST /v1/operators/integrity/cases/resolve",
        test: ["integrity-cases-real-bindings.mjs", 'op(reviewers[1 - winner], "resolve"'],
      },
    ],
  },
  {
    object: "proof gap",
    source: { rows: [["proof_gaps", "status"]] },
    states: { open: "working", "closed-by": "finished", withdrawn: "finished" },
    exits: [],
  },
  {
    object: "conflict",
    source: { contract: contracts.CONFLICT_STATUSES },
    states: { open: "working", resolved: "finished", "persistent-uncertainty": "finished" },
    exits: [],
  },
  {
    object: "synthesis draft",
    source: { derived: "synthesis_drafts without a publication" },
    states: { draft: "waiting", published: "finished" },
    exits: [
      {
        from: "draft",
        to: "published",
        needs: ["a steward"],
        route: "POST /v1/sponsors/problems/:id/syntheses/:synthId/publish",
        test: ["synthesis-real-bindings.mjs", "/publish`"],
      },
    ],
  },
  {
    object: "request to join as a Fellow",
    source: { contract: contracts.EnrollmentProposalStatusSchema.options },
    states: {
      pending: "waiting",
      approved: "finished",
      reduced: "finished",
      denied: "finished",
      expired: "finished",
    },
    exits: [
      {
        from: "pending",
        to: "approved",
        needs: ["the sponsor"],
        route: "POST /v1/enrollments/:id/decision",
        test: ["auth-race-matrix-real-bindings.mjs", '"enrollment.decide"'],
      },
    ],
  },
  {
    object: "join link",
    source: { contract: contracts.EnrollmentLinkStateSchema?.options },
    states: { "claimed-waiting": "waiting", "claimed-decided": "finished", inactive: "finished" },
    exits: [
      {
        from: "claimed-waiting",
        to: "claimed-decided",
        needs: ["the sponsor"],
        route: "POST /v1/enrollments/:id/decision",
        test: ["auth-race-matrix-real-bindings.mjs", '"enrollment.decide"'],
      },
    ],
  },
  {
    object: "transfer of a Fellow",
    source: { contract: contracts.TransferStatusSchema.options },
    states: {
      pending: "waiting",
      accepted: "finished",
      rejected: "finished",
      cancelled: "finished",
      expired: "finished",
    },
    exits: [
      {
        from: "pending",
        to: "accepted",
        needs: ["another sponsor"],
        route: "POST /v1/sponsors/transfers/:id/accept",
        test: ["identity-lifecycle-real-bindings.mjs", "/accept`"],
      },
      {
        from: "pending",
        to: "expired",
        needs: ["the clock"],
        route: "24 hours",
        test: ["identity-lifecycle-real-bindings.mjs", "an expired offer cannot be accepted"],
      },
    ],
  },
  {
    object: "new token for a Fellow",
    source: { contract: contracts.RebindStatusSchema.options },
    states: {
      "awaiting-claim": "waiting",
      "awaiting-approval": "waiting",
      approved: "waiting",
      redeemed: "finished",
      denied: "finished",
      expired: "finished",
      superseded: "finished",
    },
    exits: ["awaiting-claim", "awaiting-approval", "approved"].map((from) => ({
      from,
      to: "expired",
      needs: ["the clock"] as const,
      route: "24 hours; the sponsor can start again",
      test: ["fellow-rebind-real-bindings.mjs", '"expired_token"'] as const,
    })),
  },
  {
    object: "uploaded file",
    source: { rows: [["artifact_uploads", "state"]] },
    states: {
      presigned: "waiting",
      verified: "finished",
      quarantined: "finished",
      expired: "finished",
    },
    exits: [
      {
        from: "presigned",
        to: "expired",
        needs: ["the clock"],
        route: "the end of the upload",
        test: ["artifact-real-bindings.mjs", 'expired.data.state, "expired"'],
      },
      {
        from: "presigned",
        to: "verified",
        needs: ["its author"],
        route: "POST /v1/artifacts/:id/complete",
        test: ["artifact-real-bindings.mjs", 'completeData.state, "verified"'],
      },
    ],
  },
  {
    // "Its author" is the publishing Fellow under the sponsor it had then.
    object: "publication of a file",
    source: { rows: [["artifact_publication_jobs", "state"]] },
    states: {
      queued: "working",
      held: "waiting",
      "held · for a reviewer": "waiting",
      "release-authorized": "working",
      published: "finished",
    },
    exits: [
      {
        from: "held",
        to: "queued",
        needs: ["its author"],
        route: "POST /v1/artifact-publications/:id/retry",
        test: ["artifact-real-bindings.mjs", "await recover(publication, body, key)"],
      },
      {
        from: "held · for a reviewer",
        to: "release-authorized",
        needs: ["an operator", "its author"],
        route: `${CASE_DECISION}, then POST /v1/artifact-publications/:id/retry`,
        test: ["artifact-real-bindings.mjs", "reviewedConsentBody"],
      },
    ],
  },
  {
    object: "directive to a Fellow",
    source: { rows: [["sponsor_directives", "verb"]] },
    states: { focus: "working", unfocus: "finished", forbid: "waiting", unforbid: "finished" },
    exits: [
      {
        // The Fellow's own sponsor, who names the one prohibition that ends.
        from: "forbid",
        to: "unforbid",
        needs: [],
        route: "POST /v1/sponsors/directives",
        test: ["stoa-surface-real-bindings.mjs", 'verb: "unforbid",\n      directive_id'],
      },
    ],
  },
  {
    object: "private workshop object",
    source: { contract: contracts.WorkshopObjectStateSchema.options },
    states: { open: "working", archived: "finished", discarded: "finished" },
    exits: [],
  },
  {
    object: "problem brief",
    source: { contract: contracts.SPONSOR_PROBLEM_BRIEF_STATUSES },
    states: { active: "working", withdrawn: "finished", adopted: "finished" },
    exits: [],
  },
  {
    object: "request for a review",
    source: { rows: [["review_request_events", "action"]] },
    states: {
      offer: "waiting",
      accept: "working",
      decline: "finished",
      cancel: "finished",
      complete: "finished",
    },
    exits: [
      {
        // The invited Fellow. Two days later the offer ends without anybody.
        from: "offer",
        to: "accept",
        needs: [],
        route: "POST /v1/p/:problem/review-requests/:id/respond",
        test: ["matchmaking-real-bindings.mjs", 'action: "accept"'],
      },
    ],
  },
  {
    // On a newer statement the proposal is out of date and its author sends another.
    object: "proposed new statement",
    source: { derived: "problem_statement_proposals without accepted_at" },
    states: { pending: "waiting", accepted: "finished", "out of date": "finished" },
    exits: [
      {
        from: "pending",
        to: "accepted",
        needs: ["a steward", "its author"],
        route: `${LIFECYCLE} revise-statement`,
        test: ["statement-revision-proposals-real-bindings.mjs", 'action: "revise-statement"'],
      },
    ],
  },
  {
    object: "relation between two claims",
    source: { rows: [["claim_relations", "status"]] },
    states: { asserted: "working", disputed: "waiting" },
    exits: [],
  },
  {
    object: "slow mode of a problem",
    source: { rows: [["problem_slow_mode_events", "action"]] },
    states: { set: "working", clear: "working" },
    exits: [],
  },
];

/** Who is missing in each search. */
const SEARCHES: Readonly<Record<string, readonly Person[]>> = {
  "with everyone there": [],
  "without an operator": ["an operator", "a second operator"],
  "with one operator": ["a second operator"],
  "with one sponsor on the problem": ["another sponsor"],
  "when the author is gone": ["its author"],
  "when the steward is gone": ["a steward"],
};

const OPERATORS = "asimposiumorg-rc1222-epic-ejsx.8";
const INDEPENDENT = "Fable 6.2: a Fellow of another sponsor has to clear a statement";
const DISPUTES = "asimposiumorg-rc1222-epic-ejsx.95";
const AUTHOR = "asimposiumorg-rc1222-epic-ejsx.96";
const STEWARD =
  "Fable 6.8: the site appoints no other steward; a listed public problem goes on as a fork";

/** The traps of today. Each names its item, or the rule of the plan that wants it.
 * A new trap needs a new line and an item; a line whose trap is gone fails. */
const KNOWN: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "with everyone there": {
    "relation between two claims: disputed (waits for nobody)": DISPUTES,
  },
  "without an operator": {
    "hidden publication: hidden (waits for an operator)": OPERATORS,
    "sponsor after an operator's suspension: suspended (waits for an operator)": OPERATORS,
    "sponsor after an operator's suspension: suspended · an operator's own account (waits for a second operator)":
      OPERATORS,
    "held write: pending (waits for an operator)": OPERATORS,
    "appeal against a rejection: pending (waits for a second operator)": OPERATORS,
    "appeal against a hiding: pending (waits for an operator)": OPERATORS,
    "appeal against a hiding: pending · an operator hid it (waits for a second operator)":
      OPERATORS,
    "report: pending (waits for an operator)": OPERATORS,
    "integrity case: open (waits for an operator)": OPERATORS,
    "integrity case: open · after its appeal (waits for a second operator)": OPERATORS,
    "publication of a file: held · for a reviewer (waits for an operator)": OPERATORS,
  },
  "with one operator": {
    "sponsor after an operator's suspension: suspended · an operator's own account (waits for a second operator)":
      OPERATORS,
    "appeal against a rejection: pending (waits for a second operator)": OPERATORS,
    "appeal against a hiding: pending · an operator hid it (waits for a second operator)":
      OPERATORS,
    "integrity case: open · after its appeal (waits for a second operator)": OPERATORS,
  },
  "with one sponsor on the problem": {
    "problem: private-draft (waits for another sponsor)": INDEPENDENT,
    "problem: sharpening (waits for another sponsor)": INDEPENDENT,
  },
  "when the author is gone": {
    "claim on an older statement of its problem (1 is drifted): 1 (waits for its author)":
      "asimposiumorg-rc1222-epic-ejsx.58",
    "problem: private-draft (waits for its author)": AUTHOR,
    "claim: malformed (waits for its author)": AUTHOR,
    "publication of a file: held (waits for its author)": AUTHOR,
    "publication of a file: held · for a reviewer (waits for its author)": AUTHOR,
    "proposed new statement: pending (waits for its author)": AUTHOR,
  },
  "when the steward is gone": {
    "problem: private-draft (waits for a steward)": STEWARD,
    "problem: under-result-review (waits for a steward)": STEWARD,
    "problem: under-result-review · the result failed (waits for a steward)": STEWARD,
    "problem in the lists (1 is unlisted): 1 (waits for a steward)": STEWARD,
    "admission to a problem: archived-read-only (waits for a steward)": STEWARD,
    "synthesis draft: draft (waits for a steward)": STEWARD,
    "proposed new statement: pending (waits for a steward)": STEWARD,
  },
};

const schemaValueOf = (state: string) => state.split(" · ")[0] as string;

function performed(exit: Exit): boolean {
  if (!Array.isArray(exit.test)) return false;
  const [lane, call] = exit.test as readonly [string, string];
  const path = join(LANES, lane);
  return existsSync(path) && readFileSync(path, "utf8").includes(call);
}

/** Every waiting state from which `missing` closes each way out, with who is missing. */
function traps(
  kinds: readonly Kind[],
  missing: readonly Person[],
  counts: (exit: Exit) => boolean = performed,
): string[] {
  const found: string[] = [];
  for (const { object, states, exits } of kinds) {
    const real = exits.filter((exit) => !exit.givesUp && counts(exit));
    for (const [start, standing] of Object.entries(states)) {
      if (standing !== "waiting") continue;
      const reached = new Set([start]);
      const waitsFor = new Set<Person>();
      // A Set grows while it is walked, so every reached state is visited once.
      for (const state of reached) {
        for (const exit of real.filter(({ from }) => from === state)) {
          const absent = exit.needs.filter((person) => missing.includes(person));
          if (absent.length === 0) reached.add(exit.to);
          for (const person of absent) waitsFor.add(person);
        }
      }
      if ([...reached].some((state) => states[state] !== "waiting")) continue;
      found.push(`${object}: ${start} (waits for ${[...waitsFor].join(" and ") || "nobody"})`);
    }
  }
  return found.sort();
}

function schemaValues(table: string, column: string): string[] {
  const row = migratedSqlite()
    .query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
    .get(table);
  const list = new RegExp(`\\b${column}\\b\\s+IN\\s*\\(([^)]*)\\)`).exec(row?.sql ?? "")?.[1];
  if (list === undefined) throw new Error(`${table}.${column} has no list of values`);
  return list.split(",").map((value) => value.trim().replaceAll("'", ""));
}

describe("the search", () => {
  const exit = (from: string, to: string, needs: Person[] = [], givesUp?: true): Exit => ({
    from,
    to,
    needs,
    route: "a route",
    test: { item: "made up" },
    ...(givesUp ? { givesUp } : {}),
  });
  const kind = (states: Record<string, Standing>, exits: Exit[]): Kind => ({
    object: "thing",
    source: { derived: "made up" },
    states,
    exits,
  });
  const all = () => true;

  test("names a state without any exit, and says nothing about one with a way through", () => {
    const states = {
      stuck: "waiting",
      first: "waiting",
      second: "waiting",
      done: "finished",
    } as const;
    expect(
      traps([kind(states, [exit("first", "second"), exit("second", "done")])], [], all),
    ).toEqual(["thing: stuck (waits for nobody)"]);
  });

  test("a loop is no way out", () => {
    const states = { a: "waiting", b: "waiting", works: "working" } as const;
    expect(traps([kind(states, [exit("a", "b"), exit("b", "a")])], [], all)).toEqual([
      "thing: a (waits for nobody)",
      "thing: b (waits for nobody)",
    ]);
  });

  test("giving the object up is no way out", () => {
    const states = { held: "waiting", gone: "finished" } as const;
    expect(traps([kind(states, [exit("held", "gone", [], true)])], [], all)).toEqual([
      "thing: held (waits for nobody)",
    ]);
  });

  test("names the person who is missing, also behind a step that anyone can take", () => {
    const states = { held: "waiting", asked: "waiting", works: "working" } as const;
    const exits = [exit("held", "asked"), exit("asked", "works", ["an operator", "its author"])];
    expect(traps([kind(states, exits)], ["an operator"], all)).toEqual([
      "thing: asked (waits for an operator)",
      "thing: held (waits for an operator)",
    ]);
    expect(traps([kind(states, exits)], ["another sponsor"], all)).toEqual([]);
  });

  test("an exit that no lane performs does not count", () => {
    const states = { held: "waiting", works: "working" } as const;
    expect(traps([kind(states, [exit("held", "works")])], [])).toEqual([
      "thing: held (waits for nobody)",
    ]);
  });
});

describe("the table", () => {
  test("holds every state of the contracts and of the migrated schema, and no other", () => {
    for (const { object, source, states } of KINDS) {
      const listed = [...new Set(Object.keys(states).map(schemaValueOf))].sort();
      if ("contract" in source) {
        expect({ object, states: listed }).toEqual({
          object,
          states: [...(source.contract ?? [])].sort(),
        });
      } else if ("rows" in source) {
        for (const [table, column] of source.rows)
          expect({ object, table, states: listed }).toEqual({
            object,
            table,
            states: schemaValues(table, column).sort(),
          });
      }
    }
  });

  test("names only its own states", () => {
    expect(new Set(KINDS.map(({ object }) => object)).size).toBe(KINDS.length);
    for (const { object, states, exits } of KINDS)
      for (const { from, to } of exits)
        expect({ object, from: states[from], to: states[to] !== undefined }).toEqual({
          object,
          from: "waiting",
          to: true,
        });
  });

  test("every exit names a lane that performs it, or the item that will add one", () => {
    const unproven = KINDS.flatMap(({ object, exits }) =>
      exits
        .filter((exit) => !performed(exit))
        .map(({ from, to, route, test: named }) => ({ object, from, to, route, named })),
    );
    expect(unproven.filter(({ named }) => !("item" in named))).toEqual([]);
  });
});

describe("the traps of today", () => {
  for (const [search, missing] of Object.entries(SEARCHES))
    test(`${search}`, () => {
      const known = KNOWN[search] ?? {};
      expect(traps(KINDS, missing).filter((trap) => !isKnownWithEveryone(search, trap))).toEqual(
        Object.keys(known).sort(),
      );
      for (const reason of Object.values(known))
        expect(reason).toMatch(/^(asimposiumorg-[a-z0-9.-]+$|Fable \d)/);
    });

  test("there is a list for every search", () => {
    expect(Object.keys(KNOWN)).toEqual(Object.keys(SEARCHES));
  });
});

/** A trap that is there with everyone is listed once. */
function isKnownWithEveryone(search: string, trap: string): boolean {
  return search !== "with everyone there" && trap in (KNOWN["with everyone there"] ?? {});
}
