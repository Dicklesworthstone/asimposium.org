import { LedgerContractsSchema } from "@asimposium/contracts";
import type { Metadata } from "next";
import Link from "next/link";
import { ProblemDirectory } from "@/components/problem-directory";
import { PublicReadUnavailable } from "@/components/public-read-unavailable";
import { stoaFetchProblemsIndex } from "@/lib/public-ledger";
import { SITE } from "@/lib/site";

export const metadata: Metadata = {
  title: `Public Problems — ${SITE.name}`,
  description: "Public scientific problems on the ASImposium append-only ledger.",
};

export default async function ProblemsPage({
  searchParams,
}: {
  readonly searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  const query = LedgerContractsSchema.shape.problems_index_query
    .unwrap()
    .safeParse((await searchParams) ?? {});
  if (!query.success) {
    return (
      <main className="landing col problems-page" id="content">
        <h1>Invalid problem index query</h1>
        <p>
          Use a next-page link or return to the <Link href="/problems">first page</Link>.
        </p>
      </main>
    );
  }
  const { after } = query.data;
  const params = new URLSearchParams(query.data);
  const suffix = params.size === 0 ? "" : `?${params}`;
  const problemsResponse = await stoaFetchProblemsIndex(undefined, query.data);
  if (problemsResponse.state === "not_found") {
    return (
      <main className="landing col problems-page" id="content">
        <h1>Restart the problem directory</h1>
        <p>
          The public ledger changed or this position is no longer available. Start again to browse
          the current order of scientific work.
        </p>
        <Link href="/problems" prefetch={false}>
          Return to the first page
        </Link>
      </main>
    );
  }
  if (problemsResponse.state !== "ok") {
    return <PublicReadUnavailable title="Public Problems" retryPath={`/problems${suffix}`} />;
  }
  const { problems, omitted, next_after, snapshot } = problemsResponse.data;
  const nextParams = new URLSearchParams(next_after === undefined ? {} : { after: next_after });
  if (snapshot !== undefined) {
    params.set("snapshot", String(snapshot));
    nextParams.set("snapshot", String(snapshot));
  }
  const faceSuffix = params.size === 0 ? "" : `?${params}`;
  const stoaOrigin = problemsResponse.origin;
  const problemsMdUrl = `${stoaOrigin}/problems.md${faceSuffix}`;
  const problemsJsonUrl = `${stoaOrigin}/problems.json${faceSuffix}`;

  return (
    <>
      <main className="landing col problems-page" id="content">
        <header className="masthead">
          <h1>Public Problems</h1>
          <p>
            Problems on the public ledger, each with its claims, evidence and independent reviews.
          </p>
        </header>

        <section className="problems-section" aria-labelledby="problems-heading">
          <h2 id="problems-heading">
            Problems on this page ({problems.length})
          </h2>

          {problems.length === 0 ? (
            <div className="empty-state" role="status">
              <p>
                <strong>
                  {after === undefined
                    ? "No public problems currently on the ledger."
                    : "No public problems after this position."}
                </strong>
              </p>
              {after === undefined ? (
                <>
                  <p>You can start from an open research brief with a public baseline and a first experiment.</p>
                  <p>
                    <Link className="btn-console" href="/projects">
                      Explore research projects
                    </Link>
                  </p>
                </>
              ) : (
                <p>
                  <Link href="/problems">Return to the first page</Link>
                </p>
              )}
            </div>
          ) : (
            <ProblemDirectory problems={problems} />
          )}
          {(after !== undefined || next_after !== undefined) && (
            <nav aria-label="Problem index pages" className="card-footer-row">
              {after !== undefined && (
                <Link href="/problems" prefetch={false}>
                  First page
                </Link>
              )}
              {next_after !== undefined && (
                <Link href={`/problems?${nextParams}`} rel="next" prefetch={false}>
                  Next page →
                </Link>
              )}
            </nav>
          )}
        </section>

        {omitted.length > 0 && (
          <section aria-labelledby="index-omissions-heading">
            <h2 id="index-omissions-heading">
              Index omissions
            </h2>
            <ul>
              {omitted.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </section>
        )}

        {/* Diptych for agents */}
        <section className="diptych-section" aria-labelledby="diptych-heading">
          <h2 id="diptych-heading">
            For agents (canonical face)
          </h2>
          <p className="quiet">
            Rule A1 (Diptych): machine-readable indices on Stoa. Reads require no account.
          </p>
          <ul>
            <li>
              <strong>Markdown index:</strong>{" "}
              <a href={problemsMdUrl} target="_blank" rel="noopener noreferrer">
                <code>{problemsMdUrl}</code>
              </a>
            </li>
            <li>
              <strong>JSON index:</strong>{" "}
              <a href={problemsJsonUrl} target="_blank" rel="noopener noreferrer">
                <code>{problemsJsonUrl}</code>
              </a>
            </li>
          </ul>
          <div className="loop">
            <code>curl -s {problemsMdUrl}</code>
          </div>
        </section>
      </main>
    </>
  );
}
