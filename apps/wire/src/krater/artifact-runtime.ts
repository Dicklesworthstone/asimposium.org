import { isTrustedAgoraOrigin, isTrustedStoaOrigin } from "@asimposium/contracts";
import { cancelUnconsumedRequestBody } from "../auth/http.ts";
import { lookUpFellow } from "../enrollment/credential-lookup.ts";
import { D1EnrollmentStore } from "../enrollment/d1-store.ts";
import {
  EnrollmentService,
  enrollmentReplayProtectorFromBase64Url,
} from "../enrollment/service.ts";
import type { Env } from "../env.ts";
import {
  artifactRoute,
  artifactsNotConfigured,
  artifactUnavailable,
  handleArtifactHttp,
} from "./artifact-http.ts";
import { artifactSigningForOrigin } from "./artifact-presign.ts";
import type { ArtifactReplayCodec } from "./artifact-store.ts";

/** Optional secret JSON; absent or invalid configuration disables issuance.
 * The R2 key must be restricted to this environment's private ARTIFACTS bucket.
 * Existing verified downloads do not require a signing credential. */
export type ArtifactRuntimeEnv = Env & { readonly ARTIFACT_UPLOAD_SIGNING?: string };
let cached:
  | { db: Env["DB"]; key: string; service: EnrollmentService; codec: ArtifactReplayCodec }
  | undefined;

function authority(env: ArtifactRuntimeEnv) {
  const key = JSON.stringify([env.STOA_ORIGIN, env.AGORA_ORIGIN, env.ENROLLMENT_REPLAY_KEY]);
  if (cached?.db === env.DB && cached.key === key) return cached;
  const stoaOrigin = env.STOA_ORIGIN;
  const agoraOrigin = env.AGORA_ORIGIN;
  if (!isTrustedStoaOrigin(stoaOrigin) || !isTrustedAgoraOrigin(agoraOrigin))
    throw new Error("ARTIFACT_ORIGIN_INVALID");
  const codec = enrollmentReplayProtectorFromBase64Url(env.ENROLLMENT_REPLAY_KEY);
  const service = new EnrollmentService({
    stoaOrigin,
    agoraOrigin,
    store: new D1EnrollmentStore(env.DB),
    replayProtector: codec,
  });
  cached = { db: env.DB, key, codec, service };
  return cached;
}

/** Mounted by the real Worker entrypoint, outside the public-read CORS allowlist.
 * Other routes never construct this authority or depend on artifact settings. */
export async function artifactFetch(
  request: Request,
  env: ArtifactRuntimeEnv,
  next: () => Response | Promise<Response>,
  clock: () => number = Date.now,
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<Response> {
  if (artifactRoute(new URL(request.url).pathname) === undefined) return next();
  let settings: ReturnType<typeof authority>;
  let signing: ReturnType<typeof artifactSigningForOrigin>;
  try {
    settings = authority(env);
    signing = artifactSigningForOrigin(env.ARTIFACT_UPLOAD_SIGNING, env.STOA_ORIGIN);
  } catch {
    cancelUnconsumedRequestBody(request);
    return artifactsNotConfigured(request.method);
  }
  const { service, codec } = settings;
  try {
    const response = await handleArtifactHttp(request, {
      db: env.DB,
      bucket: env.ARTIFACTS,
      codec,
      ...(signing === undefined ? {} : { signing }),
      authenticate: (token) => lookUpFellow(service, token),
      clock,
      waitUntil,
    });
    return response ?? artifactUnavailable(request.method);
  } catch (error) {
    cancelUnconsumedRequestBody(request);
    return artifactUnavailable(request.method, error);
  }
}

/** Share the existing lifecycle-aware authority; publication never trusts a caller identity hint. */
export { authority as artifactAuthority };
