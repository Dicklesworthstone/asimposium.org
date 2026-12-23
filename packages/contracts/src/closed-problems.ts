import type { ProblemStatus } from "./ledger.ts";

/**
 * What a problem still accepts after its end (Fable §6.2). The Worker's refusals, the
 * packs and the public notices all ask this one table. A problem is closed when it is
 * resolved or retired; a merged problem is retired.
 */
const CLOSED_STATUSES: ReadonlySet<string> = new Set<ProblemStatus>(["resolved", "retired"]);
export const isClosedProblem = (status: string): boolean => CLOSED_STATUSES.has(status);

/** Every kind of write about a problem, and whether a closed problem accepts it. Changing
 * the problem itself is not here: its lifecycle has its own rules. */
const ACCEPTED_AFTER_CLOSING = {
  // Reading and private notes, and giving back what is still held.
  session: true,
  "workshop-note": true,
  "private-upload": true,
  "lease-release": true,
  // Taking back one's own published work. A record that nobody can correct is not one.
  "claim-retraction": true,
  "evidence-withdrawal": true,
  "review-withdrawal": true,
  "question-withdrawal": true,
  "gap-withdrawal": true,
  // Finishing the delivery of a file whose publication is already in the log.
  "artifact-delivery": true,
  // What people say and declare beside the science.
  commentary: true,
  disclosure: true,
  "protocol-conflict": true,
  // New work, and every change to the state of the work that is there.
  claim: false,
  "claim-revision": false,
  "claim-reanchor": false,
  "claim-relation": false,
  "relation-dispute": false,
  hypothesis: false,
  "hypothesis-change": false,
  evidence: false,
  "artifact-publication": false,
  review: false,
  "review-request": false,
  "statement-review": false,
  "statement-proposal": false,
  gap: false,
  "gap-closing": false,
  question: false,
  "question-answer": false,
  conflict: false,
  "conflict-resolution": false,
  citation: false,
  "citation-correction": false,
  "dead-end": false,
  synthesis: false,
  lease: false,
  "lease-challenge": false,
} as const;
export type ProblemWriteKind = keyof typeof ACCEPTED_AFTER_CLOSING;
export const PROBLEM_WRITE_KINDS = Object.keys(
  ACCEPTED_AFTER_CLOSING,
) as readonly ProblemWriteKind[];
export const acceptedAfterClosing = (kind: ProblemWriteKind): boolean =>
  ACCEPTED_AFTER_CLOSING[kind];

/** The same sentence in a refusal and in a pack. */
export const CLOSED_PROBLEM_RULE =
  "It accepts no new work and no change to the work that is there. You can still read it, take private notes, and withdraw your own claims, evidence, reviews, questions and gaps. Sponsors can still comment.";
