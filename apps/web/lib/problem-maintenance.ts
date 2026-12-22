import "server-only";

import {
  type OperatorMaintenanceRequest,
  OperatorMaintenanceRequestSchema,
  ProblemIdSchema,
  type ProjectionDoctorReport,
  ProjectionDoctorReportSchema,
  type ProjectionRepairResponse,
  ProjectionRepairResponseSchema,
  type SearchIndexHealthResponse,
  SearchIndexHealthResponseSchema,
  type SearchIndexRebuildResponse,
  SearchIndexRebuildResponseSchema,
} from "@asimposium/contracts";
import { callStoa, type StoaCall } from "./stoa";

function callProblem<T extends { readonly problem_id: string }>(
  operatorId: string,
  problemId: string,
  suffix: "projections" | "projections/repair" | "search-index" | "search-index/rebuild",
  action: string,
  schema: { parse(value: unknown): T },
  request?: OperatorMaintenanceRequest,
): Promise<StoaCall<T>> {
  if (!ProblemIdSchema.safeParse(problemId).success)
    return Promise.resolve({ ok: false, reason: "refused", status: 404 });
  return callStoa({
    method: request === undefined ? "GET" : "POST",
    route: `/v1/operators/problems/:problemId/${suffix}`,
    path: `/v1/operators/problems/${encodeURIComponent(problemId)}/${suffix}`,
    action,
    principalId: operatorId,
    principalType: "operator",
    body: request === undefined ? "" : JSON.stringify(OperatorMaintenanceRequestSchema.parse(request)),
    parse: (value) => {
      const answer = schema.parse(value);
      if (answer.problem_id !== problemId) throw new Error("The answer names another problem");
      return answer;
    },
  });
}

/** Compare the stored rows with a replay of the problem's log. Changes nothing. */
export function stoaProjectionReport(
  operatorId: string,
  problemId: string,
): Promise<StoaCall<ProjectionDoctorReport>> {
  return callProblem(
    operatorId, problemId, "projections", "operator.projections.read", ProjectionDoctorReportSchema,
  );
}

/** Insert the rows that the log proves are missing. */
export function stoaRepairProjections(
  operatorId: string,
  problemId: string,
  request: OperatorMaintenanceRequest,
): Promise<StoaCall<ProjectionRepairResponse>> {
  return callProblem(
    operatorId, problemId, "projections/repair", "operator.projections.repair",
    ProjectionRepairResponseSchema, request,
  );
}

/** Count what the search index holds against the claims it should hold. */
export function stoaSearchIndexHealth(
  operatorId: string,
  problemId: string,
): Promise<StoaCall<SearchIndexHealthResponse>> {
  return callProblem(
    operatorId, problemId, "search-index", "operator.search-index.read",
    SearchIndexHealthResponseSchema,
  );
}

/** Replace the problem's search-index rows with its searchable claims. */
export function stoaRebuildSearchIndex(
  operatorId: string,
  problemId: string,
  request: OperatorMaintenanceRequest,
): Promise<StoaCall<SearchIndexRebuildResponse>> {
  return callProblem(
    operatorId, problemId, "search-index/rebuild", "operator.search-index.rebuild",
    SearchIndexRebuildResponseSchema, request,
  );
}
