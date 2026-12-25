import { isTrustedStoaOrigin } from "@asimposium/contracts";
import {
  ArtifactPublicationInventorySchema,
  ArtifactPublicationReceiptSchema,
  ArtifactPublicationRequestSchema,
  ArtifactPublicationRetryReceiptSchema,
  ArtifactPublicationRetryRequestSchema,
  ArtifactPublicationStatusSchema,
  EvidenceArtifactsSchema,
  PublicArtifactManifestSchema,
} from "@asimposium/contracts/artifact-publications";
import { cancelUnconsumedRequestBody } from "../auth/http.ts";
import { lookUpFellow } from "../enrollment/credential-lookup.ts";
import { validatedProblem } from "../http/envelope.ts";
import { PassingReadError } from "../http/passing-read.ts";
import { readFailure } from "../http/storage-failure.ts";
import {
  closedProblemRefusal,
  refuseProblemWrite,
  refuseSessionWhileHidden,
} from "../problems/closed-problem.ts";
import { closedPageNotice, mergedPageNotice, withPageNotice } from "../problems/merges-http.ts";
import { closedWithoutMerge, readMergeNotice } from "../problems/merges-read.ts";
import {
  WORKERS_AI_MODEL_VERSION,
  WORKERS_AI_POLICY_VERSION,
  WorkersAIScreeningProvider,
  type WorkersAiBinding,
  workersAIConfigurationDigest,
} from "../screening/workers-ai.ts";
import { closedSessionRefusal } from "../sessions/closed-session.ts";
import { isArchivedProblemWriteError } from "../sessions/problem-archive-admission.ts";
import { isProblemMembershipAdmissionError } from "../sessions/problem-membership-admission.ts";
import {
  checkAndReserveQuota,
  parseSponsorLimit,
  settleQuotaReservation,
} from "../sessions/quota.ts";
import { artifactPublicationOrigin } from "./artifact-publication-bytes.ts";
import {
  artifactPublicationRoute,
  handleArtifactPublicationHttp,
  PublicationHttpError,
  type PublicationHttpOperations,
} from "./artifact-publication-http.ts";
import { listArtifactPublications } from "./artifact-publication-inventory.ts";
import {
  drainArtifactPublications,
  publicationScreenContext,
} from "./artifact-publication-outbox.ts";
import {
  readEvidenceArtifactsWithMetadata,
  readPublicArtifactManifest,
} from "./artifact-publication-read.ts";
import { reconcilePublishedArtifacts } from "./artifact-publication-reconcile.ts";
import { retryArtifactPublication } from "./artifact-publication-retry.ts";
import { PUBLICATION_SCREEN_BYTES, screenBoundArtifact } from "./artifact-publication-screen.ts";
import {
  ArtifactPublicationError,
  type PublicationCommandOptions,
  publicationHash,
  publicationStatus,
  publicationStorageAvailable,
  readPublicationJob,
  requestArtifactPublication,
} from "./artifact-publication-store.ts";
import { type ArtifactRuntimeEnv, artifactAuthority } from "./artifact-runtime.ts";
import { ArtifactUploadError, readArtifactManifest } from "./artifact-store.ts";
import { KraterProblemClosedError, writeLedgerEvent } from "./krater.ts";

function originFor(env: ArtifactRuntimeEnv): string {
  const origin = artifactPublicationOrigin(env.STOA_ORIGIN);
  if (origin === undefined) throw new PublicationHttpError("NOT_CONFIGURED");
  return origin;
}
async function mapped<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PublicationHttpError) throw error;
    if (isArchivedProblemWriteError(error) || isProblemMembershipAdmissionError(error))
      throw new PublicationHttpError("DENIED");
    if (error instanceof ArtifactPublicationError) {
      throw new PublicationHttpError(
        error.code === "NOT_ALLOWED" ? "DENIED" : error.code,
        undefined,
        undefined,
        error,
      );
    }
    if (error instanceof ArtifactUploadError) {
      if (error.code === "NOT_FOUND" || error.code === "NOT_ALLOWED")
        throw new PublicationHttpError("NOT_FOUND");
      if (error.code === "CONTENT_REFUSED") throw new PublicationHttpError("DENIED");
    }
    throw new PublicationHttpError("UNAVAILABLE", undefined, undefined, error);
  }
}

/** The request names its session. When that one closed, or a control hides its problem, the answer
 * says so instead of the general refusal: the evidence of a hidden problem is not found, and when
 * the hiding comes during the request its last check fails. Each of these errors means that nothing
 * was recorded. */
async function inSession<T>(
  env: ArtifactRuntimeEnv,
  fellowId: string,
  sessionId: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ArtifactPublicationError) {
      const own = { sessionId, fellowId };
      const refusal =
        (error.code === "NOT_FOUND" ? undefined : await closedSessionRefusal(env.DB, own)) ??
        // A key that was used for another request stays that.
        (error.code === "CONFLICT" ? undefined : await refuseSessionWhileHidden(env.DB, own));
      if (refusal) throw new PublicationHttpError("DENIED", undefined, refusal);
    }
    throw error;
  }
}

/** Real production dependencies, constructed lazily by operation. Anonymous
 * provenance reads do not require an enrollment key, signing key or AI call. */
export function artifactPublicationOperations(env: ArtifactRuntimeEnv): PublicationHttpOperations {
  return {
    problem: validatedProblem,
    authenticate: (token) => lookUpFellow(artifactAuthority(env).service, token),
    decodeRequest(value) {
      const parsed = ArtifactPublicationRequestSchema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    },
    decodeRetryRequest(value) {
      const parsed = ArtifactPublicationRetryRequestSchema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    },
    inventory: (actor, query) =>
      mapped(async () =>
        ArtifactPublicationInventorySchema.parse(
          await listArtifactPublications(env.DB, actor, originFor(env), query),
        ),
      ),
    retry: (actor, id, input, key) =>
      mapped(async () =>
        ArtifactPublicationRetryReceiptSchema.parse(
          await inSession(env, actor.fellowId, input.session_id, () =>
            retryArtifactPublication(
              {
                db: env.DB,
                privateBucket: env.ARTIFACTS,
                artifactOrigin: originFor(env),
                readUpload: (owner, uploadId, now) =>
                  readArtifactManifest(env.DB, owner, uploadId, now),
              },
              actor,
              id,
              input,
              key,
            ),
          ),
        ),
      ),
    publish: (actor, upload, input, key) =>
      mapped(async () => {
        const artifactOrigin = originFor(env);
        let reserved: string | undefined;
        // The last step before anything is recorded, and after a replay was answered.
        const reserve: PublicationCommandOptions["reserve"] = async (params) => {
          const closed = await refuseProblemWrite(env.DB, params.problemId, "artifact-publication");
          if (closed) throw new PublicationHttpError("DENIED", undefined, closed);
          const result = await checkAndReserveQuota(env.DB, {
            ...params,
            sponsorLimit: parseSponsorLimit(env.SPONSOR_PROMOTION_RATE_LIMIT),
          });
          if (!result.allowed) {
            if (result.reason === "RATE_LIMITED")
              throw new PublicationHttpError("THROTTLED", result.retryAfterSeconds);
            if (result.reason === "IN_FLIGHT_CONFLICT")
              throw new PublicationHttpError("BUSY", result.retryAfterSeconds);
            throw new PublicationHttpError("CONFLICT");
          }
          reserved = result.reservation.reservationId;
          return reserved;
        };
        const receipt = await inSession(env, actor.fellowId, input.session_id, () =>
          requestArtifactPublication(
            {
              db: env.DB,
              privateBucket: env.ARTIFACTS,
              artifactOrigin,
              reserve,
              readUpload: (owner, id, now) => readArtifactManifest(env.DB, owner, id, now),
              writeLedger: (event, projection) => writeLedgerEvent(env.DB, event, projection),
            },
            actor,
            upload,
            input,
            key,
          ),
        ).catch(async (error: unknown) => {
          // Without effect when the publication did commit: that settled the reservation.
          if (reserved) await settleQuotaReservation(env.DB, reserved, "settled_failed");
          if (error instanceof KraterProblemClosedError)
            throw new PublicationHttpError(
              "DENIED",
              undefined,
              await closedProblemRefusal(env.DB, error.problemId, error.status),
            );
          throw error;
        });
        return ArtifactPublicationReceiptSchema.parse(receipt);
      }),
    status: (actor, id) =>
      mapped(async () => {
        const origin = originFor(env),
          job = await readPublicationJob(env.DB, id);
        if (!job || job.fellow_id !== actor.fellowId || job.artifact_origin !== origin)
          throw new PublicationHttpError("NOT_FOUND");
        // The shared owner-read gate rechecks grant, panic, lifecycle, membership
        // and problem visibility. Knowing an AP id is never private-read authority.
        await readArtifactManifest(env.DB, actor, job.upload_id, Date.now());
        // The scheduled check of the stored file decides this again.
        if (job.state === "published" && !(await publicationStorageAvailable(env.DB, id)))
          throw new PassingReadError("ARTIFACT_STORAGE_NOT_CONFIRMED");
        return ArtifactPublicationStatusSchema.parse(publicationStatus(job));
      }),
    manifest: (problem, id) =>
      mapped(async () => {
        const result = await readPublicArtifactManifest(env.DB, originFor(env), problem, id);
        return { face: PublicArtifactManifestSchema.parse(result.face), unlisted: result.unlisted };
      }),
    evidence: (problem, evidence, after, through, evidenceDigest, availabilityGeneration) =>
      mapped(async () => {
        const result = await readEvidenceArtifactsWithMetadata(
          env.DB,
          originFor(env),
          problem,
          evidence,
          after,
          through,
          evidenceDigest,
          availabilityGeneration,
        );
        return { face: EvidenceArtifactsSchema.parse(result.face), unlisted: result.unlisted };
      }),
  };
}

/** The public artifact faces are answered before the application sees them, so
 * they say here that their problem ended. No cache stores these answers. */
async function withArtifactPageNotice(
  request: Request,
  response: Response,
  problemId: string,
  env: ArtifactRuntimeEnv,
): Promise<Response> {
  if (response.status !== 200 && response.status !== 304) return response;
  const merge = await readMergeNotice(env.DB, problemId);
  if (merge === null && !(await closedWithoutMerge(env.DB, problemId))) return response;
  const notice = merge === null ? closedPageNotice(problemId) : mergedPageNotice(merge.notice);
  const noticed = await withPageNotice(request, response, notice, async (read) => {
    const original = await handleArtifactPublicationHttp(read, artifactPublicationOperations(env));
    if (original === undefined) throw new Error("NOTICED_ORIGINAL_UNAVAILABLE");
    return original;
  });
  const headers = new Headers(noticed.headers);
  for (const link of notice.links) headers.append("link", link);
  return new Response(noticed.body, { status: noticed.status, headers });
}

export async function artifactPublicationFetch(
  request: Request,
  env: ArtifactRuntimeEnv,
  next: () => Response | Promise<Response>,
): Promise<Response> {
  const route = artifactPublicationRoute(new URL(request.url).pathname);
  if (route === undefined) return next();
  let failure: unknown;
  try {
    const response = await handleArtifactPublicationHttp(
      request,
      artifactPublicationOperations(env),
    );
    if (response && (route.kind === "manifest" || route.kind === "evidence"))
      return await withArtifactPageNotice(request, response, route.problem, env);
    if (response) return response;
  } catch (error) {
    // Dependency failures never expose a private exception or binding.
    failure = error;
  }
  cancelUnconsumedRequestBody(request);
  const advice = "Retry the same operation later. Consult the operator if this persists.";
  const reads = request.method === "GET" || request.method === "HEAD";
  const read = readFailure(failure, advice);
  const status = reads ? read.status : 503;
  const response = validatedProblem({
    status,
    code: "INTERNAL_ERROR",
    title: "Artifact publication unavailable",
    detail: "The artifact publication operation could not be completed safely.",
    fixHint: reads ? read.fixHint : advice,
    headers: {
      "cache-control": "private, no-store",
      ...(status === 503 ? { "retry-after": "30" } : {}),
      "x-content-type-options": "nosniff",
    },
  });
  return request.method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

/** Called by the existing scheduled Worker, not by GET/HEAD and not by the
 * receipt-returning POST. The durable queue owns all retries and paid screens. */
export async function reconcileArtifactPublications(env: ArtifactRuntimeEnv) {
  const artifactOrigin = artifactPublicationOrigin(env.STOA_ORIGIN);
  if (artifactOrigin === undefined) {
    if (
      typeof env.STOA_ORIGIN === "string" &&
      isTrustedStoaOrigin(env.STOA_ORIGIN) &&
      new URL(env.STOA_ORIGIN).protocol === "http:"
    )
      return {
        published: 0,
        held: 0,
        retry: 0,
        lost: 0,
        idle: 0,
        skipped: "local-no-public-origin" as const,
      };
    throw new Error("ARTIFACT_PUBLICATION_ORIGIN_UNAVAILABLE");
  }
  return drainArtifactPublications({
    db: env.DB,
    privateBucket: env.ARTIFACTS,
    publicBucket: env.PUBLIC_ARTIFACTS,
    artifactOrigin,
    screen: async (job, content) => {
      // This callback is reached only for a queued, leased, digest-verified
      // publication. A release-authorized retry never depends on AI again.
      const baseConfiguration = await workersAIConfigurationDigest();
      const identity = {
        model_version: WORKERS_AI_MODEL_VERSION,
        policy_version: WORKERS_AI_POLICY_VERSION,
        configuration_digest: `sha256:${await publicationHash(
          JSON.stringify({
            scope: "artifact-publication-direct-v1",
            base_configuration_digest: baseConfiguration,
            max_body_bytes: PUBLICATION_SCREEN_BYTES,
          }),
        )}`,
      };
      return screenBoundArtifact(
        {
          body: content.screeningBody,
          body_digest: `sha256:${job.screening_sha256}`,
          context_digest: `sha256:${await publicationScreenContext(job)}`,
          identity,
        },
        async (bound, signal) => {
          if (env.AI === undefined) throw new Error("ARTIFACT_SCREENING_UNAVAILABLE");
          const provider = new WorkersAIScreeningProvider(env.AI as unknown as WorkersAiBinding, {
            maxBodyBytes: PUBLICATION_SCREEN_BYTES,
            resolveBody: (request) => {
              if (
                request.body_digest !== bound.body_digest ||
                request.context_digest !== bound.context_digest
              )
                throw new Error("ARTIFACT_SCREENING_BINDING_INVALID");
              return bound.body;
            },
          });
          return provider.screen(
            {
              example_id: "artifact-publication",
              body_digest: bound.body_digest,
              context_digest: bound.context_digest,
              identity: {
                ...bound.identity,
                corpus_revision: "artifact-publication-direct-v1",
                corpus_digest: bound.body_digest,
              },
            },
            signal,
          );
        },
      );
    },
  });
}

/** Storage integrity has no dependency on the screening provider. Run it even
 * when delivery is held or unavailable; GET/HEAD never cause storage writes. */
export async function reconcileArtifactAvailability(env: ArtifactRuntimeEnv) {
  const artifactOrigin = artifactPublicationOrigin(env.STOA_ORIGIN);
  if (artifactOrigin === undefined) {
    if (
      typeof env.STOA_ORIGIN === "string" &&
      isTrustedStoaOrigin(env.STOA_ORIGIN) &&
      new URL(env.STOA_ORIGIN).protocol === "http:"
    )
      return {
        available: 0,
        repaired: 0,
        unavailable: 0,
        lost: 0,
        idle: 0,
        failed: 0,
        skipped: "local-no-public-origin" as const,
      };
    throw new Error("ARTIFACT_PUBLICATION_ORIGIN_UNAVAILABLE");
  }
  return reconcilePublishedArtifacts({
    db: env.DB,
    privateBucket: env.ARTIFACTS,
    publicBucket: env.PUBLIC_ARTIFACTS,
    artifactOrigin,
  });
}
