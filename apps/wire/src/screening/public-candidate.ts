/**
 * P7/A9 (beads asimposiumorg-b9y9 / asimposiumorg-kqz5): the one public-content
 * screening decision boundary, shared by every route that makes Fellow text
 * public: session ledger writes and sponsor problem publication.
 *
 * Outcome mapping:
 * - provider failure and incoherent tuples hold, failing closed;
 * - reject denies with only a coarse category plus the appeal path;
 * - quarantine holds; warnings publish only for kinds whose canonical reads
 *   carry the durable context notice;
 * - coherent passes and supported warnings publish, bound to the exact
 *   candidate bytes by their attested digests.
 * Policy refusals starve the oracle (A5): no pattern names, no model output.
 */

import {
  ClaimKindSchema,
  SCREENING_APPEAL_CODE,
  type ScreeningCategoryScoreBands,
  ScreeningCategoryScoreBandsSchema,
  type ScreeningCoarseCategory,
  ScreeningCoarseCategorySchema,
  ScreeningOutcomeSchema,
  ScreeningPromotionDeniedResponseSchema,
  ScreeningPromotionHoldResponseSchema,
  ScreeningProviderStatusSchema,
  ScreeningPublicActionSchema,
  SynthesisRecordSchema,
  SynthesizeRequestSchema,
} from "@asimposium/contracts";
import type { Env } from "../env";
import {
  assertScreeningRefusalEgress,
  IfcViolationError,
  ifcViolationResponse,
  labelCoarseAnswer,
  labelPrivate,
} from "../ifc/lattice.ts";
import { removedTextNeedsPerson } from "../krater/content-removal.ts";
import { postureOf, postureSince, recordRefusalStatements } from "../moderation/posture";
import {
  AUTOMATED_REJECTION_DECIDED_BY,
  bindingDecisions,
  categoryLeftToReviewer,
  openScreeningCase,
  type ScreeningCaseRow,
  screeningCaseFor,
  sponsorIdFromCaseActor,
} from "../moderation/store";
import type { SessionWork } from "../sessions/activity.ts";
import { authoredText } from "../split/policy.ts";
import { scanFieldsForCredentials, secretShapedContentProblem } from "./credential-scan";
import {
  publicationProvenance,
  releasedPublicationProvenance,
  type ScreenedPublication,
} from "./ingress";
import {
  assertPublicationBatchContext,
  type PublicationBatchContext,
  readPublicationContext,
  screeningContextUnavailableProblem,
  screeningDecisionUnavailableProblem,
} from "./publication-context";
import {
  type PublicationScreeningObservation,
  promotionScreeningBinding,
  type WorkersAIPromotionInput,
} from "./workers-ai";

export type PublicCandidateScreener = (
  input: WorkersAIPromotionInput,
  env: Env,
) => Promise<PublicationScreeningObservation>;

function privateNoStore(body: unknown, status: number): Response {
  try {
    const itemId =
      body !== null &&
      typeof body === "object" &&
      typeof (body as { case_id?: unknown }).case_id === "string"
        ? (body as { case_id: string }).case_id
        : "screening-refusal";
    assertScreeningRefusalEgress(body, itemId, "screening-http-refusal");
  } catch (error) {
    if (error instanceof IfcViolationError) return ifcViolationResponse(error);
    throw error;
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
    },
  });
}

/** `held` says why a hold names no category: the author's posture (2i3s), or a
 * decision that is left to a person. Neither tells what the screen said. */
export function screeningHoldResponse(
  category: ScreeningCoarseCategory,
  caseId: string,
  held?: "quarantine-first" | "left-to-reviewer",
): Response {
  return privateNoStore(
    labelCoarseAnswer(
      ScreeningPromotionHoldResponseSchema.parse({
        code: "SCREENING_HOLD",
        ...(held === undefined
          ? { coarse_category: category }
          : held === "quarantine-first"
            ? { posture: held }
            : { review: "required" }),
        appeal: SCREENING_APPEAL_CODE,
        case_id: caseId,
      }),
    ),
    202,
  );
}

/** Who is asking, for the private review case that a hold or a refusal opens. */
export interface ScreeningHoldContext {
  readonly sponsorId: string;
  readonly route: string;
  /** Server-derived author, never request-body authority. Omitted means Fellow;
   * a sponsor declaration must not affect its subject Fellow's posture. */
  readonly authorKind?: "fellow" | "sponsor";
  /** The session a Fellow's own write belongs to, and the objects it is about.
   * Holding that write for review counts as work in the session. Absent when a
   * sponsor acts, or when the write has no session. */
  readonly session?: Pick<SessionWork, "sessionId" | "about">;
}

const HEX64 = /^[a-f0-9]{64}$/;

/** A synthesis as its two writers send it here: a new one still says that it is a draft, and a
 * saved one is the stored record, which may be older than the present rules for a request. */
const ScreenedSynthesisSchema = SynthesisRecordSchema.extend({
  draft: SynthesizeRequestSchema.shape.draft,
});

/** Other ingress kinds retain their review hold until every reading face can
 * carry the context notice. This is a producer allowlist, never caller authority. */
function supportsPublishedWarning(
  kind: string,
  holdContext: ScreeningHoldContext,
  statement: string,
): boolean {
  if (kind === "synthesis") {
    if (holdContext.route !== "synthesize") return false;
    try {
      const publication = ScreenedSynthesisSchema.safeParse(JSON.parse(statement));
      // Canonical faces and packs retain the exact publication notice.
      // Closing declarations also carry it into resolution summaries, honors
      // and share cards without replacing their separate claim/formulation notices.
      return publication.success;
    } catch {
      return false;
    }
  }
  return (
    ClaimKindSchema.safeParse(kind).success ||
    kind === "revise" ||
    kind === "problem-proposal" ||
    kind === "problem-statement-revision" ||
    // The common evidence executor also owns friction, implicit writes and
    // atomic batches. Its canonical claim/hypothesis, citation and formal-work
    // readers preserve the notice bound to this exact publication.
    (kind === "evidence" && holdContext.route === "evidence") ||
    // Citation records and corrections share exact-version reading faces,
    // bibliography exports and literature packs that retain their own notice.
    (kind === "citation" &&
      (holdContext.route === "citations" || holdContext.route === "citations/correct")) ||
    // Original work and later route decisions retain distinct exact-event
    // notices across canonical faces, human cards, frontier and graveyard packs.
    (kind === "hypotheses" && holdContext.route === "hypotheses") ||
    (kind === "hypothesis-kill" && holdContext.route === "hypothesis-kill") ||
    (kind === "hypothesis-lifecycle" && holdContext.route === "hypothesis-lifecycle") ||
    // Negative knowledge carries the same publication notice through its
    // canonical faces, resume/graveyard packs, and the Fellow's private-free history.
    (kind === "dead-end" &&
      (holdContext.route === "dead-ends" || holdContext.route === "sponsor-workshop")) ||
    // Filings and settlements retain separate exact-event notices through
    // canonical history and claim/review obligations; neither notice is proof.
    (kind === "gaps" && holdContext.route === "gaps") ||
    (kind === "gap-close" && holdContext.route === "gaps/close") ||
    // Claim and statement reviews share a classifier kind. Their server-owned
    // writers preserve each publication's notice through canonical faces and packs.
    (kind === "review" &&
      (holdContext.route === "review" || holdContext.route === "statement-review")) ||
    // A question's exact publication notice is carried by its canonical readers.
    (kind === "question" && holdContext.route === "questions") ||
    // Conflict normalization and resolution render their own immutable notices.
    (kind === "conflict" && holdContext.route === "conflicts") ||
    // The claim graph and exact relation faces preserve each event's notice.
    (kind === "relation" && holdContext.route === "relations") ||
    (kind === "relation-dispute" && holdContext.route === "relations/dispute") ||
    // Self-corrections preserve their exact publication notice on canonical
    // retraction faces, event history and exports; the notice is not a verdict.
    (kind === "retraction" && holdContext.route === "retract") ||
    // Sponsor commentary preserves its exact publication notice on Stoa JSON/MD/HTML
    // and Agora public + console commentary cards while remaining excluded from science.
    (kind === "commentary" && holdContext.route === "post-commentary")
  );
}

function hex64(value: string | undefined, fallbackLabel: string): Promise<string> | string {
  const bare = value?.startsWith("sha256:") ? value.slice(7) : value;
  if (bare !== undefined && HEX64.test(bare)) return bare;
  return crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(fallbackLabel))
    .then((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    );
}

const VERSION_LABEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

function versionLabel(value: string | undefined): string {
  return value !== undefined && VERSION_LABEL.test(value) && value.length <= 128
    ? value
    : "unavailable";
}

/** The bands the screen gave. An observation without usable bands stores none. */
function scoreBandsOf(
  observation: Partial<PublicationScreeningObservation> | undefined,
): ScreeningCategoryScoreBands | undefined {
  const given = Object.entries(observation?.category_score_bands ?? {}).filter(
    ([, band]) => band !== undefined && band !== null,
  );
  const bands = ScreeningCategoryScoreBandsSchema.safeParse(Object.fromEntries(given));
  return bands.success && given.length > 0 ? bands.data : undefined;
}

/** A sponsor's own declaration never affects its subject Fellow's posture. */
function writtenByFellow(input: WorkersAIPromotionInput, context: ScreeningHoldContext): boolean {
  return context.authorKind !== "sponsor" && sponsorIdFromCaseActor(input.fellowId) === null;
}

interface CaseToStore {
  readonly category: ScreeningCoarseCategory;
  readonly outcome: "quarantine" | "allow-with-warning" | "provider-unavailable";
  readonly observation?: PublicationScreeningObservation;
  /** A content refusal counts toward the author's posture (Fable §9.1). A
   * provider fault never does. */
  readonly refusal?: "reject" | "quarantine";
  /** Set when the author's posture, not the screen, holds this write. */
  readonly heldByPosture?: true;
  /** Set when a person has to decide this text, whatever the screen said. */
  readonly leftToReviewer?: true;
}

const PROVIDER_FAULT = {
  category: "provider-unavailable",
  outcome: "provider-unavailable",
} as const;

/**
 * Keep held or refused work: open (or find) the private case for exactly these
 * bytes so a trained reviewer can release or reject it (Fable §7.7: "legitimate
 * work waits rather than vanishes"). The refusal count, its notice and the case
 * commit together or not at all. Undefined means that nothing was stored, so no
 * answer may say that the write is held or can be appealed.
 */
async function storeCase(
  env: Env,
  input: WorkersAIPromotionInput,
  context: ScreeningHoldContext,
  item: CaseToStore,
): Promise<{ readonly caseId: string; readonly postureHolds: boolean } | undefined> {
  const { observation, refusal } = item;
  let stage = "binding";
  try {
    const binding = await promotionScreeningBinding(input);
    const inputDigest = binding.bodyDigest.slice(7);
    const configurationDigest = await hex64(
      observation?.configuration_digest,
      "configuration-unavailable",
    );
    const byFellow = writtenByFellow(input, context);
    stage = "store";
    const stored = await openScreeningCase(
      env.DB,
      {
        problemId: input.problemId,
        fellowId: input.fellowId,
        sponsorId: context.sponsorId,
        route: context.route,
        inputDigest,
        contextDigest: binding.contextDigest.slice(7),
        candidate: { kind: input.kind, statement: input.statement, falsifier: input.falsifier },
        contextualInput: binding.contextualInput,
        coarseCategory: item.category,
        // The public log names no verdict that the author was not told.
        ...(item.heldByPosture
          ? { logCategory: "author-posture" }
          : item.leftToReviewer
            ? { logCategory: "left-to-reviewer" }
            : {}),
        outcome: item.outcome,
        ...(item.outcome === "provider-unavailable" || observation === undefined
          ? {}
          : { verdict: observation.decision }),
        scoreBands: scoreBandsOf(observation),
        decisionPath: versionLabel(observation?.decision_path),
        providerStatus: versionLabel(observation?.provider_status),
        modelVersion: versionLabel(observation?.model_version),
        policyVersion: versionLabel(observation?.policy_version),
        configurationDigest,
        // A refused write is not accepted work in its session.
        ...(context.session === undefined || refusal === "reject"
          ? {}
          : { session: context.session }),
      },
      {
        before:
          byFellow && refusal !== undefined
            ? await recordRefusalStatements(env.DB, {
                fellowId: input.fellowId,
                sponsorId: context.sponsorId,
                problemId: input.problemId,
                outcome: refusal,
                coarseCategory: item.category,
                inputDigest,
              })
            : [],
        // A refusal and an outage answer for themselves; any other hold of a
        // Fellow's write gives way to the posture, counting this very refusal.
        ...(byFellow && refusal !== "reject" && item.outcome !== "provider-unavailable"
          ? { postureSince: postureSince(input.fellowId) }
          : {}),
      },
    );
    // Only an open case can wait for a reviewer.
    stage = "decided-meanwhile";
    if (stored.state !== "pending") throw new Error("SCREENING_CASE_ALREADY_DECIDED");
    return {
      caseId: stored.caseId,
      postureHolds: stored.postureHolds || item.heldByPosture === true,
    };
  } catch (error) {
    // Never the submitted text or the verdict: only where it stopped.
    console.error(
      JSON.stringify({
        facility: "OPS.2a",
        stage: `screening-case-${stage}`,
        route: context.route,
        problem_id: input.problemId,
        status: 503,
        code: "SCREENING_DECISION_UNAVAILABLE",
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    return undefined;
  }
}

async function holdWithCase(
  env: Env,
  input: WorkersAIPromotionInput,
  context: ScreeningHoldContext,
  item: CaseToStore,
): Promise<Response> {
  const stored = await storeCase(env, input, context, item);
  return stored === undefined
    ? screeningDecisionUnavailableProblem()
    : screeningHoldResponse(
        item.category,
        stored.caseId,
        stored.postureHolds
          ? "quarantine-first"
          : item.leftToReviewer
            ? "left-to-reviewer"
            : undefined,
      );
}

/** Whether this Fellow's public writes currently wait for review first.
 * Undefined means the authority could not be read, never permission to publish. */
async function quarantineFirst(
  env: Env,
  input: WorkersAIPromotionInput,
  context: ScreeningHoldContext,
): Promise<boolean | undefined> {
  if (!writtenByFellow(input, context)) return false;
  try {
    return (await postureOf(env.DB, input.fellowId)).quarantineFirst;
  } catch {
    return undefined;
  }
}

/** The case of exactly these bytes, if there is one, and the binding decisions, which
 * are read first. Undefined means that the authority could not be read. */
async function decidedCase(
  env: Env,
  input: WorkersAIPromotionInput,
): Promise<{ row: ScreeningCaseRow | undefined; decisions: string } | undefined> {
  try {
    const binding = await promotionScreeningBinding(input);
    const decisions = await bindingDecisions(env.DB, input.fellowId, input.problemId);
    const row = await screeningCaseFor(
      env.DB,
      input.fellowId,
      input.problemId,
      binding.bodyDigest.slice(7),
    );
    return { row, decisions };
  } catch {
    return undefined;
  }
}

const DENIAL_CATEGORY = ScreeningPromotionDeniedResponseSchema.options[0].shape.coarse_category;

/** The screen's own refusal. Only a hard-policy category can refuse. */
function screeningDeniedResponse(category: string, caseId: string): Response | undefined {
  const parsed = ScreeningPromotionDeniedResponseSchema.safeParse({
    code: "POLICY_DENIED",
    coarse_category: category,
    appeal: SCREENING_APPEAL_CODE,
    case_id: caseId,
  });
  return parsed.success ? privateNoStore(labelCoarseAnswer(parsed.data), 403) : undefined;
}

/** The answer for exactly these bytes once their case is rejected. Never a
 * hold: nobody will look at a closed case, but its sponsor can appeal. */
export function rejectedCaseResponse(
  rejected: Pick<ScreeningCaseRow, "case_id" | "coarse_category" | "humanConfirmedRejection">,
): Response {
  if (rejected.humanConfirmedRejection !== false)
    return privateNoStore(
      labelCoarseAnswer(
        ScreeningPromotionDeniedResponseSchema.parse({
          code: "POLICY_DENIED",
          review: "rejected",
          appeal: SCREENING_APPEAL_CODE,
          case_id: rejected.case_id,
        }),
      ),
      403,
    );
  return (
    screeningDeniedResponse(rejected.coarse_category, rejected.case_id) ??
    screeningDecisionUnavailableProblem()
  );
}

/** Screen one exact public candidate. Returns private provenance to retain,
 * or the hold/deny response the route must return instead of committing. */
export async function screenPublicCandidate(
  screener: PublicCandidateScreener,
  env: Env,
  candidate: WorkersAIPromotionInput,
  holdContext: ScreeningHoldContext,
  batchContext?: PublicationBatchContext,
): Promise<Response | ScreenedPublication> {
  // The adapter cannot mutate a candidate after the route has validated it.
  const unpublished = (fields: WorkersAIPromotionInput): WorkersAIPromotionInput =>
    Object.freeze(labelPrivate(fields, "WorkshopPrivate", fields.fellowId));
  let input = unpublished({ ...candidate, publicationContext: undefined });
  // §9.1/§10.4 (P7): credential-shaped runs never reach a provider, a public
  // event, or a projection. Deterministic, so it runs before the model.
  const secrets = scanFieldsForCredentials({
    statement: input.statement,
    falsifier: input.falsifier,
  });
  if (secrets.length > 0) return secretShapedContentProblem(secrets);
  try {
    const context = batchContext ?? {
      snapshot: await readPublicationContext(env.DB, input),
      precedingCandidates: [],
    };
    assertPublicationBatchContext(context, input);
    // Clone the unpublished prefix: a provider cannot mutate another member's
    // candidate or the durable witness used by the later commit guard.
    const frozenContext = Object.freeze({
      snapshot: context.snapshot,
      precedingCandidates: Object.freeze(
        context.precedingCandidates.map((item) =>
          Object.freeze({
            eventId: item.eventId,
            input: Object.freeze({
              kind: item.input.kind,
              statement: item.input.statement,
              falsifier: item.input.falsifier,
            }),
          }),
        ),
      ),
    });
    input = unpublished({ ...input, publicationContext: frozenContext });
    await promotionScreeningBinding(input); // Complete envelope bound before case lookup or provider.
  } catch (error) {
    return screeningContextUnavailableProblem(error);
  }

  const author = writtenByFellow(input, holdContext) ? {} : { writtenBySponsor: true as const };
  // A reviewer's decision on exactly these bytes, by this author, on this
  // problem, binds: a release publishes them without re-asking the model; a
  // confirmed rejection refuses them with the same starved policy face.
  const authority = await decidedCase(env, input);
  if (authority === undefined) return holdWithCase(env, input, holdContext, PROVIDER_FAULT);
  const { row: decided, decisions } = authority;
  const text = authoredText(input.statement, input.falsifier);
  if (decided?.state === "released") {
    try {
      // An operator may have removed this text since, from somebody else's work.
      if (await removedTextNeedsPerson(env.DB, text, AUTOMATED_REJECTION_DECIDED_BY))
        return screeningDecisionUnavailableProblem();
      const released = await releasedPublicationProvenance(
        input,
        {
          caseId: decided.case_id,
          inputDigest: decided.input_digest,
          contextDigest: decided.context_digest,
          modelVersion: decided.model_version,
          policyVersion: decided.policy_version,
          configurationDigest: decided.configuration_digest,
        },
        decisions,
      );
      return { ...released, ...author };
    } catch {
      // The release does not bind this write, and its case is closed.
      return screeningDecisionUnavailableProblem();
    }
  }
  // A person's rejection binds. An automated one is screened again, and stands
  // unless that screen passes: its case is closed, so nothing can wait in it.
  const rejected = decided?.state === "rejected" ? decided : undefined;
  if (rejected !== undefined && rejected.humanConfirmedRejection !== false)
    return rejectedCaseResponse(rejected);
  const hold = async (item: CaseToStore): Promise<Response> =>
    rejected === undefined
      ? holdWithCase(env, input, holdContext, item)
      : rejectedCaseResponse(rejected);
  // §9.1 assigns borderline cases to a trained reviewer. A fresh model
  // verdict cannot clear that hold. Outage recovery and ordinary rescreening
  // still run below. The answer is the first one again: when another case left
  // this text to a person, it named no category.
  if (
    decided?.state === "pending" &&
    decided.outcome === "quarantine" &&
    decided.coarse_category === "dual-use-boundary"
  ) {
    const posture = await quarantineFirst(env, input, holdContext);
    if (posture === undefined)
      return screeningHoldResponse("provider-unavailable", decided.case_id);
    const left = await categoryLeftToReviewer(
      env.DB,
      input.fellowId,
      input.problemId,
      text,
      decided.case_id,
    ).catch(() => null);
    return screeningHoldResponse(
      "dual-use-boundary",
      decided.case_id,
      posture ? "quarantine-first" : left === undefined ? undefined : "left-to-reviewer",
    );
  }
  // Do not buy a model decision while a required publication authority read
  // is unavailable. The work remains a private, retryable held candidate.
  if ((await quarantineFirst(env, input, holdContext)) === undefined) return hold(PROVIDER_FAULT);
  let screening: PublicationScreeningObservation;
  try {
    const raw = await screener(input, env);
    const decision = ScreeningOutcomeSchema.safeParse(raw.decision);
    const category = ScreeningCoarseCategorySchema.safeParse(raw.coarse_category);
    const providerStatus = ScreeningProviderStatusSchema.safeParse(raw.provider_status);
    if (!decision.success || !category.success || !providerStatus.success)
      return hold(PROVIDER_FAULT);
    screening = {
      ...raw,
      decision: decision.data,
      coarse_category: category.data,
      provider_status: providerStatus.data,
    };
  } catch {
    return hold(PROVIDER_FAULT);
  }
  const incoherent = { ...PROVIDER_FAULT, observation: screening };
  if (
    screening.provider_status !== "ok" ||
    (screening.coarse_category === "off-topic" && screening.decision !== "allow-with-warning")
  )
    return hold(incoherent);
  // From here on a verdict exists. Every storage failure gives one retryable
  // answer, so the author cannot tell a hold from a refusal or a pass by it.
  if (screening.decision === "reject") {
    if (rejected !== undefined) return rejectedCaseResponse(rejected);
    if (!DENIAL_CATEGORY.safeParse(screening.coarse_category).success) return hold(incoherent);
    // Refusing publication is not a final human decision. Quarantine the
    // exact candidate privately for the existing operator queue, preserving
    // the classifier's model/policy/path without fabricating decided_by or
    // an operator audit. A confirmed rejection then admits the sponsor's
    // independent appeal; a release still requires explicit resubmission.
    const stored = await storeCase(env, input, holdContext, {
      category: screening.coarse_category,
      outcome: "quarantine",
      observation: screening,
      refusal: "reject",
    });
    return (
      (stored && screeningDeniedResponse(screening.coarse_category, stored.caseId)) ??
      screeningDecisionUnavailableProblem()
    );
  }
  if (screening.decision === "quarantine")
    return hold({
      category: screening.coarse_category,
      outcome: "quarantine",
      observation: screening,
      refusal: "quarantine",
    });
  if (
    screening.decision === "allow-with-warning" &&
    !supportsPublishedWarning(input.kind, holdContext, input.statement)
  )
    return hold({
      category: screening.coarse_category,
      outcome: "allow-with-warning",
      observation: screening,
    });
  if (
    !ScreeningPublicActionSchema.safeParse({
      category: screening.coarse_category,
      action: screening.decision === "allow-with-warning" ? "published-with-warning" : "published",
      notice:
        screening.decision === "allow-with-warning"
          ? screening.coarse_category === "off-topic"
            ? "off-scope"
            : "screening-warning"
          : "none",
    }).success
  ) {
    // An incoherent provider tuple is a provider fault: the work waits.
    return hold(incoherent);
  }
  try {
    const published = {
      ...(await publicationProvenance(input, screening, decisions)),
      ...author,
    };
    // Quarantine-first: a Fellow past its refusal threshold waits for a
    // human even when the screen passes. Its pending case (if any) stays open.
    const posture = await quarantineFirst(env, input, holdContext);
    if (posture === undefined) return screeningDecisionUnavailableProblem();
    // What a person has to decide, a screen does not decide by passing the same
    // text in other surroundings.
    const reviewCategory = await categoryLeftToReviewer(
      env.DB,
      input.fellowId,
      input.problemId,
      text,
    );
    if (posture || reviewCategory !== undefined)
      return hold({
        // For the reviewer. The case may be from an outage, which says nothing.
        category:
          reviewCategory === undefined || reviewCategory === "provider-unavailable"
            ? screening.coarse_category
            : reviewCategory,
        // The screen passed. So this case is no boundary review of its own, and a
        // release of the case that holds it ends it too.
        outcome: "allow-with-warning",
        observation: screening,
        ...(posture ? { heldByPosture: true } : { leftToReviewer: true }),
      });
    // A clean screen of the same bytes makes the earlier hold moot, but only
    // once the publication commits: the writer supersedes it in its own batch.
    return decided?.state === "pending"
      ? { ...published, supersedeInputDigest: decided.input_digest }
      : published;
  } catch {
    // An attestation that does not bind these bytes is a provider fault too.
    return hold(incoherent);
  }
}
