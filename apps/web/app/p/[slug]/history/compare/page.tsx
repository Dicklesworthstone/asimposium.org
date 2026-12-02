import { PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import {
  StatementComparisonQuerySchema, statementComparisonPath,
  statementHistoryPath, statementVersionPath,
} from "@asimposium/contracts/statements";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PublicReadUnavailable } from "@/components/public-read-unavailable";
import { ScientificBody } from "@/components/scientific-body";
import { ScreeningNotice } from "@/components/screening-notice";
import { StatementComparisonForm } from "@/components/statement-comparison-form";
import { FORMULATION_FIELDS, StatementProvenance } from "@/components/statement-version";
import { formulationDiff } from "@/lib/formulation-diff";
import { stoaFetchStatementComparison } from "@/lib/public-statements";

export const metadata = {
  title: "Compare published formulations | ASImposium",
  robots: { index: false, follow: false },
};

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
  const query = (await searchParams) ?? {};
  const parsed = StatementComparisonQuerySchema.safeParse(query);
  if (!parsed.success) return (
    <main className="landing col problem-page" id="content">
      <h1>Choose two published formulations</h1>
      <p>Enter two version numbers in publication order. A snapshot link also takes one non-negative ledger sequence.</p>
      <StatementComparisonForm problem={slug} />
      <p><Link href={history}>Browse published statement history</Link></p>
    </main>
  );
  const { from, to } = parsed.data;
  const result = await stoaFetchStatementComparison(slug, undefined, query);
  if (result.state === "not_found") notFound();
  if (result.state === "unavailable") return <PublicReadUnavailable
    title={`${slug} — Statement comparison`} retryPath={statementComparisonPath(slug, "human", parsed.data)} />;
  const { before, after, cursor, changed_fields } = result.data;
  const cut = { through: cursor };
  const pinned = { from, to, through: cursor };
  const fields = [["title", "Title"], ...FORMULATION_FIELDS] as const;
  const changed = fields.filter(([field]) => changed_fields.includes(field));
  const unchanged = fields.filter(([field]) => before[field] !== undefined && !changed_fields.includes(field));
  return (
    <main className="landing col problem-page" id="content">
      <header className="masthead">
        <Link href={statementHistoryPath(slug, "human", cut)} prefetch={false}>← {slug} statement history</Link>
        <h1>Compare S@{from} with S@{to}</h1>
        <p className="lede">{changed.length} formulation {changed.length === 1 ? "field changed" : "fields changed"} at ledger snapshot {cut.through}.</p>
      </header>
      <nav aria-label="Comparison formats">
        <Link href={statementComparisonPath(slug, "human", pinned)} prefetch={false}>Link to this comparison at this snapshot</Link>
        {" · "}<a href={result.origin + statementComparisonPath(slug, "md", pinned)}>Canonical Markdown</a>
        {" · "}<a href={result.origin + statementComparisonPath(slug, "json", pinned)}>Canonical JSON</a>
      </nav>
      {[before, after].map((version) => (
        <div key={version.version}>
          <p><Link href={statementVersionPath(slug, version.version, "human", cut)} prefetch={false}>
            Read S@{version.version}
          </Link>{" "}· publication sequence {version.publication.seq}.</p>
          <ScreeningNotice notice={version.screening_notice} />
          <details>
            <summary>Authorship and publication receipt for S@{version.version}</summary>
            <StatementProvenance problemId={slug} statement={version} />
          </details>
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
