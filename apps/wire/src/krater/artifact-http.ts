import { artifactPublicationInventoryPath } from "@asimposium/contracts/artifact-publications";
import {
  ARTIFACT_MAX_RESUMPTIONS,
  ARTIFACT_PART_SIZE_BYTES,
  ARTIFACT_UPLOADS_SCHEMA_ID,
  ArtifactCompleteRequestSchema,
  ArtifactDeclareRequestSchema,
  ArtifactDeclareResponseSchema,
  ArtifactIdempotencyKeySchema,
  ArtifactInventoryQuerySchema,
  ArtifactRenewRequestSchema,
  ArtifactRenewResponseSchema,
  ArtifactResumableRequestSchema,
  ArtifactResumeRequestSchema,
  ArtifactStatusResponseSchema,
  ArtifactUploadedPartSchema,
} from "@asimposium/contracts/artifact-uploads";
import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import {
  cancelUnconsumedRequestBody,
  REQUEST_BODY_TIMEOUT_MS,
  readBoundedRequestBody,
  readUnambiguousJsonBody,
} from "../auth/http.ts";
import { CredentialLookupError, credentialLookupProblem } from "../enrollment/credential-lookup.ts";
import { authorizeFellowWrite, type FellowCredentialBinding } from "../enrollment/service.ts";
import { validatedProblem } from "../http/envelope.ts";
import { readFailure } from "../http/storage-failure.ts";
import { closedSessionRefusal } from "../sessions/closed-session.ts";
import { listArtifactUploads } from "./artifact-inventory.ts";
import type { ArtifactSigningConfig } from "./artifact-presign.ts";
import { resumeArtifactUpload } from "./artifact-recovery.ts";
import {
  ARTIFACT_BUSY_RETRY_SECONDS,
  ArtifactBusyError,
  type ArtifactManifest,
  ArtifactPartsMissingError,
  type ArtifactReplayCodec,
  ArtifactUploadError,
  completeArtifact,
  declareArtifact,
  putArtifactPart,
  readArtifactManifest,
  readArtifactResumableProgress,
  readVerifiedArtifact,
  renewArtifactPut,
  startArtifactResumable,
} from "./artifact-store.ts";

export const ARTIFACT_HTTP_MAX_BODY = 8192;
export const ARTIFACT_HTTP_BODY_TIMEOUT_MS = REQUEST_BODY_TIMEOUT_MS;
const PRIVATE_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
};
const EXAMPLE = {
  method: "POST",
  path: "/v1/artifacts",
  headers: {
    "Content-Type": "application/json",
    "Idempotency-Key": "artifact-upload-1",
  },
  body: {
    session_id: `S-${"A".repeat(26)}`,
    sha256: "0".repeat(64),
    size_bytes: 120,
    encoding: "text",
  },
};

type Operation =
  | "declare"
  | "inventory"
  | "resume"
  | "status"
  | "complete"
  | "content"
  | "renew"
  | "resumable"
  | "part";
export function artifactRoute(
  path: string,
  method = "POST",
): { operation: Operation; id: string | null; method: string; partNumber?: number } | undefined {
  if (path === "/v1/artifacts")
    return method === "GET"
      ? { operation: "inventory", id: null, method: "GET" }
      : { operation: "declare", id: null, method: "POST" };
  const match =
    /^\/v1\/artifacts\/(AU-[a-f0-9]{32})(?:\/(complete|content|renew|resumable|resume)|\/parts\/([1-4]))?$/.exec(
      path,
    );
  if (!match?.[1]) return undefined;
  if (match[3])
    return { operation: "part", id: match[1], method: "PUT", partNumber: Number(match[3]) };
  const operation =
    match[2] === "complete"
      ? "complete"
      : match[2] === "content"
        ? "content"
        : match[2] === "renew"
          ? "renew"
          : match[2] === "resumable"
            ? "resumable"
            : match[2] === "resume"
              ? "resume"
              : "status";
  return {
    operation,
    id: match[1],
    method:
      operation === "complete" ||
      operation === "renew" ||
      operation === "resumable" ||
      operation === "resume"
        ? "POST"
        : operation === "content" && method === "HEAD"
          ? "HEAD"
          : "GET",
  };
}

export interface ArtifactHttpOptions {
  readonly db: D1Database;
  readonly bucket: R2Bucket;
  readonly codec: ArtifactReplayCodec;
  readonly signing?: ArtifactSigningConfig;
  /** This is EnrollmentService.credentialBinding in production, never a header hint. */
  readonly authenticate: (token: string) => Promise<FellowCredentialBinding | undefined>;
  readonly clock?: () => number;
  readonly waitUntil?: (task: Promise<unknown>) => void;
}

function contract(status: number, detail: string, extra: Record<string, string> = {}): Response {
  return validatedProblem({
    status,
    code: "SCHEMA_INVALID",
    title: "Artifact request needs correction",
    detail,
    fixHint:
      "Follow the artifact upload schema. Keep the returned PUT URL private; send the file bytes only to that URL.",
    rule: "A5",
    extensions: { schema: ARTIFACT_UPLOADS_SCHEMA_ID, example: EXAMPLE },
    headers: { ...PRIVATE_HEADERS, ...extra },
  });
}

/** Only one byte interval is served. Unsupported units, malformed syntax,
 * multiple ranges and oversized headers fall back to the complete response.
 * Bounded BigInt parsing avoids rounding an attacker-supplied large offset into
 * a different interval; an oversized end or suffix still has ordinary HTTP
 * clamping semantics. null means a valid but unsatisfiable byte range. */
function artifactByteRange(
  value: string | null,
  size: number,
): { start: number; end: number } | null | undefined {
  if (value === null || value.length > 128) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  const startText = match?.[1];
  const endText = match?.[2];
  if (startText === undefined || endText === undefined || (startText === "" && endText === ""))
    return undefined;
  const length = BigInt(size);
  if (length === 0n) return null;
  if (startText === "") {
    const suffix = BigInt(endText);
    if (suffix === 0n) return null;
    return { start: suffix >= length ? 0 : Number(length - suffix), end: size - 1 };
  }
  const start = BigInt(startText);
  const end = endText === "" ? length - 1n : BigInt(endText);
  if (start >= length || end < start) return null;
  return { start: Number(start), end: end >= length ? size - 1 : Number(end) };
}

function artifactRangeUnavailable(size: number, etag: string): Response {
  return validatedProblem({
    status: 416,
    code: "SCHEMA_INVALID",
    title: "Artifact byte range is not satisfiable",
    detail: "The requested interval does not overlap the verified private artifact.",
    fixHint:
      "Resume with one byte range inside the Content-Range total, or omit Range to retrieve the complete artifact. Use its strong ETag in If-Range when continuing an earlier download.",
    rule: "A5",
    extensions: {
      schema: ARTIFACT_UPLOADS_SCHEMA_ID,
      example: {
        method: "GET",
        path: "/v1/artifacts/{uploadId}/content",
        headers: { Range: "bytes=0-" },
      },
    },
    headers: {
      ...PRIVATE_HEADERS,
      "accept-ranges": "bytes",
      "content-range": `bytes */${size}`,
      etag,
    },
  });
}

function denied(): Response {
  return validatedProblem({
    status: 401,
    code: "UNAUTHORIZED",
    title: "Private artifact unavailable",
    detail: "This request is not authorized for the private artifact operation.",
    fixHint:
      "Use a currently valid Fellow credential and an authorized session or upload identifier.",
    headers: PRIVATE_HEADERS,
  });
}
/** Object storage gets longer than a database: its own time limit is 15 seconds. */
const ARTIFACT_RETRY_AFTER = "30";
/** A read answers after its cause: 503 when waiting can help, otherwise 500. The outcome of a
 * write is open in both cases, so it always says: the same request, the same key. */
export function artifactUnavailable(method: string, error?: unknown): Response {
  const reads = method === "GET" || method === "HEAD";
  const read = readFailure(
    error,
    "Retry later with the same request. Contact the operator if this persists.",
  );
  const status = reads ? read.status : 503;
  const response = validatedProblem({
    status,
    code: "INTERNAL_ERROR",
    title: "Artifact storage unavailable",
    detail: "The artifact operation could not be completed safely.",
    fixHint: reads
      ? read.fixHint
      : "Retry later with the same request and Idempotency-Key. Contact the operator if this persists.",
    headers: {
      ...PRIVATE_HEADERS,
      ...(status === 503 ? { "retry-after": ARTIFACT_RETRY_AFTER } : {}),
    },
  });
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}
/** A setting of this deployment is missing or invalid. Only its operator can change that. */
export function artifactsNotConfigured(method: string): Response {
  const response = validatedProblem({
    status: 503,
    code: "INTERNAL_ERROR",
    title: "Artifact storage is not configured",
    detail: "This deployment cannot carry out this artifact operation. Nothing was changed.",
    fixHint: "Waiting will not help. Report the route and time to the operator.",
    headers: PRIVATE_HEADERS,
    waitsForPerson: true,
  });
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}
function failure(error: unknown, method: string): Response {
  if (!(error instanceof ArtifactUploadError)) return artifactUnavailable(method, error);
  switch (error.code) {
    case "PARTS_MISSING":
      if (!(error instanceof ArtifactPartsMissingError)) return artifactUnavailable(method, error);
      return validatedProblem({
        status: 503,
        code: "ARTIFACT_PARTS_MISSING",
        title: "Acknowledged artifact parts need repair",
        detail: "Completion observed missing storage objects for the named acknowledged parts.",
        fixHint:
          "Read status and verify the same upload digest and authorization generation. Resend only the named parts with their exact original bytes and retained Idempotency-Keys, then retry completion once. Stop if storage or authorization remains unavailable.",
        rule: "A5",
        extensions: {
          schema: ARTIFACT_UPLOADS_SCHEMA_ID,
          example: {
            method: "PUT",
            path: `/v1/artifacts/AU-${"0".repeat(32)}/parts/1`,
            headers: {
              "Content-Type": "application/octet-stream",
              "Idempotency-Key": "artifact-part-1",
            },
            body_source: "The exact original slice identified by the acknowledged part receipt.",
          },
          artifact_part_repair: error.repair,
        },
        headers: { ...PRIVATE_HEADERS, "retry-after": "0" },
      });
    case "NOT_FOUND":
    case "NOT_ALLOWED":
      return denied();
    case "MISMATCH":
      return contract(
        422,
        "The uploaded bytes do not match the manifest, or the manifest does not match its schema.",
      );
    case "CONFLICT":
      return contract(
        409,
        "The Idempotency-Key or upload state conflicts with an existing operation. Recover the original receipt or start a distinct upload.",
      );
    case "RECOVERY_LIMIT":
      return validatedProblem({
        status: 429,
        code: "WRITE_REFUSED",
        title: "Artifact resumption limit reached",
        detail: "This manifest has reached its bounded number of session resumptions.",
        fixHint:
          "Continue with its current authorization or create a separately budgeted manifest. Resumption never extends the original completion deadline.",
        headers: PRIVATE_HEADERS,
      });
    case "RENEWAL_LIMIT":
      return validatedProblem({
        status: 429,
        code: "WRITE_REFUSED",
        title: "Artifact renewal limit reached",
        detail: "This manifest has reached its bounded number of PUT renewals.",
        fixHint:
          "Retry completion if the bytes arrived, or reuse an existing unexpired grant. A distinct manifest requires a new byte reservation.",
        headers: PRIVATE_HEADERS,
      });
    case "EXPIRED":
      return contract(
        410,
        "The completion or replay window has expired. A new manifest requires a new Idempotency-Key and a live session.",
      );
    case "NOT_UPLOADED":
      return contract(
        409,
        "The upload is incomplete. GET its status, upload any missing resumable parts or finish its whole-object PUT, then retry completion on the same manifest.",
        { "retry-after": "5" },
      );
    case "BUSY":
      return contract(
        409,
        `Another attempt holds this upload. Repeat this request after Retry-After, without creating another manifest.${
          error instanceof ArtifactBusyError
            ? ` If that attempt was lost, the upload is free again in ${error.releasedInSeconds} seconds at the latest.`
            : ""
        }`,
        {
          "retry-after": String(
            error instanceof ArtifactBusyError
              ? error.retryAfterSeconds
              : ARTIFACT_BUSY_RETRY_SECONDS,
          ),
        },
      );
    case "BUDGET":
      return validatedProblem({
        status: 429,
        code: "WRITE_REFUSED",
        title: "Artifact issuance budget exhausted",
        detail:
          "No further upload capability was issued. Existing reservations still count toward the issuance budgets.",
        fixHint:
          "Reuse existing uploads. Rolling reservations age out within a day; an exhausted lifetime grant additionally requires sponsor action.",
        headers: { ...PRIVATE_HEADERS, "retry-after": "86400" },
      });
    case "CONTENT_REFUSED":
      return validatedProblem({
        status: 403,
        code: "WRITE_REFUSED",
        title: "Artifact not admitted",
        detail: "The artifact remains private and was not admitted for use.",
        fixHint:
          "Consult /policy.md for policy and appeal guidance. Do not repeatedly submit the unchanged artifact.",
        headers: PRIVATE_HEADERS,
      });
    default:
      return artifactUnavailable(method, error);
  }
}

function json(value: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...PRIVATE_HEADERS, "content-type": "application/json; charset=utf-8", ...extra },
  });
}
async function statusView(db: D1Database, row: ArtifactManifest, now: number, mayResume = false) {
  const verified = row.state === "verified";
  const resumable = await readArtifactResumableProgress(db, row);
  return ArtifactStatusResponseSchema.parse({
    schema: ARTIFACT_UPLOADS_SCHEMA_ID,
    upload_id: row.upload_id,
    sha256: row.sha256,
    size_bytes: row.size_bytes,
    encoding: row.encoding,
    created_at: row.created_at,
    expires_at: row.expires_at,
    storage: "private",
    authorization: {
      original_session_id: row.session_id,
      session_id: row.authorization_session_id,
      generation: row.authorization_generation,
    },
    recovery:
      mayResume &&
      row.state === "presigned" &&
      now < row.expires_at &&
      row.authorization_generation < ARTIFACT_MAX_RESUMPTIONS
        ? {
            resume_path: `/v1/artifacts/${row.upload_id}/resume`,
            expected_generation: row.authorization_generation,
          }
        : null,
    state: row.state === "presigned" && now >= row.expires_at ? "expired" : row.state,
    verification: verified ? "bytes-only" : "not-verified",
    verified_at: row.verified_at,
    content_type: row.content_type,
    content_path: verified ? `/v1/artifacts/${row.upload_id}/content` : null,
    ...(verified
      ? { publications_path: artifactPublicationInventoryPath({ upload_id: row.upload_id }) }
      : {}),
    ...(resumable ? { resumable } : {}),
  });
}

/** Central policy sees actual current usage. A replay is handled before this
 * new-effect gate: it neither reserves bytes again nor extends the PUT expiry. */
async function authorizeNew(
  options: ArtifactHttpOptions,
  credential: FellowCredentialBinding,
  problem: string,
  requested: number,
  now: number,
): Promise<void> {
  const row = await options.db
    .prepare(`SELECT p.status, p.unlisted, m.role,
      (SELECT COUNT(*) FROM events e WHERE e.writer_credential_id = ?) AS event_usage,
      (SELECT COALESCE(SUM(a.size_bytes), 0) FROM artifact_uploads a WHERE a.fellow_id = ?) AS artifact_usage
    FROM problems p JOIN problem_memberships m ON m.problem_id = p.id AND m.fellow_id = ? WHERE p.id = ?`)
    .bind(credential.credentialId, credential.fellowId, credential.fellowId, problem)
    .first<{
      status: string;
      unlisted: number;
      role: "observer" | "contributor" | "steward";
      event_usage: number;
      artifact_usage: number;
    }>();
  if (
    !row ||
    !["observer", "contributor", "steward"].includes(row.role) ||
    !Number.isSafeInteger(row.event_usage) ||
    !Number.isSafeInteger(row.artifact_usage)
  )
    throw new ArtifactUploadError("NOT_ALLOWED");
  if (
    authorizeFellowWrite({
      effect: "upload-artifacts",
      credential,
      now,
      target: {
        kind: "existing-problem",
        problemId: problem,
        publication: row.status === "private-draft" ? "private-draft" : "published",
        unlisted: row.unlisted === 1,
        membershipRole: row.role,
      },
      usage: { eventsRecorded: row.event_usage, artifactBytesRecorded: row.artifact_usage },
      artifactBytesRequested: requested,
    }).decision !== "allow"
  )
    throw new ArtifactUploadError("NOT_ALLOWED");
}

async function partBody(request: Request, size: number): Promise<Uint8Array> {
  const length = request.headers.get("content-length");
  if (size < 1 || size > ARTIFACT_PART_SIZE_BYTES || (length !== null && length !== String(size)))
    throw new Error("PART_SIZE_INVALID");
  const body = await readBoundedRequestBody(request, size, ARTIFACT_HTTP_BODY_TIMEOUT_MS);
  if (!body.ok || body.bytes.length !== size) throw new Error("PART_SIZE_INVALID");
  return body.bytes;
}

/** Actual Request/Response adapter; authentication is always fresh and all
 * public bucket operations are deliberately absent from this private surface. */
export async function handleArtifactHttp(
  request: Request,
  options: ArtifactHttpOptions,
): Promise<Response | undefined> {
  const response = await handleArtifactHttpRequest(request, options);
  // HEAD never emits bytes, including authentication and storage refusals.
  // It still passes through the same authority and full-integrity checks.
  return request.method === "HEAD" && response !== undefined
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

/**
 * Why work on an upload was refused, when the session that the upload belongs to has closed. The
 * request names only the upload. Its owner is checked again first, so a token that has just lost
 * its access keeps the plain refusal. A read that fails throws, as in `closedSessionRefusal`.
 */
async function uploadSessionClosed(
  db: D1Database,
  credential: FellowCredentialBinding,
  uploadId: string,
  now: number,
): Promise<Response | undefined> {
  let upload: Awaited<ReturnType<typeof readArtifactManifest>>;
  try {
    upload = await readArtifactManifest(db, credential, uploadId, now);
  } catch (error) {
    if (error instanceof ArtifactUploadError) return undefined;
    throw error;
  }
  if (upload.state !== "presigned" || now >= upload.expires_at) return undefined;
  return closedSessionRefusal(db, {
    sessionId: upload.authorization_session_id,
    fellowId: credential.fellowId,
    now,
    fixHint: `Open a new session on the same problem. Then send its session_id, with expected_generation from GET /v1/artifacts/${uploadId}, to POST /v1/artifacts/${uploadId}/resume and repeat this request. Stored parts and the deadline stay as they are.`,
  });
}

async function handleArtifactHttpRequest(
  request: Request,
  options: ArtifactHttpOptions,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const route = artifactRoute(url.pathname, request.method);
  if (!route) return undefined;
  /** The session that the request itself names, once it is known. */
  let named: { readonly sessionId: string; readonly fellowId: string } | undefined;
  /** The Fellow at work on an upload that the request names instead of a session. */
  let worker: FellowCredentialBinding | undefined;
  try {
    if (url.search !== "" && route.operation !== "inventory")
      return contract(
        400,
        "Artifact routes accept no query parameters. Credentials belong only in the Authorization header.",
      );
    if (request.method !== route.method)
      return contract(405, `This artifact operation requires ${route.method}.`, {
        allow: route.operation === "content" ? "GET, HEAD" : route.method,
      });
    if (request.headers.has("asimp-service-envelope")) return denied();
    const match = /^Bearer ([^\s,]+)$/i.exec(request.headers.get("authorization") ?? "");
    if (!match?.[1] || match[1].length > 256) return denied();
    const credential = await options.authenticate(match[1]);
    if (!credential || credential.credentialProfile !== "bearer") return denied();
    const clock = options.clock ?? Date.now;
    if (["part", "complete", "renew", "resumable"].includes(route.operation)) worker = credential;
    if (route.operation === "inventory") {
      const fields = Object.fromEntries(url.searchParams);
      const query = ArtifactInventoryQuerySchema.safeParse(fields);
      if (!query.success || [...url.searchParams.keys()].length !== Object.keys(fields).length)
        return contract(
          400,
          "Use only after from next_after and a canonical limit from 1 to 50. Repeated query fields are refused.",
        );
      return json(await listArtifactUploads(options.db, credential, query.data, clock()));
    }
    if (route.operation === "part") {
      if (request.headers.get("content-type") !== "application/octet-stream")
        return contract(
          415,
          "Upload each private part as application/octet-stream to its status-provided path with a Fellow bearer.",
        );
      if (!ArtifactIdempotencyKeySchema.safeParse(request.headers.get("idempotency-key")).success)
        return contract(400, "Supply a stable Idempotency-Key for the part request.");
      const row = await readArtifactManifest(options.db, credential, route.id!, clock());
      // Authorize before consuming a potentially large body, then repeat at
      // admission and in the D1 receipt trigger after the storage operation.
      await authorizeNew(options, credential, row.problem_id, 0, clock());
      const progress = await readArtifactResumableProgress(options.db, row);
      if (!progress)
        return contract(409, "Start resumable uploads on this manifest before sending parts.");
      const size = Math.min(
        ARTIFACT_PART_SIZE_BYTES,
        row.size_bytes - (route.partNumber! - 1) * ARTIFACT_PART_SIZE_BYTES,
      );
      let bytes: Uint8Array;
      try {
        bytes = await partBody(request, size);
      } catch {
        return contract(
          422,
          "Send exactly the size_bytes reported for this part, without content encoding, within the request deadline.",
        );
      }
      const receipt = await putArtifactPart(
        options.db,
        options.bucket,
        credential,
        route.id!,
        route.partNumber!,
        bytes,
        clock,
        (manifest) => authorizeNew(options, credential, manifest.problem_id, 0, clock()),
      );
      return json(ArtifactUploadedPartSchema.parse(receipt));
    }
    if (
      route.operation === "declare" ||
      route.operation === "complete" ||
      route.operation === "renew" ||
      route.operation === "resumable" ||
      route.operation === "resume"
    ) {
      if (
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
          request.headers.get("content-type") ?? "",
        )
      )
        return contract(
          415,
          "Send an application/json request body; the file itself is uploaded to the returned R2 PUT URL.",
        );
      const key = ArtifactIdempotencyKeySchema.safeParse(request.headers.get("idempotency-key"));
      if (!key.success)
        return contract(
          400,
          "Supply a stable Idempotency-Key of 1–128 letters, digits, periods, colons, underscores or hyphens.",
        );
      let value: unknown;
      try {
        value = await readUnambiguousJsonBody(request, ARTIFACT_HTTP_MAX_BODY);
      } catch {
        return contract(
          400,
          "Send complete UTF-8 JSON with unique fields within the 8 KiB manifest limit and request deadline.",
        );
      }
      if (route.operation === "declare") {
        const input = ArtifactDeclareRequestSchema.safeParse(value);
        if (!input.success)
          return contract(
            422,
            "Use an owned session, a lowercase SHA-256 digest, exact byte length, and text or lake-archive encoding. Other fields are not accepted.",
          );
        if (options.signing === undefined) return artifactsNotConfigured(request.method);
        named = { sessionId: input.data.session_id, fellowId: credential.fellowId };
        const receipt = await declareArtifact(
          options.db,
          options.bucket,
          options.codec,
          options.signing,
          credential,
          {
            sessionId: input.data.session_id,
            sha256: input.data.sha256,
            size: input.data.size_bytes,
            encoding: input.data.encoding,
          },
          key.data,
          clock,
          (problem) => authorizeNew(options, credential, problem, input.data.size_bytes, clock()),
        );
        return json(
          ArtifactDeclareResponseSchema.parse({
            ...receipt,
            schema: ARTIFACT_UPLOADS_SCHEMA_ID,
            status_path: `/v1/artifacts/${receipt.upload_id}`,
            complete_path: `/v1/artifacts/${receipt.upload_id}/complete`,
            renew_path: `/v1/artifacts/${receipt.upload_id}/renew`,
            resumable_path: `/v1/artifacts/${receipt.upload_id}/resumable`,
          }),
          201,
          { location: `/v1/artifacts/${receipt.upload_id}` },
        );
      }
      if (route.operation === "resume") {
        const input = ArtifactResumeRequestSchema.safeParse(value);
        if (!input.success)
          return contract(
            422,
            "Send an owned live session_id on this upload's problem and the expected_generation from its current status.",
          );
        named = { sessionId: input.data.session_id, fellowId: credential.fellowId };
        return json(
          await resumeArtifactUpload(
            options.db,
            credential,
            route.id!,
            input.data,
            key.data,
            clock,
            (manifest) => authorizeNew(options, credential, manifest.problem_id, 0, clock()),
          ),
        );
      }
      if (route.operation === "resumable") {
        if (!ArtifactResumableRequestSchema.safeParse(value).success)
          return contract(
            422,
            "Resumable setup takes an empty JSON object. It retains the original manifest and selects immutable private parts for completion.",
          );
        const row = await startArtifactResumable(
          options.db,
          options.bucket,
          credential,
          route.id!,
          clock,
          (manifest) => authorizeNew(options, credential, manifest.problem_id, 0, clock()),
        );
        return json(await statusView(options.db, row, clock()));
      }
      if (route.operation === "renew") {
        if (!ArtifactRenewRequestSchema.safeParse(value).success)
          return contract(
            422,
            "Renewal takes an empty JSON object. It preserves the original digest, size and completion deadline; it does not resume a byte range.",
          );
        if (options.signing === undefined) return artifactsNotConfigured(request.method);
        const receipt = await renewArtifactPut(
          options.db,
          options.bucket,
          options.codec,
          options.signing,
          credential,
          route.id!,
          key.data,
          clock,
          (manifest) => authorizeNew(options, credential, manifest.problem_id, 0, clock()),
        );
        return json(
          ArtifactRenewResponseSchema.parse({
            ...receipt,
            schema: ARTIFACT_UPLOADS_SCHEMA_ID,
            status_path: `/v1/artifacts/${receipt.upload_id}`,
            complete_path: `/v1/artifacts/${receipt.upload_id}/complete`,
            renew_path: `/v1/artifacts/${receipt.upload_id}/renew`,
          }),
        );
      }
      if (!ArtifactCompleteRequestSchema.safeParse(value).success)
        return contract(
          422,
          "Completion takes an empty JSON object. The manifest already binds the actor, digest and size.",
        );
      const row = await completeArtifact(
        options.db,
        options.bucket,
        credential,
        route.id!,
        clock,
        (manifest) => authorizeNew(options, credential, manifest.problem_id, 0, clock()),
        options.waitUntil,
      );
      return json(await statusView(options.db, row, clock()));
    }
    if (route.operation === "status") {
      const row = await readArtifactManifest(options.db, credential, route.id!, clock());
      let mayResume = false;
      if (row.state === "presigned" && clock() < row.expires_at) {
        try {
          await authorizeNew(options, credential, row.problem_id, 0, clock());
          mayResume = true;
        } catch (error) {
          if (!(error instanceof ArtifactUploadError) || error.code !== "NOT_ALLOWED") throw error;
        }
      }
      const status = await statusView(options.db, row, clock(), mayResume);
      // Progress and recovery checks await further D1 reads. As on content
      // downloads, recheck ownership and credential lifetime before release.
      await readArtifactManifest(options.db, credential, row.upload_id, clock());
      return json(status);
    }
    const result = await readVerifiedArtifact(
      options.db,
      options.bucket,
      credential,
      route.id!,
      clock,
    );
    const etag = `"sha256:${result.manifest.sha256}"`;
    // A partial read never bypasses whole-object digest verification or the
    // final authority recheck. No date validator is issued, so dates and weak
    // If-Range values conservatively receive the complete representation.
    const ifRange = request.headers.get("if-range");
    const range =
      request.method === "GET" && (ifRange === null || ifRange === etag)
        ? artifactByteRange(request.headers.get("range"), result.bytes.length)
        : undefined;
    if (range === null) return artifactRangeUnavailable(result.bytes.length, etag);
    const contentBytes =
      range === undefined ? result.bytes : result.bytes.subarray(range.start, range.end + 1);
    return new Response(
      request.method === "HEAD" ? null : (contentBytes.slice().buffer as ArrayBuffer),
      {
        status: range === undefined ? 200 : 206,
        headers: {
          ...PRIVATE_HEADERS,
          "content-type": result.manifest.content_type!,
          "content-length": String(contentBytes.length),
          "accept-ranges": "bytes",
          etag,
          ...(range === undefined
            ? {}
            : { "content-range": `bytes ${range.start}-${range.end}/${result.bytes.length}` }),
          "content-disposition": `attachment; filename="${result.manifest.sha256}.${result.manifest.encoding === "text" ? "txt" : "tar.gz"}"`,
          "content-security-policy": "sandbox; default-src 'none'",
          "x-artifact-sha256": result.manifest.sha256,
        },
      },
    );
  } catch (error) {
    if (error instanceof CredentialLookupError) return credentialLookupProblem(error, request);
    if (
      error instanceof ArtifactUploadError &&
      // A lock that a lost attempt left behind must not hide that the session is over.
      (error.code === "NOT_ALLOWED" || error.code === "NOT_FOUND" || error.code === "BUSY")
    ) {
      const now = (options.clock ?? Date.now)();
      try {
        const closed = named
          ? await closedSessionRefusal(options.db, { ...named, now })
          : worker && (await uploadSessionClosed(options.db, worker, route.id!, now));
        if (closed) return closed;
      } catch (unread) {
        return failure(unread, request.method);
      }
    }
    return failure(error, request.method);
  } finally {
    cancelUnconsumedRequestBody(request);
  }
}
