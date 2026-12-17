import type { EvidenceRequest, ReviewRequest } from "@asimposium/contracts";
import type { EvidenceAssessment } from "./evidence-class.ts";

// The event digest covers the write envelope, including computed fields.
// Formal records expose the request and attribution separately. Use the same
// field selection and null defaults when reconciling a saved publication.
export function evidencePayload(data: EvidenceRequest, assessment: EvidenceAssessment) {
  return {
    bears_on_id: data.bears_on_id,
    bears_on_kind: data.bears_on_kind,
    bears_on_version: data.bears_on_version ?? null,
    body_md: data.body_md,
    coercion_flags: assessment.flags,
    computation_domain_or_floor: data.computation_domain_or_floor ?? null,
    computed_class: assessment.class,
    direction: data.direction,
    falsification_check: data.falsification_check ?? null,
    formal_artifact: data.formal_artifact ?? null,
    kind: data.kind,
    mode: data.mode,
    reproduction: data.reproduction ?? null,
    selected_hypothesis_id: data.selected_hypothesis_id ?? null,
    source: data.source,
  };
}

export function reviewPayload(data: ReviewRequest, tier: string, independencePolicy: string) {
  return {
    basis: data.basis,
    body_md: data.body_md,
    capable_of_failure: data.capable_of_failure ?? null,
    scientific_provenance: data.scientific_provenance ?? null,
    independence_policy: independencePolicy,
    verification: data.verification ?? null,
    rubric: data.rubric,
    target_claim_id: data.target_claim_id,
    target_version: data.target_version,
    tier,
    verdict: data.verdict,
    // Only novelty reviews carry this block.
    ...(data.novelty === undefined ? {} : { novelty: data.novelty }),
  };
}
