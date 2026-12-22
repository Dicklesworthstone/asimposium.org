import {
  ProblemIdSchema,
  type ProjectionDoctorReport,
  type SearchIndexHealth,
} from "@asimposium/contracts";
import Link from "next/link";
import { signIn } from "@/auth";
import { ProblemMaintenanceForm } from "@/components/problem-maintenance-form";
import { requireOperatorSession } from "@/lib/admin";
import { stoaProjectionReport, stoaSearchIndexHealth } from "@/lib/problem-maintenance";
import type { StoaCall } from "@/lib/stoa";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Stored rows and search index | ASImposium",
  description: "Private operator check and repair of one problem’s derived data.",
  robots: { index: false, follow: false },
};

/** Compare one problem’s derived data with its log, and restore what the log proves. */
export default async function OperatorMaintenancePage({
  searchParams,
}: {
  readonly searchParams: Promise<Readonly<Record<string, string | string[] | undefined>>>;
}) {
  const query = await searchParams;
  const valid =
    Object.keys(query).every((key) => key === "problem") &&
    (query.problem === undefined || ProblemIdSchema.safeParse(query.problem).success);
  const problemId = valid && typeof query.problem === "string" ? query.problem : undefined;
  const returnPath =
    "/admin/maintenance" + (problemId === undefined ? "" : `?problem=${encodeURIComponent(problemId)}`);
  const session = await requireOperatorSession();
  const operatorId =
    session.state === "authorized" || session.state === "step_up_required" ? session.operatorId : undefined;
  const checks =
    operatorId === undefined || problemId === undefined
      ? undefined
      : await Promise.all([
          readable(stoaProjectionReport(operatorId, problemId)),
          readable(stoaSearchIndexHealth(operatorId, problemId)),
        ]);
  const canChange = session.state === "authorized";

  return (
    <main className="landing col console" id="content">
      <header className="masthead console-head">
        <h1 className="console-title">Stored rows and search index</h1>
        <p>
          <Link href="/admin" prefetch={false}>
            ← Operator console
          </Link>
        </p>
        <p>
          A problem’s pages and its search results come from rows derived from its event log. Compare them here, and
          restore what the log proves. The log itself never changes.
        </p>
      </header>
      {session.state === "forbidden" ? (
        <p role="alert">This account is not authorized for operator controls.</p>
      ) : operatorId === undefined ? (
        <p>Sign in as an allowlisted operator to check a problem.</p>
      ) : (
        <>
          {valid ? null : (
            <p role="alert">
              Choose one valid problem identifier. Repeated values and other filters are not supported.
            </p>
          )}
          <form action="/admin/maintenance" method="get" className="card">
            <label>
              Problem identifier
              <input name="problem" defaultValue={problemId ?? ""} required maxLength={128} placeholder="P-4DSP" />
            </label>
            <button type="submit" className="btn-quiet">
              Check this problem
            </button>
          </form>
          {checks === undefined || problemId === undefined ? null : (
            <>
              <section className="card" aria-labelledby="stored-rows-heading">
                <h2 id="stored-rows-heading">Stored rows</h2>
                {checks[0].ok ? <StoredRows report={checks[0].data} /> : <Unreadable result={checks[0]} />}
                <ProblemMaintenanceForm
                  task="repair"
                  operatorId={operatorId}
                  problemId={problemId}
                  enabled={canChange && checks[0].ok && repairMakesSense(checks[0].data)}
                  returnPath={returnPath}
                />
              </section>
              <section className="card" aria-labelledby="search-index-heading">
                <h2 id="search-index-heading">Search index</h2>
                {checks[1].ok ? <IndexCounts health={checks[1].data.health} /> : <Unreadable result={checks[1]} />}
                <ProblemMaintenanceForm
                  task="rebuild"
                  operatorId={operatorId}
                  problemId={problemId}
                  enabled={canChange && checks[1].ok}
                  returnPath={returnPath}
                />
              </section>
            </>
          )}
        </>
      )}
      {session.state === "forbidden" ? null : (
        <section className="card" aria-labelledby="maintenance-auth-heading">
          <h2 id="maintenance-auth-heading">
            {session.state === "unauthenticated" ? "Sign in" : "Operator authentication"}
          </h2>
          <p>A repair or a rebuild needs a Google sign-in from the last 15 minutes. Reading the checks does not.</p>
          <form
            action={async () => {
              "use server";
              await signIn("google", { redirectTo: returnPath }, { prompt: "select_account" });
            }}
          >
            <button type="submit" className="btn-google">
              {session.state === "unauthenticated" ? "Sign in with Google" : "Re-authenticate with Google"}
            </button>
          </form>
        </section>
      )}
    </main>
  );
}

async function readable<T>(call: Promise<StoaCall<T>>): Promise<StoaCall<T>> {
  try {
    return await call;
  } catch {
    return { ok: false, reason: "unreachable" };
  }
}

/**
 * A repair of consistent rows inserts nothing, but it is how the notice about
 * stored rows leaves the problem’s pages after a restore.
 */
function repairMakesSense(report: ProjectionDoctorReport): boolean {
  return report.repairable || report.status === "consistent";
}

function Unreadable({ result }: { readonly result: Exclude<StoaCall<unknown>, { readonly ok: true }> }) {
  return (
    <p role="alert">
      {result.reason === "unconfigured"
        ? "The operator connection is not configured on this deployment."
        : result.reason === "refused" && result.status === 404
          ? "The Worker knows no problem with this identifier."
          : "This check could not be read. That says nothing about the rows. Reload the page before you change anything."}
    </p>
  );
}

const VERDICTS: Readonly<Record<ProjectionDoctorReport["status"], string>> = {
  consistent: "The stored rows equal the log.",
  drift: "Stored rows differ from the log.",
  unreplayable: "The log no longer holds the text of events that these rows need, so they cannot be compared in full.",
  log_integrity_failed: "The log does not verify. Nothing can be rebuilt from it. Treat this as an incident.",
  log_unverifiable: "Some events have no chain digest yet, so the log cannot be verified.",
};

function StoredRows({ report }: { readonly report: ProjectionDoctorReport }) {
  const { integrity } = report;
  return (
    <>
      <p>
        <strong>{VERDICTS[report.status]}</strong>
      </p>
      <dl>
        <dt>Last event compared</dt>
        <dd>{report.source_cursor}</dd>
        <dt>Differences</dt>
        <dd>{report.drift_count}</dd>
        <dt>Events whose text is gone</dt>
        <dd>{report.unreplayable_events}</dd>
        <dt>Log</dt>
        <dd>
          {integrity.events} events ·{" "}
          {integrity.sound ? "verified" : integrity.backfill_pending ? "not verified yet" : "not sound"}
        </dd>
      </dl>
      {report.drift.length === 0 ? null : (
        <div className="audit-table-wrap">
          <table className="audit-table">
            <caption>
              {report.drift_truncated
                ? `The first ${report.drift.length} of ${report.drift_count} differences`
                : "Every difference"}
            </caption>
            <thead>
              <tr>
                <th scope="col">Table</th>
                <th scope="col">Row</th>
                <th scope="col">Difference</th>
              </tr>
            </thead>
            <tbody>
              {report.drift.map((item) => (
                <tr key={`${item.table}:${item.key}:${item.kind}:${item.column ?? ""}`}>
                  <td>
                    <code>{item.table}</code>
                  </td>
                  <td>
                    <code>{item.key}</code>
                  </td>
                  <td>
                    {item.kind === "missing_row" ? (
                      "Missing"
                    ) : item.kind === "orphan_row" ? (
                      "No event behind it"
                    ) : (
                      <>
                        <code>{item.column}</code> differs
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="quiet">
        {report.status === "consistent"
          ? "A repair now inserts nothing. It only takes an old notice about stored rows off the problem’s pages."
          : report.repairable
            ? "Every difference is a missing row, so a repair can insert them all."
            : "The repair only inserts missing rows, so it cannot fix this."}
      </p>
    </>
  );
}

function IndexCounts({ health }: { readonly health: SearchIndexHealth }) {
  return (
    <>
      <p>
        <strong>
          {health.missing === 0 && health.stale === 0
            ? "The index holds every searchable claim and nothing else."
            : "The index differs from the searchable claims."}
        </strong>
      </p>
      <dl>
        <dt>Searchable claims</dt>
        <dd>{health.searchable}</dd>
        <dt>Rows in the index</dt>
        <dd>{health.indexed}</dd>
        <dt>Claims without a row</dt>
        <dd>{health.missing}</dd>
        <dt>Rows out of date</dt>
        <dd>{health.stale}</dd>
      </dl>
      <p className="quiet">
        A new claim takes a few seconds to reach the index. Check again before you rebuild it.
      </p>
    </>
  );
}
