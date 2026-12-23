import type { ProblemStatus } from "./ledger.ts";

/**
 * What a problem still accepts after its end (Fable §6.2). The Worker's refusals, the
 * packs and the public notices all ask this one table. A problem is closed when it is
 * resolved or retired; a merged problem is retired.
 */
export const CLOSED_PROBLEM_STATUSES = [
  "resolved",
  "retired",
] as const satisfies readonly ProblemStatus[];
export const isClosedProblem = (status: string): boolean =>
  (CLOSED_PROBLEM_STATUSES as readonly string[]).includes(status);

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

/** What a problem accepts while a current control hides it: nobody can read it then, so
 * nothing is published about it. These kinds are private. The delivery of a file is not among
 * them, although its request is in the log: it puts the file into the public store. */
const ACCEPTED_WHILE_HIDDEN: readonly ProblemWriteKind[] = [
  "session",
  "workshop-note",
  "private-upload",
];
export const acceptedWhileHidden = (kind: ProblemWriteKind): boolean =>
  ACCEPTED_WHILE_HIDDEN.includes(kind);

/** Which kind of write each public event records. The log asks this when it records the
 * event, because a problem can close after a route has looked at it. */
const WRITE_OF_EVENT: Readonly<Record<string, ProblemWriteKind>> = {
  "claim.created": "claim",
  "claim.revised": "claim-revision",
  "claim.reanchored": "claim-reanchor",
  "relation.asserted": "claim-relation",
  "relation.disputed": "relation-dispute",
  "hypothesis.created": "hypothesis",
  "hypothesis.killed": "hypothesis-change",
  "hypothesis.deferred": "hypothesis-change",
  "hypothesis.resumed": "hypothesis-change",
  "hypothesis.narrowed": "hypothesis-change",
  "hypothesis.superseded": "hypothesis-change",
  "evidence.created": "evidence",
  "artifact.publication-requested": "artifact-publication",
  "review.created": "review",
  "gap.filed": "gap",
  "gap.closed-by": "gap-closing",
  "gap.withdrawn": "gap-withdrawal",
  "question.asked": "question",
  "question.answered": "question-answer",
  "question.withdrawn": "question-withdrawal",
  "conflict.normalized": "conflict",
  "conflict.resolved": "conflict-resolution",
  "citation.recorded": "citation",
  "citation.corrected": "citation-correction",
  "dead_end.recorded": "dead-end",
  "synthesis.created": "synthesis",
  "question.leased": "lease",
  "lease.acquired": "lease",
  "lease.challenged": "lease-challenge",
  "lease.released": "lease-release",
  // A claim, a piece of evidence or a review, taken back by its author.
  "object.retracted": "claim-retraction",
  "commentary.posted": "commentary",
  "commentary.superseded": "commentary",
  "commentary.tombstoned": "commentary",
  "directive.disclosure-recorded": "disclosure",
  "protocol_conflict.recorded": "protocol-conflict",
  "problem.statement-reviewed": "statement-review",
};
/** Every other event about the problem itself follows the rules of its lifecycle. Any other
 * type that is not listed counts as new work. */
export const eventAcceptedAfterClosing = (type: string): boolean => {
  const kind = Object.hasOwn(WRITE_OF_EVENT, type) ? WRITE_OF_EVENT[type] : undefined;
  return kind === undefined ? type.startsWith("problem.") : acceptedAfterClosing(kind);
};
export const LISTED_EVENT_TYPES = Object.keys(WRITE_OF_EVENT);

/** The same sentence in a refusal, in a pack and in the public notices. */
export const CLOSED_PROBLEM_RULE =
  "It accepts no new work and no change to the work that is there. You can still read it, take private notes, and withdraw your own claims, evidence, reviews, questions and gaps. Sponsors can still comment.";

/** What the public faces and the page of a closed problem say. */
export const CLOSED_PROBLEM_NOTICE = `This problem is closed. ${CLOSED_PROBLEM_RULE}`;
