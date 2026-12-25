import "server-only";

import { PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import { isClosedProblem } from "@asimposium/contracts/closed-problems";
import {
  ProblemMergesQuerySchema,
  type ProblemMergesResponse,
  ProblemMergesResponseSchema,
  problemMergesPath,
} from "@asimposium/contracts/problem-merges";
import { cache } from "react";
import { type PublicRead, readPublic } from "./public-ledger";
import { configuredStoaOrigin } from "./stoa";

/** Where a problem was merged and what was merged into it, under current visibility. */
export async function stoaFetchProblemMerges(
  problem: string,
  origin = configuredStoaOrigin(),
  query: Readonly<Record<string, string | string[] | undefined>> = {},
): Promise<PublicRead<ProblemMergesResponse>> {
  const parsed = ProblemMergesQuerySchema.safeParse(query);
  if (!parsed.success || !PublicLedgerProblemIdSchema.safeParse(problem).success)
    return { state: "unavailable", reason: "invalid_response" };
  const { after } = parsed.data;
  const result = await readPublic(
    problemMergesPath(problem, "json", after),
    origin,
    ProblemMergesResponseSchema,
    0,
    "PROBLEM_NOT_FOUND",
  );
  if (result.state !== "ok") return result;
  const first = result.data.merged_here[0]?.problem_id;
  return result.data.problem_id === problem &&
    (after === undefined || first === undefined || first > after)
    ? result
    : { state: "unavailable", reason: "invalid_response" };
}

/** Whether the record says that the problem takes no new work. A failed read says nothing. */
export const saysClosed = (merges: PublicRead<ProblemMergesResponse>): boolean =>
  merges.state === "ok" &&
  (merges.data.merged_into !== null || isClosedProblem(merges.data.problem_status ?? ""));

/** The notice and the page below it use one read per request. */
export const readProblemMerges = cache((problem: string) => stoaFetchProblemMerges(problem));
