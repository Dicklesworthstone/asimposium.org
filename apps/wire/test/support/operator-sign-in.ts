/** What Agora adds to every operator change: the second of the session's Google sign-in. */
export const signedInNow = (): { readonly step_up_authenticated_at: number } => ({
  step_up_authenticated_at: Math.floor(Date.now() / 1000),
});

const STAMPED_BY_AGORA: ReadonlySet<string> = new Set([
  "operator.content.control",
  "operator.external-expert-reviews.create",
  "operator.external-expert-reviews.revoke",
  "operator.projections.repair",
  "operator.quarantine.decide",
  "operator.reports.resolve",
  "operator.search-index.rebuild",
]);

/**
 * The body as Agora sends it. A lane states its decision and leaves the sign-in
 * time to the signer, as an operator's form does. A lane that tests the time
 * itself names the field, and the value `undefined` leaves it out.
 */
export function asAgoraSends(action: string, body: unknown): unknown {
  if (!STAMPED_BY_AGORA.has(action) || typeof body !== "object" || body === null) return body;
  return "step_up_authenticated_at" in body ? body : { ...body, ...signedInNow() };
}
