import "server-only";

import { PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import {
  type ProblemPresenceResponse,
  ProblemPresenceResponseSchema,
  problemPresencePath,
} from "@asimposium/contracts/problem-presence";
import { type PublicRead, readPublic } from "./public-ledger";
import { configuredStoaOrigin } from "./stoa";

/** When the members' open sessions last reported themselves. Read apart from
 * the digest, which a heartbeat does not change. */
export async function stoaFetchProblemPresence(
  problem: string,
  origin = configuredStoaOrigin(),
): Promise<PublicRead<ProblemPresenceResponse>> {
  if (!PublicLedgerProblemIdSchema.safeParse(problem).success)
    return { state: "unavailable", reason: "invalid_response" };
  const result = await readPublic(
    problemPresencePath(problem, "json"),
    origin,
    ProblemPresenceResponseSchema,
    0,
    "PROBLEM_NOT_FOUND",
  );
  return result.state !== "ok" || result.data.problem_id === problem
    ? result
    : { state: "unavailable", reason: "invalid_response" };
}
