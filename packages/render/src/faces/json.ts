/**
 * The structured agent face (Fable ADR-5: JSON is canonical for machines).
 *
 * Key order is stable by construction (`stableStringify` sorts recursively), so
 * two renders of one projection are byte-identical regardless of how the
 * composer built its objects.
 */

import { stableStringify } from "../canonical.ts";
import type { PreparedProjection } from "../prepare.ts";

export function renderJsonFace(prepared: PreparedProjection): string {
  const body = {
    schema: prepared.schema,
    face: "json",
    kind: prepared.kind,
    ...(prepared.session === undefined ? {} : { session: prepared.session }),
    ...(prepared.provenance === undefined ? {} : { provenance: prepared.provenance }),
    problem: prepared.problem,
    profile: prepared.profile,
    cursor: prepared.cursor,
    ...(prepared.budget_tokens === undefined
      ? {}
      : {
          budget_tokens: prepared.budget_tokens,
          tokens_estimate: prepared.tokens_estimate,
        }),
    fingerprint: prepared.fingerprint,
    title: prepared.title,
    preamble: prepared.preamble,
    ...(prepared.has_famous_guardrail === undefined
      ? {}
      : { has_famous_guardrail: prepared.has_famous_guardrail }),
    ...(prepared.claim_state === undefined ? {} : { claim_state: prepared.claim_state }),
    ...(prepared.problem_status === undefined ? {} : { problem_status: prepared.problem_status }),
    ...(prepared.roster === undefined ? {} : { roster: prepared.roster }),
    items: prepared.items.map((item) => ({
      kind: item.kind,
      id: item.id,
      scope: item.scope,
      untrusted: item.untrusted,
      why_included: item.why_included,
      ...(item.tokens === undefined ? {} : { tokens: item.tokens }),
      body: item.body,
      ...(item.screening_notice === undefined ? {} : { screening_notice: item.screening_notice }),
      neutralized: item.neutralized.map((finding) => ({
        marker: finding.marker,
        count: finding.count,
      })),
    })),
    omitted: prepared.omitted,
    next_actions: prepared.next_actions,
    degraded: prepared.degraded,
    ...(prepared.viewer === undefined ? {} : { viewer: prepared.viewer }),
    ...(prepared.promotion_budget === undefined
      ? {}
      : { promotion_budget: prepared.promotion_budget }),
  };
  // Emit single-line canonical JSON for `pack` projections (Fable §16.1 / M-04):
  // still recursively key-sorted via `stableStringify` with a trailing newline,
  // avoiding indent whitespace overhead on every cached agent turn.
  return `${stableStringify(body, prepared.kind === "pack" ? 0 : 2)}\n`;
}
