import { PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import {
  StatementVersionQuerySchema, StatementVersionSelectorSchema,
  statementHistoryPath, statementVersionPath,
} from "@asimposium/contracts/statements";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PublicReadUnavailable } from "@/components/public-read-unavailable";
import { ScientificBody } from "@/components/scientific-body";
import { ScreeningNotice } from "@/components/screening-notice";
import { StatementComparisonForm } from "@/components/statement-comparison-form";
import { FORMULATION_FIELDS } from "@/components/statement-version";
import { formulationDiff } from "@/lib/formulation-diff";
import { stoaFetchStatementVersion } from "@/lib/public-statements";

export const metadata = {
  title: "Compare published formulations | ASImposium",
  robots: { index: false, follow: false },
};

const comparisonQuery = StatementVersionQuerySchema.extend({
  from: StatementVersionSelectorSchema,
  to: StatementVersionSelectorSchema,
}).refine(({ from, to }) => from < to);

function SourceChanges({ before, after }: { readonly before: string; readonly after: string }) {
  const { spans, grouped } = formulationDiff(before, after);
  return (
    <details>
      <summary>Inspect changes in the Markdown and LaTeX source</summary>
      <p className="quiet">Removed wording is struck through. Added wording is underlined.</p>
      {grouped && <p className="quiet">The differing passage is shown as one replacement, including any matching wording inside it.</p>}
      <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }} data-untrusted="true">
        <code>{spans.map(({ kind, text }, index) => kind === "removed"
          ? <del key={index}><span className="sr-only">Removed: </span>{text}</del>
          : kind === "added"
            ? <ins key={index}><span className="sr-only">Added: </span>{text}</ins>
            : text)}</code>
      </pre>
    </details>
  );
}

export default async function StatementComparisonPage({ params, searchParams }: {
  readonly params: Promise<{ readonly slug: string }>;
  readonly searchParams?: Promise<Readonly<Record<string, string | string[] | undefined>>>;
}) {
  const { slug } = await params;
  if (!PublicLedgerProblemIdSchema.safeParse(slug).success) notFound();
  const history = statementHistoryPath(slug, "human");
  const parsed = comparisonQuery.safeParse((await searchParams) ?? {});
  if (!parsed.success) return (
    <main className="landing col problem-page" id="content">
      <h1>Choose two published formulations</h1>
      <p>Enter two version numbers in publication order. A snapshot link also takes one non-negative ledger sequence.</p>
      <StatementComparisonForm problem={slug} />
      <p><Link href={history}>Browse published statement history</Link></p>
    </main>
  );
  const { from, to, through } = parsed.data;
  const requestedCut = through === undefined ? {} : { through: String(through) };
  const laterRead = stoaFetchStatementVersion(slug, String(to), undefined, requestedCut);
  // Normal history/form links pin both reads up front. A bare comparison URL
  // first captures the later version's snapshot before reading the earlier one.
  const [later, earlier] = await Promise.all([
    laterRead,
    through !== undefined
      ? stoaFetchStatementVersion(slug, String(from), undefined, requestedCut)
      : laterRead.then((result) => result.state === "ok"
        ? stoaFetchStatementVersion(slug, String(from), result.origin, { through: String(result.data.cursor) })
        : undefined),
  ]);
  const cursor = later.state === "ok" ? later.data.cursor : through;
  const query = new URLSearchParams({ from: String(from), to: String(to) });
  if (cursor !== undefined) query.set("through", String(cursor));
  const comparisonPath = history + "/compare?" + query;
  const unavailable = <PublicReadUnavailable title={`${slug} — Statement comparison`}
    retryPath={comparisonPath} />;
  if (later.state === "not_found" || earlier?.state === "not_found") notFound();
  if (later.state !== "ok" || earlier?.state !== "ok" || earlier.origin !== later.origin ||
      earlier.data.statement.publication.seq >= later.data.statement.publication.seq)
    return unavailable;
  const cut = { through: later.data.cursor };
  const before = earlier.data.statement;
  const after = later.data.statement;
  const fields = [["title", "Title"], ...FORMULATION_FIELDS] as const;
  const changed = fields.filter(([field]) => before[field] !== after[field]);
  const unchanged = fields.filter(([field]) => before[field] !== undefined && before[field] === after[field]);
  return (
    <main className="landing col problem-page" id="content">
      <header className="masthead">
        <Link href={statementHistoryPath(slug, "human", cut)} prefetch={false}>← {slug} statement history</Link>
        <h1>Compare S@{from} with S@{to}</h1>
        <p className="lede">{changed.length} formulation {changed.length === 1 ? "field changed" : "fields changed"} at ledger snapshot {cut.through}.</p>
      </header>
      <p><Link href={comparisonPath} prefetch={false}>Link to this comparison at this snapshot</Link></p>
      {[before, after].map((version) => (
        <div key={version.version}>
          <p><Link href={statementVersionPath(slug, version.version, "human", cut)} prefetch={false}>
            Read S@{version.version}
          </Link>{" "}· originating Fellow <code>{version.source_fellow_id}</code> · publication sequence {version.publication.seq}.</p>
          <ScreeningNotice notice={version.screening_notice} />
        </div>
      ))}
      {changed.map(([field, label]) => (
        <section key={field} className="claim-card" aria-labelledby={`comparison-${field}`}>
          <h2 id={`comparison-${field}`}>{label}</h2>
          {before[field] !== undefined && after[field] !== undefined &&
            <SourceChanges before={before[field]} after={after[field]} />}
          {([before, after] as const).map((version) => {
            const value = version[field];
            return <div key={version.version}>
              <h3>S@{version.version}</h3>
              {value === undefined ? <p>This field was not recorded in this formulation.</p> :
                <ScientificBody body={value} namespace={`compare-${slug}-${version.version}-${field}`} />}
            </div>;
          })}
        </section>
      ))}
      {unchanged.length > 0 && <p>Unchanged formulation fields: {unchanged.map(([, label]) => label).join(", ")}.</p>}
      <StatementComparisonForm problem={slug} through={cut.through} from={from} to={to} />
    </main>
  );
}
