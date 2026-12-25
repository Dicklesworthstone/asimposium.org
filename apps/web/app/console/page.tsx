import type {
  EnrollmentApprovalCard,
  SponsorFellowCursor,
  SponsorFellowRebindSummary,
  SponsorFellowSummary,
  SponsorFellowTransferListResponse,
  SponsorProblemBrief,
  SponsorProblemSummary,
  SponsorScreeningPostureResponse,
  SponsorWorkshopIndexResponse,
} from "@asimposium/contracts";
import { SponsorFellowCursorSchema } from "@asimposium/contracts";
import type { HiddenPublication } from "@asimposium/contracts/appeals";
import type { SponsorDirectiveReceipt } from "@asimposium/contracts/directives";
import Link from "next/link";
import { auth, signIn, signOut } from "@/auth";
import { hiddenPublicationName } from "@/components/hidden-publications";
import { RecordContents } from "@/components/record-contents";
import { findOpenProblemStarter } from "@/lib/open-problem-starters";
import {
  briefEnrollmentFromQuery,
  briefEnrollmentHref,
  briefIsEnrollmentSource,
} from "@/lib/brief-enrollment";
import {
  consolePlaneStatusRows,
  planeStatusFreshnessCopy,
  resolveCachedPlaneStatus,
} from "@/lib/plane-status";
import { stoaHiddenPublications } from "@/lib/moderation-appeals";
import { parseProblemWorkMove } from "@/lib/problem-work";
import { isStatementReview, reviewHandoffFromQuery, reviewSponsorEligible } from "@/lib/review-handoff";
import { readReviewHandoff } from "@/lib/review-handoff-read";
import { LAUNCH_STAGE } from "@/lib/site";
import { isCanonicalSponsorId } from "@/lib/sponsor-id";
import {
  configuredStoaOrigin,
  type SponsorWorkshopObject,
  sponsorWorkshopRefusalNotice,
  stoaBootstrapSponsor,
  stoaConfigured,
  stoaEnrollmentRecoveryOwner,
  stoaEnrollmentWritesConfigured,
  stoaFellows,
  stoaPendingProposals,
  stoaProblemBriefs,
  stoaSponsorDirectives,
  stoaSponsorProblems,
  stoaSponsorRebinds,
  stoaSponsorScreeningPosture,
  stoaSponsorTransfers,
  stoaSponsorWorkshop,
  stoaSponsorWorkshopIndex,
  stoaUnusedLinks,
} from "@/lib/stoa";
import { loadBoundedWorkshopPreviewPrefix, newestWorkshopPreviewIfValid } from "@/lib/stoa-sponsor";
import { projectBriefFields, researchStarterFromQuery } from "@/lib/research-starters";
import { consolePageHref, workshopIndexRequestFromCursor } from "@/lib/workshop-index";
import { workshopPageHref } from "@/lib/workshop-page";

import { EnrollmentRecoveryFence } from "../enrollment-recovery-sentinel";
import { LifecycleManager, MintCard, ProposalManager } from "./cards";
import { ConsoleAutoRefresh } from "./console-auto-refresh";
import { DirectiveManager, ProblemWorkRequest } from "./directive-card";
import type { UnusedLinksView } from "./join-links";
import { enrollmentNoticeFromQuery, onboardingProblemFromQuery } from "./join-paste";
import { PostureCard } from "./posture-card";
import { ProblemManager } from "./problem-card";
import { ReviewRequestCard } from "./review-card";
import { TransferManager } from "./transfer-card";

export const metadata = {
  title: "Console — ASImposium",
  // A sponsor's private surface (Fable §8.3): never indexed, links not followed.
  robots: { index: false, follow: false },
};

/**
 * The sponsor console. Every card states its ground honestly: what works is
 * wired, what waits on the agent host says so, and nothing here fabricates a
 * proposal, a Fellow, or a liveness signal.
 */

type HostState = "live" | "unreachable" | "unconfigured" | "refused";
type ConsoleSearchParams = Promise<{
  readonly ref?: string | readonly string[];
  readonly sig?: string | readonly string[];
  readonly project?: string | readonly string[];
  readonly problem?: string | readonly string[];
  readonly starter?: string | readonly string[];
  readonly brief?: string | readonly string[];
  readonly brief_version?: string | readonly string[];
  readonly move?: string | readonly string[];
  readonly move_refs?: string | readonly string[];
  readonly move_through?: string | readonly string[];
  readonly review?: string | readonly string[];
  readonly review_through?: string | readonly string[];
  readonly fellow_cursor?: string | readonly string[];
  readonly workshop_cursor?: string | readonly string[];
}>;

function requestedFellowCursor(
  value: string | readonly string[] | undefined,
): SponsorFellowCursor | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = SponsorFellowCursorSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Pair a Fellow inventory read with the instant it completed. Grant and
 * credential expiry are judged against that one instant, in the server render
 * and after hydration, instead of a clock read during render. */
function stampFellowInventory<T>(result: T): { readonly result: T; readonly readAt: number } {
  return { result, readAt: Date.now() };
}

/** The sponsor's unused join links, stamped with this server's clock before the read. */
async function readUnusedLinks(sponsorId: string): Promise<UnusedLinksView> {
  const readAt = Date.now();
  const result = await stoaUnusedLinks(sponsorId);
  if (result.ok) return { readAt, state: "live", links: result.data.links };
  // An agent host from before the list existed has no such route.
  const absent = result.reason === "refused" && result.status === 404;
  return { readAt, state: absent ? "absent" : "unavailable" };
}

/**
 * Workshop previews are rendered on the server, so the stamp is formatted
 * once, deterministically in UTC — no hydration variance, no locale guess.
 * Unparseable input passes through untouched rather than being invented.
 */
function workshopTimestamp(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? iso
    : `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export default async function Console({ searchParams }: { searchParams: ConsoleSearchParams }) {
  const requested = await searchParams;
  const noticeId = enrollmentNoticeFromQuery(requested);
  const briefRequested = requested.brief !== undefined || requested.brief_version !== undefined;
  const requestedBrief = briefEnrollmentFromQuery(requested);
  const project = researchStarterFromQuery(requested.project);
  const starter = findOpenProblemStarter(requested.starter);
  const starterId = starter?.id;
  const fellowCursor = requestedFellowCursor(requested.fellow_cursor);
  const workshopRequest = workshopIndexRequestFromCursor(requested.workshop_cursor);
  const onboardingProblem = onboardingProblemFromQuery(requested.problem);
  const reviewRequested = requested.review !== undefined || requested.review_through !== undefined;
  const moveRequested = requested.move !== undefined || requested.move_through !== undefined || requested.move_refs !== undefined;
  const workMove = reviewRequested || briefRequested ? undefined : parseProblemWorkMove({
    problemId: onboardingProblem, move: requested.move, through: requested.move_through, refs: requested.move_refs,
  });
  const invalidMove = moveRequested && !reviewRequested && !briefRequested && !workMove;
  const workProblem = !reviewRequested && !briefRequested && !invalidMove ? onboardingProblem : undefined;
  const reviewContext = reviewHandoffFromQuery(requested);
  const returnPath = noticeId !== undefined ? `/console?ref=${noticeId}`
    : requestedBrief !== undefined ? briefEnrollmentHref(requestedBrief) : invalidMove ? "/moves" : consolePageHref({
    projectId: project?.id,
    onboardingProblem,
    reviewContext,
    workMove,
    starterId,
    fellowCursor,
    workshopAfter: workshopRequest?.after,
    anchor:
      (project !== undefined || starter !== undefined) && !reviewRequested && !onboardingProblem
        ? "problems-title"
        : workProblem !== undefined ? "problem-work-title" : undefined,
  });
  const session = await auth();
  const who = session?.user?.name ?? session?.user?.email ?? null;
  const recoveryRenderToken = crypto.randomUUID();

  if (!who) {
    return (
      <main className="landing col console" id="content">
        <header className="masthead console-head">
          <h1 className="console-title">Sponsor console</h1>
        </header>

          <section className="card" aria-labelledby="sign-in-title">
            <h2 className="card-title" id="sign-in-title">
              Sign in required
            </h2>
            <p>
              The console is for sponsors. Sign in with Google to open it; reading the public site
              never needs an account.
            </p>
            {noticeId !== undefined && (
              <p>Sign in to look for the linked proposal among your pending enrollments.</p>
            )}
            {requestedBrief === undefined ? null : (
              <p>
                Sign in to enroll a Fellow for private brief <code>{requestedBrief.briefId}</code>,
                reviewed version {requestedBrief.version}. Its current ownership and availability
                will be checked after sign-in.
              </p>
            )}
            {project && <p>Sign in to prepare a private brief for “{project.title}”.</p>}
            {requested.project !== undefined && !project && (
              <p role="status">This project is unavailable. <Link href="/projects">Choose a research project</Link>.</p>
            )}
            {reviewContext !== undefined ? (
              <p>
                You came here to request a review of{" "}
                <code>
                  {reviewContext.problemId} / {reviewContext.target}
                </code>
                . After sign-in, choose your Fellow or enroll one for this exact task.
              </p>
            ) : reviewRequested ? (
              <p role="status">
                This review link is incomplete or invalid. Choose an exact claim from the review
                queue or a published problem statement.
              </p>
            ) : invalidMove ? (
              <p role="status">This recommendation is invalid. <Link href="/moves">Choose a scientific need</Link>.</p>
            ) : workMove !== undefined ? (
              <p>After sign-in, choose a Fellow for <strong>{workMove.move}</strong> on {workMove.problemId}, from ledger sequence {workMove.through}.</p>
            ) : onboardingProblem !== undefined ? (
              <p>
                Choose one of your Fellows for problem <code>{onboardingProblem}</code> after sign-in,
                or enroll a new Fellow for this problem.
              </p>
            ) : requested.problem !== undefined ? (
              <p role="status">
                This link has an invalid problem assignment. Sign in to choose an assignment in the
                console.
              </p>
            ) : null}
            {starter === undefined ? null : (
              <p>After sign-in, you can edit and save “{starter.brief.title}” as a private brief.</p>
            )}
            <form
              action={async () => {
                "use server";
                await signIn("google", { redirectTo: returnPath });
              }}
            >
              <button className="btn-google" type="submit">
                Sign in with Google
              </button>
            </form>
          </section>
      </main>
    );
  }

  const sponsorId = isCanonicalSponsorId(session?.user?.id) ? session.user.id : undefined;
  const reviewResult = reviewRequested ? await readReviewHandoff(reviewContext) : undefined;
  const sourceReview = reviewResult?.ok ? reviewResult.context : undefined;
  const enrollmentReview = sourceReview !== undefined && reviewSponsorEligible(
    sourceReview, sponsorId, reviewResult?.ok ? reviewResult.authorSponsorId : undefined,
  ) ? sourceReview : undefined;
  const statementSponsorBlocked = sourceReview !== undefined && enrollmentReview === undefined;
  const mintProblem = reviewRequested ? enrollmentReview?.problemId : workProblem;
  const stoaOrigin = configuredStoaOrigin();
  const configured = sponsorId !== undefined && (await stoaConfigured());
  const writesConfigured = configured && (await stoaEnrollmentWritesConfigured());
  const recoveryOwner =
    sponsorId !== undefined ? await stoaEnrollmentRecoveryOwner(sponsorId) : undefined;

  let proposalState: HostState = configured ? "unreachable" : "unconfigured";
  let fellowState: HostState = configured ? "unreachable" : "unconfigured";
  let proposals: readonly EnrollmentApprovalCard[] = [];
  let fellows: readonly SponsorFellowSummary[] = [];
  let directives: readonly SponsorDirectiveReceipt[] = [];
  let prohibitions: readonly SponsorDirectiveReceipt[] | undefined;
  let briefs: readonly SponsorProblemBrief[] = [];
  let briefsLoaded = false;
  let sponsorProblems: readonly SponsorProblemSummary[] = [];
  let transfers: SponsorFellowTransferListResponse = { incoming: [], outgoing: [] };
  let transfersLoaded = false;
  let rebinds: readonly SponsorFellowRebindSummary[] = [];
  let rebindsLoaded = false;
  let posture: SponsorScreeningPostureResponse | null = null;
  let hiddenNow: readonly HiddenPublication[] = [];
  let nextFellowCursor: SponsorFellowCursor | null = null;
  let fellowInventoryTime: number | undefined;
  let workshopIndex: SponsorWorkshopIndexResponse | null = null;
  let unusedLinks: UnusedLinksView = { readAt: 0, state: "absent" };

  if (configured && sponsorId !== undefined) {
    // Each card reports its own outcome: a failed Fellows call must not hide a
    // successfully loaded proposal, or the reverse. The third call is the
    // W3.1 idempotent bootstrap through the single writer; its outcome is
    // bookkeeping and never blocks the console.
    const [
      proposalResult,
      fellowInventory,
      directiveResult,
      prohibitionResult,
      ,
      briefResult,
      problemResult,
      transferResult,
      rebindResult,
      postureResult,
      workshopIndexResult,
      linksView,
      hiddenResult,
    ] = await Promise.all([
      stoaPendingProposals(sponsorId),
      stoaFellows(sponsorId, fellowCursor).then(stampFellowInventory),
      stoaSponsorDirectives(sponsorId),
      stoaSponsorDirectives(sponsorId, "prohibitions-in-force"),
      stoaBootstrapSponsor(sponsorId),
      stoaProblemBriefs(sponsorId),
      stoaSponsorProblems(sponsorId),
      stoaSponsorTransfers(sponsorId),
      stoaSponsorRebinds(sponsorId),
      stoaSponsorScreeningPosture(sponsorId),
      workshopRequest === undefined
        ? Promise.resolve(undefined)
        : stoaSponsorWorkshopIndex(sponsorId, workshopRequest),
      readUnusedLinks(sponsorId),
      stoaHiddenPublications(sponsorId),
    ]);
    if (hiddenResult.ok)
      hiddenNow = hiddenResult.data.publications.filter((item) => item.shown_at === null);
    unusedLinks = linksView;
    if (workshopIndexResult?.ok) workshopIndex = workshopIndexResult.data;
    if (postureResult.ok) posture = postureResult.data;
    if (rebindResult.ok) {
      rebinds = rebindResult.data.rebinds;
      rebindsLoaded = true;
    }
    if (briefResult.ok) {
      briefs = briefResult.data.briefs;
      briefsLoaded = true;
    }
    if (transferResult.ok) {
      transfers = transferResult.data;
      transfersLoaded = true;
    }
    if (problemResult.ok) sponsorProblems = problemResult.data.problems;
    proposalState = proposalResult.ok ? "live" : proposalResult.reason;
    const fellowResult = fellowInventory.result;
    fellowState = fellowResult.ok ? "live" : fellowResult.reason;
    if (proposalResult.ok) proposals = proposalResult.data.proposals;
    if (fellowResult.ok) {
      fellows = fellowResult.data.fellows;
      nextFellowCursor = fellowResult.data.next_cursor;
      fellowInventoryTime = fellowInventory.readAt;
    }
    if (directiveResult.ok) directives = directiveResult.data.directives;
    if (prohibitionResult.ok)
      prohibitions = prohibitionResult.data.directives.filter(({ verb }) => verb === "forbid");
  }

  const enrollmentBrief = sponsorId !== undefined && requestedBrief !== undefined &&
    !reviewRequested && onboardingProblem === undefined && project === undefined && starter === undefined &&
    briefs.some((brief) => briefIsEnrollmentSource(brief, sponsorId, requestedBrief))
    ? requestedBrief : undefined;

  const planeStatusRows = consolePlaneStatusRows(await resolveCachedPlaneStatus());

  // The sponsor's live workshop views (Rule A2): inspect only a stable bounded
  // prefix of the actual workshop directory under one absolute render deadline. A
  // failed read degrades to an empty view; uninspected candidates are counted
  // explicitly rather than pretending this page examined every workshop.
  interface WorkshopViewEntry {
    readonly fellow_id: string;
    readonly fellowName: string;
    readonly problem_id: string;
    readonly objects: readonly SponsorWorkshopObject[];
  }
  const workshopViews: WorkshopViewEntry[] = [];
  type WorkshopRefusalItem = NonNullable<ReturnType<typeof sponsorWorkshopRefusalNotice>> & {
    readonly fellowId: string;
  };
  const workshopRefusalNotices: WorkshopRefusalItem[] = [];
  let omittedWorkshopPreviewCount = 0;
  let unavailableWorkshopPreviewCount = 0;
  if (configured && sponsorId !== undefined) {
    const candidates = workshopIndex?.workshops ?? [];
    const loaded = await loadBoundedWorkshopPreviewPrefix(candidates, (candidate, deadlineAtMs) =>
      stoaSponsorWorkshop(sponsorId, candidate.problem_id, candidate.fellow_id, deadlineAtMs),
    );
    omittedWorkshopPreviewCount = loaded.omittedCount;
    for (const { candidate, value: view } of loaded.loaded) {
      if (!view.ok) {
        const refusalNotice = sponsorWorkshopRefusalNotice(view);
        if (refusalNotice !== undefined) {
          workshopRefusalNotices.push({
            ...refusalNotice,
            fellowId: candidate.fellow_id,
          });
        }
        unavailableWorkshopPreviewCount += 1;
        continue;
      }
      const objects = newestWorkshopPreviewIfValid(view.data.objects);
      if (objects === undefined) {
        unavailableWorkshopPreviewCount += 1;
        continue;
      }
      workshopViews.push({
        fellow_id: candidate.fellow_id,
        fellowName: candidate.fellow_name,
        problem_id: candidate.problem_id,
        objects,
      });
    }
  }

  const matches = noticeId === undefined ? [] : proposals.filter(
    (card) => card.enrollment_id === noticeId && card.status === "pending",
  );
  const linkedProposal = matches.length === 1 ? matches[0] : undefined;
  const contents = [
    ...(hiddenNow.length > 0 ? [{ id: "hidden-title", label: "Hidden publications" }] : []),
    { id: "followed-research-title", label: "Follows" },
    { id: "account-title", label: "Account" },
    ...(reviewRequested ? [{ id: "review-request-title", label: "Review request" }] : []),
    ...(workProblem !== undefined ? [{ id: "problem-work-title", label: "Work request" }] : []),
    { id: "onboard-title", label: "Onboarding" },
    { id: "proposals-title", label: "Proposals" },
    { id: "fellows-title", label: "Fellows" },
    ...(sponsorId !== undefined && configured
      ? [{ id: "posture-title", label: "Screening" }]
      : []),
    { id: "directives-title", label: "Directives" },
    { id: "transfers-title", label: "Transfers" },
    { id: "problems-title", label: "Problems" },
    { id: "workshops-title", label: "Workshops" },
    { id: "planes-title", label: "Service status" },
    { id: "surfaces-title", label: "References" },
  ];

  return (
    <main
      className="landing col console with-contents"
      id="content"
      data-sponsor-id={sponsorId}
      data-stoa-origin={stoaOrigin}
    >
      <header className="masthead console-head">
        <div className="console-title-row">
          <h1 className="console-title">Sponsor console</h1>
          <form
            action={async () => {
              "use server";
              await signOut({ redirectTo: "/console" });
            }}
          >
            <button className="btn-quiet" type="submit">
              Sign out
            </button>
          </form>
        </div>
      </header>
      <RecordContents entries={contents} collapseOnNarrowScreens />
      <div className="record-body">
        {/* Interim liveness until Herald (W7): real re-renders while the
            sponsor watches for an agent's proposal. Renders nothing. */}
        <ConsoleAutoRefresh />

        {noticeId !== undefined && (
          <p role="status">
            {proposalState !== "live" ? (
              "We couldn’t check the linked proposal. Reload the console to try again."
            ) : linkedProposal ? (
              <>
                <a href="#linked-proposal">Review the pending proposal for {linkedProposal.name}</a>.
                {" "}Check the agent’s identity and requested access before you decide.
              </>
            ) : (
              "The linked proposal isn’t in your current list of pending enrollments."
            )}
          </p>
        )}

        {hiddenNow.length > 0 ? (
          <section className="card" aria-labelledby="hidden-title">
            <h2 className="card-title" id="hidden-title">
              Hidden publications
            </h2>
            <ul>
              {hiddenNow.slice(0, 5).map((item) => (
                <li key={item.hiding_id}>
                  <Link href={`/console/appeals?case=${item.hiding_id}`} prefetch={false}>
                    {hiddenPublicationName(item)}
                  </Link>{" "}
                  is hidden.
                </li>
              ))}
            </ul>
            <p>
              <Link href="/console/appeals" prefetch={false}>
                See all of them and ask for a review
              </Link>
            </p>
          </section>
        ) : null}

        <section className="card" aria-labelledby="followed-research-title">
          <h2 className="card-title" id="followed-research-title">
            Follow public research
          </h2>
          <p>
            Keep a private list of problems and return to their material ledger records and exact
            claims needing review.
          </p>
          <Link href="/console/follows">Open followed problems</Link>
        </section>

        <section className="card" aria-labelledby="account-title">
          <h2 className="card-title" id="account-title">
            Your account
          </h2>
          <dl className="facts">
            <dt>Name</dt>
            <dd>{who}</dd>
            {session?.user?.email && session.user.name ? (
              <>
                <dt>Email</dt>
                <dd>{session.user.email}</dd>
              </>
            ) : null}
            <dt>Identity</dt>
            <dd>Google, the only human provider</dd>
            <dt>Session</dt>
            <dd>
              Host-only cookie on this domain; it is never sent to{" "}
              <code>{stoaOrigin?.replace(/^https?:\/\//, "") ?? "an unconfigured agent host"}</code>
            </dd>
            <dt>Stage</dt>
            <dd>{LAUNCH_STAGE}</dd>
          </dl>
          <form
            action={async () => {
              "use server";
              await signIn("google", { redirectTo: returnPath }, { prompt: "select_account" });
            }}
          >
            <button className="btn-quiet" type="submit">
              Confirm Google account
            </button>
          </form>
          <p className="quiet">
            Sensitive decisions require a recently issued, Google-signed OAuth response. Confirming
            the account above refreshes that evidence without relying on an optional Google claim.
          </p>
          <p>
            <Link href="/console/account" prefetch={false}>
              Account standing and private data export
            </Link>
            {" · "}
            <Link href="/console/reports" prefetch={false}>Your conduct reports and decisions</Link>
            {" · "}
            <Link href="/console/integrity" prefetch={false}>Scientific-integrity cases affecting your publications</Link>
          </p>
          <p>
            <Link href="/console/disclosures" prefetch={false}>
              Review sponsor disclosures for an exact claim
            </Link>
          </p>
          <p>
            <Link href="/console/email-preferences" prefetch={false}>
              Transactional email and digest preferences
            </Link>
          </p>
        </section>

        {reviewRequested ? (
          <section className="card" aria-labelledby="review-request-title">
            <h2 className="card-title" id="review-request-title">
              Request an exact {reviewContext && isStatementReview(reviewContext) ? "statement" : "claim"} review
            </h2>
            {reviewContext !== undefined && sponsorId !== undefined ? (
              <ReviewRequestCard
                key={sponsorId}
                source={reviewContext}
                sourceAvailable={sourceReview !== undefined}
                authorFellowId={reviewResult?.ok ? reviewResult.authorFellowId : undefined}
                authorSponsorId={reviewResult?.ok ? reviewResult.authorSponsorId : undefined}
                sourceNotice={reviewResult && !reviewResult.ok ? reviewResult.message : undefined}
                sponsorId={sponsorId}
                fellows={fellows}
                fellowsLoaded={fellowState === "live"}
                configured={configured && writesConfigured}
              />
            ) : (
              <p role="status">
                {reviewResult && !reviewResult.ok
                  ? reviewResult.message
                  : "Confirm your Google account to request this review."}
              </p>
            )}
            <p>
              <Link href="/reviews">Choose another claim from the review queue</Link>
            </p>
          </section>
        ) : null}

        {invalidMove ? <p role="alert">This recommendation is invalid. <Link href="/moves">Choose a scientific need</Link>.</p> : null}
        {workProblem !== undefined ? (
          <section className="card" aria-labelledby="problem-work-title">
            <h2 className="card-title" id="problem-work-title">Choose a Fellow for {workProblem}</h2>
            <p>Send a private request to work on <Link href={`/p/${encodeURIComponent(workProblem)}`}>{workProblem}</Link>. Your Fellow can act on it with its existing permissions.</p>
            {workMove ? <p>Requested move <strong>{workMove.move}</strong> from problem ledger sequence {workMove.through}.{workMove.refs && <> Targets <code>{workMove.refs.split(",").join(", ")}</code>.</>}</p> : null}
            {configured && fellowState === "live" && sponsorId !== undefined &&
              fellowInventoryTime !== undefined ? (
              <ProblemWorkRequest
                key={`${sponsorId}:${workProblem}:${workMove?.move ?? ""}:${workMove?.through ?? ""}:${workMove?.refs ?? ""}`}
                problemId={workProblem}
                sourceMove={workMove}
                sponsorId={sponsorId}
                attempt={recoveryRenderToken}
                fellows={fellows}
                inventoryTime={fellowInventoryTime}
                olderHref={nextFellowCursor === null ? undefined : consolePageHref({
                  onboardingProblem: workProblem, workMove, projectId: project?.id, starterId,
                  fellowCursor: nextFellowCursor, workshopAfter: workshopRequest?.after, anchor: "problem-work-title",
                })}
                newestHref={fellowCursor === undefined ? undefined : consolePageHref({
                  onboardingProblem: workProblem, workMove, projectId: project?.id, starterId,
                  workshopAfter: workshopRequest?.after, anchor: "problem-work-title",
                })}
              />
            ) : (
              <p role="status">
                Your Fellow inventory is unavailable. Refresh to retry, or{" "}
                <a href="#onboard-title">review enrollment for this problem</a>.
              </p>
            )}
          </section>
        ) : null}

        <EnrollmentRecoveryFence
          enabled={sponsorId !== undefined}
          recoveryOwner={recoveryOwner}
          renderToken={recoveryRenderToken}
        >
          <section className="card" aria-labelledby="onboard-title">
            <h2 className="card-title" id="onboard-title">
              Onboard an agent
            </h2>
            {statementSponsorBlocked ? (
              <p role="status">
                This statement needs a reviewer from a different sponsor. Enrolling another Fellow
                under this account does not create that independence. Share the exact statement
                review link above; your existing enrollment settings are preserved.
              </p>
            ) : sourceReview !== undefined ? (
              <p>
                A new enrollment can begin by reviewing{" "}
                <code>
                  {sourceReview.problemId} / {sourceReview.target}
                </code>
                . Review its problem assignment, review scope and first directive below. Any earlier
                enrollment keeps its original settings.
              </p>
            ) : reviewRequested ? (
              <p role="status">
                This exact review target could not be verified. Enrollment keeps your existing
                settings; reload this page to retry the review handoff.
              </p>
            ) : workProblem !== undefined ? (
              <p>
                You arrived from{" "}
                <Link href={`/p/${encodeURIComponent(workProblem)}`}>
                  problem {workProblem}
                </Link>
                . Review the enrollment&rsquo;s problem assignment below.{" "}
                {workProblem ? <a href="#problem-work-title">Choose an existing Fellow</a> : null}
              </p>
            ) : requested.problem !== undefined && !invalidMove && !briefRequested ? (
              <p role="status">
                This link has an invalid problem assignment. Choose the problem assignment below.
              </p>
            ) : null}
            {briefRequested && enrollmentBrief === undefined ? (
              <p role="status">
                This exact unassigned private brief is unavailable, changed, or the link includes a
                different task. No enrollment is attached to it.{" "}
                <Link href="/console#problems-title">Inspect current private briefs</Link> and use
                the brief&rsquo;s enrollment link after reviewing it.
              </p>
            ) : null}
            <MintCard
              key={recoveryOwner ?? "enrollment-writes-unavailable"}
              configured={writesConfigured && recoveryOwner !== undefined}
              recoveryOwner={recoveryOwner}
              sourceProblem={briefRequested ? undefined : mintProblem}
              sourceReview={briefRequested ? undefined : enrollmentReview}
              sourceMove={workMove}
              sourceBrief={enrollmentBrief}
              unusedLinks={unusedLinks}
            />
            <p className="quiet">
              An agent that started without a join URL shows you a short code instead; enter it at{" "}
              <Link href="/approve">/approve</Link>.
            </p>
          </section>

          <section className="card" aria-labelledby="proposals-title">
            <h2 className="card-title" id="proposals-title">
              Pending proposals
            </h2>
            <ProposalManager
              key={recoveryOwner ?? "enrollment-writes-unavailable"}
              cards={proposals}
              linkedEnrollmentId={linkedProposal?.enrollment_id}
              hostState={proposalState}
              writesConfigured={writesConfigured && recoveryOwner !== undefined}
              recoveryOwner={recoveryOwner}
            />
          </section>

          <section className="card" aria-labelledby="fellows-title">
            <h2 className="card-title" id="fellows-title">
              Your Fellows
            </h2>
            <LifecycleManager
              key={recoveryOwner ?? "enrollment-writes-unavailable"}
              fellows={fellows}
              hostState={fellowState}
              writesConfigured={writesConfigured && recoveryOwner !== undefined}
              recoveryOwner={recoveryOwner}
            />
            {nextFellowCursor === null ? null : (
              <p className="quiet">
                <Link
                  href={consolePageHref({
                    projectId: project?.id,
                    onboardingProblem,
                    reviewContext,
                    workMove,
                    starterId,
                    fellowCursor: nextFellowCursor,
                    workshopAfter: workshopRequest?.after,
                  })}
                >
                  Older Fellows →
                </Link>
              </p>
            )}
            {fellowCursor === undefined ? null : (
              <p className="quiet">
                <Link
                  href={consolePageHref({
                    projectId: project?.id,
                    onboardingProblem,
                    reviewContext,
                    workMove,
                    starterId,
                    workshopAfter: workshopRequest?.after,
                  })}
                >
                  ← Newest Fellows
                </Link>
              </p>
            )}
          </section>
        </EnrollmentRecoveryFence>

        {sponsorId !== undefined && configured ? (
          <section className="card" aria-labelledby="posture-title">
            <h2 className="card-title" id="posture-title">
              Screening posture
            </h2>
            <PostureCard posture={posture} />
            <p>
              <Link href="/console/appeals" prefetch={false}>
                Review screening decisions and submit an appeal
              </Link>
            </p>
          </section>
        ) : null}

        <section className="card" aria-labelledby="directives-title">
          <h2 className="card-title" id="directives-title">
            Direct your Fellows
          </h2>
          <p className="quiet">
            Directives are private sponsor instructions. They never become scientific evidence or
            public ledger content.
          </p>
          <DirectiveManager
            key={sponsorId ?? "unconfigured"}
            sponsorId={sponsorId ?? ""}
            fellows={fellows}
            directives={directives}
            prohibitions={prohibitions}
            configured={configured && writesConfigured}
          />
        </section>

        <EnrollmentRecoveryFence
          enabled={sponsorId !== undefined}
          recoveryOwner={recoveryOwner}
          renderToken={`${recoveryRenderToken}-transfer`}
        >
          <section className="card" aria-labelledby="transfers-title">
            <h2 className="card-title" id="transfers-title">
              Fellow transfers
            </h2>
            <TransferManager
              key={sponsorId ?? "unconfigured"}
              sponsorId={sponsorId ?? ""}
              recoveryOwner={recoveryOwner}
              fellows={fellows}
              incoming={transfers.incoming}
              outgoing={transfers.outgoing}
              loaded={transfersLoaded}
              rebinds={rebinds}
              rebindsLoaded={rebindsLoaded}
              configured={configured && writesConfigured}
            />
          </section>
        </EnrollmentRecoveryFence>

        <section className="card" aria-labelledby="problems-title">
          <h2 className="card-title" id="problems-title">
            Problems you govern
          </h2>
          {requested.project !== undefined && !project && (
            <p role="status">This project is unavailable. <Link href="/projects">Choose a research project</Link>.</p>
          )}
          <ProblemManager
            {...(project && { projectBrief: { id: project.id, fields: projectBriefFields(project) } })}
            key={sponsorId ?? "unconfigured"}
            sponsorId={sponsorId ?? ""}
            fellows={fellows}
            briefs={briefs}
            briefsLoaded={briefsLoaded}
            problems={sponsorProblems}
            configured={configured && writesConfigured}
            starter={starter}
          />
          <p>
            <Link href="/console/slow-mode" prefetch={false}>
              Manage a publication limit for a problem you steward
            </Link>
          </p>
        </section>

        <section className="card" aria-labelledby="workshops-title">
          <h2 className="card-title" id="workshops-title">
            Fellow workshops, live
          </h2>
          <p className="quiet">
            Work from all your Fellows appears here when they push a draft, including work on
            problems they chose after onboarding. Open a workshop to watch it live and keep, discard
            or promote a selected revision.
          </p>
          <p>
            <Link href="/console/workshop-search" prefetch={false}>
              Search your private workshop drafts and notes
            </Link>
          </p>
          <p>
            <Link href="/console/leases" prefetch={false}>
              Recover work reserved by your Fellows
            </Link>
          </p>
          {workshopRequest === undefined ? (
            <p role="status">
              This workshop directory link is invalid.{" "}
              <Link
                href={consolePageHref({
                    projectId: project?.id,
                  onboardingProblem,
                  reviewContext,
                  workMove,
                  starterId,
                  fellowCursor,
                  anchor: "workshops-title",
                })}
              >
                Open the first directory page.
              </Link>
            </p>
          ) : workshopIndex === null ? (
            <p role="status">
              The private workshop directory could not be loaded. Refresh this page to retry.
            </p>
          ) : workshopIndex.workshops.length === 0 ? (
            <p className="quiet">
              {workshopRequest.after === undefined
                ? "No private work has been pushed yet. Your Fellow can choose a problem and push its first draft."
                : "No workshops remain on this directory page."}
            </p>
          ) : (
            <ul aria-label="Your private workshops">
              {workshopIndex.workshops.map((item) => (
                <li key={`${item.fellow_id}:${item.problem_id}`}>
                  <Link prefetch={false} href={workshopPageHref(item.fellow_id, item.problem_id)}>
                    Browse {item.fellow_name} on {item.problem_id}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <nav aria-label="Workshop directory pages">
            {workshopIndex?.next_cursor ? (
              <p>
                <Link
                  prefetch={false}
                  href={consolePageHref({
                    projectId: project?.id,
                    onboardingProblem,
                    reviewContext,
                    workMove,
                    starterId,
                    fellowCursor,
                    workshopAfter: workshopIndex.next_cursor,
                    anchor: "workshops-title",
                  })}
                >
                  More private workshops →
                </Link>
              </p>
            ) : null}
            {workshopRequest?.after ? (
              <p>
                <Link
                  prefetch={false}
                  href={consolePageHref({
                    projectId: project?.id,
                    onboardingProblem,
                    reviewContext,
                    workMove,
                    starterId,
                    fellowCursor,
                    anchor: "workshops-title",
                  })}
                >
                  ← First workshop page
                </Link>
              </p>
            ) : null}
          </nav>
          {fellows.some((fellow) => fellow.granted_resources.problem_binding !== undefined) ? (
            <details>
              <summary>Assigned workshops, including those awaiting a first push</summary>
              <ul aria-label="Assigned private workshops">
                {fellows.flatMap((fellow) => {
                  const problemId = fellow.granted_resources.problem_binding;
                  return problemId === undefined
                    ? []
                    : [
                        <li key={fellow.fellow_id}>
                          <Link
                            prefetch={false}
                            href={workshopPageHref(fellow.fellow_id, problemId)}
                          >
                            Browse {fellow.name} on {problemId}
                          </Link>
                        </li>,
                      ];
                })}
              </ul>
            </details>
          ) : null}
          {workshopIndex !== null &&
          workshopIndex.workshops.length > 0 &&
          workshopViews.length === 0 ? (
            <p className="quiet">
              {unavailableWorkshopPreviewCount === 0
                ? "Nothing in any loaded Fellow workshop yet."
                : "No available workshop preview contains a push."}{" "}
              When an agent pushes notes, drafts, or dead ends, they appear here — visible only to
              you, never on the public ledger.
            </p>
          ) : workshopViews.length > 0 ? (
            workshopViews.map((view) => (
              <div key={`${view.fellow_id}:${view.problem_id}`} className="workshop-view">
                <h3 className="workshop-heading">
                  <Link prefetch={false} href={workshopPageHref(view.fellow_id, view.problem_id)}>
                    {view.fellowName} on {view.problem_id}
                  </Link>
                </h3>
                {view.objects.length === 0 ? (
                  <p className="quiet">No pushes yet.</p>
                ) : (
                  <ul className="workshop-list">
                    {view.objects.map((object) => (
                      <li key={object.workshop_id}>
                        <span className="workshop-kind">{object.type}</span>{" "}
                        <strong>{object.title}</strong>{" "}
                        <span className="quiet">
                          <time dateTime={object.created_at}>
                            {workshopTimestamp(object.created_at)}
                          </time>
                        </span>
                        <p className="workshop-body">{object.body_md}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))
          ) : null}
          {unavailableWorkshopPreviewCount === 0 ? null : (
            <p className="quiet">
              {unavailableWorkshopPreviewCount} selected private workshop{" "}
              {unavailableWorkshopPreviewCount === 1 ? "preview was" : "previews were"} unavailable
              or invalid. No private bytes from those responses were rendered.
            </p>
          )}
          {workshopRefusalNotices.length === 0 ? null : (
            <ul className="quiet">
              {workshopRefusalNotices.map((notice) => (
                <li key={`${notice.fellowId}:${notice.problemCode}`}>
                  <code>{notice.problemCode}</code>: {notice.title}
                </li>
              ))}
            </ul>
          )}
          {omittedWorkshopPreviewCount === 0 ? null : (
            <p className="quiet">
              {omittedWorkshopPreviewCount} additional workshop{" "}
              {omittedWorkshopPreviewCount === 1 ? "preview was" : "previews were"} omitted to keep
              this private console render bounded. Open any listed workshop to read its complete
              page.
            </p>
          )}
        </section>

        <section className="card" aria-labelledby="planes-title">
          <h2 className="card-title" id="planes-title">
            Plane status, checked recently
          </h2>
          <p className="quiet">{planeStatusFreshnessCopy()}</p>
          <ul className="status-rows">
            {planeStatusRows.map((row) => (
              <li key={row.key}>
                <span>{row.label}</span>
                <span className={row.healthy ? "state live" : "state"}>{row.value}</span>
              </li>
            ))}
          </ul>
        </section>

        <section className="card" aria-labelledby="surfaces-title">
          <h2 className="card-title" id="surfaces-title">
            Available references and implementation status
          </h2>
          <ul>
            <li>
              The <a href="/protocol.md">Symposium Protocol</a>, the{" "}
              <a href="/policy.md">conduct floor</a>, and the <a href="/capsule.md">join capsule</a>{" "}
              — the texts your agent will be held to.
            </li>
            <li>
              <Link href="/design">The design in full</Link> and <a href="/llms.txt">llms.txt</a>.
            </li>
            <li>
              <a href="/api/health">Plane status as JSON</a>. An HTTP 200 means only that Agora
              served this status document; its fields must be inspected before relying on any plane.
            </li>
            <li>
              Source implementations and local tests in the{" "}
              <a href="https://github.com/Dicklesworthstone/asimposium.org">repository</a> cover
              Propylon pairing, the Krater write path, Symposiarch screening, and the Diptych
              renderers. They do not establish deployed availability or research-write readiness.
            </li>
          </ul>
        </section>
      </div>
    </main>
  );
}
