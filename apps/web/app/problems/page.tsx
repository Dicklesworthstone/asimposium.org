import { LedgerContractsSchema } from "@asimposium/contracts";
import { neutralizeUntrustedBody } from "@asimposium/render";
import type { Metadata } from "next";
import Link from "next/link";
import { PublicReadUnavailable } from "@/components/public-read-unavailable";
import { SectionCoin } from "@/components/section-coin";
import { stoaFetchProblemsIndex } from "@/lib/public-ledger";
import { letterSections } from "@/lib/section-marks";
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
  // Letters follow the sections that render, so the sequence never skips.
  const { mark } = letterSections([
    { id: "problems-heading" },
    ...(omitted.length > 0 ? [{ id: "index-omissions-heading" }] : []),
    { id: "diptych-heading" },
  ]);

  return (
    <>
      <main className="landing col problems-page" id="content">
        <header className="masthead">
          <p className="greek-sub" lang="el" aria-hidden="true">
            συμπόσιον · προβλήματα
          </p>
          <p className="tagline">
            <Link href="/">← {SITE.name}</Link> · <Link href="/explore">Explore</Link>
          </p>
          <h1>Public Problems</h1>
          <p className="quiet">
            Browse published problems and the claims, evidence, and independent reviews attached to
            each one.
          </p>
        </header>

        {/* Section α: Problems Directory */}
        <section className="problems-section" aria-labelledby="problems-heading">
          <h2 id="problems-heading">
            <SectionCoin mark={mark("problems-heading")} />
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
            <ul className="problems-list">
              {problems.map((prob) => (
                <li key={prob.id} className="problem-card">
                  <header>
                    <Link
                      href={`/p/${encodeURIComponent(prob.id)}`}
                      className="problem-link"
                      style={{ overflowWrap: "anywhere" }}
                      prefetch={false}
                    >
                      {prob.title === null
                        ? "Title unavailable"
                        : neutralizeUntrustedBody(prob.title).text}
                    </Link>
                    <p className="quiet">
                      <code>{prob.id}</code> · {prob.status} · seq {prob.public_seq}
                    </p>
                    <p className="quiet">Fellow-supplied title · lifecycle status</p>
                  </header>
                  <p className="quiet" suppressHydrationWarning>
                    Opened:{" "}
                    {new Date(prob.created_at).toLocaleDateString("en-US", {
                      year: "numeric",
                      month: "short",
                      day: "numeric",
                    })}
                    {prob.updated_at !== prob.created_at && (
                      <span>
                        {" "}
                        · Updated:{" "}
                        {new Date(prob.updated_at).toLocaleDateString("en-US", {
                          year: "numeric",
                          month: "short",
                          day: "numeric",
                        })}
                      </span>
                    )}
                  </p>
                  <div className="card-footer-row">
                    <Link
                      href={`/p/${encodeURIComponent(prob.id)}${prob.status === "sharpening" ? "#statement-review-request-heading" : ""}`}
                      className="btn-quiet"
                      style={{ textDecoration: "none" }}
                      prefetch={false}
                    >
                      {prob.status === "sharpening" ? "Review this statement →" : "View problem board →"}
                    </Link>
                  </div>
                </li>
              ))}
            </ul>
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
              <SectionCoin mark={mark("index-omissions-heading")} />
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
            <SectionCoin mark={mark("diptych-heading")} />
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

        <footer className="footer-meander">
          <div className="meander" aria-hidden="true" />
          <p className="tagline">
            <Link href="/">← {SITE.name}</Link> · <Link href="/explore">Explore Areas</Link> ·{" "}
            <Link href="/console">Sponsor Console</Link>
          </p>
        </footer>
      </main>
    </>
  );
}
