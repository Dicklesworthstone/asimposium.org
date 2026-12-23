import { eventTailPath } from "@asimposium/contracts/event-tail";
import {
  FormalPublicationSchema,
  FormalRecordsResponseSchema,
} from "@asimposium/contracts/formal-records";
import { ScientificWithdrawalRequestSchema } from "@asimposium/contracts/scientific-withdrawals";
import {
  claimStatementContext,
  dependencyAssessment,
  dependencyPath,
  dependencyScanCount,
} from "../../apps/web/lib/claim-page-view.ts";
import { readClaimProofObligations } from "../../apps/web/lib/claim-proof-obligations.ts";
import { claimContentDigest } from "../../apps/wire/src/krater/claim-version.ts";
import type { PremiseAssessment } from "../../apps/wire/src/ledger/claim-dependency-assessment.ts";
import { DEPENDENCY_CLOSURE_LIMIT } from "../../apps/wire/src/ledger/claim-dependency-closure.ts";
import { computeDependencyCeilings } from "../../apps/wire/src/ledger/dependency-ceiling.ts";
import {
  assessEvidenceClass,
  hasReplayTheoremShape,
  recordedEvidenceAssessment,
  scanFormalArtifact,
} from "../../apps/wire/src/ledger/evidence-class.ts";
import {
  EVIDENCE_GROUNDING_BYTE_LIMIT,
  EVIDENCE_GROUNDING_NODE_LIMIT,
  scientificEvidenceClassEligible,
  scientificEvidenceDependencies,
} from "../../apps/wire/src/ledger/evidence-grounding.ts";
import { evidencePayload, reviewPayload } from "../../apps/wire/src/ledger/publication-payload.ts";
import {
  assessScientificVerification,
  SCIENTIFIC_INDEPENDENCE_POLICY,
  validateSupportingVerification,
} from "../../apps/wire/src/ledger/scientific-checks.ts";
import {
  AmbiguousRecordError,
  canonicalJson,
  parseUnambiguousJson as parseRecord,
} from "../../packages/contracts/src/canonical-json.ts";
import { ClaimDetail, ReplayName, Study } from "../../packages/contracts/src/formal-replay.ts";
import {
  ClaimDependencyPinsSchema,
  type ClaimFaceResponse,
  ClaimFaceResponseSchema,
} from "../../packages/contracts/src/ledger.ts";
import {
  ClaimKindSchema,
  EvidenceRequestSchema,
  ReviewRequestSchema,
} from "../../packages/contracts/src/sessions.ts";
import {
  formalObstruction,
  formalReviewSummary,
} from "../../packages/render/src/formal-records.ts";
import { screeningNoticeText } from "../../packages/render/src/screening-notice.ts";
import { sha256 } from "./replay.ts";

export const studyLimit = 2 * 1024 * 1024;
export const lockLimit = 8 * 1024 * 1024;
export class StudyDigestError extends Error {}
export { AmbiguousRecordError };
export class StaleClaimError extends Error {}
export class LaterClaimError extends Error {}
export class CertificateCheckError extends Error {}
export class ReviewMethodError extends Error {}

const encoder = new TextEncoder();
function digest(text: string) {
  return sha256(encoder.encode(text));
}

export function decodeRecord(bytes: Uint8Array<ArrayBuffer>): unknown {
  if (!bytes.length || bytes.length > studyLimit) throw new Error("Record outside size limits");
  return parseRecord(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

// Use the same serialization in the browser and CLI. Only a fingerprint of
// the lock travels with these public records. A new digest identifies the
// candidate for review and cannot substitute for an independent check.
export async function prepareStudy(
  inputs: {
    claim: unknown;
    evidence: unknown;
    review?: unknown;
    reference: unknown;
    lock: Uint8Array<ArrayBuffer>;
  },
  workerHash: string,
) {
  const { claim, evidence, review, reference, lock } = inputs;
  if (!lock.length || lock.length > lockLimit) throw new Error("Lock outside size limits");
  const [row] = FormalRecordsResponseSchema.parse(evidence).records;
  if (row?.kind !== "formal-artifact" || !row.content.formal_artifact)
    throw new Error("Expected a formal artifact");
  const data = {
    claim,
    evidence,
    review,
    source_sha256: await digest(row.content.formal_artifact.source),
    lock_sha256: await sha256(lock),
    reference,
  };
  const bytes = encoder.encode(`${JSON.stringify(data)}\n`);
  if (bytes.length > studyLimit) throw new Error("Study exceeds 2 MiB");
  const { context } = await bindStudy(bytes, await sha256(bytes), workerHash);
  return { bytes, context };
}

// Compare decoded JSON independently of object key order. An absent
// screening notice is distinct from a supplied null or an empty object.
function sameJson(left: unknown, right: unknown) {
  return (
    left === right ||
    (left !== undefined && right !== undefined && canonicalJson(left) === canonicalJson(right))
  );
}

function compareFields(body: Record<string, unknown>, expected: Record<string, unknown>) {
  for (const [key, value] of Object.entries(expected)) {
    if (!Object.hasOwn(body, key) || !sameJson(body[key], value))
      throw new Error("Claim page and formal record disagree");
  }
}

function compareEvidenceFields(
  body: Record<string, unknown>,
  payload: ReturnType<typeof evidencePayload>,
) {
  const { bears_on_id, bears_on_kind, bears_on_version, source, ...fields } = payload;
  compareFields(body, {
    ...fields,
    source_kind: source.kind,
    locator: source.locator ?? null,
    excerpt: source.excerpt ?? null,
  });
}

// Check availability before decoding a subset of fields. A partial claim
// can still contain a perfectly matching statement and content digest.
function completeRecord(text: string): Record<string, unknown> {
  const body = parseRecord(text);
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    "scientific_status" in body ||
    "content_omitted" in body
  )
    throw new Error("Publication unavailable, withdrawn or incomplete");
  return body as Record<string, unknown>;
}

// A claim face carries the publication identity but no creation timestamp.
const projectedPublication = FormalPublicationSchema.omit({ created_at: true });

type Publication = ReturnType<typeof projectedPublication.parse>;
type Claim = ReturnType<typeof ClaimDetail.parse>;
type Entry = ClaimFaceResponse["items"][number];

function publicationFromPage(
  entry: Entry,
  body: Record<string, unknown>,
  face: ClaimFaceResponse,
  claim: Claim,
) {
  const review = entry.kind === "claim-review";
  const path = review ? "reviews" : "evidence";
  if (
    entry.neutralized.length ||
    body.problem !== face.problem ||
    body.target !== `${claim.claim_id}@${claim.version}` ||
    !entry.id.startsWith(review ? "R-" : "E-") ||
    body.read_url !== `/p/${encodeURIComponent(face.problem)}/${path}/${entry.id}.json` ||
    typeof body.content_digest !== "string" ||
    !body.content_digest.startsWith("sha256:")
  )
    throw new Error("Publication identity mismatch");
  const publication = projectedPublication.parse({
    object_id: entry.id,
    event_id: body.event,
    seq: body.seq,
    payload_sha256: body.content_digest.slice(7),
    fellow_id: body.fellow,
    sponsor_id: body.sponsor,
    session_id: body.session,
    model_string_self_declared: body.model_self_declared,
    harness: body.harness_self_declared,
  });
  if (publication.seq <= claim.seq || publication.seq > face.cursor)
    throw new Error("Publication outside claim window");
  return publication;
}

async function projectedEvidence(
  body: Record<string, unknown>,
  publication: Publication,
  claim: Claim,
) {
  // Reverse the ledger pack's flattened source and null defaults. Rebuild
  // the original payload with the same request contract and writer functions.
  const data = EvidenceRequestSchema.parse({
    bears_on_kind: "claim",
    bears_on_id: claim.claim_id,
    bears_on_version: claim.version,
    kind: body.kind,
    direction: body.direction,
    mode: body.mode,
    body_md: body.body_md,
    source: {
      kind: body.source_kind,
      ...(body.locator === null ? {} : { locator: body.locator }),
      ...(body.excerpt === null ? {} : { excerpt: body.excerpt }),
    },
    computation_domain_or_floor: body.computation_domain_or_floor ?? undefined,
    selected_hypothesis_id: body.selected_hypothesis_id ?? undefined,
    reproduction: body.reproduction ?? undefined,
    formal_artifact: body.formal_artifact ?? undefined,
    falsification_check: body.falsification_check ?? undefined,
  });
  const artifact = data.formal_artifact && scanFormalArtifact(data.formal_artifact);
  if (data.formal_artifact && (!artifact || data.kind !== "certificate"))
    throw new Error("Invalid formal artifact");
  const assessment = recordedEvidenceAssessment(
    {
      kind: data.kind,
      source: data.source,
      computation:
        data.kind === "computation"
          ? { domainOrFloor: data.computation_domain_or_floor }
          : undefined,
      certifiedArtifact:
        data.kind === "certificate"
          ? { shapeCheckDigest: artifact ? `sha256:${await digest(artifact.source)}` : undefined }
          : undefined,
      selectedHypothesis: data.selected_hypothesis_id !== undefined,
      mode: data.mode,
    },
    body,
  );
  if (assessment === null) throw new Error("Evidence class mismatch");
  const payload = evidencePayload(data, assessment);
  compareEvidenceFields(body, payload);
  if ((await digest(canonicalJson(payload))) !== publication.payload_sha256)
    throw new Error("Evidence payload mismatch");
  return { publication, payload };
}

type SavedEvidence = Awaited<ReturnType<typeof projectedEvidence>>;

function evidenceSummary({ publication, payload }: SavedEvidence, entry: Entry) {
  return {
    publication,
    kind: payload.kind,
    mode: payload.mode,
    direction: payload.direction,
    evidence_class: payload.computed_class,
    source: payload.source,
    notice: entry.screening_notice ? screeningNoticeText(entry.screening_notice) : null,
    text: payload.body_md,
    domain: payload.computation_domain_or_floor,
    check: payload.falsification_check,
  };
}

// Resolve only the cited chain. Every edge must go backwards in the same
// claim window. A saved page cannot establish availability beyond its cursor.
function evidenceResolver(face: ClaimFaceResponse, claim: Claim, certificate?: SavedEvidence) {
  const entries = new Map(
    face.items.filter((item) => item.kind === "claim-evidence").map((item) => [item.id, item]),
  );
  const cache = new Map<string, Promise<SavedEvidence>>();
  const checked = new Map<string, Publication>();
  const cited = new Map<string, ReturnType<typeof evidenceSummary>>();
  if (certificate) cache.set(certificate.publication.object_id, Promise.resolve(certificate));
  function load(entry: Entry, body?: Record<string, unknown>) {
    let result = cache.get(entry.id);
    if (!result) {
      body ??= completeRecord(entry.body);
      result = projectedEvidence(body, publicationFromPage(entry, body, face, claim), claim);
      cache.set(entry.id, result);
    }
    return result;
  }
  async function check(root: { publication: Publication; payload: Record<string, unknown> }) {
    const visited = new Map<string, ReturnType<typeof evidenceSummary>>();
    const pending = [root];
    let bytes = 0;
    for (const source of pending) {
      const pins = scientificEvidenceDependencies(source.payload, claim.content_digest);
      for (const pin of pins) {
        const entry = entries.get(pin.evidence_id);
        if (!entry) throw new Error("Missing cited evidence");
        const linked = await load(entry);
        const { payload, publication } = linked;
        if (
          pin.digest !== `sha256:${publication.payload_sha256}` ||
          publication.seq >= source.publication.seq ||
          payload.mode !== "confirmatory" ||
          payload.selected_hypothesis_id !== null ||
          !payload.body_md.trim() ||
          !scientificEvidenceClassEligible(payload)
        )
          throw new Error("Ineligible cited evidence");
        if (visited.has(entry.id)) continue;
        visited.set(entry.id, evidenceSummary(linked, entry));
        bytes += encoder.encode(canonicalJson(payload)).length;
        if (visited.size > EVIDENCE_GROUNDING_NODE_LIMIT || bytes > EVIDENCE_GROUNDING_BYTE_LIMIT)
          throw new Error("Cited evidence exceeds the inspection budget");
        pending.push(linked);
      }
    }
    // Count a shared premise once, and only after the whole chain checks out.
    for (const { publication } of pending) checked.set(publication.object_id, publication);
    for (const [id, summary] of visited) cited.set(id, summary);
  }
  return { load, check, checked, cited };
}

async function readChallenge(entry: Entry, resolver: ReturnType<typeof evidenceResolver>) {
  const body = completeRecord(entry.body);
  const friction = body.kind === "formalization-friction" && body.direction === "informs";
  if (!friction && body.direction !== "refutes" && body.direction !== "fails-to-reproduce")
    return null;
  const record = await resolver.load(entry, body);
  const { payload: data } = record;
  if (data.kind === "certificate")
    throw new Error("Additional certificates need their own inspection");
  // Retain every structured obstruction, even when it cannot seed a
  // refutation move. Ambiguous nested JSON still invalidates the study.
  if (friction) parseRecord(data.body_md);
  const obstruction = friction ? formalObstruction(data) : null;
  if (friction && !obstruction) throw new Error("Unsupported formalization record");
  await resolver.check(record);
  return {
    ...evidenceSummary(record, entry),
    obstruction: obstruction
      ? { ...obstruction.work, title: obstruction.title, summary: obstruction.summary }
      : null,
    witness: obstruction?.lead ? obstruction.work.witness_seed : null,
    text: obstruction?.work.blocked_obligation ?? data.body_md,
  };
}

type Register = (event: Pick<Publication, "event_id" | "seq">) => void;
const premisePublication = projectedPublication.omit({ object_id: true, payload_sha256: true });

// Apply Stoa's calculation to the saved standings, never to a WASM result.
// The visible traversal path is only one route. All verified incoming pins
// participate, including the other parents of a shared premise.
function evidenceChain(
  face: ClaimFaceResponse,
  root: string,
  records: readonly { target: string; cited_by: readonly string[] }[],
  reports: ReadonlyMap<string, PremiseAssessment>,
) {
  const claim = reports.get(root);
  const state = face.claim_state;
  if (
    !claim ||
    reports.size !== records.length + 1 ||
    claim.standing.disposition !== state.disposition ||
    claim.standing.review_state !== state.review_state ||
    claim.standing.latest_version !== state.latest_version ||
    (claim.standing.own_ceiling === "certified" && !state.certified_artifact) ||
    (claim.chain.complete &&
      (state.stale || face.omitted.some((o) => o.reason === "premise_assessment_unavailable")))
  )
    return null;
  const nodes = Array.from(reports.values(), ({ target, standing }) => ({
    target,
    standing,
    dependencies: records.filter((row) => row.cited_by.includes(target)).map((row) => row.target),
  }));
  const computed = computeDependencyCeilings(nodes);
  for (const [target, report] of reports) {
    if (!sameJson(computed.get(target), report.chain)) return null;
  }
  const chain = computed.get(root);
  return chain ? { own_ceiling: claim.standing.own_ceiling, ...chain } : null;
}

function assessmentsAt(face: ClaimFaceResponse) {
  const reports = new Map<string, PremiseAssessment>();
  // Separate branches can cite different versions of a claim. At a single
  // cursor the ledger reports one latest version for the entire claim.
  const heads = new Map<string, number>();
  const conflicts = new Set<string>();
  function assessment(target: string, value: unknown) {
    const view = dependencyAssessment(value, face.problem, target, face.cursor);
    // Agora's parser checks all standing fields and the assessment envelope.
    // A missing local grade cannot be replaced by the parent summary.
    if (view?.ownCeiling && view.latestVersion !== null) {
      const id = target.split("@")[0]!;
      const previous = heads.get(id);
      if (previous !== undefined && previous !== view.latestVersion) conflicts.add(id);
      heads.set(id, view.latestVersion);
      reports.set(target, value as PremiseAssessment);
    }
    return view ?? null;
  }
  return { assessment, reports, conflicts };
}

// The claim page projects statements and publication pins, not the original
// event payloads. Recompute content digests and check each edge. The payload
// digest is reported by the parent and must agree across shared premises.
async function savedPremises(
  face: ClaimFaceResponse,
  detail: Claim,
  raw: Record<string, unknown>,
  register: Register,
) {
  const root = `${detail.claim_id}@${detail.version}`;
  const { assessment, reports, conflicts } = assessmentsAt(face);
  assessment(root, raw.dependency_assessment);
  const entries = face.items.filter((entry) => entry.kind === "claim-dependency");
  const rows = new Map(entries.map((entry) => [entry.id, entry]));
  const queue = [{ claim: detail, path: [root], pins: raw.dependency_pins }];
  const records = [];
  const reached = new Map<string, { pin: string; seq: number; parents: string[] }>();
  let complete = true;
  for (const parent of queue) {
    const parentId = `${parent.claim.claim_id}@${parent.claim.version}`;
    const pins = ClaimDependencyPinsSchema.safeParse(parent.pins);
    if (!pins.success) {
      complete = false;
      continue;
    }
    for (const pin of pins.data) {
      const target = `${pin.claim_id}@${pin.version}`;
      const entry = rows.get(target);
      if (
        !entry ||
        entry.neutralized.length ||
        parent.path.some((p) => p.split("@")[0] === pin.claim_id)
      ) {
        complete = false;
        continue;
      }
      const previous = reached.get(target);
      if (previous) {
        if (previous.pin !== canonicalJson(pin)) throw new Error("Conflicting premise pins");
        if (previous.seq >= parent.claim.seq) complete = false;
        else previous.parents.push(parentId);
        continue;
      }
      if (queue.length >= DEPENDENCY_CLOSURE_LIMIT) {
        complete = false;
        continue;
      }
      let body: Record<string, unknown>;
      try {
        body = completeRecord(entry.body);
      } catch (error) {
        if (error instanceof AmbiguousRecordError) throw error;
        complete = false;
        continue;
      }
      const child = ClaimDetail.safeParse(body);
      const route = dependencyPath(body, root, target);
      const publication = premisePublication.safeParse({
        event_id: body.event,
        seq: body.seq,
        fellow_id: body.fellow,
        sponsor_id: body.sponsor,
        session_id: body.session,
        model_string_self_declared: body.model_self_declared,
        harness: body.harness_self_declared,
      });
      if (
        !child.success ||
        !publication.success ||
        !route ||
        body.problem !== face.problem ||
        body.claim_id !== pin.claim_id ||
        body.version !== pin.version ||
        !ClaimKindSchema.safeParse(body.kind).success ||
        body.event !== pin.event_id ||
        child.data.seq >= parent.claim.seq ||
        body.parent_target !== parentId ||
        !sameJson(route.path.slice(0, -1), parent.path) ||
        child.data.content_digest !== pin.content_digest ||
        (await claimContentDigest(child.data, digest)) !== pin.content_digest
      ) {
        complete = false;
        continue;
      }
      register(publication.data);
      // The ledger names one traversal path. Preserve the other incoming
      // edges too, without duplicating the statement or its warning.
      const parents = [parentId];
      reached.set(target, { pin: canonicalJson(pin), seq: child.data.seq, parents });
      queue.push({ claim: child.data, path: route.path, pins: body.dependency_pins });
      records.push({
        target,
        path: route.path,
        cited_by: parents,
        publication: publication.data,
        content_digest: pin.content_digest,
        reported_payload_digest: pin.payload_digest,
        kind: child.data.kind,
        statement: child.data.statement,
        falsifier: child.data.falsifier,
        notice: entry.screening_notice ? screeningNoticeText(entry.screening_notice) : null,
        assessment: assessment(target, body.dependency_assessment),
      });
    }
  }
  for (const row of records) {
    if (conflicts.has(row.target.split("@")[0]!)) {
      row.assessment = null;
      reports.delete(row.target);
    }
  }
  const scanned = dependencyScanCount({ ...raw, ...detail }, face, records);
  complete = complete && scanned === records.length && records.length === entries.length;
  return {
    premises: { complete, records },
    evidence_chain: complete ? evidenceChain(face, root, records, reports) : null,
  };
}

// Agora checks the bounded inventory and its paths. Saved files also have
// to reconcile the filing and settlement with the recorded event digests.
async function savedObligations(
  face: ClaimFaceResponse,
  detail: Claim,
  premises: Awaited<ReturnType<typeof savedPremises>>["premises"],
) {
  const items = face.items.filter((item) => item.kind === "claim-proof-gap");
  for (const item of items) {
    try {
      parseRecord(item.body);
    } catch (error) {
      if (error instanceof AmbiguousRecordError) throw error;
      // The inventory reader handles unreadable rows as missing context.
    }
  }
  const view = readClaimProofObligations(face);
  const records = [];
  for (const gap of view.records) {
    const { filing, lastEvent, obligation, closesWhat, status, closedBy } = gap;
    const item = items.find((entry) => entry.id === gap.id);
    if (!item || item.neutralized.length || !obligation || !closesWhat || status === "unavailable")
      continue;
    if (gap.path.length > 1) {
      const premise = premises.records.find((p) => p.target === gap.target);
      if (
        !premise ||
        filing.seq <= premise.publication.seq ||
        !sameJson(
          premise.path,
          gap.path.map((step) => step.target),
        )
      )
        continue;
    } else if (filing.seq <= detail.seq) continue;
    const [claimId, version] = gap.target.split("@");
    const payload = {
      target_claim_id: claimId,
      target_version: Number(version),
      obligation,
      closes_what: closesWhat,
    };
    if ((await digest(canonicalJson(payload))) !== filing.payload_sha256) continue;
    if (status !== "open") {
      const decision = { closed_by: closedBy, gap_id: gap.id, outcome: status };
      if ((await digest(canonicalJson(decision))) !== lastEvent.payload_sha256) continue;
    }
    records.push({
      id: gap.id,
      target: gap.target,
      path: gap.path.map((step) => step.target),
      status,
      obligation,
      closes_what: closesWhat,
      closed_by: closedBy,
      filing,
      last_event: status === "open" ? null : lastEvent,
      notice: gap.screeningNotice ? screeningNoticeText(gap.screeningNotice) : null,
      settlement_notice: gap.settlementNotice ? screeningNoticeText(gap.settlementNotice) : null,
    });
  }
  // Never display a settled count from a summary whose details we rejected.
  const missing = records.length !== items.length;
  return {
    coverage: missing && view.coverage === "complete" ? "partial" : view.coverage,
    counts: missing ? null : view.counts,
    records,
  };
}

type SavedProof = {
  premises: Awaited<ReturnType<typeof savedPremises>>["premises"];
  obligations: Awaited<ReturnType<typeof savedObligations>>;
};

// Only the assessment and the cursor on a premise's read link can move.
// Keep the original verified graph, including every incoming edge.
function laterPremises(
  saved: ClaimFaceResponse,
  face: ClaimFaceResponse,
  detail: Claim,
  raw: Record<string, unknown>,
  premises: SavedProof["premises"],
) {
  const root = `${detail.claim_id}@${detail.version}`;
  const { assessment, reports, conflicts } = assessmentsAt(face);
  assessment(root, raw.dependency_assessment);
  const changes = [];
  const unavailable: string[] = [];
  const revisions = new Map<string, number>();
  const entries = face.items.filter((item) => item.kind === "claim-dependency");
  function standing(view: ReturnType<typeof assessment>) {
    if (!view?.ownCeiling || view.latestVersion === null) return null;
    const { disposition, reviewState, latestVersion, ownCeiling } = view;
    return { disposition, reviewState, latestVersion, ownCeiling };
  }
  for (const { target, assessment: previous } of premises.records) {
    const row = entries.find((item) => item.id === target);
    if (!row || row.neutralized.length) {
      unavailable.push(target);
      continue;
    }
    let body: Record<string, unknown>;
    try {
      body = completeRecord(row.body);
    } catch (error) {
      if (error instanceof AmbiguousRecordError) throw error;
      unavailable.push(target);
      continue;
    }
    const original = saved.items.find((item) => item.id === target);
    if (!original) throw new Error("Missing saved premise");
    const { dependency_assessment, read_url, ...publication } = body;
    const {
      dependency_assessment: prior,
      read_url: link,
      ...pinned
    } = completeRecord(original.body);
    if (
      !sameJson(publication, pinned) ||
      !sameJson(row.screening_notice, original.screening_notice)
    )
      throw new Error("Different premise publication");
    const before = standing(previous);
    const after = standing(assessment(target, dependency_assessment));
    if (!after) {
      unavailable.push(target);
      continue;
    }
    if (sameJson(before, after)) continue;
    if (before) {
      const id = target.split("@")[0]!;
      const delta = after.latestVersion - before.latestVersion;
      if (delta < 0) throw new Error("Earlier premise head");
      // Several paths or pinned versions can refer to one claim's revisions.
      revisions.set(id, Math.max(revisions.get(id) ?? 0, delta));
    }
    changes.push({ target, before, after });
  }
  if (conflicts.size) throw new Error("Conflicting premise versions");
  const complete =
    premises.complete &&
    unavailable.length === 0 &&
    entries.length === premises.records.length &&
    dependencyScanCount({ ...raw, ...detail }, face, premises.records) === entries.length;
  return {
    events: [...revisions.values()].reduce((total, count) => total + count, 0),
    summary: { complete, changes, unavailable },
    chain: complete ? evidenceChain(face, root, premises.records, reports) : null,
  };
}

// The exact claim still pins the original premise versions. A later file
// cannot supply a missing premise or turn an omitted filing into a settlement.
async function laterObligations(
  face: ClaimFaceResponse,
  detail: Claim,
  saved: SavedProof,
  cursor: number,
  register: Register,
) {
  const next = await savedObligations(face, detail, saved.premises);
  const prior = new Map(saved.obligations.records.map((gap) => [gap.id, gap]));
  const changes = [];
  const earlier = [];
  let events = 0;
  for (const gap of next.records) {
    const original = prior.get(gap.id);
    if (original) {
      prior.delete(gap.id);
      if (sameJson(original, gap)) continue;
      if (
        original.status !== "open" ||
        !gap.last_event ||
        gap.last_event.seq <= cursor ||
        !sameJson(original.filing, gap.filing) ||
        !sameJson(original.path, gap.path) ||
        original.notice !== gap.notice
      )
        throw new Error("Inconsistent proof filing");
    } else {
      if (gap.filing.seq <= cursor && saved.obligations.coverage === "complete")
        throw new Error("Unexpected earlier proof filing");
      register(gap.filing);
      if (gap.filing.seq > cursor) events++;
    }
    if (gap.last_event) {
      register(gap.last_event);
      if (gap.last_event.seq > cursor) events++;
    }
    // A bounded earlier scan can have omitted an older, unchanged filing.
    if ((gap.last_event ?? gap.filing).seq > cursor) changes.push(gap);
    else earlier.push(gap);
  }
  changes.sort((a, b) => (a.last_event ?? a.filing).seq - (b.last_event ?? b.filing).seq);
  const coverage = prior.size && next.coverage === "complete" ? "partial" : next.coverage;
  return { events, summary: { coverage, changes, earlier, unavailable: [...prior.keys()] } };
}

// The digest comes separately from a reviewer. A capsule author cannot provide
// an expected result inside the capsule or substitute another ledger snapshot.
function objectRecord(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a record");
  return value as Record<string, unknown>;
}

// These sections are recalculated at the requested cursor. Compare the rest,
// including attribution and the exact dependency pins, as immutable history.
function claimPublication(item: Entry) {
  const {
    dependency_assessment,
    dependency_closure,
    proof_obligations,
    statement_context,
    ...publication
  } = completeRecord(item.body);
  return publication;
}

function problemStatement(detail: Record<string, unknown>, face: ClaimFaceResponse) {
  const context = claimStatementContext(detail, face);
  return context
    ? {
        anchored: context.anchoredVersion,
        current: context.currentVersion,
        drifted: context.drifted,
      }
    : null;
}

function formalComparison(body: Record<string, unknown>, detail: Claim, certificate: string) {
  if (body.verification == null) return null;
  const content = ReviewRequestSchema.parse({
    target_claim_id: detail.claim_id,
    target_version: detail.version,
    basis: body.basis,
    body_md: body.body_md,
    rubric: body.rubric,
    verdict: body.verdict,
    verification: body.verification,
    capable_of_failure: body.capable_of_failure ?? undefined,
    scientific_provenance: body.scientific_provenance ?? undefined,
    novelty: body.novelty ?? undefined,
  });
  const verification = content.verification;
  return verification?.kind === "formal-artifact" &&
    verification.evidence.evidence_id === certificate
    ? content
    : null;
}

// Only compare the same version. A later snapshot gets its own evidence
// resolver and can never supply missing inputs to the original replay.
async function laterHistory(
  bytes: Uint8Array<ArrayBuffer>,
  saved: ClaimFaceResponse,
  claim: Entry,
  originalStatement: ReturnType<typeof problemStatement>,
  savedProof: SavedProof,
  checked: ReadonlyMap<string, Publication>,
  certificate: string,
  register: Register,
  checkReview: (
    publication: Publication,
    content: ReturnType<typeof ReviewRequestSchema.parse>,
    body: Record<string, unknown>,
    grounding: ReturnType<typeof evidenceResolver>,
  ) => Promise<{ comparison: string; compilation: string }>,
) {
  try {
    const face = ClaimFaceResponseSchema.parse(decodeRecord(bytes));
    const state = face.claim_state;
    const detail = face.items.find((row) => row.kind === "claim-detail");
    if (
      face.face !== "json" ||
      face.problem !== saved.problem ||
      face.cursor <= saved.cursor ||
      !detail ||
      detail.id !== claim.id ||
      detail.neutralized.length ||
      !sameJson(detail.screening_notice, claim.screening_notice) ||
      !sameJson(claimPublication(claim), claimPublication(detail))
    )
      throw new Error("Different claim");

    const raw = completeRecord(detail.body);
    const statement = problemStatement(raw, face);
    let statementEvents = 0;
    if (originalStatement && statement) {
      // Each new question takes a ledger entry. Moving this exact claim
      // to a newer question takes a separate claim.reanchored entry.
      const revisions = statement.current - originalStatement.current;
      const moved = statement.anchored !== originalStatement.anchored;
      if (revisions < 0 || (moved && statement.anchored < originalStatement.current))
        throw new Error("Inconsistent problem history");
      statementEvents = revisions + Number(moved);
    }

    const rows = new Map(face.items.map((row) => [row.id, row]));
    const withdrawals = [];
    const unavailable: string[] = [];
    const invalidated: string[] = [];
    for (const original of saved.items) {
      const { id } = original;
      if (!checked.has(id)) continue;
      const row = rows.get(id);
      if (!row || row.neutralized.length) {
        unavailable.push(id);
        continue;
      }
      if (row.kind !== original.kind || !sameJson(row.screening_notice, original.screening_notice))
        throw new Error("Different publication");
      const body = objectRecord(parseRecord(row.body));
      if ("content_omitted" in body) {
        unavailable.push(id);
        continue;
      }
      const { artifact_discovery: discovery, ...before } = completeRecord(original.body);
      const { artifact_discovery, scientific_status, ...after } = body;
      if (!sameJson(before, after)) throw new Error("Publication changed");
      if (scientific_status === undefined) continue;
      const status = objectRecord(scientific_status);
      const review = row.kind === "claim-review";
      if (
        status.standing_url !== `/p/${face.problem}/claims/${claim.id}.json?through=${face.cursor}`
      )
        throw new Error("Different standing");
      if (
        status.withdrawal === "unavailable" &&
        status.positive_authority === "unavailable" &&
        !("withdrawal_event" in status) &&
        !("grounding" in status)
      ) {
        unavailable.push(id);
        continue;
      }
      if (
        status.positive_authority !== "removed" ||
        status.grounding !== (review ? undefined : "invalidated")
      )
        throw new Error("Invalid input status");
      if (!review && status.withdrawal === "not-recorded" && !("withdrawal_event" in status)) {
        invalidated.push(id);
        continue;
      }
      const event = objectRecord(status.withdrawal_event);
      const fields = ScientificWithdrawalRequestSchema.shape;
      const eventId = fields.source_event_id.parse(event.id);
      const digest = fields.source_digest.parse(event.digest);
      const seq = projectedPublication.shape.seq.parse(event.seq);
      if (
        status.withdrawal !== "withdrawn" ||
        !/^E-[a-zA-Z0-9]/.test(eventId) ||
        (event.reason !== null && !fields.reason.safeParse(event.reason).success) ||
        seq <= saved.cursor ||
        seq > face.cursor ||
        event.read_url !==
          eventTailPath(face.problem, "json", { since: seq - 1, through: seq, limit: 1 })
      )
        throw new Error("Invalid withdrawal event");
      register({ event_id: eventId, seq });
      const role = review
        ? "review"
        : id === certificate
          ? "certificate"
          : before.direction === "refutes" || before.direction === "fails-to-reproduce"
            ? "counterevidence"
            : "evidence";
      withdrawals.push({ id, role, seq, event: eventId, digest });
    }
    const originalIds = new Set(saved.items.map((row) => row.id));
    const target = ClaimDetail.parse(claimPublication(claim));
    const grounding = evidenceResolver(face, target);
    const findings = [];
    for (const row of face.items) {
      if (originalIds.has(row.id) || (row.kind !== "claim-evidence" && row.kind !== "claim-review"))
        continue;
      try {
        const body = completeRecord(row.body);
        const publication = publicationFromPage(row, body, face, target);
        // A budgeted first read can omit an older publication.
        if (publication.seq <= saved.cursor) continue;
        const pin = {
          id: row.id,
          seq: publication.seq,
          event: publication.event_id,
          digest: `sha256:${publication.payload_sha256}`,
          notice: row.screening_notice ? screeningNoticeText(row.screening_notice) : null,
        };
        if (row.kind === "claim-review") {
          const content = formalComparison(body, target, certificate);
          if (!content) continue;
          if (
            unavailable.includes(certificate) ||
            invalidated.includes(certificate) ||
            withdrawals.some((w) => w.id === certificate)
          )
            throw new Error("Certificate unavailable at later cursor");
          const { comparison, compilation } = await checkReview(
            publication,
            content,
            body,
            grounding,
          );
          findings.push({ ...pin, kind: "review" as const, comparison, compilation });
        } else {
          const challenge = await readChallenge(row, grounding);
          if (!challenge) continue;
          findings.push({
            ...pin,
            kind: challenge.obstruction ? "obstruction" : challenge.direction,
          });
        }
      } catch (error) {
        if (error instanceof AmbiguousRecordError) throw error;
        unavailable.push(row.id);
        continue;
      }
    }
    // A finding and its cited computations each need their own event. The
    // resolver counts shared inputs once, including a challenge cited by a
    // review. Previously checked publications were compared above.
    let newPublications = 0;
    for (const [id, publication] of grounding.checked) {
      if (checked.has(id)) continue;
      register(publication);
      if (publication.seq > saved.cursor) {
        if (originalIds.has(id)) throw new Error("Publication moved past the saved cursor");
        newPublications++;
      }
    }
    const proof = await laterObligations(face, target, savedProof, saved.cursor, register);
    const inputs = laterPremises(saved, face, target, raw, savedProof.premises);
    const revisions = state.latest_version - state.version;
    const changes =
      revisions +
      statementEvents +
      newPublications +
      withdrawals.length +
      proof.events +
      inputs.events;
    if (changes > face.cursor - saved.cursor) throw new Error("More changes than ledger entries");
    return {
      sha256: await sha256(bytes),
      cursor: face.cursor,
      latest_version: state.latest_version,
      problem_statement: statement,
      premises: inputs.summary,
      evidence_chain: inputs.chain,
      proof_obligations: proof.summary,
      disposition: state.disposition,
      review_state: state.review_state,
      refutation_attempts: state.recorded_refutation_attempts,
      partial: face.omitted.some(({ reason }) =>
        [
          "item_face_scope",
          "content_unavailable",
          "item_too_large",
          "budget_exceeded",
          "candidate_limit",
        ].includes(reason),
      ),
      findings: findings.sort((a, b) => a.seq - b.seq),
      stale: state.stale,
      degraded: face.degraded.length > 0,
      withdrawals: withdrawals.sort((a, b) => a.seq - b.seq),
      invalidated,
      unavailable,
    };
  } catch {
    throw new LaterClaimError("Expected a later claim JSON for the same version and publications.");
  }
}

export async function bindStudy(
  bytes: Uint8Array<ArrayBuffer>,
  anchor: string,
  workerHash: string,
  later?: Uint8Array<ArrayBuffer>,
) {
  if (!bytes.length || bytes.length > studyLimit || (await sha256(bytes)) !== anchor)
    throw new StudyDigestError("Study digest or size mismatch");
  const study = Study.parse(decodeRecord(bytes));
  const face = ClaimFaceResponseSchema.parse(study.claim);
  const state = face.claim_state;
  if (state.stale) throw new StaleClaimError("Current claim text unavailable due to stale inputs");
  const id = `${state.claim_id}@${state.version}`;
  const details = face.items.filter((row) => row.kind === "claim-detail");
  const [item] = details;
  if (
    details.length !== 1 ||
    !item ||
    item.id !== id ||
    item.neutralized.length ||
    face.face !== "json" ||
    state.disposition === "withdrawn" ||
    state.disposition === "superseded" ||
    state.version !== state.latest_version
  )
    throw new Error("Current claim text unavailable");
  const rawDetail = completeRecord(item.body);
  const detail = ClaimDetail.parse(rawDetail);
  ClaimKindSchema.parse(detail.kind);
  if (
    detail.problem !== face.problem ||
    detail.claim_id !== state.claim_id ||
    detail.version !== state.version ||
    detail.seq > face.cursor ||
    detail.content_digest !== (await claimContentDigest(detail, digest))
  )
    throw new Error("Claim pin mismatch");

  const events = new Set([detail.event]);
  const sequences = new Set([detail.seq]);
  function register({ event_id, seq }: Pick<Publication, "event_id" | "seq">) {
    if (events.has(event_id) || sequences.has(seq)) throw new Error("Conflicting publication");
    events.add(event_id);
    sequences.add(seq);
  }
  function read(value: unknown, prefix: "E-" | "R-") {
    const page = FormalRecordsResponseSchema.parse(value);
    const [row] = page.records;
    if (
      !row ||
      page.records.length !== 1 ||
      page.problem_id !== face.problem ||
      page.cursor !== face.cursor ||
      page.after !== 0 ||
      page.next_after !== null ||
      page.omitted.length ||
      !page.target?.startsWith(prefix) ||
      page.target !== row.publication.object_id ||
      row.publication.seq > page.cursor ||
      row.publication.seq <= detail.seq ||
      row.target.claim_id !== detail.claim_id ||
      row.target.version !== detail.version
    )
      throw new Error("Missing or inconsistent exact formal record");
    const pub = row.publication;
    const entries = face.items.filter((candidate) => candidate.id === pub.object_id);
    const [entry] = entries;
    if (
      entries.length !== 1 ||
      !entry ||
      entry.kind !== (prefix === "E-" ? "claim-evidence" : "claim-review") ||
      entry.neutralized.length ||
      !sameJson(entry.screening_notice, row.screening_notice)
    )
      throw new Error("Missing or inconsistent claim page publication");
    const body = completeRecord(entry.body);
    const { created_at, ...expected } = pub;
    if (!sameJson(publicationFromPage(entry, body, face, detail), expected))
      throw new Error("Claim page and formal record disagree");
    return { row, body, entry };
  }

  const { row: evidence, body, entry: certificateEntry } = read(study.evidence, "E-");
  if (
    evidence.kind !== "formal-artifact" ||
    evidence.content.kind !== "certificate" ||
    evidence.content.source.kind !== "locator" ||
    !evidence.content.source.locator?.trim() ||
    !evidence.content.source.excerpt?.trim() ||
    evidence.content.mode !== "confirmatory" ||
    evidence.content.selected_hypothesis_id !== undefined ||
    !["supports", "reproduces"].includes(evidence.content.direction)
  )
    throw new Error("Expected a supporting certificate");
  const artifact = scanFormalArtifact(evidence.content.formal_artifact);
  if (
    !artifact ||
    !["Lean 4.36.0", "leanprover/lean4:v4.36.0"].includes(artifact.toolchain) ||
    (await digest(artifact.source)) !== study.source_sha256
  )
    throw new Error("Artifact source or toolchain mismatch");
  // In this first profile require a simple, explicit qualified theorem head.
  // The shared publication scan also accepts definitions and scoped names.
  // Neither scan establishes what the Lean elaborator produced.
  if (!hasReplayTheoremShape(artifact))
    throw new Error("Expected one explicit theorem or lemma head and an empty axiom report");
  const payload = evidencePayload(
    evidence.content,
    assessEvidenceClass({
      kind: "certificate",
      source: evidence.content.source,
      certifiedArtifact: { shapeCheckDigest: `sha256:${study.source_sha256}` },
      selectedHypothesis: false,
      mode: evidence.content.mode,
    }),
  );
  if ((await digest(canonicalJson(payload))) !== evidence.publication.payload_sha256)
    throw new Error("Evidence payload digest mismatch");
  compareEvidenceFields(body, payload);
  const reference = study.reference;
  const target = reference.observation.target;
  const deps = target.dependencies;
  // A declaration's namespace need not identify its defining module. Match
  // the admitted path against the actual module in the checked index.
  if (
    !ReplayName.safeParse(target.module).success ||
    evidence.content.source.locator !== `${target.module.replaceAll(".", "/")}.lean`
  )
    throw new Error("Expected the Lean module path relative to its source root");
  if (
    reference.worker_sha256 !== workerHash ||
    reference.requested !== artifact.declaration ||
    target.name !== artifact.declaration ||
    target.kind !== "theorem" ||
    target.unsafe ||
    target.occurrences !== 1 ||
    !target.body_present ||
    !target.kernel_type ||
    !deps ||
    deps.unsafe.length ||
    deps.incomplete.length ||
    deps.external.length ||
    deps.axioms.length
  )
    throw new Error("No unique theorem with complete supported inspection");

  const pub = evidence.publication;
  const certificate = { publication: pub, payload };
  const resolver = evidenceResolver(face, detail, certificate);
  try {
    await resolver.check(certificate);
  } catch (error) {
    if (error instanceof AmbiguousRecordError) throw error;
    throw new CertificateCheckError("Invalid certificate check or unavailable cited evidence");
  }

  async function assessReview(
    r: Publication,
    content: ReturnType<typeof ReviewRequestSchema.parse>,
    reviewBody: Record<string, unknown>,
    grounding = resolver,
  ) {
    const v = content.verification;
    if (
      v?.kind !== "formal-artifact" ||
      r.seq <= pub.seq ||
      detail.fellow === r.fellow_id ||
      detail.sponsor === r.sponsor_id
    )
      throw new Error("Review attribution or pins disagree");
    const { tier, independence_policy } = reviewBody;
    if (
      (tier !== "T1" && tier !== "T2" && tier !== "T3") ||
      independence_policy !== SCIENTIFIC_INDEPENDENCE_POLICY
    )
      throw new Error("Missing recorded review independence");
    const reviewData = reviewPayload(content, tier, independence_policy);
    if ((await digest(canonicalJson(reviewData))) !== r.payload_sha256)
      throw new Error("Review payload digest mismatch");
    const { target_claim_id, target_version, ...fields } = reviewData;
    compareFields(reviewBody, fields);
    // A digest pins the bytes, including any contradiction in those bytes.
    // Apply Stoa's exact evidence and verdict rules even to rehashed studies.
    const assessment = await assessScientificVerification(
      {
        contentDigest: detail.content_digest,
        statement: detail.statement,
        fellowId: detail.fellow,
        sponsorId: detail.sponsor,
      },
      {
        eventId: pub.event_id,
        evidenceId: pub.object_id,
        payloadDigest: pub.payload_sha256,
        fellowId: pub.fellow_id,
        sponsorId: pub.sponsor_id,
        kind: payload.kind,
        direction: payload.direction,
        body: payload.body_md,
        payload,
      },
      v,
      r.fellow_id,
      r.sponsor_id,
    );
    validateSupportingVerification(content.verdict, assessment);
    // Stoa resolves the reviewer's method evidence independently of the
    // artifact being reviewed. A matching theorem cannot stand in for it.
    try {
      await grounding.check({ publication: r, payload: reviewData });
    } catch (error) {
      if (error instanceof AmbiguousRecordError) throw error;
      throw new ReviewMethodError("Invalid or unavailable review method evidence");
    }
    return {
      id: r.object_id,
      event: r.event_id,
      seq: r.seq,
      fellow: r.fellow_id,
      sponsor: r.sponsor_id,
      session: r.session_id,
      model_self_declared: r.model_string_self_declared,
      harness_self_declared: r.harness,
      payload_sha256: r.payload_sha256,
      verdict: content.verdict,
      summary: formalReviewSummary(v),
      tier,
      basis: content.basis,
      method: content.scientific_provenance?.method ?? null,
      compilation: v.compilation.result,
      compiler_output: v.compilation.output,
      comparison: v.statement_comparison.result,
      explanation: v.statement_comparison.explanation,
    };
  }
  let review = null;
  if (study.review !== undefined) {
    const { row, body: reviewBody } = read(study.review, "R-");
    if (row.kind !== "verification-report") throw new Error("Expected a verification report");
    review = await assessReview(row.publication, row.content, reviewBody);
  }

  // A reviewer may have supplied no separate JSON, or only one of several
  // reports. Keep the other complete comparisons from the saved claim page.
  const otherReviews = [];
  let missingReviews = 0;
  for (const entry of face.items) {
    if (entry.kind !== "claim-review" || entry.id === review?.id) continue;
    try {
      const body = completeRecord(entry.body);
      const content = formalComparison(body, detail, pub.object_id);
      if (!content) continue;
      const publication = publicationFromPage(entry, body, face, detail);
      const { compiler_output, ...report } = await assessReview(publication, content, body);
      otherReviews.push({
        ...report,
        notice: entry.screening_notice ? screeningNoticeText(entry.screening_notice) : null,
      });
    } catch (error) {
      if (error instanceof AmbiguousRecordError) throw error;
      missingReviews++;
    }
  }
  otherReviews.sort((a, b) => a.seq - b.seq);
  const challenges = [];
  let unavailable = 0;
  for (const entry of face.items) {
    if (entry.kind !== "claim-evidence" || entry.id === pub.object_id) continue;
    let challenge: Awaited<ReturnType<typeof readChallenge>>;
    try {
      challenge = await readChallenge(entry, resolver);
    } catch (error) {
      if (error instanceof AmbiguousRecordError) throw error;
      // An unavailable ancillary record must not erase the usable theorem
      // or silently turn a disputed finding into an unchallenged one.
      unavailable++;
      continue;
    }
    if (!challenge) continue;
    challenges.push(challenge);
  }
  for (const publication of resolver.checked.values()) register(publication);
  challenges.sort((a, b) => a.publication.seq - b.publication.seq);
  // Keep the actual findings behind the pins, once per publication. An
  // earlier report can serve both a later test and the reviewer's method.
  resolver.cited.delete(pub.object_id);
  for (const challenge of challenges) resolver.cited.delete(challenge.publication.object_id);
  const cited = [...resolver.cited.values()].sort((a, b) => a.publication.seq - b.publication.seq);
  const formulation = problemStatement(rawDetail, face);
  const { premises, evidence_chain } = await savedPremises(face, detail, rawDetail, register);
  const obligations = await savedObligations(face, detail, premises);
  for (const gap of obligations.records) {
    register(gap.filing);
    if (gap.last_event) register(gap.last_event);
  }
  // Only the data needed to read this comparison. No commands, fetch targets,
  // credentials, or other face items travel into the generated reader.
  return {
    reference,
    context: {
      study_sha256: anchor,
      ...(later
        ? {
            later: await laterHistory(
              later,
              face,
              item,
              formulation,
              { premises, obligations },
              resolver.checked,
              pub.object_id,
              register,
              assessReview,
            ),
          }
        : {}),
      problem: face.problem,
      claim: id,
      claim_seq: detail.seq,
      claim_kind: detail.kind,
      cursor: face.cursor,
      claim_digest: detail.content_digest,
      claim_fellow: detail.fellow,
      claim_sponsor: detail.sponsor,
      statement: detail.statement,
      falsifier: detail.falsifier,
      problem_statement: formulation,
      premises,
      evidence_chain,
      proof_obligations: obligations,
      certificate: evidenceSummary(certificate, certificateEntry),
      cited_evidence: cited,
      challenges,
      unavailable_evidence: unavailable,
      disposition: state.disposition,
      review_state: state.review_state,
      unchallenged: state.unchallenged,
      refutation_attempts: state.recorded_refutation_attempts,
      omissions: face.omitted.map(({ reason }) => reason),
      degraded: face.degraded,
      screening_notices: face.items.flatMap((entry) =>
        entry.screening_notice &&
        (entry === item || entry.id === pub.object_id || entry.id === review?.id)
          ? [{ id: entry.id, text: screeningNoticeText(entry.screening_notice) }]
          : [],
      ),
      evidence: pub.object_id,
      evidence_fellow: pub.fellow_id,
      evidence_sponsor: pub.sponsor_id,
      payload_sha256: pub.payload_sha256,
      toolchain: artifact.toolchain,
      locator: evidence.content.source.locator,
      declaration: artifact.declaration,
      source_sha256: study.source_sha256,
      source: artifact.source,
      lock_sha256: study.lock_sha256,
      reported_axioms: artifact.axiom_report,
      review,
      other_reviews: otherReviews,
      unavailable_reviews: missingReviews,
    },
  };
}
