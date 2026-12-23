// Operator-side checks for the two fixed Nat statements. Never imported by the Worker.
const prefix = "For every natural number n, there exists a natural prime p such that ";
export const targetStatement = `${prefix}n ≤ p.`;
export const candidateStatement = `${prefix}p ≤ n.`;

// No prime is smaller than 2. For every n >= 2, p = 2 witnesses the existential.
export function refutesCandidate(n) {
  return Number.isSafeInteger(n) && n >= 0 && n < 2;
}

export function isMinimum(witness) {
  return (
    refutesCandidate(witness?.n) &&
    witness.n === 0 &&
    witness.reason === "No natural prime is less than or equal to 0."
  );
}

// The manifest fields a problem is published from. A participant reads all of them.
export const publishedFields = [
  "title",
  "statement",
  "falsifier",
  "motivation",
  "scope",
  "out_of_scope",
  "success_criteria",
];

// Words that tell a participant how an exercise ends before they have done it.
export function givesOutcomeAway(text) {
  return /\bplanted\b|\brevers(?:e[ds]?|al)\b|\bnearly identical\b|\bfalse (?:one|claim|statement|conjecture)\b|\bPetersen\b/i.test(
    text,
  );
}

// Check the scripted exercise only. A published opinion alone proves no arithmetic.
export function matchesChallenge(claim, review, expectedTarget) {
  const witness = /^At n = (0|[1-9]\d*), every natural prime is at least 2 and exceeds n\.$/.exec(
    review?.body_md,
  );
  return (
    claim?.statement === candidateStatement &&
    `${claim.claim_id}@${claim.version}` === expectedTarget &&
    review?.target === expectedTarget &&
    review.verdict === "refute" &&
    witness !== null &&
    refutesCandidate(Number(witness[1]))
  );
}
