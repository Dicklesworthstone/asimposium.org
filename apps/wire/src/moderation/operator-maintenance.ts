import type { OperatorMaintenanceRequest } from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import {
  scanFieldsForCredentials,
  secretShapedContentProblem,
} from "../screening/credential-scan.ts";
import { operatorSignInRefusal } from "./operator-command.ts";
import { mintModerationId, operatorAuditStatement } from "./store.ts";

export type OperatorMaintenanceAction = "projections.repair" | "search-index.rebuild";

export const OPERATOR_MAINTENANCE_EXAMPLE = {
  reason: "The claim list misses rows that the log has.",
  step_up_authenticated_at: 1794380000,
};

/** An old sign-in or a credential in the reason ends the request before it reads the problem. */
export function operatorMaintenanceRefusal(
  request: OperatorMaintenanceRequest,
): Response | undefined {
  const stale = operatorSignInRefusal(request.step_up_authenticated_at);
  if (stale !== undefined) return stale;
  const secrets = scanFieldsForCredentials({ reason: request.reason });
  return secrets.length === 0
    ? undefined
    : secretShapedContentProblem(secrets, OPERATOR_MAINTENANCE_EXAMPLE);
}

/**
 * The two audit rows of a repair. `change` goes into the batch that changes
 * the rows, so the record exists exactly when the change does. `outcome`
 * follows once the result is known. A change row without an outcome row means
 * the request ended before its result was known.
 */
export function operatorMaintenanceAudit(
  db: D1Database,
  input: {
    readonly operatorId: string;
    readonly problemId: string;
    readonly action: OperatorMaintenanceAction;
    readonly reason: string | undefined;
  },
): {
  readonly eventId: string;
  readonly change: D1PreparedStatement;
  readonly outcome: (result: "complete" | "incomplete", detail: string) => Promise<boolean>;
} {
  const eventId = mintModerationId("OA");
  const row = {
    operatorId: input.operatorId,
    targetId: input.problemId,
    before: null,
    after: null,
  };
  return {
    eventId,
    change: operatorAuditStatement(db, {
      ...row,
      eventId,
      action: input.action,
      reason: input.reason ?? "No reason was sent with this request.",
      createdAt: new Date().toISOString(),
    }),
    // The guard keeps a run that changed nothing out of the log. A failure here
    // does not change the answer, which already tells what happened to the rows.
    async outcome(result, detail) {
      try {
        const written = await operatorAuditStatement(
          db,
          {
            ...row,
            eventId: mintModerationId("OA"),
            action: `${input.action}.${result}`,
            reason: `Outcome of ${eventId}: ${detail}`,
            createdAt: new Date().toISOString(),
          },
          { sql: "EXISTS (SELECT 1 FROM operator_audit WHERE event_id = ?)", bindings: [eventId] },
        ).run();
        return written.meta.changes === 1;
      } catch {
        return false;
      }
    },
  };
}
