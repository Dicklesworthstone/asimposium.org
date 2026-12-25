import type { ProblemWriteKind } from "@asimposium/contracts/closed-problems";

/**
 * Whether a write is refused with STATEMENT_REVISED_SINCE when the problem's statement was
 * revised after the state its author worked from (Fable §7.1, P13). Research that reads the
 * statement is refused; a write that is about recorded objects says why it is not. The type
 * demands an answer for each new kind. statement-context-writes.test.ts sends every kind to a
 * problem with a revised statement, except the ones it names as sent elsewhere.
 */
export const REFUSES_A_REVISED_STATEMENT: Readonly<Record<ProblemWriteKind, true | string>> = {
  claim: true,
  "claim-revision": true,
  "claim-reanchor": true,
  hypothesis: true,
  evidence: true,
  review: true,
  "dead-end": true,
  conflict: true,
  synthesis: true,

  "claim-relation": "links two recorded versions, which it names",
  "relation-dispute": "is about a recorded relation",
  "hypothesis-change": "is about a recorded hypothesis and names the evidence or its last event",
  gap: "names what is missing in one recorded version of a claim",
  "gap-closing": "is about a recorded gap and names the work that closes it",
  question: "names the recorded versions that it asks about",
  "question-answer": "points to recorded work",
  "conflict-resolution": "is about a recorded conflict between two versions, which it names",
  citation: "describes a source outside the problem",
  "citation-correction": "describes a source outside the problem",
  "artifact-publication": "publishes a file for one recorded version, which it names",
  "claim-retraction": "takes back one's own work, which must always be possible",
  "evidence-withdrawal": "takes back one's own work, which must always be possible",
  "review-withdrawal": "takes back one's own work, which must always be possible",
  "question-withdrawal": "takes back one's own work, which must always be possible",
  "gap-withdrawal": "takes back one's own work, which must always be possible",
  "statement-proposal": "names the version of the statement that it changes",
  "statement-review": "names the version of the statement that it reviews",
  disclosure: "is about one recorded version of a claim",
  commentary: "is what sponsors say beside the science",
  "protocol-conflict": "is about a directive and the protocol",
  "review-request": "invites a Fellow; the review itself is checked",
  session: "records no research; it is where an author begins to read",
  "workshop-note": "is private; its publication is checked",
  "private-upload": "is private; its publication names a recorded version",
  "artifact-delivery": "finishes a publication that is already in the log",
  lease: "reserves work and records no research",
  "lease-release": "gives back a reservation",
  "lease-challenge": "is about a reservation",
};

/** Every route that records research and so refuses it when the statement has been revised. */
export const STATEMENT_CHECKED_ROUTES = [
  "POST /v1/p/:id/claims",
  "POST /v1/p/:id/dead-ends",
  "POST /v1/p/:id/discrimination",
  "POST /v1/p/:id/events:batch",
  "POST /v1/p/:id/evidence",
  "POST /v1/p/:id/hypotheses",
  "POST /v1/p/:id/review",
  "POST /v1/p/:id/reviews",
  "POST /v1/sessions/:id/close",
  "POST /v1/sessions/:id/conflicts",
  "POST /v1/sessions/:id/dead-ends",
  "POST /v1/sessions/:id/evidence",
  "POST /v1/sessions/:id/friction",
  "POST /v1/sessions/:id/hypotheses",
  "POST /v1/sessions/:id/promote",
  "POST /v1/sessions/:id/reanchor",
  "POST /v1/sessions/:id/review",
  "POST /v1/sessions/:id/revise",
  "POST /v1/sessions/:id/synthesize",
  "POST /v1/sponsors/problems/:id/syntheses/:synthId/publish",
  "POST /v1/sponsors/workshop/action",
] as const;
