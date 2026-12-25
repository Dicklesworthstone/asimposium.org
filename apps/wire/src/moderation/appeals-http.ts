import {
  HidingIdSchema,
  SCREENING_APPEALS_SCHEMA_ID,
  ScreeningAppealDecisionSchema,
  ScreeningAppealIdSchema,
  ScreeningAppealRequestSchema,
  ScreeningCaseIdSchema,
} from "@asimposium/contracts/appeals";
import type { D1Database } from "@cloudflare/workers-types";
import { Hono } from "hono";
import { cancelUnconsumedRequestBody, parseAuthenticatedJsonBytes } from "../auth/http";
import type { EnrollmentRouterOptions } from "../enrollment/router";
import type { Env } from "../env";
import { validatedProblem } from "../http/envelope";
import { writeFailure } from "../http/storage-failure";
import { scanFieldsForCredentials, secretShapedContentProblem } from "../screening/credential-scan";
import {
  decideScreeningAppeal,
  operatorScreeningAppeals,
  ScreeningAppealError,
  sponsorScreeningCases,
  submitScreeningAppeal,
} from "./appeals-store";
import {
  decideHidingAppeal,
  hiddenPublications,
  operatorHidingAppeals,
  submitHidingAppeal,
} from "./hidden-publications";

function privateResponse(response: Response) {
  response.headers.set("cache-control", "private, no-store");
  response.headers.set("x-robots-tag", "noindex, nofollow");
  return response;
}
const SUBMISSION_EXAMPLE = {
  case_id: `QC-${"0".repeat(26)}`,
  statement: "Please reconsider the stated mathematical scope of this exact candidate.",
};
const DECISION_EXAMPLE = {
  appeal_id: `AP-${"0".repeat(26)}`,
  decision: "uphold",
  reason: "The appeal names no error in the first decision.",
  step_up_authenticated_at: 1794380000,
};
/** Requests about held submissions and about hidden publications form one queue, oldest first. */
async function operatorQueue(db: D1Database, appealId?: string) {
  const [held, hidden] = await Promise.all([
    operatorScreeningAppeals(db, appealId),
    operatorHidingAppeals(db, appealId),
  ]);
  const order = (item: (typeof held.appeals)[number]) => `${item.submitted_at} ${item.appeal_id}`;
  const appeals = [...held.appeals, ...hidden.appeals].sort((one, other) =>
    order(one) < order(other) ? -1 : 1,
  );
  return {
    appeals: appeals.slice(0, 50),
    has_more: held.has_more || hidden.has_more || appeals.length > 50,
  };
}
const exampleFor = (operator: boolean) => (operator ? DECISION_EXAMPLE : SUBMISSION_EXAMPLE);
function invalidRequest(detail: string, operator: boolean) {
  return privateResponse(
    validatedProblem({
      status: 422,
      code: "SCHEMA_INVALID",
      title: "The screening appeal does not match its contract",
      detail,
      fixHint: operator
        ? "Send the fields of the example. Give a reason of 20 to 1,000 characters and keep the same Idempotency-Key when retrying. Agora adds the sign-in time itself."
        : "Select a reviewed rejection or a hidden publication of your current sponsor account. Supply a brief private explanation and retain the same Idempotency-Key when retrying.",
      rule: "A5",
      extensions: { schema: SCREENING_APPEALS_SCHEMA_ID, example: exampleFor(operator) },
    }),
  );
}
export function createScreeningAppealsApp(
  options: Pick<EnrollmentRouterOptions, "db" | "verifiedSponsor" | "verifiedOperator">,
) {
  const app = new Hono<{ Bindings: Env }>();
  const routes = [
    {
      method: "GET",
      path: "/v1/sponsors/screening-cases",
      action: "sponsor.screening-cases.list",
      operator: false,
    },
    {
      method: "GET",
      path: "/v1/sponsors/screening-cases/:caseId",
      action: "sponsor.screening-cases.read",
      operator: false,
    },
    {
      method: "GET",
      path: "/v1/sponsors/hidden-publications",
      action: "sponsor.hidden-publications.list",
      operator: false,
    },
    {
      method: "GET",
      path: "/v1/sponsors/hidden-publications/:hidingId",
      action: "sponsor.hidden-publications.read",
      operator: false,
    },
    {
      method: "POST",
      path: "/v1/sponsors/screening-appeals",
      action: "sponsor.screening-appeals.submit",
      operator: false,
    },
    {
      method: "GET",
      path: "/v1/operators/screening-appeals",
      action: "operator.screening-appeals.list",
      operator: true,
    },
    {
      method: "GET",
      path: "/v1/operators/screening-appeals/:appealId",
      action: "operator.screening-appeals.read",
      operator: true,
    },
    {
      method: "POST",
      path: "/v1/operators/screening-appeals/decision",
      action: "operator.screening-appeals.decide",
      operator: true,
    },
  ] as const;
  for (const route of routes) {
    const invalid = (detail: string) => invalidRequest(detail, route.operator);
    app.on(route.method, route.path, async (c) => {
      try {
        if (new URL(c.req.url).search) return invalid("This route accepts no query parameters.");
        const verify = route.operator ? options.verifiedOperator : options.verifiedSponsor;
        if (!verify || !options.db)
          return privateResponse(
            validatedProblem({
              status: 503,
              code: "OPERATOR_CONTROL_UNAVAILABLE",
              title: "Screening appeals are not configured on this Worker",
              detail: "Signed human requests or the storage are not configured here.",
              fixHint:
                "The operator has to finish this configuration. Repeating the request cannot.",
              waitsForPerson: true,
            }),
          );
        const authenticated = await verify(c.req.raw, route.path, route.action);
        cancelUnconsumedRequestBody(c.req.raw);
        if (authenticated instanceof Response) return privateResponse(authenticated);
        const expected = route.operator ? "operator" : "sponsor";
        if (
          authenticated.principal.type !== expected ||
          !(authenticated.rawBody instanceof Uint8Array)
        )
          return privateResponse(
            validatedProblem({
              status: 403,
              code: "WRONG_PRINCIPAL",
              title: "A human principal is required",
              detail: "Use the authenticated sponsor or operator console.",
              fixHint: "A Fellow credential cannot submit or decide a human appeal.",
            }),
          );
        const principalId =
          authenticated.principal.type === "operator"
            ? authenticated.principal.operatorId
            : authenticated.principal.type === "sponsor"
              ? authenticated.principal.sponsorId
              : "";
        if (route.method === "GET") {
          const caseId = c.req.param("caseId"),
            hidingId = c.req.param("hidingId"),
            appealId = c.req.param("appealId");
          if (
            (caseId && !ScreeningCaseIdSchema.safeParse(caseId).success) ||
            (hidingId && !HidingIdSchema.safeParse(hidingId).success) ||
            (appealId && !ScreeningAppealIdSchema.safeParse(appealId).success)
          )
            return invalid("Use a valid case, hiding or appeal identifier.");
          return privateResponse(
            Response.json(
              route.operator
                ? await operatorQueue(options.db, appealId)
                : route.action.startsWith("sponsor.hidden-publications.")
                  ? await hiddenPublications(options.db, principalId, hidingId)
                  : await sponsorScreeningCases(options.db, principalId, caseId),
            ),
          );
        }
        if (c.req.header("content-type")?.split(";", 1)[0]?.trim() !== "application/json")
          return invalid("Send an application/json request body.");
        let body: unknown;
        try {
          body = parseAuthenticatedJsonBytes(authenticated.rawBody);
        } catch {
          return invalid("The signed body is not valid JSON.");
        }
        const parsed = route.operator
          ? ScreeningAppealDecisionSchema.safeParse(body)
          : ScreeningAppealRequestSchema.safeParse(body);
        if (!parsed.success)
          return invalid("The signed body has missing, invalid or unsupported fields.");
        const text = "statement" in parsed.data ? parsed.data.statement : parsed.data.reason;
        const secrets = scanFieldsForCredentials({ statement: text });
        if (secrets.length) return privateResponse(secretShapedContentProblem(secrets));
        const key = c.req.header("idempotency-key");
        if (!key) return invalid("An Idempotency-Key is required.");
        if ("statement" in parsed.data) {
          const submit = HidingIdSchema.safeParse(parsed.data.case_id).success
            ? submitHidingAppeal
            : submitScreeningAppeal;
          return privateResponse(
            Response.json(await submit(options.db, principalId, parsed.data, key)),
          );
        }
        const about = await options.db
          .prepare("SELECT 1 AS hiding FROM hidden_publication_appeals WHERE appeal_id = ?")
          .bind(parsed.data.appeal_id)
          .first();
        const decide = about === null ? decideScreeningAppeal : decideHidingAppeal;
        return privateResponse(
          Response.json(await decide(options.db, principalId, parsed.data, key, c.env)),
        );
      } catch (error) {
        if (error instanceof ScreeningAppealError)
          return privateResponse(
            validatedProblem({
              status:
                error.code === "NOT_FOUND"
                  ? 404
                  : error.code === "STEP_UP" || error.code === "REVIEWER"
                    ? 403
                    : 409,
              code:
                error.code === "NOT_FOUND"
                  ? "MODERATION_TARGET_NOT_FOUND"
                  : error.code === "STEP_UP"
                    ? "STEP_UP_REQUIRED"
                    : "MODERATION_STATE_CONFLICT",
              title: "The appeal could not be applied",
              detail:
                error.code === "REVIEWER"
                  ? "The appeal requires a different operator who is not the affected sponsor."
                  : error.code === "STEP_UP"
                    ? "The operator must authenticate again before deciding this appeal."
                    : "The case or hiding, its current state or ownership, or the retained command does not match this request.",
              fixHint:
                "Reload the review record. Retry an accepted command using its exact intent and original key.",
              ...(error.code === "STEP_UP"
                ? {}
                : {
                    rule: "A5",
                    extensions: {
                      schema: SCREENING_APPEALS_SCHEMA_ID,
                      example: exampleFor(route.operator),
                    },
                  }),
            }),
          );
        return privateResponse(
          validatedProblem({
            code: "OPERATOR_CONTROL_UNAVAILABLE",
            title: "Screening appeals are unavailable",
            detail: "The private review state could not be read or committed safely.",
            ...writeFailure(
              error,
              "Retry the exact request with its retained key. Reload the case list to check whether a prior attempt succeeded.",
            ),
          }),
        );
      } finally {
        cancelUnconsumedRequestBody(c.req.raw);
      }
    });
  }
  return app;
}
