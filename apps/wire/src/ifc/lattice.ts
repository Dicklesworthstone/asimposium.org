/**
 * Worker-side boundary-scoped hybrid IFC enforcement (M-05 / zar1).
 *
 * Re-exports the single audited product-lattice module from `@asimposium/render`
 * and binds the Worker's fail-closed HTTP responder (`500 IFC_LABEL_MISSING`,
 * 0 body bytes, logging only `item_id` + `sink`) plus Seams (b) and (c).
 */

import { IfcViolationError, readIfcTag, runtimeFlowsTo } from "@asimposium/render";

export {
  assertPackActionIntegrityIfc,
  assertPackCandidateIfc,
  type ConfidentialityFlowsTo,
  copyLabeled,
  type DeclassifyJustification,
  declassify,
  type EndorseJustification,
  endorse,
  type FlowsTo,
  flowToSink,
  IFC_CONFIDENTIALITY_RANK,
  IFC_INTEGRITY_RANK,
  type IfcConfidentiality,
  type IfcIntegrity,
  type IfcRuntimeTag,
  IfcViolationError,
  type IntegrityFlowsTo,
  isValidIfcTag,
  type Labeled,
  labelCandidates,
  labelValue,
  readIfcTag,
  runtimeFlowsTo,
  stampIfcTag,
} from "@asimposium/render";

const FORBIDDEN_SCREENING_REFUSAL_KEYS = new Set([
  "category_score_bands",
  "raw_scores",
  "detector_prompt",
  "eValue",
  "logE",
  "l1_fp_eprocess",
  "l2_fn_sentinel",
  "ledger_class",
]);

/**
 * Fail-closed 500 IFC_LABEL_MISSING response: 0 body bytes, logs ONLY
 * item_id and sink name (never private payloads, prompts, or secrets).
 */
export function ifcViolationResponse(error: IfcViolationError): Response {
  console.error("[ifc] boundary violation blocked", {
    code: error.code,
    item_id: error.itemId,
    sink: error.sink,
  });
  return new Response(null, {
    status: 500,
    headers: {
      "x-asimp-error-code": error.code,
      "cache-control": "private, no-store",
    },
  });
}

/**
 * Seam (b): Workshop -> public/outbox/embeddings guard (O(1) Symbol check).
 * Refuses any outbox job without a label, with a malformed one, or with one
 * that is not Public. `labelOutboxRow` gives the label.
 */
export function assertPublicOutboxEgress(
  job: { readonly id?: unknown; readonly event_id?: unknown; readonly kind?: unknown },
  sink = "outbox-do:public-egress",
): void {
  const itemId =
    typeof job.event_id === "string"
      ? job.event_id
      : job.id !== undefined
        ? String(job.id)
        : "outbox-job";
  let tag: ReturnType<typeof readIfcTag>;
  try {
    tag = readIfcTag(job);
  } catch {
    throw new IfcViolationError(itemId, sink);
  }
  if (tag === undefined || !runtimeFlowsTo(tag, "Public", "UntrustedFloor")) {
    throw new IfcViolationError(itemId, sink);
  }
}

/**
 * Seam (c): ADR-18 screening oracle -> HTTP refusal egress guard.
 * Refuses a body that nobody labelled, any ScreeningOracle/WorkshopPrivate-tagged
 * value in it OR forbidden detector score / e-process keys from serializing into
 * an HTTP refusal body.
 */
export function assertScreeningRefusalEgress(
  payload: unknown,
  itemId = "screening-refusal",
  sink = "screening-http-refusal",
): void {
  const seen = new Set<unknown>();
  const inspect = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    let tag: ReturnType<typeof readIfcTag>;
    try {
      tag = readIfcTag(node);
    } catch {
      throw new IfcViolationError(itemId, sink);
    }
    if (tag === undefined && node === payload) throw new IfcViolationError(itemId, sink);
    if (tag !== undefined && !runtimeFlowsTo(tag, "Public", "UntrustedFloor")) {
      throw new IfcViolationError(itemId, sink);
    }
    if (Array.isArray(node)) {
      for (const entry of node) inspect(entry);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_SCREENING_REFUSAL_KEYS.has(key)) {
        throw new IfcViolationError(itemId, sink);
      }
      inspect(value);
    }
  };
  inspect(payload);
}
