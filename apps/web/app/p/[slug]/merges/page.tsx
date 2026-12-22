import { ProblemMergesQuerySchema, problemMergesPath } from "@asimposium/contracts/problem-merges";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";
import { ProblemMergesView } from "@/components/problem-merges";
import { PublicReadUnavailable } from "@/components/public-read-unavailable";
import { readProblemMerges, stoaFetchProblemMerges } from "@/lib/public-problem-merges";

interface ProblemMergesPageProps {
  readonly params: Promise<{ readonly slug: string }>;
  readonly searchParams?: Promise<Readonly<Record<string, string | string[] | undefined>>>;
}

const readPage = cache((slug: string, after: string | undefined) =>
  after === undefined ? readProblemMerges(slug) : stoaFetchProblemMerges(slug, undefined, { after }),
);

async function pageInput({ params, searchParams }: ProblemMergesPageProps) {
  const { slug } = await params;
  const query = ProblemMergesQuerySchema.safeParse((await searchParams) ?? {});
  return { slug, query: query.success ? query.data : null };
}

export async function generateMetadata(props: ProblemMergesPageProps): Promise<Metadata> {
  const { slug, query } = await pageInput(props);
  const result = query === null ? undefined : await readPage(slug, query.after);
  return {
    title: `${slug} — Merges | ASImposium`,
    description: "Where this problem was merged, what was merged into it, and the claim mapping.",
    ...(result?.state !== "ok" || result.noindex ? { robots: { index: false, follow: false } } : {}),
  };
}

export default async function ProblemMergesPage(props: ProblemMergesPageProps) {
  const { slug, query } = await pageInput(props);
  if (query === null)
    return (
      <main className="landing col problem-page" id="content">
        <h1>Invalid merge page address</h1>
        <p>This page accepts one problem identifier in “after”, taken from a “Next page” link.</p>
        <p>
          <Link href={problemMergesPath(slug, "human")}>Read the merges from the start</Link>
        </p>
      </main>
    );
  const result = await readPage(slug, query.after);
  if (result.state === "not_found") notFound();
  if (result.state === "unavailable")
    return (
      <PublicReadUnavailable
        title={`Merges of ${slug}`}
        retryPath={problemMergesPath(slug, "human", query.after)}
      />
    );
  return <ProblemMergesView page={result.data} after={query.after} />;
}
