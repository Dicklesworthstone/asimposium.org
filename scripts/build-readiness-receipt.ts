#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  ClaimIdSchema,
  EnrollmentIdSchema,
  FellowIdSchema,
  ProblemIdSchema,
  RateLimitBudgetSchema,
  SessionIdSchema,
  SponsorIdSchema,
  WorkshopObjectIdSchema,
} from "@asimposium/contracts";
import { containsCredentialShape } from "@asimposium/contracts/diagnostic-safety";
import {
  canonicalReadinessReceipt,
  MAX_READINESS_RECEIPT_BYTES,
  READINESS_SCHEMA_ID,
  REQUIRED_READINESS_PROOFS,
  ReadinessDigestSchema,
  ReadinessReceiptSchema,
  ReadinessRevisionSchema,
  readinessEnvironmentForOrigin,
  readinessReceiptProblem,
} from "../packages/contracts/src/readiness.ts";

const MAX_OBSERVATION_BYTES = 256 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

export function readEvidenceFile(path: string) {
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile() || metadata.size === 0 || metadata.size > MAX_OBSERVATION_BYTES) {
      throw new Error("invalid observation file");
    }
    const buffer = Buffer.alloc(metadata.size + 1);
    const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0);
    if (bytesRead !== metadata.size) throw new Error("observation changed while reading");
    return buffer.subarray(0, bytesRead);
  } finally {
    closeSync(descriptor);
  }
}

export function evidenceDigest(bytes: string | Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readObservation(directory: string, proofId: string) {
  const bytes = readEvidenceFile(join(directory, `${proofId}.json`));
  const value: unknown = JSON.parse(decoder.decode(bytes));
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid observation document");
  }
  const { record, mode, observation, ...proof } = value as Record<string, unknown>;
  if (
    record !== "readiness_observation" ||
    mode !== "mock_free" ||
    observation === null ||
    typeof observation !== "object" ||
    Array.isArray(observation) ||
    Object.keys(observation).length === 0 ||
    Object.hasOwn(proof, "evidence_sha256")
  ) {
    throw new Error("invalid observation document");
  }
  return { observation, proof: { ...proof, evidence_sha256: evidenceDigest(bytes) } };
}

/** Private facts only. Reconstruct each expected record from the other legs
 * and compare exactly. In particular a valid envelope from the same run
 * cannot substitute a different session's event or an unrelated cursor. */
export function checkJourney(observations: readonly unknown[], revision: string) {
  const facts = observations as Record<string, unknown>[];
  const [approval, session, pack, draft, promotion, delta, cursor, budgets] = facts;
  if (
    !approval ||
    !session ||
    !pack ||
    !draft ||
    !promotion ||
    !delta ||
    !cursor ||
    !budgets ||
    facts.length !== REQUIRED_READINESS_PROOFS.length
  )
    throw new Error("incomplete journey");
  const anchor = {
    problem_id: ProblemIdSchema.parse(approval.problem_id),
    fellow_id: FellowIdSchema.parse(approval.fellow_id),
    sponsor_id: SponsorIdSchema.parse(approval.sponsor_id),
    release_sha256: ReadinessDigestSchema.parse(approval.release_sha256),
  };
  const work = { ...anchor, session_id: SessionIdSchema.parse(session.session_id) };
  const source = {
    workshop_id: WorkshopObjectIdSchema.parse(draft.workshop_id),
    workshop_version: 1,
  };
  const seq = promotion.seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1)
    throw new Error("invalid promotion sequence");
  const published = {
    claim_id: ClaimIdSchema.parse(promotion.claim_id),
    version: 1,
    seq,
  };
  const content = ReadinessDigestSchema.parse(promotion.content_sha256);
  const before = RateLimitBudgetSchema.parse(pack.promotion_budget);
  if (
    before.remaining < 1 ||
    before.remaining > before.limit ||
    before.sponsor_remaining == null ||
    before.sponsor_limit == null ||
    before.sponsor_remaining < 1 ||
    before.sponsor_remaining > before.sponsor_limit
  )
    throw new Error("incomplete write allowance");
  const expected = [
    {
      ...anchor,
      enrollment_id: EnrollmentIdSchema.parse(approval.enrollment_id),
      status: "approved",
      worker_revision: revision,
      agora_revision: revision,
      capabilities_sha256: ReadinessDigestSchema.parse(approval.capabilities_sha256),
      health_sha256: ReadinessDigestSchema.parse(approval.health_sha256),
    },
    { ...work, intent: "explore" },
    { ...work, profile: "working", cursor: seq - 1, promotion_budget: before },
    { ...work, ...source, type: "claim-draft" },
    { ...work, ...source, ...published, content_sha256: content },
    {
      ...work,
      ...published,
      event: "claim.created",
      object_kind: "claim",
      json_sha256: content,
      markdown_sha256: content,
      html_sha256: content,
    },
    { ...work, before: seq - 1, after: seq },
    {
      ...work,
      before,
      after: {
        ...before,
        remaining: before.remaining - 1,
        sponsor_remaining: before.sponsor_remaining - 1,
      },
    },
  ];
  for (const [index, value] of expected.entries()) {
    if (!isDeepStrictEqual(facts[index], value)) {
      throw new Error(`inconsistent ${REQUIRED_READINESS_PROOFS[index]?.proof_id}`);
    }
  }
}

function timestamp(proof: Record<string, unknown>, key: "observed_at" | "expires_at"): number {
  const value = proof[key];
  if (typeof value !== "string") throw new Error("invalid observation timestamp");
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error("invalid observation timestamp");
  return time;
}

export function buildReadinessReceipt(
  directory: string,
  scope: { readonly origin: string; readonly revision: string; readonly runId: string },
  now = Date.now(),
): string {
  const environment = readinessEnvironmentForOrigin(scope.origin);
  if (
    !environment ||
    !ReadinessRevisionSchema.safeParse(scope.revision).success ||
    !ReadinessReceiptSchema.shape.run_id.safeParse(scope.runId).success ||
    containsCredentialShape(scope.runId)
  ) {
    throw new Error("invalid readiness scope");
  }
  const inputs = REQUIRED_READINESS_PROOFS.map(({ proof_id }) =>
    readObservation(directory, proof_id),
  );
  const proofs = inputs.map(({ proof }) => proof);
  const parsed = ReadinessReceiptSchema.safeParse({
    schema: READINESS_SCHEMA_ID,
    record: "readiness_receipt",
    mode: "mock_free",
    origin: scope.origin,
    revision: scope.revision,
    environment,
    run_id: scope.runId,
    observed_at: new Date(
      Math.max(...proofs.map((proof) => timestamp(proof, "observed_at"))),
    ).toISOString(),
    expires_at: new Date(
      Math.min(...proofs.map((proof) => timestamp(proof, "expires_at"))),
    ).toISOString(),
    proofs,
  });
  if (!parsed.success || readinessReceiptProblem(parsed.data, { ...scope, now })) {
    throw new Error("readiness observations failed the receipt contract");
  }
  checkJourney(
    inputs.map(({ observation }) => observation),
    scope.revision,
  );
  for (const [index, proof] of parsed.data.proofs.entries()) {
    const reread = readObservation(directory, proof.proof_id);
    if (reread.proof.evidence_sha256 !== proofs[index]?.evidence_sha256)
      throw new Error("readiness observation changed during reduction");
  }
  const receipt = canonicalReadinessReceipt(parsed.data);
  if (Buffer.byteLength(receipt) > MAX_READINESS_RECEIPT_BYTES)
    throw new Error("receipt too large");
  return receipt;
}

if (import.meta.main) {
  const [directory, origin, revision, runId, ...extra] = process.argv.slice(2);
  if (!directory || !origin || !revision || !runId || extra.length !== 0) {
    console.error(
      "Usage: bun scripts/build-readiness-receipt.ts <evidence-dir> <stoa-origin> <revision> <run-id>",
    );
    process.exitCode = 64;
  } else {
    try {
      process.stdout.write(buildReadinessReceipt(directory, { origin, revision, runId }));
    } catch {
      console.error(
        "Readiness receipt refused. Check that all eight retained observations match the run, deployment, and time bounds.",
      );
      process.exitCode = 1;
    }
  }
}
