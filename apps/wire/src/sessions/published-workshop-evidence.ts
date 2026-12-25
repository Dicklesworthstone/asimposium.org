import {
  type ClaimDependencyPin,
  ClaimPublicationDraftSchema,
  ClaimRevisionSchema,
  type EvidenceRequest,
  EvidenceRequestSchema,
  LedgerIntentSchema,
  parseWorkshopPublicationReference,
  WORKSHOP_PUBLICATION_REFERENCE_PREFIX,
  WorkshopPublicationRecordSchema,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { canonicalJson } from "../krater/krater.ts";
import { eventContentHiddenSql } from "../krater/public-content.ts";
import {
  checkedScientificPayload,
  readScientificClaim,
  type ScientificContentIdentity,
  ScientificInputError,
} from "../ledger/scientific-checks.ts";
import { workshopRevisionSessionMatchesSql } from "./session-close-workshop.ts";

export class PublishedWorkshopReferenceError extends Error {
  constructor() {
    super("PUBLISHED_WORKSHOP_REFERENCE_UNAVAILABLE");
  }
}

interface PublishedSource {
  type: string;
  publication_json: string | null;
  revision_json: string | null;
  ledger_intent_json: string | null;
  acting_sponsor_id: string | null;
  actor_sponsor_id: string;
  event_id: string;
  event_type: string;
  object_kind: string;
  object_id: string;
  object_version: number;
  payload_sha256: string;
  payload_json: string;
}

interface ResolvedPublication {
  readonly kind: "claim" | "hypothesis";
  readonly id: string;
  readonly version: number;
  readonly identity: ScientificContentIdentity;
}

function unavailable(): never {
  throw new PublishedWorkshopReferenceError();
}

function same(value: unknown, expected: unknown): boolean {
  return canonicalJson(value ?? null) === canonicalJson(expected ?? null);
}

/** An archive is the receipt for its immediately preceding immutable source.
 * Later edits/reopening do not change that publication. No workshop body is read. */
async function readPublishedSource(
  db: D1Database,
  problemId: string,
  fellowId: string,
  reference: { readonly workshopId: string; readonly version: number },
): Promise<ResolvedPublication> {
  if (reference.version >= Number.MAX_SAFE_INTEGER) unavailable();
  const row = await db
    .prepare(`SELECT source.type, source.publication_json, source.revision_json,
      source.ledger_intent_json, archived.acting_sponsor_id, e.actor_sponsor_id,
      e.id AS event_id, e.type AS event_type, e.object_kind, e.object_id,
      e.object_version, e.payload_sha256, content.payload_json
    FROM workshop_objects head
    JOIN workshop_revisions source ON source.workshop_id=head.workshop_id
      AND source.problem_id=head.problem_id AND source.fellow_id=head.fellow_id
      AND ${workshopRevisionSessionMatchesSql("head", "source")}
    JOIN workshop_revisions archived ON archived.workshop_id=source.workshop_id
      AND archived.version=source.version+1 AND archived.problem_id=source.problem_id
      AND archived.fellow_id=source.fellow_id AND archived.revise_action='archive'
      AND archived.publication_event_id IS NOT NULL
      AND archived.type=source.type
      AND archived.publication_json IS source.publication_json
      AND archived.revision_json IS source.revision_json
      AND archived.ledger_intent_json IS source.ledger_intent_json
      AND ${workshopRevisionSessionMatchesSql("head", "archived")}
    JOIN events e ON e.id=archived.publication_event_id
      AND e.problem_id=source.problem_id AND e.actor_fellow_id=source.fellow_id
      AND e.actor_session_id=archived.session_id
    JOIN problems p ON p.id=e.problem_id AND p.status<>'private-draft' AND e.seq<=p.public_seq
    JOIN event_content content ON content.event_id=e.id AND content.payload_sha256=e.payload_sha256
      AND content.redacted_at IS NULL
    WHERE head.problem_id=? AND head.fellow_id=? AND source.workshop_id=? AND source.version=?
      AND head.current_version>=archived.version
      AND NOT ${eventContentHiddenSql("e")}
      AND NOT EXISTS (SELECT 1 FROM scientific_withdrawals retired WHERE retired.source_event_id=e.id)`)
    .bind(problemId, fellowId, reference.workshopId, reference.version)
    .first<PublishedSource>();
  if (!row) unavailable();
  try {
    const payload = await checkedScientificPayload(row);
    const intent =
      row.ledger_intent_json === null
        ? null
        : LedgerIntentSchema.parse(JSON.parse(row.ledger_intent_json));
    const sponsor = payload.sponsor_promotion;
    if (row.acting_sponsor_id !== null) {
      if (
        sponsor === null ||
        typeof sponsor !== "object" ||
        Array.isArray(sponsor) ||
        !("acting_sponsor_id" in sponsor) ||
        sponsor.acting_sponsor_id !== row.acting_sponsor_id ||
        !("workshop_version" in sponsor) ||
        sponsor.workshop_version !== reference.version ||
        row.actor_sponsor_id !== row.acting_sponsor_id
      )
        unavailable();
    } else if (sponsor !== undefined) unavailable();

    let kind: "claim" | "hypothesis";
    if (row.revision_json !== null) {
      const source = ClaimRevisionSchema.parse(JSON.parse(row.revision_json));
      if (
        row.type !== "claim-draft" ||
        row.publication_json !== null ||
        row.event_type !== "claim.revised" ||
        row.object_kind !== "claim" ||
        row.object_id !== source.claim_id ||
        row.object_version !== source.base_version + 1 ||
        payload.claim_id !== source.claim_id ||
        payload.base_version !== source.base_version ||
        payload.kind !== source.kind ||
        payload.statement !== source.statement ||
        !same(payload.falsifier, source.falsifier) ||
        !same(payload.scientific_provenance, source.scientific_provenance) ||
        (intent !== null &&
          (intent.kind !== "revise" ||
            intent.target_id !== source.claim_id ||
            intent.base_version !== source.base_version))
      )
        unavailable();
      kind = "claim";
    } else {
      const source = WorkshopPublicationRecordSchema.parse(
        JSON.parse(row.publication_json ?? "null"),
      );
      if ("object_kind" in source) {
        if (
          source.object_kind !== "hypothesis" ||
          (row.type !== "scratch" && row.type !== "note") ||
          row.event_type !== "hypothesis.created" ||
          row.object_kind !== "hypothesis" ||
          row.object_version !== 1
        )
          unavailable();
        const expected = source.payload;
        if (
          ![
            "route",
            "mechanism",
            "falsifier",
            "origin",
            "body_md",
            "expected_evidence",
            "discriminating_predictions",
          ].every((field) => same(payload[field], expected[field as keyof typeof expected]))
        )
          unavailable();
        kind = "hypothesis";
      } else {
        const expected = ClaimPublicationDraftSchema.parse(source);
        if (
          row.type !== "claim-draft" ||
          row.event_type !== "claim.created" ||
          row.object_kind !== "claim" ||
          row.object_version !== 1 ||
          payload.claim_id !== row.object_id ||
          payload.kind !== expected.kind ||
          payload.statement !== expected.statement ||
          !same(payload.falsifier, expected.falsifier) ||
          !same(payload.scientific_provenance, expected.scientific_provenance)
        )
          unavailable();
        kind = "claim";
      }
      if (intent !== null && (intent.kind !== "create" || intent.target_kind !== kind))
        unavailable();
    }
    return {
      kind,
      id: row.object_id,
      version: row.object_version,
      identity: {
        eventId: row.event_id,
        payloadDigest: row.payload_sha256,
        payloadJson: row.payload_json,
        problemId,
      },
    };
  } catch (error) {
    if (error instanceof PublishedWorkshopReferenceError) throw error;
    if (
      error instanceof ScientificInputError ||
      error instanceof SyntaxError ||
      (error instanceof Error && error.name === "ZodError")
    )
      unavailable();
    throw error;
  }
}

/** Only saved evidence adapters call this resolver. Raw direct submissions
 * still require public IDs. Selected close siblings retain their local refs
 * for the existing pending-publication planner and CAS resolver. */
export async function resolvePublishedWorkshopEvidenceReferences(
  db: D1Database,
  input: {
    readonly problemId: string;
    readonly fellowId: string;
    readonly data: EvidenceRequest;
    readonly pendingWorkshopIds?: ReadonlySet<string>;
  },
): Promise<{
  readonly data: EvidenceRequest;
  readonly identities: readonly ScientificContentIdentity[];
}> {
  const data = { ...input.data };
  const resolved = new Map<string, ResolvedPublication>();
  for (const field of ["bears_on_id", "selected_hypothesis_id"] as const) {
    const value = data[field];
    if (value === undefined || !value.startsWith(WORKSHOP_PUBLICATION_REFERENCE_PREFIX)) continue;
    const reference = parseWorkshopPublicationReference(value);
    if (reference === null) unavailable();
    if (input.pendingWorkshopIds?.has(reference.workshopId)) continue;
    let publication = resolved.get(value);
    if (publication === undefined) {
      publication = await readPublishedSource(db, input.problemId, input.fellowId, reference);
      resolved.set(value, publication);
    }
    const expectedKind = field === "selected_hypothesis_id" ? "hypothesis" : data.bears_on_kind;
    if (
      publication.kind !== expectedKind ||
      (field === "bears_on_id" &&
        data.bears_on_kind === "claim" &&
        data.bears_on_version !== publication.version)
    )
      unavailable();
    data[field] = publication.id;
  }
  return {
    data: EvidenceRequestSchema.parse(data),
    identities: [...resolved.values()].map((value) => value.identity),
  };
}

/** Recover only typed dependency fields of an owned saved claim. Callers must
 * compare these exact pins with ordinary current-head admission before paid
 * screening; a newer published parent never replaces the saved source pin.
 * Pending selected drafts stay with the causal planner. */
export async function resolvePublishedWorkshopClaimReferences<
  T extends { readonly depends_on?: readonly string[] },
>(
  db: D1Database,
  input: {
    readonly problemId: string;
    readonly fellowId: string;
    readonly data: T;
    readonly pendingWorkshopIds?: ReadonlySet<string>;
  },
): Promise<{
  readonly data: T;
  readonly dependencyPins: readonly ClaimDependencyPin[];
  readonly references: readonly ScientificContentIdentity[];
}> {
  const dependencies = input.data.depends_on ?? [];
  if (dependencies.length > 16) unavailable();
  const resolved = new Map<
    string,
    { readonly pin: ClaimDependencyPin; readonly identity: ScientificContentIdentity }
  >();
  const dependsOn: string[] = [];
  for (const value of dependencies) {
    if (!value.startsWith(WORKSHOP_PUBLICATION_REFERENCE_PREFIX)) {
      dependsOn.push(value);
      continue;
    }
    const reference = parseWorkshopPublicationReference(value);
    if (reference === null) unavailable();
    if (input.pendingWorkshopIds?.has(reference.workshopId)) {
      dependsOn.push(value);
      continue;
    }
    let publication = resolved.get(value);
    if (publication === undefined) {
      const receipt = await readPublishedSource(db, input.problemId, input.fellowId, reference);
      if (receipt.kind !== "claim") unavailable();
      try {
        const claim = await readScientificClaim(db, input.problemId, receipt.id, receipt.version);
        if (
          claim.eventId !== receipt.identity.eventId ||
          claim.payloadDigest !== receipt.identity.payloadDigest
        )
          unavailable();
        publication = {
          pin: {
            claim_id: claim.claimId,
            version: claim.version,
            content_digest: claim.contentDigest,
            event_id: claim.eventId,
            payload_digest: claim.payloadDigest,
          },
          identity: receipt.identity,
        };
        resolved.set(value, publication);
      } catch (error) {
        if (error instanceof ScientificInputError) unavailable();
        throw error;
      }
    }
    dependsOn.push(publication.pin.claim_id);
  }
  // Distinct authored references cannot silently collapse to one claim: this
  // would discard which exact version the Fellow selected as its premise.
  if (new Set(dependsOn).size !== new Set(dependencies).size) unavailable();
  return {
    data: {
      ...input.data,
      ...(input.data.depends_on === undefined ? {} : { depends_on: dependsOn }),
    },
    dependencyPins: [...resolved.values()].map((value) => value.pin),
    references: [...resolved.values()].map((value) => value.identity),
  };
}
