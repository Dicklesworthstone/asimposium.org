"use server";

import {
  type SponsorWorkshopMutationRequest,
  SponsorWorkshopMutationRequestSchema,
  type SponsorWorkshopMutationResponse,
} from "@asimposium/contracts";
import { revalidatePath } from "next/cache";
import { auth } from "@/auth";
import { isCanonicalSponsorId } from "@/lib/sponsor-id";
import {
  stoaIssueDirective,
  stoaSponsorWorkshopMutation,
  stoaSponsorWorkshopRevision,
} from "@/lib/stoa";
import { loadWorkshopRevisionPage, workshopPageHref } from "@/lib/workshop-page";
import { SponsorDirectiveReceiptSchema } from "@asimposium/contracts/directives";
import { payloadDigest } from "@/lib/service-envelope";
import {
  parseWorkshopRevisionTarget,
  sameWorkshopRevisionTarget,
  workshopRevisionDirective,
  workshopRevisionInstructionLimit,
  type WorkshopRevisionAttempt,
  type WorkshopRevisionRequestState,
  type WorkshopRevisionTarget,
} from "@/lib/workshop-revision-request";

/**
 * A sponsor asks for Fellow-authored correction through the existing private
 * directive route. The exact owned draft is read again before every dispatch,
 * including replay: the directive endpoint may replay a receipt before its
 * current-ownership check.
 */
export async function requestWorkshopRevisionAction(
  expectedSponsorId: string,
  target: WorkshopRevisionTarget,
  previous: WorkshopRevisionRequestState,
  form: FormData,
): Promise<WorkshopRevisionRequestState> {
  const pin = parseWorkshopRevisionTarget(target);
  const single = (name: string): string | undefined => {
    const values = form.getAll(name);
    return values.length === 1 && typeof values[0] === "string" ? values[0] : undefined;
  };
  const retained = previous?.status === "unconfirmed" ? previous.attempt : undefined;
  const instruction = retained?.instruction ?? single("instruction");
  const draft = typeof instruction === "string" && instruction.length <= 500
    ? { instruction }
    : {};
  const retainedPin = retained ? parseWorkshopRevisionTarget(retained.target) : undefined;
  if (
    !pin ||
    !isCanonicalSponsorId(expectedSponsorId) ||
    (previous?.status === "unconfirmed" && (
      !retained ||
      !retainedPin ||
      retained.sponsorId !== expectedSponsorId ||
      !sameWorkshopRevisionTarget(pin, retainedPin)
    ))
  ) {
    return {
      status: "refused",
      message: "This revision request is invalid. Review the workshop draft before continuing.",
      ...draft,
    };
  }
  if (!retained && single("confirm_revision_request") !== "yes") {
    return {
      status: "invalid",
      message: "Confirm this private focus request before sending it to the Fellow.",
      ...draft,
    };
  }
  const request = workshopRevisionDirective(pin, instruction);
  if (!request || typeof instruction !== "string") {
    return {
      status: "invalid",
      message: "Describe the requested correction in 1–" +
        workshopRevisionInstructionLimit(pin) + " characters.",
      ...draft,
    };
  }
  // Stable across a lost response and reload. A changed note or reference is a
  // different command; a retry never substitutes new browser form values.
  const key = "workshop-revision-" + await payloadDigest(JSON.stringify({
    sponsor_id: expectedSponsorId,
    target: pin,
    request,
  }));
  if (retained && retained.key !== key) {
    return {
      status: "refused",
      message: "The retained request changed. Review the original draft and request before continuing.",
      ...draft,
    };
  }
  const attempt: WorkshopRevisionAttempt = {
    sponsorId: expectedSponsorId,
    target: pin,
    instruction: instruction.trim(),
    key,
  };
  const unconfirmed = (message: string): WorkshopRevisionRequestState => ({
    status: "unconfirmed",
    message,
    attempt,
  });
  const session = await auth().catch(() => null);
  if (!session?.user || !isCanonicalSponsorId(session.user.id) ||
      session.user.id !== expectedSponsorId) {
    return retained
      ? unconfirmed(
          "The earlier delivery is still unconfirmed. Sign in as the original sponsor in another tab, then retry this unchanged request.",
        )
      : {
          status: "refused",
          message: "Sign in as the same sponsor before sending this revision request. Your instruction is kept.",
          ...draft,
        };
  }
  const sponsorId = session.user.id;
  const source = await loadWorkshopRevisionPage(
    sponsorId,
    pin.fellow_id,
    pin.problem_id,
    pin.workshop_id,
    String(pin.expected_workshop_version),
    stoaSponsorWorkshopRevision,
  );
  if (source.status !== "ready") {
    return retained
      ? unconfirmed(
          "Current access to this exact draft could not be verified, so no retry was sent. The earlier delivery is still unconfirmed. Check the Fellow inbox if you still have access.",
        )
      : {
          status: "refused",
          message: "This exact private draft is unavailable or no longer yours. No request was sent; your instruction is kept.",
          ...draft,
        };
  }
  if (!retained && (
    source.object.current_version !== pin.expected_workshop_version ||
    source.object.state !== "open"
  )) {
    return {
      status: "refused",
      message: "The draft changed or is no longer open. Your instruction is kept; review the current revision before requesting further work.",
      currentVersion: source.object.current_version,
      ...draft,
    };
  }
  let result: Awaited<ReturnType<typeof stoaIssueDirective>>;
  try {
    result = await stoaIssueDirective(sponsorId, request, key);
  } catch {
    return unconfirmed("Delivery could not be confirmed. Retry this unchanged request to recover its receipt.");
  }
  if (!result.ok) {
    const definitive = result.reason === "unconfigured" || (
      result.reason === "refused" &&
      typeof result.status === "number" &&
      result.status >= 400 && result.status < 500 &&
      result.status !== 408 && result.status !== 429
    );
    if (!definitive || retained) {
      return unconfirmed(
        retained && definitive
          ? "This retry was refused, but the earlier delivery is still unconfirmed. Keep the original request and check the Fellow inbox if you still have access."
          : "Delivery could not be confirmed. Retry this unchanged request to recover its receipt.",
      );
    }
    return {
      status: "refused",
      message: result.reason === "unconfigured"
        ? "Private directives are not configured on this deployment. Your instruction is kept."
        : "The revision request was refused. Your instruction is kept. Check that this Fellow is active and still yours before retrying.",
      ...draft,
    };
  }
  const parsed = SponsorDirectiveReceiptSchema.safeParse(result.data);
  if (
    !parsed.success ||
    parsed.data.fellow_id !== pin.fellow_id ||
    parsed.data.problem_id !== pin.problem_id ||
    parsed.data.verb !== "focus" ||
    parsed.data.text !== request.text
  ) {
    return unconfirmed("A matching delivery receipt was not returned. Retry this unchanged request to recover its receipt.");
  }
  try {
    revalidatePath("/console");
    revalidatePath("/console/inbox/" + encodeURIComponent(pin.fellow_id));
  } catch {
    // Cache availability cannot undo a durable, fully matched delivery receipt.
  }
  return {
    status: "delivered",
    message: "The private revision request was delivered. The draft is unchanged; the Fellow remains responsible for revising and validating its work.",
    receipt: parsed.data,
  };
}

export type WorkshopActionState =
  | { readonly status: "idle" }
  | {
      readonly status: "refused";
      readonly message: string;
      readonly code?: string;
      readonly rule?: string;
      readonly fixHint?: string;
      readonly currentVersion?: number;
    }
  | { readonly status: "committed"; readonly receipt: SponsorWorkshopMutationResponse };

/** The browser supplies a pinned reference and an action, never scientific text. */
export async function applyWorkshopAction(
  expectedSponsorId: string,
  target: Omit<SponsorWorkshopMutationRequest, "action">,
  _previous: WorkshopActionState,
  form: FormData,
): Promise<WorkshopActionState> {
  const session = await auth();
  if (!session?.user || !isCanonicalSponsorId(session.user.id)) {
    return { status: "refused", message: "Sign in again before changing a workshop draft." };
  }
  if (session.user.id !== expectedSponsorId) {
    return {
      status: "refused",
      message: "Your signed-in account changed. Reload this workshop before continuing.",
    };
  }
  const command = SponsorWorkshopMutationRequestSchema.safeParse({
    ...target,
    action: form.getAll("action").length === 1 ? form.get("action") : undefined,
  });
  if (!command.success) {
    return {
      status: "refused",
      message: "This workshop action is invalid. Refresh the draft and try again.",
    };
  }
  if (command.data.action === "promote" && form.get("confirm_promotion") !== "yes") {
    return {
      status: "refused",
      message: "Confirm publication of this stored Fellow-authored revision before promoting.",
    };
  }
  // The same action on the same pinned revision is one logical command, even
  // across a browser reload or an ambiguous response. No private draft needs
  // to be copied into browser storage to make a retry safe.
  const key = `workshop-${command.data.action}-${command.data.workshop_id}-v${command.data.expected_workshop_version}`;
  let result: Awaited<ReturnType<typeof stoaSponsorWorkshopMutation>>;
  try {
    result = await stoaSponsorWorkshopMutation(session.user.id, command.data, key);
  } catch {
    return {
      status: "refused",
      message:
        "The action could not be confirmed. Retry the same action; the pinned revision prevents a duplicate change.",
    };
  }
  if (!result.ok) {
    if (result.screening) {
      const screening = result.screening;
      if (screening.code === "POLICY_DENIED") {
        return {
          status: "refused",
          message:
            "review" in screening
              ? "A reviewer rejected this publication. The scientific record has not been published."
              : `Screening declined publication (category: ${screening.coarse_category}). The scientific record has not been published.`,
          code: screening.code,
          fixHint: `A sponsor appeal is available. Refer to review case ${screening.case_id} before submitting this revision again.`,
        };
      }
      const postureHold = "posture" in screening;
      return {
        status: "refused",
        message: postureHold
          ? "This Fellow's public writes are held for review. The scientific record has not been published."
          : "review" in screening
            ? "Publication waits for a reviewer, who has to decide this text. The scientific record has not been published."
            : `Publication is held for review (category: ${screening.coarse_category}). The scientific record has not been published.`,
        code: screening.code,
        fixHint: [
          postureHold ? "Review the Fellow's screening posture in the sponsor console." : "",
          "A sponsor appeal is available.",
          `Refer to review case ${screening.case_id} and wait for its decision before trying to publish this revision again.`,
        ]
          .filter(Boolean)
          .join(" "),
      };
    }
    return {
      status: "refused",
      message:
        result.reason === "unconfigured"
          ? "Workshop actions are not configured on this deployment."
          : result.reason === "refused" && result.detail
            ? result.detail
            : "The action could not be confirmed. Retry the same action; the pinned revision prevents a duplicate change.",
      ...(result.problemCode === undefined ? {} : { code: result.problemCode }),
      ...(result.repair === undefined ? {} : result.repair),
    };
  }
  try {
    revalidatePath(workshopPageHref(command.data.fellow_id, command.data.problem_id));
    revalidatePath("/console");
  } catch {
    // A failed UI refresh cannot turn a durable Worker receipt into a failure.
  }
  return { status: "committed", receipt: result.data };
}
