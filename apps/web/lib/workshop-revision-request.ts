import {
  type SponsorWorkshopMutationRequest,
  SponsorWorkshopMutationRequestSchema,
} from "@asimposium/contracts";
import {
  type SponsorDirectiveReceipt,
  SponsorDirectiveRequestSchema,
  type SponsorInstructionRequest,
} from "@asimposium/contracts/directives";
import { workshopRevisionPath } from "@asimposium/contracts/workshop-directory";

const TargetSchema = SponsorWorkshopMutationRequestSchema.omit({ action: true });
export type WorkshopRevisionTarget = Omit<SponsorWorkshopMutationRequest, "action">;

export function parseWorkshopRevisionTarget(value: unknown): WorkshopRevisionTarget | undefined {
  const parsed = TargetSchema.safeParse(value);
  if (
    !parsed.success ||
    [parsed.data.problem_id, parsed.data.fellow_id, parsed.data.workshop_id].some(
      (id) => id.trim() !== id,
    )
  ) return undefined;
  return parsed.data;
}

export function sameWorkshopRevisionTarget(
  left: WorkshopRevisionTarget,
  right: WorkshopRevisionTarget,
): boolean {
  return left.problem_id === right.problem_id &&
    left.fellow_id === right.fellow_id &&
    left.workshop_id === right.workshop_id &&
    left.expected_workshop_version === right.expected_workshop_version;
}

function directivePrefix(target: WorkshopRevisionTarget): string {
  // The Fellow supplies its authorized session; the shared builder encodes the
  // actual object reference. No scientific draft bytes enter this directive.
  const path = workshopRevisionPath(
    ":id",
    target.workshop_id,
    target.expected_workshop_version,
  ).replace("/%3Aid/", "/:id/");
  return "Revisit private work for " + target.problem_id + ". Read " + path +
    " in your own session; refetch its current revision before editing. " +
    "Publication still requires validation.\nSponsor request: ";
}

/** Reserve the exact reference before accepting the sponsor's bounded note. */
export function workshopRevisionInstructionLimit(target: WorkshopRevisionTarget): number {
  return Math.max(0, 500 - directivePrefix(target).length);
}

export function workshopRevisionDirective(
  target: WorkshopRevisionTarget,
  instruction: unknown,
): SponsorInstructionRequest | undefined {
  const pin = parseWorkshopRevisionTarget(target);
  if (
    !pin ||
    typeof instruction !== "string" ||
    instruction.trim().length === 0 ||
    instruction.trim().length > workshopRevisionInstructionLimit(pin)
  ) return undefined;
  const parsed = SponsorDirectiveRequestSchema.safeParse({
    fellow_id: pin.fellow_id,
    problem_id: pin.problem_id,
    verb: "focus",
    text: directivePrefix(pin) + instruction.trim(),
  });
  return parsed.success && parsed.data.verb === "focus" ? parsed.data : undefined;
}

export interface WorkshopRevisionAttempt {
  readonly sponsorId: string;
  readonly target: WorkshopRevisionTarget;
  readonly instruction: string;
  readonly key: string;
}

export type WorkshopRevisionRequestState =
  | { readonly status: "idle" }
  | {
      readonly status: "invalid" | "refused";
      readonly message: string;
      readonly instruction?: string;
      readonly currentVersion?: number;
    }
  | {
      readonly status: "unconfirmed";
      readonly message: string;
      readonly attempt: WorkshopRevisionAttempt;
    }
  | {
      readonly status: "delivered";
      readonly message: string;
      readonly receipt: SponsorDirectiveReceipt;
    };
