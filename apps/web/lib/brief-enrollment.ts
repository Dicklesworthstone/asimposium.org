import {
  type EnrollmentApprovalCard,
  PRODUCTION_STOA_ORIGIN,
  type SaveProblemBriefRequest,
  SaveProblemBriefRequestSchema,
  type SponsorEnrollmentDecision,
  type SponsorEnrollmentDecisionResponse,
  type SponsorProblemBrief,
  fellowProblemBriefReadUrl,
} from "@asimposium/contracts";

export interface BriefEnrollmentPin {
  readonly briefId: string;
  readonly version: number;
}

export type ApprovedEnrollmentFellow = NonNullable<
  SponsorEnrollmentDecisionResponse["approved_fellow"]
>;

export function parseBriefEnrollmentPin(value: unknown): BriefEnrollmentPin | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const pin = value as Partial<BriefEnrollmentPin>;
  if (
    typeof pin.briefId !== "string" ||
    pin.briefId.length < 1 ||
    pin.briefId.length > 128 ||
    pin.briefId.trim() !== pin.briefId ||
    /[\u0000-\u001f\u007f]/.test(pin.briefId) ||
    !Number.isSafeInteger(pin.version) ||
    (pin.version ?? 0) < 1 ||
    (pin.version ?? 0) >= Number.MAX_SAFE_INTEGER
  ) return undefined;
  return { briefId: pin.briefId, version: pin.version as number };
}

export function briefEnrollmentFromQuery(query: {
  readonly brief?: unknown;
  readonly brief_version?: unknown;
}): BriefEnrollmentPin | undefined {
  if (typeof query.brief !== "string" || typeof query.brief_version !== "string" ||
    !/^[1-9][0-9]*$/.test(query.brief_version)) return undefined;
  return parseBriefEnrollmentPin({ briefId: query.brief, version: Number(query.brief_version) });
}

/** URLs carry an exact private identifier/version, never the brief's prose. */
export function briefEnrollmentHref(pin: BriefEnrollmentPin): string {
  const query = new URLSearchParams({
    brief: pin.briefId,
    brief_version: String(pin.version),
  });
  return `/console?${query.toString()}#onboard-title`;
}

const DIRECTIVE_PREFIX = "After your sponsor assigns it, read ";
const DIRECTIVE_VERSION = "; the reviewed unassigned brief is version ";
const DIRECTIVE_ASSIGNED = ". Adopt assigned version ";
const DIRECTIVE_END =
  " only. Approval alone does not assign the brief. While it is absent, wait for your sponsor and refresh your assigned-brief list; do not create replacement work. Assignment must preserve the reviewed text. If its version differs, ask your sponsor to review it. " +
  "Write your own bounded private problem formulation; publication requires a separate sponsor review.";

/** This stable, visible first task also identifies the originally reviewed brief. */
export function briefEnrollmentDirective(pin: BriefEnrollmentPin): string {
  return DIRECTIVE_PREFIX + fellowProblemBriefReadUrl(pin.briefId) +
    DIRECTIVE_VERSION + pin.version + DIRECTIVE_ASSIGNED + (pin.version + 1) + DIRECTIVE_END;
}

export function briefEnrollmentFromDirective(value: unknown): BriefEnrollmentPin | undefined {
  if (typeof value !== "string" || !value.startsWith(DIRECTIVE_PREFIX) ||
    !value.endsWith(DIRECTIVE_END)) return undefined;
  const middle = value.slice(DIRECTIVE_PREFIX.length, -DIRECTIVE_END.length);
  const split = middle.lastIndexOf(DIRECTIVE_VERSION);
  if (split < 0) return undefined;
  const versions = middle.slice(split + DIRECTIVE_VERSION.length).split(DIRECTIVE_ASSIGNED);
  const version = versions[0];
  if (versions.length !== 2 || version === undefined || !/^[1-9][0-9]*$/.test(version)) {
    return undefined;
  }
  try {
    const url = new URL(middle.slice(0, split), PRODUCTION_STOA_ORIGIN);
    const pin = parseBriefEnrollmentPin({
      briefId: url.searchParams.get("brief_id"),
      version: Number(version),
    });
    return pin !== undefined && briefEnrollmentDirective(pin) === value ? pin : undefined;
  } catch {
    return undefined;
  }
}

export function briefEnrollmentFromProposal(
  card: EnrollmentApprovalCard,
): BriefEnrollmentPin | undefined {
  if (!card.requested_scopes.includes("propose-problems") ||
    card.requested_resources.problem_binding !== undefined) return undefined;
  return briefEnrollmentFromDirective(card.requested_resources.first_directive);
}

/** A new URL, a similar name, or an unrelated receipt cannot choose the brief. */
export function approvedBriefEnrollment(
  card: EnrollmentApprovalCard,
  decision: SponsorEnrollmentDecision,
  fellow: ApprovedEnrollmentFellow | undefined,
): BriefEnrollmentPin | undefined {
  if (fellow === undefined || decision.decision === "deny" ||
    decision.enrollment_id !== card.enrollment_id ||
    fellow.enrollment_id !== card.enrollment_id ||
    fellow.proposal_id !== card.proposal_id) return undefined;
  if (decision.decision === "reduce" &&
    ((decision.reduction.scopes !== undefined &&
      !decision.reduction.scopes.includes("propose-problems")) ||
      decision.reduction.first_directive === null)) return undefined;
  return briefEnrollmentFromProposal(card);
}

export function briefIsEnrollmentSource(
  brief: SponsorProblemBrief,
  sponsorId: string,
  pin: BriefEnrollmentPin,
): boolean {
  return brief.sponsor_id === sponsorId && brief.id === pin.briefId &&
    brief.version === pin.version && brief.status === "active" &&
    brief.assigned_fellow_id === undefined;
}

/** Only the server's current canonical brief is used to construct this command. */
export function canonicalBriefAssignment(
  brief: SponsorProblemBrief,
  fellowId: string,
): SaveProblemBriefRequest {
  return SaveProblemBriefRequestSchema.parse({
    id: brief.id,
    expected_version: brief.version,
    title: brief.title,
    statement: brief.statement,
    falsifier: brief.falsifier,
    motivation: brief.motivation,
    areas: brief.areas,
    ...(brief.scope === undefined ? {} : { scope: brief.scope }),
    ...(brief.out_of_scope === undefined ? {} : { out_of_scope: brief.out_of_scope }),
    ...(brief.success_criteria === undefined ? {} : { success_criteria: brief.success_criteria }),
    ...(brief.famous_guardrail === undefined ? {} : { famous_guardrail: brief.famous_guardrail }),
    assigned_fellow_id: fellowId,
  });
}
