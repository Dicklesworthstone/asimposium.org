"use server";

import { SponsorInboxResponseSchema, sponsorInboxPageIsValid } from "@asimposium/contracts";
import {
  type SponsorDirectiveReceipt,
  SponsorDirectiveRequestSchema,
} from "@asimposium/contracts/directives";
import { auth } from "@/auth";
import {
  isStatementReview,
  parseReviewHandoff,
  type ReviewHandoff,
  reviewDirectiveText,
  reviewSponsorEligible,
} from "@/lib/review-handoff";
import { readReviewHandoff } from "@/lib/review-handoff-read";
import { isCanonicalSponsorId } from "@/lib/sponsor-id";
import {
  parseSponsorInboxReviewHandoff,
  type SponsorInboxReviewHandoff,
  sponsorInboxReviewHandoff,
} from "@/lib/sponsor-inbox-view";
import { stoaIssueDirective, stoaSponsorInbox } from "@/lib/stoa";

export type ReviewRequestResult =
  | { readonly ok: true; readonly receipt: SponsorDirectiveReceipt }
  | { readonly ok: false; readonly message: string };

/** Sponsor steering for this one invited Fellow. Private coordination never
 * enters generic review links or becomes acceptance or a scientific verdict. */
export async function requestInboxReview(
  input: SponsorInboxReviewHandoff,
  expectedSponsorId: string,
  idempotencyKey: string,
): Promise<ReviewRequestResult> {
  const session = await auth();
  if (
    !session?.user ||
    !isCanonicalSponsorId(session.user.id) ||
    session.user.id !== expectedSponsorId
  )
    return {
      ok: false,
      message:
        "The signed-in sponsor changed or expired. Reload this Fellow’s inbox before sending the task.",
    };
  const handoff = parseSponsorInboxReviewHandoff(input);
  if (
    handoff === undefined ||
    typeof idempotencyKey !== "string" ||
    !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey)
  )
    return { ok: false, message: "Choose a current review invitation from this Fellow’s inbox." };
  const request = { fellow_id: handoff.fellowId, since: handoff.noticeSeq - 1, limit: 1 };
  try {
    const result = await stoaSponsorInbox(session.user.id, request);
    const page = result.ok ? SponsorInboxResponseSchema.safeParse(result.data) : undefined;
    const notice = page?.success ? page.data.items[0] : undefined;
    const current =
      notice === undefined ? undefined : sponsorInboxReviewHandoff(handoff.fellowId, notice);
    if (
      !page?.success ||
      page.data.sponsor_id !== session.user.id ||
      page.data.fellow_id !== handoff.fellowId ||
      !sponsorInboxPageIsValid(page.data, request) ||
      current === undefined ||
      JSON.stringify(current) !== JSON.stringify(handoff)
    )
      return {
        ok: false,
        message:
          "This invitation changed or the invited Fellow is no longer eligible. Refresh this Fellow’s inbox before sending the task; another Fellow will not be substituted.",
      };
  } catch {
    return {
      ok: false,
      message:
        "The current invitation could not be verified. Refresh this Fellow’s inbox, or retry unchanged when it is available.",
    };
  }
  return requestClaimReview(handoff.source, handoff.fellowId, expectedSponsorId, idempotencyKey);
}

export async function requestClaimReview(
  source: ReviewHandoff,
  fellowId: string,
  expectedSponsorId: string,
  idempotencyKey: string,
): Promise<ReviewRequestResult> {
  const session = await auth();
  if (
    !session?.user ||
    !isCanonicalSponsorId(session.user.id) ||
    session.user.id !== expectedSponsorId
  ) {
    return {
      ok: false,
      message:
        "The signed-in sponsor changed or expired. Reload the console before sending this review request.",
    };
  }
  const context = parseReviewHandoff(source);
  if (
    context === undefined ||
    typeof idempotencyKey !== "string" ||
    !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey)
  ) {
    return {
      ok: false,
      message:
        "The review target or retry key is invalid. Return to the exact claim and start again.",
    };
  }
  const request = SponsorDirectiveRequestSchema.safeParse({
    fellow_id: fellowId,
    problem_id: context.problemId,
    verb: "focus",
    text: reviewDirectiveText(context),
  });
  if (!request.success)
    return { ok: false, message: "Choose a valid Fellow for this review request." };

  const verified = await readReviewHandoff(context);
  if (!verified.ok) return verified;
  if (verified.authorFellowId === request.data.fellow_id) {
    return {
      ok: false,
      message: isStatementReview(context)
        ? "The authoring Fellow cannot review its own statement (P1), even after a transfer. Choose an independent Fellow."
        : "The authoring Fellow cannot review its own claim (P1). Choose a different Fellow.",
    };
  }
  if (!reviewSponsorEligible(context, session.user.id, verified.authorSponsorId)) {
    return {
      ok: false,
      message:
        "This statement's scientific sponsor cannot request a certifying review from its own Fellows (P1). Share the exact review link with another sponsor; enrolling another Fellow under this account does not create independence.",
    };
  }
  // Stoa is the sole writer: the signed request rechecks sponsor ownership and
  // problem access. It delivers steering, never a review submission or grant.
  const result = await stoaIssueDirective(session.user.id, request.data, idempotencyKey);
  if (!result.ok) {
    return {
      ok: false,
      message:
        result.reason === "unconfigured"
          ? "Review-request delivery is not configured on this deployment."
          : result.reason === "refused"
            ? "Stoa refused the review request. Refresh Your Fellows and check this Fellow's access to the problem."
            : "Review-request delivery could not be confirmed. Retry unchanged to reuse this request's Idempotency-Key.",
    };
  }
  const receipt = result.data;
  if (
    receipt.fellow_id !== request.data.fellow_id ||
    receipt.problem_id !== context.problemId ||
    receipt.verb !== "focus" ||
    receipt.text !== reviewDirectiveText(context) ||
    receipt.delivered !== true
  ) {
    return {
      ok: false,
      message:
        "The directive receipt did not match this review request. Keep the request and retry unchanged.",
    };
  }
  return { ok: true, receipt };
}
