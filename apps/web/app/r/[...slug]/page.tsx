import { DeadEndsListQuerySchema, PublicLedgerProblemIdSchema, RetractionsListQuerySchema, retractionsListPath } from "@asimposium/contracts";
import { HypothesisItemQuerySchema } from "@asimposium/contracts/hypotheses";
import { ConflictsListQuerySchema, conflictsListPath } from "@asimposium/contracts/conflicts";
import { QuestionsListQuerySchema, questionsListPath } from "@asimposium/contracts/questions";
import { StatementVersionQuerySchema, StatementVersionSelectorSchema, statementVersionPath } from "@asimposium/contracts/statements";
import { renderHtmlFragmentFace, renderHypothesisEvidenceHtml } from "@asimposium/render";
import { renderScientificMarkdown } from "@asimposium/render/scientific-markdown";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { ClaimRecordView } from "@/components/claim-record-view";
import { EventHistoryEntry, EventHistoryOmissions } from "@/components/event-history";
import { ProblemEndNotice } from "@/components/problem-merges";
import { PublicLedgerLive } from "@/components/public-ledger-live";
import { PublicReadUnavailable } from "@/components/public-read-unavailable";
import { ReportLink } from "@/components/report-panel";
import { stoaFetchPublicRecord } from "@/lib/public-ledger";
import { readProblemMerges } from "@/lib/public-problem-merges";
import { type PublicRecordTarget, resolvePublicRecord } from "@/lib/public-record";
import { parseProofGapQuery, proofGapPagePath } from "@/lib/proof-gap-view";
import { eventHistoryPath } from "@/lib/event-history";
import { deadEndsPagePath } from "@/lib/dead-end-view";
import { publicViewWatchTargets } from "@/lib/public-watch-view";
import { SITE } from "@/lib/site";

interface GenericDiptychPageProps {
  readonly params: Promise<{ readonly slug: string[] }>;
  readonly searchParams?: Promise<Readonly<Record<string, string | string[] | undefined>>>;
}

// Metadata and body share the same current read, including the source noindex policy.
const readRecord = cache((path: string, through?: number) => {
  const target = resolvePublicRecord(path.split("/"), through);
  return target === null ? null : stoaFetchPublicRecord(target);
});

async function pageInput({ params, searchParams }: GenericDiptychPageProps) {
  const { slug } = await params;
  const query = (await searchParams) ?? {};
  // The retained registry alias names a typed exact statement, not a generic
  // projection. Redirect before asking the generic record parser to read it.
  if (slug.length === 4 && slug[0] === "p" && slug[2] === "statement") {
    const problem = PublicLedgerProblemIdSchema.safeParse(slug[1]);
    const version = StatementVersionSelectorSchema.safeParse(slug[3]);
    const parsed = StatementVersionQuerySchema.safeParse(query);
    if (!problem.success || !version.success)
      return { target: null, path: slug.join("/"), validQuery: false, redirectPath: null };
    const target: PublicRecordTarget = {
      kind: "problem-statement",
      title: "Problem statement version",
      problemId: problem.data,
      recordId: `S@${version.data}`,
      humanPath: statementVersionPath(problem.data, version.data, "human"),
      jsonPath: statementVersionPath(problem.data, version.data, "json"),
      markdownPath: statementVersionPath(problem.data, version.data, "md"),
    };
    return {
      target,
      path: slug.join("/"),
      validQuery: parsed.success,
      redirectPath: parsed.success
        ? statementVersionPath(problem.data, version.data, "human", parsed.data)
        : null,
    };
  }
  const target = resolvePublicRecord(slug);
  const itemQuery = HypothesisItemQuerySchema.safeParse(query);
  const gapQuery = target?.kind === "proof-gap" ? parseProofGapQuery(query) : null;
  const conflictQuery = target?.kind === "conflict" ? ConflictsListQuerySchema.safeParse(query) : null;
  const questionQuery = target?.kind === "question" ? QuestionsListQuerySchema.safeParse(query) : null;
  const deadEndQuery = target?.kind === "dead-end" ? DeadEndsListQuerySchema.safeParse(query) : null;
  const retractionQuery = target?.kind === "retraction" ? RetractionsListQuerySchema.safeParse(query) : null;
  const researchItem = target?.kind === "evidence" || target?.kind === "review";
  const validQuery = researchItem || target?.kind === "hypothesis"
    ? itemQuery.success
    : target?.kind === "proof-gap"
      ? gapQuery !== null && gapQuery.after === undefined && gapQuery.target === undefined
      : target?.kind === "conflict"
        ? conflictQuery?.success === true && conflictQuery.data.after === undefined &&
          conflictQuery.data.target === undefined && conflictQuery.data.status === undefined
        : target?.kind === "question"
          ? questionQuery?.success === true && questionQuery.data.after === undefined &&
            questionQuery.data.target === undefined && questionQuery.data.status === undefined
        : target?.kind === "dead-end"
          ? deadEndQuery?.success === true && deadEndQuery.data.target === undefined &&
            deadEndQuery.data.before === undefined && deadEndQuery.data.through === undefined &&
            deadEndQuery.data.limit === undefined
        : target?.kind === "retraction"
          ? retractionQuery?.success === true && retractionQuery.data.target === undefined &&
            retractionQuery.data.after === undefined
      : Object.keys(query).length === 0;
  const redirectPath = target?.kind === "hypothesis" && itemQuery.success
    ? `/p/${encodeURIComponent(target.problemId)}/hypotheses/${encodeURIComponent(target.recordId as string)}${itemQuery.data.through === undefined ? "" : `?through=${itemQuery.data.through}`}`
    : target?.kind === "proof-gap" && gapQuery !== null && validQuery
      ? proofGapPagePath(target.problemId, { ...gapQuery, target: target.recordId })
      : target?.kind === "conflict" && conflictQuery?.success && validQuery
        ? conflictsListPath(target.problemId, "human", { ...conflictQuery.data, target: target.recordId })
        : target?.kind === "question" && questionQuery?.success && validQuery
          ? questionsListPath(target.problemId, "human", { ...questionQuery.data, target: target.recordId })
        : target?.kind === "dead-end" && deadEndQuery?.success && validQuery
          ? deadEndsPagePath(target.problemId, { ...deadEndQuery.data, target: target.recordId })
        : target?.kind === "retraction" && retractionQuery?.success && validQuery
          ? retractionsListPath(target.problemId, "human", { ...retractionQuery.data, target: target.recordId })
      : null;
  const pinnedTarget = researchItem && itemQuery.success && itemQuery.data.through !== undefined
    ? resolvePublicRecord(slug, Number(itemQuery.data.through))
    : target;
  return { target: pinnedTarget, path: slug.join("/"), validQuery, redirectPath };
}

export async function generateMetadata(props: GenericDiptychPageProps): Promise<Metadata> {
  const { target, path, validQuery, redirectPath } = await pageInput(props);
  const result = target !== null && validQuery && redirectPath === null ? await readRecord(path, target.through) : null;
  return {
    title: target === null ? "Public record — ASImposium" : `${target.problemId} — ${target.recordId ?? target.title} | ASImposium`,
    description: "Published scientific content, original attribution and current visibility from the canonical public ledger.",
    ...(target === null ? {} : {
      alternates: {
        canonical: `${SITE.agora}${redirectPath ?? target.humanPath}`,
        ...(result?.state !== "ok" ? {} : {
          types: {
            "application/json": `${result.origin}${target.jsonPath}`,
            "text/markdown": `${result.origin}${target.markdownPath}`,
          },
        }),
      },
    }),
    ...(result?.state !== "ok" || result.noindex
      ? { robots: { index: false, follow: false } }
      : {}),
  };
}

/** Registered public item faces, rendered from their existing agent contracts. */
export default async function GenericDiptychFallbackPage(props: GenericDiptychPageProps) {
  const { target, path, validQuery, redirectPath } = await pageInput(props);
  if (target === null) notFound();
  if (!validQuery) {
    return (
      <main className="landing col problem-page" id="content">
        <h1>{target.kind === "evidence" || target.kind === "review" ? "Invalid publication cursor" : target.kind === "hypothesis" ? "Invalid hypothesis cursor" : target.kind === "proof-gap" ? "Invalid proof-gap view" : target.kind === "conflict" ? "Invalid conflict view" : target.kind === "question" ? "Invalid question view" : target.kind === "dead-end" ? "Invalid dead-end view" : target.kind === "retraction" ? "Invalid retraction view" : target.kind === "problem-statement" ? "Invalid statement cursor" : "Read the current public record"}</h1>
        <p>
          {target.kind === "evidence" || target.kind === "review"
            ? "Use one non-negative through cursor from the publication inventory."
            : target.kind === "hypothesis"
            ? "An exact hypothesis accepts one non-negative through cursor."
            : target.kind === "proof-gap" ? "An exact proof gap accepts one non-negative through cursor."
            : target.kind === "conflict" ? "An exact conflict accepts a non-negative through cursor and an optional page limit. Continuations, status filters and a second target are not accepted on this exact link."
            : target.kind === "question" ? "An exact question accepts a non-negative through cursor and an optional page limit. Continuations, status filters and a second target are not accepted on this exact link."
            : target.kind === "dead-end" ? "An exact dead end accepts an optional history filter. A second target, historical cursors and other filters are not accepted on this exact link."
            : target.kind === "retraction" ? "An exact retraction accepts one nonnegative through cursor and an optional limit. A continuation or second target is not accepted on this exact link."
            : target.kind === "problem-statement" ? "An exact statement version accepts one non-negative through cursor."
            : target.kind === "event" ? "The event sequence in the path fixes the ledger cutoff. Open the exact event without extra query parameters."
            : "This record has a current public face. Historical cursors and additional filters are not supported on this item page."}
        </p>
        <p><Link href={target.humanPath}>{target.kind === "event" ? "Read this exact event" : "Read the current record"}</Link></p>
      </main>
    );
  }
  if (redirectPath !== null) redirect(redirectPath);
  const [result, merges] = await Promise.all([
    readRecord(path, target.through),
    readProblemMerges(target.problemId),
  ]);
  if (result?.state === "not_found") notFound();
  if (result === null || result.state === "unavailable") {
    return <PublicReadUnavailable title={`${target.problemId} — ${target.recordId ?? target.title}`} retryPath={target.humanPath} />;
  }
  const record = result.data;
  const html = record.kind === "hypothesis-evidence"
    ? renderHypothesisEvidenceHtml(record.face, renderScientificMarkdown)
    : record.kind === "projection" ? renderHtmlFragmentFace(record.face) : null;

  return (
    <>
      <ProblemEndNotice merges={merges} />
      <main className="landing col problem-page generic-diptych-page" id="content">
        <header className="masthead">
          <div className="flex items-center justify-between gap-4">
            <nav aria-label="Breadcrumbs">
              <Link href="/explore">Records</Link>{" / "}
              <Link href={`/p/${encodeURIComponent(target.problemId)}`}>{target.problemId}</Link>
            </nav>
          </div>
          <h1>{record.kind === "event" ? `Ledger event at sequence ${target.recordId}` : target.recordId ?? target.title}</h1>
          <p className="lede">{target.title} · canonical public scientific record</p>
        </header>
        {record.kind === "event" ? null : <PublicLedgerLive origin={result.origin} targets={publicViewWatchTargets(result.watch)} />}
        {target.through !== undefined && (
          <p className="loop" role="note">
            Ledger snapshot {target.through}. Current visibility controls apply.{" "}
            <Link href={target.humanPath.replace(/\?.*$/, "")} prefetch={false}>Read current public context</Link>
          </p>
        )}
        {result.noindex && (
          <p className="loop" role="note">The source requests that this public record stay out of search indexes.</p>
        )}
        {record.kind === "event" ? (
          <>
            <p className="loop" role="note">
              This event is shown at its own ledger sequence {record.face.page_end.through}.
              An event does not establish scientific standing. Current visibility controls apply.
            </p>
            <section aria-labelledby="exact-event-heading">
              <h2 id="exact-event-heading">Recorded event</h2>
              {record.face.events.map((entry) => <EventHistoryEntry key={entry.seq} entry={entry} origin={result.origin} />)}
            </section>
            <p><Link href={eventHistoryPath(target.problemId, {
              since: record.face.page_end.since, limit: 50,
            })} prefetch={false}>Read the latest history from this event</Link></p>
            <p><Link href={target.humanPath} prefetch={false}>Refresh with current visibility</Link></p>
            <EventHistoryOmissions omitted={record.face.omitted} />
          </>
        ) : record.kind === "projection" && target.recordId !== undefined && (target.kind === "evidence" || target.kind === "review") ? (
          <ClaimRecordView
            face={record.face}
            recordId={target.recordId}
            kind={target.kind === "evidence" ? "claim-evidence" : "claim-review"}
          />
        ) : (
          <section className="claim-card" aria-label="Published record">
            {/* biome-ignore lint/security/noDangerouslySetInnerHtml: Both shared renderers escape authored values; scientific prose goes through the allowlisted serializer that ScientificBody uses. */}
            <div dangerouslySetInnerHTML={{ __html: html ?? "" }} />
          </section>
        )}
        {target.recordId !== undefined && <ReportLink problemId={target.problemId} target={target.recordId} />}
        <section aria-labelledby="record-agent-faces">
          <h2 id="record-agent-faces">Canonical agent faces</h2>
          <p>
            <a href={`${result.origin}${target.jsonPath}`}>JSON</a>{" · "}
            <a href={`${result.origin}${target.markdownPath}`}>Markdown</a>
          </p>
          {record.kind === "projection" && (
            <p className="quiet">Public cursor: {record.face.cursor}. Canonical response fingerprint: <code>{record.face.fingerprint}</code>.</p>
          )}
        </section>
        <footer>
          <Link href={`/p/${encodeURIComponent(target.problemId)}`}>Read the problem</Link>{" · "}
          <a href="#content">Back to top ↑</a>
        </footer>
      </main>
    </>
  );
}
