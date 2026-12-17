import {
  type ClaimDependencyPin,
  type ClaimRevision,
  ClaimRevisionSchema,
  type DirectClaimRequest,
  DirectClaimRequestSchema,
  type EvidenceRequest,
  type HypothesisRequest,
  LedgerIntentSchema,
  parseWorkshopPublicationReference,
  type RecordDeadEndRequest,
  type ReviewRequest,
  SessionCloseResponseSchema,
  WORKSHOP_PUBLICATION_REFERENCE_PREFIX,
  WorkshopObjectIdSchema,
  WorkshopPublicationDraftSchema,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { planBatchCommit } from "../krater/batch.ts";
import { checkedD1Rows } from "../krater/public-content.ts";
import type { ScientificContentIdentity } from "../ledger/scientific-checks.ts";
import { sha256Hex } from "../split/policy.ts";
import {
  PublishedWorkshopReferenceError,
  resolvePublishedWorkshopClaimReferences,
  resolvePublishedWorkshopEvidenceReferences,
} from "./published-workshop-evidence.ts";
import { workshopRevisionSessionMatchesSql } from "./session-close-workshop.ts";

export class SessionClosePublicationError extends Error {
  readonly code: "NOT_FOUND" | "INVALID_PUBLICATION" | "CHANGED";

  constructor(code: "NOT_FOUND" | "INVALID_PUBLICATION" | "CHANGED") {
    super("SESSION_CLOSE_PUBLICATION_" + code);
    this.code = code;
  }
}

/** A pending close retains only these pins, encrypted with its replay receipt.
 * A same-key retry may never adopt replacement bytes from a newer draft. */
export interface SessionClosePublicationPin {
  readonly workshopId: string;
  readonly version: number;
  readonly publicationDigest: string;
}

export type SessionClosePublication =
  | {
      readonly kind: "create";
      readonly pin: SessionClosePublicationPin;
      readonly publicationJson: string;
      readonly data: DirectClaimRequest;
      readonly expectedDependencyPins?: readonly ClaimDependencyPin[];
      readonly publishedReferenceIdentities?: readonly ScientificContentIdentity[];
    }
  | {
      readonly kind: "revise";
      readonly pin: SessionClosePublicationPin;
      readonly revisionJson: string;
      readonly data: ClaimRevision;
      readonly expectedDependencyPins?: readonly ClaimDependencyPin[];
      readonly publishedReferenceIdentities?: readonly ScientificContentIdentity[];
    }
  | {
      readonly kind: "hypothesis";
      readonly pin: SessionClosePublicationPin;
      readonly publicationJson: string;
      readonly data: HypothesisRequest;
    }
  | {
      readonly kind: "evidence";
      readonly pin: SessionClosePublicationPin;
      readonly publicationJson: string;
      readonly data: EvidenceRequest;
      readonly publishedReferenceIdentities?: readonly ScientificContentIdentity[];
    }
  | {
      readonly kind: "dead-end";
      readonly pin: SessionClosePublicationPin;
      readonly publicationJson: string;
      readonly data: RecordDeadEndRequest;
    }
  | {
      readonly kind: "review";
      readonly pin: SessionClosePublicationPin;
      readonly publicationJson: string;
      readonly data: ReviewRequest;
    };

export interface SessionClosePublicationPlanMember {
  readonly publication: SessionClosePublication;
  /** The receipt and durable source pin retain the caller's selection order. */
  readonly selectionIndex: number;
  readonly causedByWorkshopIds: readonly string[];
}

/** Resolve typed scientific links to exact, selected private revisions.
 * The source payload remains immutable; public IDs are supplied later by the
 * ordinary pending-claim/hypothesis preparation and transaction resolver. */
export function planSessionClosePublications(
  publications: readonly SessionClosePublication[],
): readonly SessionClosePublicationPlanMember[] {
  const byId = new Map(
    publications.map((publication) => [publication.pin.workshopId, publication]),
  );
  const members = publications.map((publication, selectionIndex) => {
    const parents = new Set<string>();
    if (publication.kind === "create" || publication.kind === "revise") {
      for (const value of publication.data.depends_on) {
        if (!value.startsWith(WORKSHOP_PUBLICATION_REFERENCE_PREFIX)) continue;
        const reference = parseWorkshopPublicationReference(value);
        const target = reference === null ? undefined : byId.get(reference.workshopId);
        if (
          reference === null ||
          target === undefined ||
          (target.kind !== "create" && target.kind !== "revise")
        )
          throw new SessionClosePublicationError("INVALID_PUBLICATION");
        if (target.pin.version !== reference.version)
          throw new SessionClosePublicationError("CHANGED");
        parents.add(reference.workshopId);
      }
    }
    if (publication.kind === "evidence") {
      for (const field of ["bears_on_id", "selected_hypothesis_id"] as const) {
        const value = publication.data[field];
        if (value === undefined || !value.startsWith(WORKSHOP_PUBLICATION_REFERENCE_PREFIX))
          continue;
        const reference = parseWorkshopPublicationReference(value);
        const target = reference === null ? undefined : byId.get(reference.workshopId);
        if (reference === null || target === undefined)
          throw new SessionClosePublicationError("INVALID_PUBLICATION");
        if (target.pin.version !== reference.version)
          throw new SessionClosePublicationError("CHANGED");
        const matches =
          field === "selected_hypothesis_id" || publication.data.bears_on_kind === "hypothesis"
            ? target.kind === "hypothesis"
            : (target.kind === "create" && publication.data.bears_on_version === 1) ||
              (target.kind === "revise" &&
                publication.data.bears_on_version === target.data.base_version + 1);
        if (!matches) throw new SessionClosePublicationError("INVALID_PUBLICATION");
        parents.add(reference.workshopId);
      }
    }
    return { publication, selectionIndex, causedByWorkshopIds: [...parents] };
  });
  const tempId = (workshopId: string) => `tmp:${workshopId}`;
  const plan = planBatchCommit(
    members.map((member) => ({
      tempId: tempId(member.publication.pin.workshopId),
      causedBy: member.causedByWorkshopIds.map(tempId),
    })),
  );
  if (!plan.ok) throw new SessionClosePublicationError("INVALID_PUBLICATION");
  const byTempId = new Map(
    members.map((member) => [tempId(member.publication.pin.workshopId), member]),
  );
  return plan.commitOrder.map((id) => {
    const member = byTempId.get(id);
    if (member === undefined) throw new Error("Session close planner returned an unknown draft");
    return member;
  });
}

interface PublicationRow {
  workshop_id: string;
  current_version: number;
  state: string;
  type: string;
  revision_json: string | null;
  ledger_intent_json: string | null;
  publication_json: string | null;
  source_publication_json: string | null;
  source_revision_json: string | null;
  source_ledger_intent_json: string | null;
  source_type: string | null;
}

function parseJson(value: string | null): unknown {
  if (value === null) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** Close publishes complete saved research and explicit claim replacements.
 * Source bytes and intent come from the exact owned immutable draft revision. */
export async function readSessionClosePublications(
  db: D1Database,
  input: {
    readonly sessionId: string;
    readonly problemId: string;
    readonly fellowId: string;
    readonly promote: readonly string[];
  },
): Promise<readonly SessionClosePublication[]> {
  if (
    input.promote.length < 1 ||
    input.promote.length > 16 ||
    new Set(input.promote).size !== input.promote.length
  ) {
    throw new SessionClosePublicationError("INVALID_PUBLICATION");
  }
  const rows = await db
    .prepare(
      "SELECT w.workshop_id, w.current_version, w.state, w.type, " +
        "w.revision_json, w.ledger_intent_json, w.publication_json, " +
        "source.publication_json AS source_publication_json, " +
        "source.revision_json AS source_revision_json, " +
        "source.ledger_intent_json AS source_ledger_intent_json, source.type AS source_type " +
        "FROM workshop_objects w LEFT JOIN workshop_revisions source " +
        "ON source.workshop_id=w.workshop_id AND source.version=w.current_version " +
        "AND source.problem_id=w.problem_id AND source.fellow_id=w.fellow_id " +
        `AND ${workshopRevisionSessionMatchesSql("w", "source")} ` +
        "JOIN sessions publishing ON publishing.session_id=? " +
        "AND publishing.problem_id=w.problem_id AND publishing.fellow_id=w.fellow_id " +
        "WHERE w.problem_id=? AND w.fellow_id=? " +
        "AND w.workshop_id IN (SELECT value FROM json_each(?))",
    )
    .bind(input.sessionId, input.problemId, input.fellowId, JSON.stringify(input.promote))
    .all<PublicationRow>();
  const publicationRows = checkedD1Rows(rows);
  if (publicationRows.length !== input.promote.length) {
    throw new SessionClosePublicationError("NOT_FOUND");
  }
  const byId = new Map(publicationRows.map((row) => [row.workshop_id, row]));
  const publications = await Promise.all(
    input.promote.map(async (workshopId): Promise<SessionClosePublication> => {
      const row = byId.get(workshopId);
      if (!row) throw new SessionClosePublicationError("NOT_FOUND");
      const intent =
        row.ledger_intent_json === null
          ? null
          : LedgerIntentSchema.safeParse(parseJson(row.ledger_intent_json));
      if (
        row.state !== "open" ||
        !Number.isSafeInteger(row.current_version) ||
        row.current_version < 1 ||
        row.current_version >= Number.MAX_SAFE_INTEGER ||
        row.type !== row.source_type ||
        row.publication_json !== row.source_publication_json ||
        row.revision_json !== row.source_revision_json ||
        row.ledger_intent_json !== row.source_ledger_intent_json ||
        (intent !== null && !intent.success)
      ) {
        throw new SessionClosePublicationError("INVALID_PUBLICATION");
      }
      if (row.revision_json !== null) {
        const revision = ClaimRevisionSchema.safeParse(parseJson(row.revision_json));
        if (
          row.type !== "claim-draft" ||
          row.publication_json !== null ||
          !revision.success ||
          (intent !== null &&
            (!intent.success ||
              intent.data.kind !== "revise" ||
              intent.data.target_id !== revision.data.claim_id ||
              intent.data.base_version !== revision.data.base_version))
        ) {
          throw new SessionClosePublicationError("INVALID_PUBLICATION");
        }
        return {
          kind: "revise",
          pin: {
            workshopId,
            version: row.current_version,
            publicationDigest: await sha256Hex(row.revision_json),
          },
          revisionJson: row.revision_json,
          data: revision.data,
        };
      }
      const publication = WorkshopPublicationDraftSchema.safeParse(parseJson(row.publication_json));
      if (row.publication_json === null || !publication.success) {
        throw new SessionClosePublicationError("INVALID_PUBLICATION");
      }
      const kind = "object_kind" in publication.data ? publication.data.object_kind : "claim";
      const matchingType =
        kind === "claim"
          ? row.type === "claim-draft"
          : kind === "dead-end"
            ? row.type === "dead-end-draft"
            : kind === "evidence"
              ? row.type === "evidence-draft"
              : row.type === "scratch" || row.type === "note";
      if (
        !matchingType ||
        (intent !== null &&
          (!intent.success || intent.data.kind !== "create" || intent.data.target_kind !== kind))
      ) {
        throw new SessionClosePublicationError("INVALID_PUBLICATION");
      }
      const saved = {
        pin: {
          workshopId,
          version: row.current_version,
          publicationDigest: await sha256Hex(row.publication_json),
        },
        publicationJson: row.publication_json,
      };
      if ("object_kind" in publication.data) {
        switch (publication.data.object_kind) {
          case "hypothesis":
            return { ...saved, kind: "hypothesis", data: publication.data.payload };
          case "evidence":
            return { ...saved, kind: "evidence", data: publication.data.payload };
          case "dead-end":
            return { ...saved, kind: "dead-end", data: publication.data.payload };
          case "review":
            return { ...saved, kind: "review", data: publication.data.payload };
        }
      }
      return {
        ...saved,
        kind: "create",
        data: DirectClaimRequestSchema.parse({
          ...publication.data,
          workshop_id: workshopId,
          expected_workshop_version: row.current_version,
        }),
      };
    }),
  );
  const pendingWorkshopIds = new Set(input.promote);
  return Promise.all(
    publications.map(async (publication): Promise<SessionClosePublication> => {
      if (publication.kind === "create" || publication.kind === "revise") {
        try {
          const resolved = await resolvePublishedWorkshopClaimReferences(db, {
            problemId: input.problemId,
            fellowId: input.fellowId,
            data: publication.data,
            pendingWorkshopIds,
          });
          const references = {
            expectedDependencyPins: resolved.dependencyPins,
            publishedReferenceIdentities: resolved.references,
          };
          return publication.kind === "create"
            ? { ...publication, ...references, data: DirectClaimRequestSchema.parse(resolved.data) }
            : { ...publication, ...references, data: ClaimRevisionSchema.parse(resolved.data) };
        } catch (error) {
          if (error instanceof PublishedWorkshopReferenceError)
            throw new SessionClosePublicationError("INVALID_PUBLICATION");
          throw error;
        }
      }
      if (publication.kind !== "evidence") return publication;
      const resolved = await resolvePublishedWorkshopEvidenceReferences(db, {
        problemId: input.problemId,
        fellowId: input.fellowId,
        data: publication.data,
        pendingWorkshopIds,
      });
      return {
        ...publication,
        data: resolved.data,
        publishedReferenceIdentities: resolved.identities,
      };
    }),
  );
}

export function assertSessionClosePublicationPins(
  publications: readonly SessionClosePublication[],
  pins: readonly SessionClosePublicationPin[],
): void {
  if (
    publications.length !== pins.length ||
    publications.some(({ pin }, index) => {
      const expected = pins[index];
      return (
        expected === undefined ||
        pin.workshopId !== expected.workshopId ||
        pin.version !== expected.version ||
        pin.publicationDigest !== expected.publicationDigest
      );
    })
  ) {
    throw new SessionClosePublicationError("CHANGED");
  }
}

export interface SessionClosePendingPublication extends SessionClosePublicationPin {
  readonly eventId: string;
}

export type SessionCloseReplayState =
  | {
      readonly kind: "session-close-pending-v1";
      readonly reservation: string;
      readonly publications: readonly SessionClosePendingPublication[];
    }
  | { readonly kind: "completed"; readonly plaintext: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The internal pending value is never itself a public close receipt. Existing
 * completed handback-only receipts continue to replay their exact bytes. */
export function parseSessionCloseReplayState(raw: string): SessionCloseReplayState {
  const value: unknown = JSON.parse(raw);
  if (
    isRecord(value) &&
    Object.keys(value).length === 3 &&
    value.kind === "session-close-pending-v1" &&
    typeof value.reservation === "string" &&
    /^R-[0-9A-HJKMNP-TV-Z]{26}$/.test(value.reservation) &&
    Array.isArray(value.publications) &&
    value.publications.length >= 1 &&
    value.publications.length <= 16 &&
    value.publications.every(
      (pin: unknown) =>
        isRecord(pin) &&
        Object.keys(pin).length === 4 &&
        WorkshopObjectIdSchema.safeParse(pin.workshopId).success &&
        typeof pin.version === "number" &&
        Number.isSafeInteger(pin.version) &&
        pin.version >= 1 &&
        typeof pin.publicationDigest === "string" &&
        /^[0-9a-f]{64}$/.test(pin.publicationDigest) &&
        typeof pin.eventId === "string" &&
        /^E-[0-9A-HJKMNP-TV-Z]{26}$/.test(pin.eventId),
    )
  ) {
    const publications = value.publications as SessionClosePendingPublication[];
    if (
      new Set(publications.map((pin) => pin.workshopId)).size !== publications.length ||
      new Set(publications.map((pin) => pin.eventId)).size !== publications.length
    ) {
      throw new Error("Invalid pending session close identities");
    }
    return { kind: "session-close-pending-v1", reservation: value.reservation, publications };
  }
  SessionCloseResponseSchema.parse(value);
  return { kind: "completed", plaintext: raw };
}
