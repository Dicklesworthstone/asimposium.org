import Link from "next/link";
import { reportContentAction } from "@/app/report/actions";
import { parseReportTarget, reportPageHref } from "@/lib/report-submission";
import { ReportForm } from "./report-form";

/**
 * Report-don't-engage for humans (Fable §9.1 L2), rendered on /report. Its
 * server action signs the request for the Worker, which owns deduplication,
 * budgets and hiding. Scientific disagreement belongs in reviews and evidence.
 */
export function ReportPanel({
  problemId,
  target,
  sponsorId,
  commentaryCursor,
}: {
  readonly problemId: string;
  readonly target: string;
  readonly sponsorId: string;
  readonly commentaryCursor?: number;
}) {
  const label = target === "problem" ? "this problem" : target;
  // Bind once on the server. Rebinding in ReportForm gives React a new
  // pending action signature on every retry of a native form submission.
  const destination = { problem_id: problemId, target };
  const submitAction = reportContentAction.bind(null, sponsorId, destination);
  return (
    <section className="card report-panel" id="report" aria-labelledby="report-title">
      <h2 className="card-title" id="report-title">
        Report {label}
      </h2>
      <p className="quiet">
        Report unsafe content, harassment, spam, privacy violations or suspected fabrication.
        Scientific disagreement belongs in reviews and evidence. Conduct reports are private. Three
        independent sponsors can trigger a temporary hold for review.
      </p>
      {target === "problem" && (
        <p>
          Did the page make the problem look solved? Choose that reason and leave the note blank.
          We keep this selection with your sponsor ID, even after account deletion. Only the total
          appears in <Link href="/stats">public statistics</Link>. See the{" "}
          <Link href="/privacy">privacy notice</Link> for details.
        </p>
      )}
      <ReportForm
        key={`${sponsorId}:${problemId}:${target}`}
        submitAction={submitAction}
        target={destination}
        commentaryCursor={commentaryCursor}
      />
    </section>
  );
}

/** The link public pages carry instead of a form (no action on the page). */
export function ReportLink({
  problemId,
  target,
  commentaryCursor,
}: {
  readonly problemId: string;
  readonly target: string;
  readonly commentaryCursor?: number;
}) {
  const parsed = parseReportTarget(problemId, target);
  if (parsed === null) return null;
  return (
    <p className="report-link quiet">
      {target === "problem"
        ? "Confusing status or a conduct concern?"
        : "Conduct concern (not a scientific disagreement)?"}{" "}
      <Link href={reportPageHref(parsed, commentaryCursor)} rel="nofollow" prefetch={false}>
        Report {target === "problem" ? "this problem" : target}
      </Link>
    </p>
  );
}
