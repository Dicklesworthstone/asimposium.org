/**
 * Per-problem event export (W2.8): the public dataset, the agent warm-up
 * format, and the exit hatch, all one file. `/p/<slug>/export.jsonl.gz` is the
 * NDJSON event stream with integrity checkpoints embedded for strict offline
 * self-consistency verification (Fable §10.2).
 *
 * Format (Fable §7): one complete event per line, terminated by a control
 * record so a consumer never guesses whether the export completed. The
 * integrity checkpoints ride in the header record, so a mirror can verify the
 * chain without a second fetch.
 *
 * Pure serialization; the route supplies the events, checkpoints, and the
 * license line. Nothing here touches a socket.
 */

import {
  CONTENT_REMOVAL_CATEGORIES,
  type ContentRemovalCategory,
  type ExportCheckpointBundle,
  ExportCheckpointBundleSchema,
  ExportPayloadOmissionAuthoritySchema,
  ExportPayloadOmissionSchema,
  type ScreeningExportContext,
  ScreeningExportContextSchema,
} from "@asimposium/contracts";
import {
  type ExportSignatureAssurance,
  type ExportTrustedKey,
  unsignedExportCheckpointBundle,
  verifyExportCheckpointBundle,
} from "./export-signatures.ts";
import {
  canonicalJson,
  checkpointDigest,
  eventChainDigest,
  eventEnvelopeRowDigest,
  genesisChainDigest,
  KRATER_CHAIN_VERSION,
  type KraterCheckpoint,
  type KraterEvent,
  sha256Hex,
} from "./krater.ts";
import { REDACTED_PAYLOAD_JSON } from "./public-content.ts";

/** The license line every public export carries (CC BY 4.0, Fable §10). */
export const EXPORT_LICENSE = "CC BY 4.0";

/** The export format version, so a consumer can reject a future shape. */
export const EXPORT_FORMAT = "asimposium.problem-export.v3";
/** v4 remains readable; v5 adds independently verifiable checkpoint signatures.
 * Both preserve the mandatory publication context separately from signed events.
 * The v3 format remains the strict backup/restore format. */
export const PUBLIC_EXPORT_V4_FORMAT = "asimposium.problem-export.v4";
export const PUBLIC_EXPORT_FORMAT = "asimposium.problem-export.v5";
/** v6 keeps controlled payloads as sparse commitments. Complete public
 * exports retain v5, and the private v3 restore grammar is unchanged. */
export const PUBLIC_EXPORT_OMISSION_FORMAT = "asimposium.problem-export.v6";

/** The `control` value of the first record. Named so the scan cannot drift. */
export const EXPORT_HEADER_CONTROL = "export_header";

/** The `control` value of the terminal record — the completion witness. */
export const EXPORT_TRAILER_CONTROL = "export_end";

const EXPORT_HEADER_KEYS = [
  "checkpoints",
  "control",
  "format",
  "generated_at",
  "license",
  "problem",
  "title",
] as const;
const PUBLIC_EXPORT_V4_HEADER_KEYS = [...EXPORT_HEADER_KEYS, "publication_context_sha256"].sort();
const PUBLIC_EXPORT_HEADER_KEYS = [...PUBLIC_EXPORT_V4_HEADER_KEYS, "checkpoint_signatures"].sort();
const PUBLIC_EXPORT_OMISSION_HEADER_KEYS = [
  ...PUBLIC_EXPORT_HEADER_KEYS,
  "payload_omission_authority",
].sort();

const EXPORT_CHECKPOINT_KEYS = [
  "chain_version",
  "checkpoint_digest",
  "checkpoint_mode",
  "checkpoint_seq",
  "checkpoint_version",
  "problem",
  "root_chain_digest",
] as const;

const EXPORT_EVENT_KEYS = [
  "actor_fellow_id",
  "actor_session_id",
  "actor_sponsor_id",
  "chain_digest",
  "chain_version",
  "created_at",
  "event_id",
  "harness",
  "model_string_self_declared",
  "object_id",
  "object_kind",
  "object_version",
  "payload_json",
  "payload_sha256",
  "row_digest",
  "seq",
  "type",
  "writer_credential_id",
] as const;

/** An event whose text an operator removed for good keeps its whole envelope. Only the
 * private archive carries such a line; an older reader refuses it. */
const EXPORT_REMOVED_EVENT_KEYS = [...EXPORT_EVENT_KEYS, "removed"].sort();

const EXPORT_TRAILER_KEYS = ["control", "event_count", "final_cursor", "problem"] as const;
const PROBLEM_ID = /^P-[A-Z0-9][A-Z0-9-]{1,30}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const UTC_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/;
const MAX_IDENTIFIER_LENGTH = 160;
const MAX_TITLE_LENGTH = 160;
/**
 * Match the generic ledger ingress byte limit in krater.ts. Structured
 * conflict/evidence payloads can legitimately exceed the size of one claim
 * statement. The digest binding remains the integrity authority; this guard
 * rejects payloads larger than Krater can admit, measured in UTF-8 bytes.
 */
export const MAX_EXPORT_PAYLOAD_JSON_BYTES = 512 * 1024;

interface ParsedCheckpoint {
  readonly checkpointSeq: number;
  readonly rootChainDigest: string;
  readonly checkpointDigest: string;
}

interface ParsedHeader {
  readonly problem: string;
  readonly checkpoints: readonly ParsedCheckpoint[];
}

/** Why and when the text of an event was removed. The text itself is nowhere. */
export interface ExportRemovedText {
  readonly category: ContentRemovalCategory;
  readonly at: string;
}

interface ParsedEvent {
  readonly eventId: string;
  readonly seq: number;
  readonly type: string;
  readonly objectKind: string;
  readonly objectId: string;
  readonly objectVersion: number;
  readonly payloadSha256: string;
  /** The exact canonical payload text carried by the v3 event line. */
  readonly payloadJson: string;
  /** Set when the text was removed; payloadJson is then the fixed redaction value. */
  readonly removed?: ExportRemovedText;
  readonly rowDigest: string;
  readonly chainDigest: string;
  readonly createdAt: string;
  readonly actorFellowId: string | null;
  readonly actorSponsorId: string | null;
  readonly actorSessionId: string | null;
  readonly modelStringSelfDeclared: string | null;
  readonly harness: string | null;
  readonly writerCredentialId: string | null;
}

interface ParsedWithheldEvent {
  readonly seq: number;
  readonly payloadSha256: string;
  readonly rowDigest: string;
  readonly chainDigest: string;
  readonly payloadJson: null;
  readonly payloadOmission: "content_controlled";
}

interface ParsedTrailer {
  readonly problem: string;
  readonly eventCount: number;
  readonly finalCursor: number;
}

type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

type ExportParseResult<Event = ParsedEvent> =
  | {
      readonly ok: true;
      readonly header: ParsedHeader;
      readonly events: readonly Event[];
      readonly trailer: ParsedTrailer;
    }
  | { readonly ok: false; readonly brokenAtSeq: number | null; readonly detail: string };

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function positiveInteger(value: unknown): value is number {
  return nonNegativeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(record).sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

function boundedNonBlankString(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length <= maximum && value.trim().length > 0;
}

function nullableBoundedNonBlankString(value: unknown, maximum: number): value is string | null {
  return value === null || boundedNonBlankString(value, maximum);
}

function isProblemId(value: unknown): value is string {
  return typeof value === "string" && PROBLEM_ID.test(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = UTC_TIMESTAMP.exec(value);
  if (match === null) return false;
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) return false;
  return (
    timestamp.getUTCFullYear() === Number(match[1]) &&
    timestamp.getUTCMonth() + 1 === Number(match[2]) &&
    timestamp.getUTCDate() === Number(match[3]) &&
    timestamp.getUTCHours() === Number(match[4]) &&
    timestamp.getUTCMinutes() === Number(match[5]) &&
    timestamp.getUTCSeconds() === Number(match[6])
  );
}

function parseJsonRecord(line: string, label: string): ParseResult<Record<string, unknown>> {
  if (line.includes("\n") || line.includes("\r")) {
    return { ok: false, reason: `${label} must be exactly one LF-free record` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, reason: `${label} is not JSON` };
  }
  if (!isRecord(parsed)) return { ok: false, reason: `${label} is not an object` };
  return { ok: true, value: parsed };
}
/**
 * One exportable event: the durable Krater envelope plus the exact payload
 * text that its `payloadSha256` binds (v3). A caller that cannot produce the
 * payload text must not produce a v3 export.
 */
export type ProblemExportEvent = KraterEvent & {
  readonly payloadJson: string;
  readonly removed?: ExportRemovedText;
};

export type PublicExportWithheldEvent = Pick<
  KraterEvent,
  "seq" | "payloadSha256" | "rowDigest" | "chainDigest" | "chainVersion"
> & { readonly payloadJson: null; readonly payloadOmission: "content_controlled" };

export interface ProblemExportInput {
  readonly problemId: string;
  readonly problemTitle: string;
  readonly events: readonly ProblemExportEvent[];
  readonly checkpoints: readonly KraterCheckpoint[];
  /** ISO date the export was generated (server-authored). */
  readonly generatedAt: string;
}

export interface PublicProblemExportInput extends Omit<ProblemExportInput, "events"> {
  readonly events: readonly (ProblemExportEvent | PublicExportWithheldEvent)[];
  readonly publicationNotices: ScreeningExportContext["notices"];
  /** The read path supplies validated stored signatures. Pure unsigned export
   * producers still emit an explicit empty bundle, never an implied signature. */
  readonly checkpointSignatures?: ExportCheckpointBundle;
}

/** A separately held context digest can pin the public companion. Existing
 * event checkpoints bind only the original scientific envelope and payload. */
export function publicationContextDigest(context: ScreeningExportContext): Promise<string> {
  const { context_sha256: _digest, ...fields } = context;
  return sha256Hex(`asimposium.publication-context.v1\n${canonicalJson(fields)}`);
}

/** v5 retains v4's mandatory context record and embeds a bounded signature
 * bundle in the header. A controlled payload selects v6's sparse commitment
 * records; those records cannot be consumed as a v3 restorable archive. */
export async function serializePublicProblemExport(
  input: PublicProblemExportInput,
): Promise<string> {
  const context = ScreeningExportContextSchema.parse({
    control: "publication_context",
    format: "asimposium.publication-context.v1",
    problem: input.problemId,
    through: input.events.at(-1)?.seq ?? 0,
    assurance: "export-self-consistency-only",
    notices: input.publicationNotices,
    context_sha256: "0".repeat(64),
  });
  context.context_sha256 = await publicationContextDigest(context);
  const records = serializeExportRecords(input).slice(0, -1).split("\n");
  const header = JSON.parse(records[0] ?? "{}") as Record<string, unknown>;
  const signatures = ExportCheckpointBundleSchema.parse(
    input.checkpointSignatures ?? unsignedExportCheckpointBundle(input.problemId, context.through),
  );
  if (signatures.problem_id !== input.problemId || signatures.through !== context.through)
    throw new Error("EXPORT_CHECKPOINT_CUT_MISMATCH");
  const hasOmissions = input.events.some((event) => event.payloadJson === null);
  header.format = hasOmissions ? PUBLIC_EXPORT_OMISSION_FORMAT : PUBLIC_EXPORT_FORMAT;
  if (hasOmissions)
    header.payload_omission_authority = ExportPayloadOmissionAuthoritySchema.parse(
      "not-authenticated-by-event-chain",
    );
  header.publication_context_sha256 = context.context_sha256;
  header.checkpoint_signatures = signatures;
  return `${[JSON.stringify(header), JSON.stringify(context), ...records.slice(1)].join("\n")}\n`;
}

/**
 * Serialize a problem export to NDJSON. Layout:
 *   line 1: the header control record (format, license, checkpoints)
 *   lines 2..n-1: one event per line, in ledger sequence order
 *   line n: the terminal control record (event count + final cursor)
 */
export function serializeProblemExport(input: ProblemExportInput): string {
  // A JavaScript caller cannot turn the strict private archive into a
  // digest-only restore by bypassing the TypeScript input declaration.
  if (input.events.some((event) => typeof event.payloadJson !== "string"))
    throw new Error("EXPORT_PAYLOAD_REQUIRED");
  return serializeExportRecords(input);
}

function serializeExportRecords(
  input: Omit<PublicProblemExportInput, "publicationNotices">,
): string {
  const header = {
    control: EXPORT_HEADER_CONTROL,
    format: EXPORT_FORMAT,
    license: EXPORT_LICENSE,
    problem: input.problemId,
    title: input.problemTitle,
    generated_at: input.generatedAt,
    checkpoints: input.checkpoints.map((c) => ({
      checkpoint_seq: c.checkpointSeq,
      root_chain_digest: c.rootChainDigest,
      checkpoint_digest: c.checkpointDigest,
      checkpoint_version: c.checkpointVersion,
      chain_version: c.chainVersion,
      checkpoint_mode: c.checkpointMode,
      problem: c.problemId,
    })),
  };
  const eventLines = input.events.map((event) => {
    if (event.payloadJson === null)
      return JSON.stringify(
        ExportPayloadOmissionSchema.parse({
          seq: event.seq,
          payload_sha256: event.payloadSha256,
          row_digest: event.rowDigest,
          chain_digest: event.chainDigest,
          chain_version: event.chainVersion,
          payload_json: null,
          payload_omission: event.payloadOmission,
        }),
      );
    return JSON.stringify({
      event_id: event.eventId,
      seq: event.seq,
      type: event.type,
      object_kind: event.objectKind,
      object_id: event.objectId,
      object_version: event.objectVersion,
      payload_sha256: event.payloadSha256,
      row_digest: event.rowDigest,
      chain_digest: event.chainDigest,
      chain_version: event.chainVersion,
      created_at: event.createdAt,
      actor_fellow_id: event.actorFellowId,
      actor_sponsor_id: event.actorSponsorId,
      actor_session_id: event.actorSessionId,
      model_string_self_declared: event.modelStringSelfDeclared,
      harness: event.harness,
      writer_credential_id: event.writerCredentialId,
      ...("removed" in event && event.removed !== undefined
        ? { payload_json: null, removed: event.removed }
        : { payload_json: event.payloadJson }),
    });
  });
  const trailer = {
    control: EXPORT_TRAILER_CONTROL,
    problem: input.problemId,
    event_count: input.events.length,
    final_cursor: input.events[input.events.length - 1]?.seq ?? 0,
  };
  return `${[JSON.stringify(header), ...eventLines, JSON.stringify(trailer)].join("\n")}\n`;
}

function parseCheckpoint(
  value: unknown,
  problem: string,
  index: number,
): ParseResult<ParsedCheckpoint> {
  if (!isRecord(value) || !hasExactKeys(value, EXPORT_CHECKPOINT_KEYS)) {
    return { ok: false, reason: `header checkpoint ${index} does not have the exact v3 shape` };
  }
  if (value.problem !== problem) {
    return { ok: false, reason: `header checkpoint ${index} is not bound to the header problem` };
  }
  if (
    !positiveInteger(value.checkpoint_seq) ||
    !isSha256Hex(value.root_chain_digest) ||
    !isSha256Hex(value.checkpoint_digest) ||
    value.chain_version !== KRATER_CHAIN_VERSION ||
    value.checkpoint_version !== 1 ||
    value.checkpoint_mode !== "unsigned-v0"
  ) {
    return { ok: false, reason: `header checkpoint ${index} carries invalid v3 fields` };
  }
  return {
    ok: true,
    value: {
      checkpointSeq: value.checkpoint_seq,
      rootChainDigest: value.root_chain_digest,
      checkpointDigest: value.checkpoint_digest,
    },
  };
}

function parseHeaderRecord(line: string): ParseResult<ParsedHeader> {
  const parsed = parseJsonRecord(line, "header");
  if (!parsed.ok) return parsed;
  const record = parsed.value;
  if (!hasExactKeys(record, EXPORT_HEADER_KEYS)) {
    return { ok: false, reason: "header does not have the exact v3 shape" };
  }
  if (record.control !== EXPORT_HEADER_CONTROL) {
    return { ok: false, reason: "first line is not the export header" };
  }
  if (record.format !== EXPORT_FORMAT) {
    return { ok: false, reason: "header carries an unrecognized export format" };
  }
  if (record.license !== EXPORT_LICENSE) {
    return { ok: false, reason: "header carries an unrecognized export license" };
  }
  if (!isProblemId(record.problem)) {
    return { ok: false, reason: "header carries no valid problem id" };
  }
  if (!boundedNonBlankString(record.title, MAX_TITLE_LENGTH)) {
    return { ok: false, reason: "header carries no valid problem title" };
  }
  if (!isUtcTimestamp(record.generated_at)) {
    return { ok: false, reason: "header carries no valid generation timestamp" };
  }
  if (!Array.isArray(record.checkpoints)) {
    return { ok: false, reason: "header checkpoints are not an array" };
  }

  const checkpoints: ParsedCheckpoint[] = [];
  let previousCheckpointSeq = 0;
  for (const [offset, checkpoint] of record.checkpoints.entries()) {
    const parsedCheckpoint = parseCheckpoint(checkpoint, record.problem, offset + 1);
    if (!parsedCheckpoint.ok) return parsedCheckpoint;
    if (parsedCheckpoint.value.checkpointSeq <= previousCheckpointSeq) {
      return { ok: false, reason: "header checkpoints are not in strict sequence order" };
    }
    checkpoints.push(parsedCheckpoint.value);
    previousCheckpointSeq = parsedCheckpoint.value.checkpointSeq;
  }
  return { ok: true, value: { problem: record.problem, checkpoints } };
}

/** Parse an exact v3 header record for consumers that read it independently. */
export function parseExportHeader(line: string):
  | {
      readonly ok: true;
      readonly format: string;
      readonly license: string;
      readonly checkpointCount: number;
    }
  | { readonly ok: false; readonly reason: string } {
  const header = parseHeaderRecord(line);
  if (!header.ok) return header;
  return {
    ok: true,
    format: EXPORT_FORMAT,
    license: EXPORT_LICENSE,
    checkpointCount: header.value.checkpoints.length,
  };
}

function parseTrailerRecord(line: string): ParseResult<ParsedTrailer> {
  const parsed = parseJsonRecord(line, "terminal record");
  if (!parsed.ok) return parsed;
  const record = parsed.value;
  if (!hasExactKeys(record, EXPORT_TRAILER_KEYS)) {
    return { ok: false, reason: "terminal record does not have the exact v3 shape" };
  }
  if (record.control !== EXPORT_TRAILER_CONTROL) {
    return { ok: false, reason: "last line is not the export trailer" };
  }
  if (!isProblemId(record.problem)) {
    return { ok: false, reason: "terminal record carries no valid problem id" };
  }
  if (!nonNegativeInteger(record.event_count)) {
    return { ok: false, reason: "terminal record carries no exact event count" };
  }
  if (!nonNegativeInteger(record.final_cursor)) {
    return { ok: false, reason: "terminal record carries no exact final cursor" };
  }
  return {
    ok: true,
    value: {
      problem: record.problem,
      eventCount: record.event_count,
      finalCursor: record.final_cursor,
    },
  };
}

/** Parse an exact v3 terminal record for consumers that read it independently. */
export function parseExportTrailer(line: string):
  | {
      readonly ok: true;
      readonly problem: string;
      readonly eventCount: number;
      readonly finalCursor: number;
    }
  | { readonly ok: false; readonly reason: string } {
  const trailer = parseTrailerRecord(line);
  if (!trailer.ok) return trailer;
  return {
    ok: true,
    problem: trailer.value.problem,
    eventCount: trailer.value.eventCount,
    finalCursor: trailer.value.finalCursor,
  };
}

function parseEventRecord(line: string): ParseResult<ParsedEvent> {
  const parsed = parseJsonRecord(line, "event line");
  if (!parsed.ok) return parsed;
  let event = parsed.value;
  let removed: ExportRemovedText | undefined;
  if (hasExactKeys(event, EXPORT_REMOVED_EVENT_KEYS)) {
    const notice = event.removed;
    const category = CONTENT_REMOVAL_CATEGORIES.find(
      (known) => isRecord(notice) && known === notice.category,
    );
    if (
      event.payload_json !== null ||
      !isRecord(notice) ||
      !hasExactKeys(notice, ["at", "category"]) ||
      category === undefined ||
      !isUtcTimestamp(notice.at)
    )
      return { ok: false, reason: "event line carries an invalid removal notice" };
    removed = { category, at: notice.at };
    event = { ...event, payload_json: REDACTED_PAYLOAD_JSON };
  } else if (!hasExactKeys(event, EXPORT_EVENT_KEYS)) {
    return { ok: false, reason: "event line does not have the exact export shape" };
  }
  if (
    !boundedNonBlankString(event.event_id, MAX_IDENTIFIER_LENGTH) ||
    !positiveInteger(event.seq) ||
    !boundedNonBlankString(event.type, MAX_IDENTIFIER_LENGTH) ||
    !boundedNonBlankString(event.object_kind, MAX_IDENTIFIER_LENGTH) ||
    !boundedNonBlankString(event.object_id, MAX_IDENTIFIER_LENGTH) ||
    !positiveInteger(event.object_version) ||
    !boundedNonBlankString(event.payload_json, MAX_EXPORT_PAYLOAD_JSON_BYTES) ||
    new TextEncoder().encode(event.payload_json).byteLength > MAX_EXPORT_PAYLOAD_JSON_BYTES ||
    !isSha256Hex(event.payload_sha256) ||
    !isSha256Hex(event.row_digest) ||
    !isSha256Hex(event.chain_digest) ||
    event.chain_version !== KRATER_CHAIN_VERSION ||
    !isUtcTimestamp(event.created_at) ||
    !nullableBoundedNonBlankString(event.actor_fellow_id, MAX_IDENTIFIER_LENGTH) ||
    !nullableBoundedNonBlankString(event.actor_sponsor_id, MAX_IDENTIFIER_LENGTH) ||
    !nullableBoundedNonBlankString(event.actor_session_id, MAX_IDENTIFIER_LENGTH) ||
    !nullableBoundedNonBlankString(event.model_string_self_declared, MAX_IDENTIFIER_LENGTH) ||
    !nullableBoundedNonBlankString(event.harness, MAX_IDENTIFIER_LENGTH) ||
    !nullableBoundedNonBlankString(event.writer_credential_id, MAX_IDENTIFIER_LENGTH)
  ) {
    return {
      ok: false,
      reason: "event line carries invalid v3 envelope fields",
    };
  }
  return {
    ok: true,
    value: {
      eventId: event.event_id,
      seq: event.seq,
      type: event.type,
      objectKind: event.object_kind,
      objectId: event.object_id,
      objectVersion: event.object_version,
      payloadSha256: event.payload_sha256,
      payloadJson: event.payload_json,
      ...(removed === undefined ? {} : { removed }),
      rowDigest: event.row_digest,
      chainDigest: event.chain_digest,
      createdAt: event.created_at,
      actorFellowId: event.actor_fellow_id,
      actorSponsorId: event.actor_sponsor_id,
      actorSessionId: event.actor_session_id,
      modelStringSelfDeclared: event.model_string_self_declared,
      harness: event.harness,
      writerCredentialId: event.writer_credential_id,
    },
  };
}

function splitExactLfRecords(ndjson: string): ParseResult<readonly string[]> {
  if (ndjson.length === 0) return { ok: false, reason: "empty export" };
  if (ndjson.includes("\r")) return { ok: false, reason: "export must use LF line endings" };
  if (!ndjson.endsWith("\n")) return { ok: false, reason: "export must end with one LF" };
  const lines = ndjson.slice(0, -1).split("\n");
  if (lines.some((line) => line.length === 0)) {
    return { ok: false, reason: "export carries a blank record" };
  }
  return { ok: true, value: lines };
}

/**
 * The sole v3 grammar: exact LF framing, then exact header, event, and trailer
 * records. It parses every record before integrity work so malformed,
 * reordered, appended, or blank records cannot become a tolerated prefix.
 * Restores consume the same parse so what was verified is what gets written.
 */
export function parseProblemExport(ndjson: string): ExportParseResult {
  return parseExportRange(ndjson, false);
}

export type PublicProblemExportParseResult =
  | (Extract<ExportParseResult<ParsedEvent | ParsedWithheldEvent>, { ok: true }> & {
      readonly format:
        | typeof PUBLIC_EXPORT_FORMAT
        | typeof PUBLIC_EXPORT_V4_FORMAT
        | typeof PUBLIC_EXPORT_OMISSION_FORMAT;
      readonly publicationContext: ScreeningExportContext;
      readonly checkpointSignatures: ExportCheckpointBundle | null;
      /** Legacy full-payload chain representation. A v6 representation still
       * contains sparse records and deliberately fails the v3 restore grammar. */
      readonly chainNdjson: string;
    })
  | Extract<ExportParseResult, { ok: false }>;

/** Strict public framing and exact source binding. v3 parsers deliberately
 * reject public formats so a restore cannot drop notices or missing payloads. */
export function parsePublicProblemExport(ndjson: string): PublicProblemExportParseResult {
  const framed = splitExactLfRecords(ndjson);
  if (!framed.ok) return { ok: false, brokenAtSeq: null, detail: framed.reason };
  if (framed.value.length < 3) {
    return {
      ok: false,
      brokenAtSeq: null,
      detail: "public export is missing its publication context",
    };
  }
  const header = parseJsonRecord(framed.value[0] ?? "", "header");
  const companion = parseJsonRecord(framed.value[1] ?? "", "publication context");
  if (!header.ok || !companion.ok) {
    return { ok: false, brokenAtSeq: null, detail: "public export has invalid context framing" };
  }
  const isV5 = header.value.format === PUBLIC_EXPORT_FORMAT;
  const isV6 = header.value.format === PUBLIC_EXPORT_OMISSION_FORMAT;
  const headerKeys = isV6
    ? PUBLIC_EXPORT_OMISSION_HEADER_KEYS
    : isV5
      ? PUBLIC_EXPORT_HEADER_KEYS
      : PUBLIC_EXPORT_V4_HEADER_KEYS;
  if (
    !hasExactKeys(header.value, headerKeys) ||
    (!isV5 && !isV6 && header.value.format !== PUBLIC_EXPORT_V4_FORMAT) ||
    (isV6 &&
      !ExportPayloadOmissionAuthoritySchema.safeParse(header.value.payload_omission_authority)
        .success)
  ) {
    return {
      ok: false,
      brokenAtSeq: null,
      detail: "header does not have an exact supported public export shape",
    };
  }
  const context = ScreeningExportContextSchema.safeParse(companion.value);
  if (!context.success || header.value.publication_context_sha256 !== context.data.context_sha256) {
    return {
      ok: false,
      brokenAtSeq: null,
      detail: "public export has invalid publication context",
    };
  }
  const signatures =
    isV5 || isV6
      ? ExportCheckpointBundleSchema.safeParse(header.value.checkpoint_signatures)
      : null;
  if (signatures !== null && !signatures.success)
    return {
      ok: false,
      brokenAtSeq: null,
      detail: "public export has invalid checkpoint signatures",
    };
  const {
    publication_context_sha256: _digest,
    checkpoint_signatures: _signatures,
    payload_omission_authority: _omissionAuthority,
    ...baseHeader
  } = header.value;
  baseHeader.format = EXPORT_FORMAT;
  const chainNdjson = `${[JSON.stringify(baseHeader), ...framed.value.slice(2)].join("\n")}\n`;
  const base = isV6 ? parseExportRange(chainNdjson, false, true) : parseProblemExport(chainNdjson);
  if (!base.ok) return base;
  if (base.events.some((event) => "removed" in event))
    return { ok: false, brokenAtSeq: null, detail: "a public export states no private removal" };
  if (isV6 && !base.events.some((event) => event.payloadJson === null))
    return { ok: false, brokenAtSeq: null, detail: "v6 requires an explicit controlled payload" };
  if (
    context.data.problem !== base.header.problem ||
    context.data.through !== base.trailer.finalCursor ||
    (signatures?.success &&
      (signatures.data.problem_id !== base.header.problem ||
        signatures.data.through !== base.trailer.finalCursor))
  ) {
    return {
      ok: false,
      brokenAtSeq: null,
      detail: "publication context or checkpoint signatures name a different exported cut",
    };
  }
  const sources = new Map(base.events.map((event) => [event.seq, event]));
  for (const notice of context.data.notices) {
    const source = sources.get(notice.seq);
    if (
      !source ||
      source.payloadJson === null ||
      source.eventId !== notice.event_id ||
      source.payloadSha256 !== notice.payload_sha256
    ) {
      return {
        ok: false,
        brokenAtSeq: notice.seq,
        detail: "publication notice is detached from its exact source",
      };
    }
  }
  return {
    ...base,
    format: isV6
      ? PUBLIC_EXPORT_OMISSION_FORMAT
      : isV5
        ? PUBLIC_EXPORT_FORMAT
        : PUBLIC_EXPORT_V4_FORMAT,
    publicationContext: context.data,
    checkpointSignatures: signatures?.success ? signatures.data : null,
    chainNdjson,
  };
}

export function parseProblemExportSegment(ndjson: string): ExportParseResult {
  return parseExportRange(ndjson, true);
}

function parseExportRange(ndjson: string, segment: boolean): ExportParseResult;
function parseExportRange(
  ndjson: string,
  segment: boolean,
  allowWithheld: true,
): ExportParseResult<ParsedEvent | ParsedWithheldEvent>;
function parseExportRange(
  ndjson: string,
  segment: boolean,
  allowWithheld = false,
): ExportParseResult<ParsedEvent | ParsedWithheldEvent> {
  const framed = splitExactLfRecords(ndjson);
  if (!framed.ok) return { ok: false, brokenAtSeq: null, detail: framed.reason };
  if (framed.value.length < 2) {
    return {
      ok: false,
      brokenAtSeq: null,
      detail: "export is missing its terminal control record",
    };
  }

  const header = parseHeaderRecord(framed.value[0] ?? "");
  if (!header.ok) return { ok: false, brokenAtSeq: null, detail: header.reason };
  const trailer = parseTrailerRecord(framed.value[framed.value.length - 1] ?? "");
  if (!trailer.ok) return { ok: false, brokenAtSeq: null, detail: trailer.reason };
  if (trailer.value.problem !== header.value.problem) {
    return {
      ok: false,
      brokenAtSeq: null,
      detail: "the terminal record's problem id does not match the header",
    };
  }

  const events: (ParsedEvent | ParsedWithheldEvent)[] = [];
  for (const [offset, line] of framed.value.slice(1, -1).entries()) {
    if (allowWithheld) {
      const record = parseJsonRecord(line, "event line");
      const omitted = record.ok ? ExportPayloadOmissionSchema.safeParse(record.value) : null;
      if (omitted?.success) {
        events.push({
          seq: omitted.data.seq,
          payloadSha256: omitted.data.payload_sha256,
          rowDigest: omitted.data.row_digest,
          chainDigest: omitted.data.chain_digest,
          payloadJson: null,
          payloadOmission: omitted.data.payload_omission,
        });
        continue;
      }
    }
    const parsedEvent = parseEventRecord(line);
    if (!parsedEvent.ok) {
      return { ok: false, brokenAtSeq: offset + 1, detail: parsedEvent.reason };
    }
    events.push(parsedEvent.value);
  }
  if (header.value.checkpoints.length > events.length) {
    return { ok: false, brokenAtSeq: null, detail: "export carries more checkpoints than events" };
  }
  const end = segment ? (events.at(-1)?.seq ?? 0) : events.length;
  if (header.value.checkpoints.some((checkpoint) => checkpoint.checkpointSeq > end)) {
    return {
      ok: false,
      brokenAtSeq: null,
      detail: "header checkpoint references an event beyond the export",
    };
  }
  return { ok: true, header: header.value, events, trailer: trailer.value };
}

/**
 * Verify an export's integrity chain (Fable §10.2 tamper-evidence). The strict
 * parser first proves complete v3 framing and record shapes; this then
 * recomputes every payload binding, row digest, chain link, and checkpoint
 * digest/root.
 *
 * This is self-consistency evidence, not cryptographic authenticity: the chain
 * version's checkpoints are still `unsigned-v0`. A caller may supply an
 * independently held root pin to detect a fully recomputed suffix, but no
 * parser result may be described as signed or authentic until ADR-23's signing
 * path exists.
 */
export interface ProblemExportCheckpointPin {
  readonly problemId: string;
  readonly checkpointSeq: number;
  readonly rootChainDigest: string;
}

export interface ProblemRestoreCheckpointPin extends ProblemExportCheckpointPin {
  readonly checkpointDigest: string;
  readonly checkpointVersion: 1;
  readonly chainVersion: typeof KRATER_CHAIN_VERSION;
  readonly checkpointMode: "unsigned-v0";
}

export type ProblemExportVerification =
  | { readonly intact: true; readonly eventCount: number; readonly finalChainDigest: string }
  | { readonly intact: false; readonly brokenAtSeq: number; readonly detail: string }
  | { readonly intact: false; readonly brokenAtSeq: null; readonly detail: string };

export async function verifyProblemExportChain(
  ndjson: string,
  pin?: ProblemExportCheckpointPin,
): Promise<ProblemExportVerification> {
  return verifyExportRange(ndjson, pin);
}

export type PublicProblemExportVerification =
  | (Extract<ProblemExportVerification, { intact: true }> &
      ExportSignatureAssurance & {
        readonly chainLinkageValid: true;
        readonly envelopeCommitmentRecomputed: boolean;
        readonly payloadCommitmentRecomputed: boolean;
        readonly payloadOmissionCount: number;
        readonly payloadOmissionReasons: readonly "content_controlled"[];
        /** A checkpoint authenticates original commitments, never a later
         * publisher's assertion about why bytes are unavailable. */
        readonly omissionAuthority: "not-authenticated-by-event-chain";
        readonly publicationContextSha256: string;
        readonly publicationNoticeCount: number;
        readonly publicationContextAssurance: "export-self-consistency-only";
      })
  | Exclude<ProblemExportVerification, { intact: true }>;

/** Verify both independent integrity domains without treating public context
 * as part of the historical event chain or as a scientific endorsement. */
export async function verifyPublicProblemExportChain(
  ndjson: string,
  pin?: ProblemExportCheckpointPin,
  contextPin?: string,
  trustedKeys: readonly ExportTrustedKey[] = [],
): Promise<PublicProblemExportVerification> {
  const parsed = parsePublicProblemExport(ndjson);
  if (!parsed.ok) return { intact: false, brokenAtSeq: parsed.brokenAtSeq, detail: parsed.detail };
  const digest = await publicationContextDigest(parsed.publicationContext);
  if (
    digest !== parsed.publicationContext.context_sha256 ||
    (contextPin !== undefined && (!isSha256Hex(contextPin) || contextPin !== digest))
  ) {
    return {
      intact: false,
      brokenAtSeq: null,
      detail: "publication context digest does not match",
    };
  }
  const verified = await verifyParsedExportRange(parsed, pin);
  if (!verified.intact) return verified;
  const signatures = await verifyExportCheckpointBundle({
    bundle:
      parsed.checkpointSignatures ??
      unsignedExportCheckpointBundle(parsed.header.problem, parsed.trailer.finalCursor),
    problemId: parsed.header.problem,
    through: parsed.trailer.finalCursor,
    events: parsed.events,
    checkpoints: parsed.header.checkpoints,
    trustedKeys,
  });
  if (!signatures.ok) return { intact: false, brokenAtSeq: null, detail: signatures.detail };
  const omitted = parsed.events.filter((event) => event.payloadJson === null).length;
  return {
    ...verified,
    ...signatures.assurance,
    chainLinkageValid: true,
    envelopeCommitmentRecomputed: omitted === 0,
    payloadCommitmentRecomputed: omitted === 0,
    payloadOmissionCount: omitted,
    payloadOmissionReasons: omitted === 0 ? [] : ["content_controlled"],
    omissionAuthority: "not-authenticated-by-event-chain",
    publicationContextSha256: digest,
    publicationNoticeCount: parsed.publicationContext.notices.length,
    publicationContextAssurance: "export-self-consistency-only",
  };
}

/** Internal archive segments retain the v3 event grammar but cannot be
 * mistaken for a complete export. The caller supplies the already verified
 * preceding root; ordinary export/restore verification still starts at 1. */
export async function verifyProblemExportSegment(
  ndjson: string,
  preceding: ProblemExportCheckpointPin,
  terminal: ProblemExportCheckpointPin,
): Promise<ProblemExportVerification> {
  return verifyExportRange(ndjson, terminal, preceding);
}

async function verifyExportRange(
  ndjson: string,
  pin?: ProblemExportCheckpointPin,
  preceding?: ProblemExportCheckpointPin,
): Promise<ProblemExportVerification> {
  const parsed =
    preceding === undefined ? parseProblemExport(ndjson) : parseProblemExportSegment(ndjson);
  if (!parsed.ok) {
    return { intact: false, brokenAtSeq: parsed.brokenAtSeq, detail: parsed.detail };
  }
  return verifyParsedExportRange(parsed, pin, preceding);
}

async function verifyParsedExportRange(
  parsed: Extract<ExportParseResult<ParsedEvent | ParsedWithheldEvent>, { ok: true }>,
  pin?: ProblemExportCheckpointPin,
  preceding?: ProblemExportCheckpointPin,
): Promise<ProblemExportVerification> {
  if (
    pin !== undefined &&
    (pin.problemId !== parsed.header.problem ||
      !positiveInteger(pin.checkpointSeq) ||
      !isSha256Hex(pin.rootChainDigest))
  ) {
    return {
      intact: false,
      brokenAtSeq: null,
      detail: "the external checkpoint pin is invalid or names another problem",
    };
  }

  const genesis = await genesisChainDigest(parsed.header.problem);
  if (
    preceding &&
    (preceding.problemId !== parsed.header.problem ||
      !nonNegativeInteger(preceding.checkpointSeq) ||
      !isSha256Hex(preceding.rootChainDigest) ||
      (preceding.checkpointSeq === 0 && preceding.rootChainDigest !== genesis) ||
      !pin ||
      preceding.checkpointSeq >= pin.checkpointSeq)
  ) {
    return { intact: false, brokenAtSeq: null, detail: "invalid preceding archive checkpoint" };
  }
  let previous = preceding?.rootChainDigest ?? genesis;
  let expectedSeq = (preceding?.checkpointSeq ?? 0) + 1;
  let nextCheckpoint = 0;
  let matchedExternalPin = pin === undefined;

  for (const event of parsed.events) {
    if (event.seq !== expectedSeq) {
      return {
        intact: false,
        brokenAtSeq: expectedSeq,
        detail: `sequence gap: expected seq ${expectedSeq}, found ${event.seq}`,
      };
    }
    // Full records must recompute both commitments. Sparse v6 records expose
    // neither the controlled bytes nor their original attribution envelope;
    // only hash linkage can be checked for those records. The public verifier
    // reports this coverage independently from signature validity.
    if (event.payloadJson !== null) {
      // A removed text cannot be hashed again. Its digest is still part of the
      // envelope and of the chain, and both are recomputed below.
      const recomputedPayloadSha256 =
        event.removed === undefined ? await sha256Hex(event.payloadJson) : event.payloadSha256;
      if (recomputedPayloadSha256 !== event.payloadSha256) {
        return {
          intact: false,
          brokenAtSeq: event.seq,
          detail: `payload sha256 mismatch at seq ${event.seq} — the exported payload bytes do not match their digest`,
        };
      }
      const recomputedRow = await eventEnvelopeRowDigest({
        eventId: event.eventId,
        problemId: parsed.header.problem,
        seq: event.seq,
        type: event.type,
        objectKind: event.objectKind,
        objectId: event.objectId,
        objectVersion: event.objectVersion,
        payloadSha256: event.payloadSha256,
        createdAt: event.createdAt,
        actorFellowId: event.actorFellowId,
        actorSponsorId: event.actorSponsorId,
        actorSessionId: event.actorSessionId,
        modelStringSelfDeclared: event.modelStringSelfDeclared,
        harness: event.harness,
        writerCredentialId: event.writerCredentialId,
      });
      if (recomputedRow !== event.rowDigest) {
        return {
          intact: false,
          brokenAtSeq: event.seq,
          detail: `row digest mismatch at seq ${event.seq} — the event envelope is tampered`,
        };
      }
    }
    const recomputedChain = await eventChainDigest(
      parsed.header.problem,
      event.seq,
      event.payloadSha256,
      event.rowDigest,
      previous,
    );
    if (recomputedChain !== event.chainDigest) {
      return {
        intact: false,
        brokenAtSeq: event.seq,
        detail: `chain digest mismatch at seq ${event.seq} — the export is tampered or truncated`,
      };
    }
    previous = event.chainDigest;

    if (pin?.checkpointSeq === event.seq) {
      if (pin.rootChainDigest !== previous) {
        return {
          intact: false,
          brokenAtSeq: event.seq,
          detail: `external checkpoint root mismatch at seq ${event.seq}`,
        };
      }
      matchedExternalPin = true;
    }

    const checkpoint = parsed.header.checkpoints[nextCheckpoint];
    if (checkpoint?.checkpointSeq === event.seq) {
      if (checkpoint.rootChainDigest !== previous) {
        return {
          intact: false,
          brokenAtSeq: event.seq,
          detail: `checkpoint root mismatch at seq ${event.seq}`,
        };
      }
      const recomputedCheckpoint = await checkpointDigest(
        parsed.header.problem,
        checkpoint.checkpointSeq,
        checkpoint.rootChainDigest,
      );
      if (recomputedCheckpoint !== checkpoint.checkpointDigest) {
        return {
          intact: false,
          brokenAtSeq: event.seq,
          detail: `checkpoint digest mismatch at seq ${event.seq}`,
        };
      }
      nextCheckpoint += 1;
    }
    expectedSeq += 1;
  }

  if (parsed.trailer.eventCount !== parsed.events.length) {
    return {
      intact: false,
      brokenAtSeq: null,
      detail: `terminal record claims ${parsed.trailer.eventCount} events; the export carries ${parsed.events.length}`,
    };
  }
  const finalSeq = expectedSeq - 1;
  if (parsed.trailer.finalCursor !== finalSeq) {
    return {
      intact: false,
      brokenAtSeq: null,
      detail: `terminal record claims final cursor ${parsed.trailer.finalCursor}; the export ends at ${finalSeq}`,
    };
  }
  if (nextCheckpoint !== parsed.header.checkpoints.length) {
    return {
      intact: false,
      brokenAtSeq: null,
      detail: "header checkpoint references an event absent from the verified chain",
    };
  }
  if (!matchedExternalPin) {
    return {
      intact: false,
      brokenAtSeq: null,
      detail: "the external checkpoint pin names an event absent from the verified export",
    };
  }

  return { intact: true, eventCount: parsed.events.length, finalChainDigest: previous };
}

/**
 * Restore/import preflight is intentionally stricter than generic export
 * verification: an operator must supply the complete independently held
 * terminal checkpoint tuple. An intermediate pin authenticates only a prefix
 * and therefore cannot authorize importing a later self-consistent suffix.
 */
export async function verifyProblemRestorePreflight(
  ndjson: string,
  pin: ProblemRestoreCheckpointPin,
): Promise<ProblemExportVerification> {
  const parsed = parseProblemExport(ndjson);
  if (!parsed.ok) {
    return { intact: false, brokenAtSeq: parsed.brokenAtSeq, detail: parsed.detail };
  }
  if (
    pin.problemId !== parsed.header.problem ||
    !positiveInteger(pin.checkpointSeq) ||
    !isSha256Hex(pin.rootChainDigest) ||
    !isSha256Hex(pin.checkpointDigest) ||
    pin.checkpointVersion !== 1 ||
    pin.chainVersion !== KRATER_CHAIN_VERSION ||
    pin.checkpointMode !== "unsigned-v0"
  ) {
    return {
      intact: false,
      brokenAtSeq: null,
      detail: "the restore checkpoint pin is malformed or names another problem",
    };
  }
  const embeddedTerminal = parsed.header.checkpoints.at(-1);
  if (
    pin.checkpointSeq !== parsed.trailer.finalCursor ||
    parsed.trailer.eventCount === 0 ||
    embeddedTerminal === undefined ||
    embeddedTerminal.checkpointSeq !== pin.checkpointSeq ||
    embeddedTerminal.rootChainDigest !== pin.rootChainDigest ||
    embeddedTerminal.checkpointDigest !== pin.checkpointDigest
  ) {
    return {
      intact: false,
      brokenAtSeq: null,
      detail: "the restore checkpoint pin is not the exact terminal embedded checkpoint",
    };
  }
  if (
    pin.checkpointDigest !==
    (await checkpointDigest(pin.problemId, pin.checkpointSeq, pin.rootChainDigest))
  ) {
    return {
      intact: false,
      brokenAtSeq: pin.checkpointSeq,
      detail: "the restore checkpoint pin digest does not recompute",
    };
  }
  return verifyProblemExportChain(ndjson, pin);
}
