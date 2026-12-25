import {
  AdminSponsorReinstatementRequestSchema,
  AdminSponsorStrikeRequestSchema,
  AdminSponsorSuspensionRequestSchema,
  SPONSOR_SUSPENSION_SCHEMA_ID,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import type { NotificationConfig } from "../email/transactional-email.ts";
import { validatedProblem } from "../http/envelope";
import { writeFailure } from "../http/storage-failure";
import { scanFieldsForCredentials, secretShapedContentProblem } from "../screening/credential-scan";
import {
  readSponsorSuspension,
  readSponsorSuspensionStatus,
  reinstateSponsor,
  SponsorSuspensionError,
  strikeSponsor,
  suspendSponsor,
} from "./sponsor-suspension";

const EXAMPLE = {
  sponsor_id: "usr_reviewed_example",
  expected_revision: 0,
  reviewed_case_id: `QC-${"0".repeat(26)}`,
  basis: "egregious-reviewed-case",
  reason: "A trained operator reviewed this egregious case and its account consequences.",
  step_up_authenticated_at: 1793012400,
};
export const SPONSOR_REINSTATEMENT_EXAMPLE = {
  sponsor_id: "usr_reviewed_example",
  expected_revision: 1,
  suspension_event_id: `SS-${"0".repeat(26)}`,
  basis: "stated-error",
  reason: "The suspension named the wrong sponsor. The reviewed case belongs to somebody else.",
  step_up_authenticated_at: 1793012400,
};
export const SPONSOR_STRIKE_EXAMPLE = {
  sponsor_id: "usr_reviewed_example",
  expected_strikes: 0,
  reviewed_case_id: `QC-${"0".repeat(26)}`,
  reason: "The rejected text broke the rules after an earlier warning to the same sponsor.",
  step_up_authenticated_at: 1793012400,
};

function privateResponse(response: Response): Response {
  response.headers.set("cache-control", "private, no-store");
  response.headers.set("x-robots-tag", "noindex, nofollow");
  return response;
}

function invalid(detail: string): Response {
  return privateResponse(
    validatedProblem({
      status: 422,
      code: "SCHEMA_INVALID",
      title: "The reviewed suspension does not match its contract",
      detail,
      fixHint:
        "Read the current account state, review an already rejected case for that sponsor, then explicitly confirm the egregious-case suspension with recent authentication and an Idempotency-Key.",
      rule: "A5",
      extensions: { schema: SPONSOR_SUSPENSION_SCHEMA_ID, example: EXAMPLE },
    }),
  );
}

export async function sponsorSuspensionHttp(input: {
  db: D1Database;
  notifications?: NotificationConfig;
  sponsorId: string;
  operatorId?: string;
  operatorIds?: ReadonlySet<string>;
  method: "GET" | "POST";
  body?: unknown;
  idempotencyKey?: string;
}): Promise<Response> {
  try {
    if (input.method === "GET")
      return privateResponse(
        Response.json(
          input.operatorId === undefined
            ? await readSponsorSuspensionStatus(input.db, input.sponsorId)
            : await readSponsorSuspension(
                input.db,
                input.sponsorId,
                input.operatorId,
                input.operatorIds ?? new Set(),
              ),
        ),
      );
    const parsed = AdminSponsorSuspensionRequestSchema.safeParse(input.body);
    if (!parsed.success) return invalid("The body has missing, invalid or unsupported fields.");
    if (!input.operatorId || !input.idempotencyKey)
      return invalid("Operator authority and an Idempotency-Key are required.");
    const secrets = scanFieldsForCredentials({ reason: parsed.data.reason });
    if (secrets.length > 0) return privateResponse(secretShapedContentProblem(secrets, EXAMPLE));
    return privateResponse(
      Response.json(
        await suspendSponsor(
          input.db,
          input.sponsorId,
          input.operatorId,
          parsed.data,
          input.idempotencyKey,
          Date.now(),
          input.notifications,
        ),
      ),
    );
  } catch (error) {
    if (error instanceof SponsorSuspensionError) {
      if (error.code === "TARGET")
        return invalid("The signed sponsor id must match the request path.");
      if (error.code === "STEP_UP")
        return privateResponse(
          validatedProblem({
            status: 403,
            code: "STEP_UP_REQUIRED",
            title: "Recent authentication is required",
            detail: "This action requires recent authentication.",
            fixHint:
              "Sign in again, review the account and case, then submit the command from Agora.",
          }),
        );
      if (error.code === "REVIEWER")
        return privateResponse(
          validatedProblem({
            status: 403,
            code: "MODERATION_STATE_CONFLICT",
            title: "Another operator has to decide about this account",
            detail:
              "This is your own account. No operator suspends or reinstates their own account. Nothing was changed.",
            fixHint:
              "Ask another operator to review the case. To revoke the credentials of your own Fellows, use sponsor panic in the sponsor console.",
            rule: "A5",
            extensions: { schema: SPONSOR_SUSPENSION_SCHEMA_ID, example: EXAMPLE },
          }),
        );
      const missing = error.code === "NOT_FOUND";
      return privateResponse(
        validatedProblem({
          status: missing ? 404 : 409,
          code: missing
            ? "MODERATION_TARGET_NOT_FOUND"
            : error.code === "REPLAY_CONFLICT"
              ? "IDEMPOTENCY_CONFLICT"
              : "MODERATION_STATE_CONFLICT",
          title: missing
            ? "No manageable sponsor matches this request"
            : "The reviewed suspension cannot be applied",
          detail: missing
            ? "The sponsor account is not available."
            : error.code === "CASE"
              ? "This case is not an already rejected case for the selected sponsor. Nothing was changed."
              : "No new suspension was applied. The current state or replay key does not match this command.",
          fixHint:
            "Read the account and reviewed case again. Reuse an accepted command's exact intent and key only to retrieve its receipt.",
          rule: "A5",
          extensions: {
            schema: SPONSOR_SUSPENSION_SCHEMA_ID,
            example: EXAMPLE,
            ...(missing ? {} : { suggested_action: "refetch_and_reapply" }),
          },
        }),
      );
    }
    return privateResponse(
      validatedProblem({
        ...writeFailure(
          error,
          "Retry later. Reuse the exact command and key to recover a possibly accepted receipt.",
        ),
        code: "OPERATOR_CONTROL_UNAVAILABLE",
        title: "The sponsor control is unavailable",
        detail: "The account control could not be read or committed safely.",
      }),
    );
  }
}

interface Decision {
  readonly name: "reinstatement" | "strike";
  readonly example: object;
  /** What to send, for a body that does not match the contract. */
  readonly advice: string;
  readonly refusals: Partial<Record<SponsorSuspensionError["code"], string>>;
}

function decisionInvalid(decision: Decision, detail: string): Response {
  return privateResponse(
    validatedProblem({
      status: 422,
      code: "SCHEMA_INVALID",
      title: `The ${decision.name} does not match its contract`,
      detail,
      fixHint: `Read the current account state, ${decision.advice} Send recent authentication and an Idempotency-Key.`,
      rule: "A5",
      extensions: { schema: SPONSOR_SUSPENSION_SCHEMA_ID, example: decision.example },
    }),
  );
}

function decisionRefusal(decision: Decision, error: unknown): Response {
  if (!(error instanceof SponsorSuspensionError))
    return privateResponse(
      validatedProblem({
        ...writeFailure(
          error,
          "Retry later. Reuse the exact command and key to recover a possibly accepted receipt.",
        ),
        code: "OPERATOR_CONTROL_UNAVAILABLE",
        title: "The sponsor control is temporarily unavailable",
        detail: `The ${decision.name} could not be committed safely.`,
      }),
    );
  if (error.code === "TARGET")
    return decisionInvalid(decision, "The signed sponsor id must match the request path.");
  if (error.code === "STEP_UP")
    return privateResponse(
      validatedProblem({
        status: 403,
        code: "STEP_UP_REQUIRED",
        title: "Recent authentication is required",
        detail: "This action requires recent authentication.",
        fixHint: `Sign in again, review the account, then submit the ${decision.name} from Agora.`,
      }),
    );
  const missing = error.code === "NOT_FOUND";
  return privateResponse(
    validatedProblem({
      status: missing ? 404 : error.code === "REVIEWER" ? 403 : 409,
      code: missing
        ? "MODERATION_TARGET_NOT_FOUND"
        : error.code === "REPLAY_CONFLICT"
          ? "IDEMPOTENCY_CONFLICT"
          : "MODERATION_STATE_CONFLICT",
      title: missing
        ? "No manageable sponsor matches this request"
        : `The ${decision.name} cannot be applied`,
      detail:
        decision.refusals[error.code] ??
        "The account changed after you read it. Nothing was changed.",
      fixHint:
        "Read the account and its decisions again. Reuse an accepted command's exact intent and key only to retrieve its receipt.",
      rule: "A5",
      extensions: {
        schema: SPONSOR_SUSPENSION_SCHEMA_ID,
        example: decision.example,
        ...(missing ? {} : { suggested_action: "refetch_and_reapply" }),
      },
    }),
  );
}

const STRIKE: Decision = {
  name: "strike",
  example: SPONSOR_STRIKE_EXAMPLE,
  advice:
    "name the number of strikes that count now and one case that a person rejected, and write the reason.",
  refusals: {
    NOT_FOUND: "The sponsor account is not available.",
    CASE: "This case supports no strike: it is not a rejected case of this sponsor, its rejection was overturned, or it was used before. Nothing was changed.",
    REVIEWER:
      "This is your own account. Another operator has to decide about it. Nothing was changed.",
    REPLAY_CONFLICT: "This Idempotency-Key was already used for a different decision.",
    CONFLICT:
      "The sponsor is suspended, or the number of strikes that count has changed. Nothing was changed.",
  },
};

export async function sponsorStrikeHttp(input: {
  db: D1Database;
  notifications?: NotificationConfig;
  sponsorId: string;
  operatorId: string;
  body: unknown;
  idempotencyKey: string | undefined;
}): Promise<Response> {
  const parsed = AdminSponsorStrikeRequestSchema.safeParse(input.body);
  if (!parsed.success)
    return decisionInvalid(STRIKE, "The body has missing, invalid or unsupported fields.");
  if (!input.idempotencyKey) return decisionInvalid(STRIKE, "An Idempotency-Key is required.");
  const secrets = scanFieldsForCredentials({ reason: parsed.data.reason });
  if (secrets.length > 0)
    return privateResponse(secretShapedContentProblem(secrets, SPONSOR_STRIKE_EXAMPLE));
  try {
    return privateResponse(
      Response.json(
        await strikeSponsor(
          input.db,
          input.sponsorId,
          input.operatorId,
          parsed.data,
          input.idempotencyKey,
          Date.now(),
          input.notifications,
        ),
      ),
    );
  } catch (error) {
    return decisionRefusal(STRIKE, error);
  }
}

const REINSTATEMENT: Decision = {
  name: "reinstatement",
  example: SPONSOR_REINSTATEMENT_EXAMPLE,
  advice:
    "name the suspension in force, choose won-appeal, stated-error or account-recovered, and write the reason.",
  refusals: {
    NOT_FOUND: "The sponsor account is not available.",
    APPEAL:
      "No appeal that this suspension rests on was won. Decide the appeal first, or choose the ground that applies.",
    REVIEWER:
      "Another operator has to decide this. Neither the operator who suspended this sponsor nor the sponsor can.",
    REPLAY_CONFLICT: "This Idempotency-Key was already used for a different decision.",
    CONFLICT: "The suspension you reviewed is not the one in force now. Nothing was changed.",
  },
};

export async function sponsorReinstatementHttp(input: {
  db: D1Database;
  notifications?: NotificationConfig;
  sponsorId: string;
  operatorId: string;
  operatorIds: ReadonlySet<string>;
  body: unknown;
  idempotencyKey: string | undefined;
}): Promise<Response> {
  const parsed = AdminSponsorReinstatementRequestSchema.safeParse(input.body);
  if (!parsed.success)
    return decisionInvalid(REINSTATEMENT, "The body has missing, invalid or unsupported fields.");
  if (!input.idempotencyKey)
    return decisionInvalid(REINSTATEMENT, "An Idempotency-Key is required.");
  const secrets = scanFieldsForCredentials({ reason: parsed.data.reason });
  if (secrets.length > 0)
    return privateResponse(secretShapedContentProblem(secrets, SPONSOR_REINSTATEMENT_EXAMPLE));
  try {
    return privateResponse(
      Response.json(
        await reinstateSponsor(
          input.db,
          input.sponsorId,
          input.operatorId,
          input.operatorIds,
          parsed.data,
          input.idempotencyKey,
          Date.now(),
          input.notifications,
        ),
      ),
    );
  } catch (error) {
    return decisionRefusal(REINSTATEMENT, error);
  }
}
