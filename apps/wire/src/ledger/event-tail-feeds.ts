import type { D1Database } from "@cloudflare/workers-types";
import { validatedProblem } from "../http/envelope";
import { ifNoneMatchMatches } from "../http/representation";
import {
  PUBLIC_EXPORT_FORMAT,
  PUBLIC_EXPORT_OMISSION_FORMAT,
  type PublicProblemExportInput,
  serializePublicProblemExport,
  verifyPublicProblemExportChain,
} from "../krater/export";
import { readExportCheckpointBundle } from "../krater/export-signatures";
import { readCheckpoints, readEvents } from "../krater/krater";
import {
  collectPublicExportEvents,
  countWithheldExportPayloads,
  PUBLIC_EXPORT_MAX_BYTES,
  PUBLIC_EXPORT_MAX_EVENTS,
  PublicExportUnavailableError,
  readPublicExportCut,
  readPublicExportPayloadSnapshot,
  revalidatePublicExportCut,
} from "./event-export-snapshot";

export {
  eventTailFeedResponse,
  renderEventTailAtom,
  renderEventTailJsonFeed,
  renderEventTailRss,
} from "./event-feed-http";

async function buildPublicExportResponse(
  request: Request,
  problemId: string,
  problemTitle: string,
  db: D1Database,
  unlisted: boolean,
  checkpointVerifyKeys?: string,
): Promise<Response> {
  const cut = await readPublicExportCut(db, problemId);
  const events = await collectPublicExportEvents(
    cut,
    (afterSeq, limit) => readEvents(db, problemId, afterSeq, limit),
    request.signal,
  );
  const checkpoints = (await readCheckpoints(db, problemId)).filter(
    (checkpoint) => checkpoint.checkpointSeq <= cut.through,
  );
  const snapshot = await readPublicExportPayloadSnapshot(db, cut, events, request.signal, {
    allowWithheld: true,
  });
  const exportEvents: PublicProblemExportInput["events"] = events.map((event) => {
    if (snapshot.payloadOmissions.has(event.eventId))
      return {
        seq: event.seq,
        payloadSha256: event.payloadSha256,
        rowDigest: event.rowDigest,
        chainDigest: event.chainDigest,
        chainVersion: event.chainVersion,
        payloadJson: null,
        payloadOmission: "content_controlled" as const,
      };
    const payloadJson = snapshot.payloads.get(event.eventId);
    if (payloadJson === undefined) throw new PublicExportUnavailableError();
    return { ...event, payloadJson };
  });
  const checkpointSignatures = await readExportCheckpointBundle(
    db,
    checkpointVerifyKeys,
    problemId,
    cut.through,
  );

  // Derive generatedAt deterministically from visible (non-withheld) archive
  // records so identical public snapshots produce byte-identical gzip exports
  // and stable ETags across GET, HEAD, and If-None-Match 304 (without leaking
  // wall-clock noise or withheld event timestamps).
  let deterministicGeneratedAt =
    checkpointSignatures.signatures.at(-1)?.signed_at ?? "1970-01-01T00:00:00.000Z";
  for (let i = exportEvents.length - 1; i >= 0; i -= 1) {
    const candidate = exportEvents[i];
    if (candidate && candidate.payloadJson !== null) {
      deterministicGeneratedAt = candidate.createdAt;
      break;
    }
  }

  const ndjson = await serializePublicProblemExport({
    problemId,
    problemTitle,
    events: exportEvents,
    checkpoints,
    generatedAt: deterministicGeneratedAt,
    publicationNotices: snapshot.notices,
    checkpointSignatures,
  });

  if (new TextEncoder().encode(ndjson).byteLength > PUBLIC_EXPORT_MAX_BYTES) {
    throw new PublicExportUnavailableError();
  }
  // Use the same public grammar, signature association and integrity law as offline consumers.
  // Never publish a successful terminal record for a broken or incomplete archive.
  if (!(await verifyPublicProblemExportChain(ndjson)).intact)
    throw new PublicExportUnavailableError();
  request.signal.throwIfAborted();
  const stream = new Response(ndjson).body!.pipeThrough(new CompressionStream("gzip"));
  const compressedBuffer = await new Response(stream).arrayBuffer();
  const bytes = new Uint8Array(compressedBuffer);

  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const etag = `"export-gzip-${hash}"`;

  const current = await revalidatePublicExportCut(db, cut, snapshot);
  request.signal.throwIfAborted();
  const noindex = unlisted || current.unlisted;
  const headers = new Headers({
    "content-type": "application/gzip",
    "content-disposition": `attachment; filename="${problemId}.export.jsonl.gz"`,
    // Full payloads can be withdrawn without advancing the event cursor.
    // Unlike public envelope feeds, these archives must not be served stale.
    "cache-control": "private, no-store",
    "content-length": String(bytes.byteLength),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-asimposium-export-format":
      snapshot.payloadOmissions.size > 0 ? PUBLIC_EXPORT_OMISSION_FORMAT : PUBLIC_EXPORT_FORMAT,
    link:
      '<https://a.asimposium.org/schemas/screening.v1.json>; rel="describedby", ' +
      '<https://a.asimposium.org/schemas/ledger.v1.json>; rel="describedby"',
    etag,
  });
  if (noindex) headers.set("x-robots-tag", "noindex, nofollow");

  const matched = ifNoneMatchMatches(request.headers.get("if-none-match"), etag);
  if (matched) return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : bytes, {
    status: 200,
    headers,
  });
}

/** Recover through bounded public faces when strict public completeness is unavailable. */
export async function eventTailExportResponse(
  request: Request,
  problemId: string,
  problemTitle: string,
  db: D1Database,
  unlisted: boolean,
  checkpointVerifyKeys?: string,
): Promise<Response> {
  try {
    return await buildPublicExportResponse(
      request,
      problemId,
      problemTitle,
      db,
      unlisted,
      checkpointVerifyKeys,
    );
  } catch (error) {
    if (!(error instanceof PublicExportUnavailableError)) throw error;
    if ((await countWithheldExportPayloads(db, problemId)) > 0) {
      const withheld = validatedProblem({
        status: 409,
        code: "PUBLIC_EXPORT_CONTENT_WITHHELD",
        title: "The complete public archive is withheld",
        detail:
          "The controlled history cannot be represented as a safe public archive. Some event identities are not publicly disclosed, or their original commitments are unavailable. No incomplete archive is returned.",
        fixHint: `Read /p/${encodeURIComponent(problemId)}/events.ndjson?since=0&limit=200 and follow page_end.next; withheld payloads appear as unavailable there.`,
        rule: "A5",
        headers: { "cache-control": "private, no-store" },
        extensions: {
          schema: "https://a.asimposium.org/schemas/event-tail.v1.json",
          example: { path: `/p/${encodeURIComponent(problemId)}/events.ndjson?since=0&limit=200` },
        },
      });
      return request.method === "HEAD"
        ? new Response(null, { status: withheld.status, headers: withheld.headers })
        : withheld;
    }
    const response = validatedProblem({
      status: 500,
      code: "INTERNAL_ERROR",
      title: "The public archive is unavailable",
      detail:
        `A complete public archive within ${PUBLIC_EXPORT_MAX_EVENTS} events and ` +
        `${PUBLIC_EXPORT_MAX_BYTES} uncompressed bytes could not be established. No partial archive was returned.`,
      fixHint:
        `Read /p/${encodeURIComponent(problemId)}/events.ndjson?since=0&limit=200 instead. ` +
        "Follow page_end.next and available public object links; unavailable payloads must not be replaced with placeholders.",
      headers: { "cache-control": "private, no-store" },
    });
    return request.method === "HEAD"
      ? new Response(null, { status: response.status, headers: response.headers })
      : response;
  }
}
