import { type ClaimDependencyPin, ClaimDependencyPinsSchema } from "@asimposium/contracts";
import type { KraterAtomicSettlement } from "../krater/krater.ts";
import {
  DEPENDENCY_CLOSURE_LIMIT,
  DEPENDENCY_SOURCE_BYTES,
  DEPENDENCY_TOTAL_BYTES,
} from "../ledger/claim-dependency-closure.ts";
import type { ClaimDependencyAncestryNode } from "../ledger/claim-dependency-preflight.ts";

const PENDING_DIGEST = "pending";

export class PendingClaimDependencyError extends Error {
  constructor(readonly reason: "cycle" | "duplicate" | "unavailable" | "budget") {
    super(`PENDING_CLAIM_DEPENDENCY_${reason.toUpperCase()}`);
  }
}

/** A prepared sibling contributes its new premises, never the historical
 * claim_deps union or the premises of the version it replaces. New claim IDs
 * remain unknown until the transaction attempt has allocated their sequence. */
export interface PendingClaimDependency {
  readonly eventId: string;
  readonly claimId?: string;
  readonly version: number;
  readonly contentDigest: string;
  readonly sourceBytes: number;
  readonly ancestry: readonly ClaimDependencyAncestryNode[];
}

type DirectDependency =
  | { readonly kind: "published"; readonly pin: ClaimDependencyPin }
  | { readonly kind: "pending"; readonly claim: PendingClaimDependency };

export interface PendingClaimDependencyPlan {
  readonly direct: readonly DirectDependency[];
  readonly ancestry: readonly ClaimDependencyAncestryNode[];
  readonly revisedClaimId?: string;
}

function checkAncestry(
  sources: readonly ClaimDependencyAncestryNode[],
  revisedClaimId?: string,
): readonly ClaimDependencyAncestryNode[] {
  const seen = new Map<string, ClaimDependencyAncestryNode>();
  const versions = new Map<string, { eventId: string; version: number }>();
  let bytes = 0;
  for (const source of sources) {
    if (source.claimId === revisedClaimId) throw new PendingClaimDependencyError("cycle");
    const sameClaim = versions.get(source.claimId);
    if (
      sameClaim !== undefined &&
      (sameClaim.version !== source.version || sameClaim.eventId !== source.eventId)
    )
      throw new PendingClaimDependencyError("unavailable");
    versions.set(source.claimId, { eventId: source.eventId, version: source.version });
    if (
      !Number.isSafeInteger(source.sourceBytes) ||
      source.sourceBytes < 0 ||
      source.sourceBytes > DEPENDENCY_SOURCE_BYTES
    )
      throw new PendingClaimDependencyError("budget");
    const prior = seen.get(source.eventId);
    if (prior !== undefined) {
      if (
        prior.claimId !== source.claimId ||
        prior.version !== source.version ||
        prior.payloadDigest !== source.payloadDigest ||
        prior.sourceBytes !== source.sourceBytes
      )
        throw new PendingClaimDependencyError("unavailable");
      continue;
    }
    seen.set(source.eventId, source);
    bytes += source.sourceBytes;
    // As in published-ancestry preflight, reserve one node for the child.
    if (seen.size >= DEPENDENCY_CLOSURE_LIMIT || bytes > DEPENDENCY_TOTAL_BYTES)
      throw new PendingClaimDependencyError("budget");
  }
  return [...seen.values()];
}

/** Merge independently verified published ancestry with earlier prepared
 * siblings before screening. Only exact direct references become public
 * pins; traversed ancestors remain admission facts, not flattened premises. */
export function preparePendingClaimDependencies(input: {
  readonly references: readonly string[];
  readonly publishedPins: readonly ClaimDependencyPin[];
  readonly publishedAncestry: readonly ClaimDependencyAncestryNode[];
  readonly pendingClaims?: ReadonlyMap<string, PendingClaimDependency>;
  readonly revisedClaimId?: string;
}): PendingClaimDependencyPlan {
  const references = [...new Set(input.references)];
  if (references.length > 16) throw new PendingClaimDependencyError("budget");
  const published = new Map(input.publishedPins.map((pin) => [pin.claim_id, pin]));
  const identities = new Set<string>();
  const sources = [...input.publishedAncestry];
  const direct = references.map((reference): DirectDependency => {
    const pending = input.pendingClaims?.get(reference);
    const pin = published.get(reference);
    if (pending === undefined && pin === undefined)
      throw new PendingClaimDependencyError("unavailable");
    const identity = pending?.claimId ?? (pending ? `pending:${pending.eventId}` : pin?.claim_id);
    if (identity === undefined) throw new PendingClaimDependencyError("unavailable");
    if (identities.has(identity)) throw new PendingClaimDependencyError("duplicate");
    identities.add(identity);
    if (pending === undefined) {
      if (pin === undefined) throw new PendingClaimDependencyError("unavailable");
      return { kind: "published", pin };
    }
    sources.push(
      {
        eventId: pending.eventId,
        claimId: pending.claimId ?? `pending:${pending.eventId}`,
        version: pending.version,
        payloadDigest: PENDING_DIGEST,
        sourceBytes: pending.sourceBytes,
      },
      ...pending.ancestry,
    );
    return { kind: "pending", claim: pending };
  });
  for (const source of sources) {
    for (const pending of input.pendingClaims?.values() ?? []) {
      if (pending.claimId === source.claimId && pending.version > source.version)
        throw new PendingClaimDependencyError("unavailable");
    }
  }
  return {
    direct,
    ancestry: checkAncestry(sources, input.revisedClaimId),
    ...(input.revisedClaimId === undefined ? {} : { revisedClaimId: input.revisedClaimId }),
  };
}

/** Read the exact prospective envelope on every CAS attempt. The parent hash
 * includes its resolved pins and caused_by; neither a draft hash nor an ID
 * predicted from an earlier problem head is an admissible publication pin. */
export function resolvePendingClaimDependencies(
  plan: PendingClaimDependencyPlan,
  preceding: readonly KraterAtomicSettlement[],
): ClaimDependencyPin[] {
  const byEvent = new Map(preceding.map((settlement) => [settlement.eventId, settlement]));
  const pins = plan.direct.map((dependency): ClaimDependencyPin => {
    if (dependency.kind === "published") return dependency.pin;
    const expected = dependency.claim;
    const parent = byEvent.get(expected.eventId);
    const event = parent?.event;
    if (
      parent === undefined ||
      event === undefined ||
      event.type !== (expected.version === 1 ? "claim.created" : "claim.revised") ||
      event.objectId !== parent.claimId ||
      event.objectVersion !== expected.version ||
      event.contentDigest !== expected.contentDigest ||
      (expected.claimId !== undefined && event.objectId !== expected.claimId)
    )
      throw new PendingClaimDependencyError("unavailable");
    return {
      claim_id: event.objectId,
      version: event.objectVersion,
      content_digest: event.contentDigest,
      event_id: parent.eventId,
      payload_digest: event.payloadSha256,
    };
  });
  const parsed = ClaimDependencyPinsSchema.safeParse(pins);
  if (!parsed.success) throw new PendingClaimDependencyError("duplicate");
  checkAncestry(
    plan.ancestry.map((source) => {
      if (source.payloadDigest !== PENDING_DIGEST) return source;
      const parent = byEvent.get(source.eventId);
      const event = parent?.event;
      if (
        event === undefined ||
        event.objectId !== parent?.claimId ||
        event.objectVersion !== source.version ||
        (source.claimId !== `pending:${source.eventId}` && source.claimId !== event.objectId)
      )
        throw new PendingClaimDependencyError("unavailable");
      return {
        eventId: source.eventId,
        claimId: event.objectId,
        version: event.objectVersion,
        payloadDigest: event.payloadSha256,
        sourceBytes: new TextEncoder().encode(event.payloadJson).length,
      };
    }),
    plan.revisedClaimId,
  );
  return parsed.data;
}
