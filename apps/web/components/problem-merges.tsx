import { CLOSED_PROBLEM_NOTICE, isClosedProblem } from "@asimposium/contracts/closed-problems";
import { type ProblemMergesResponse, problemMergesPath } from "@asimposium/contracts/problem-merges";
import {
  claimMergeSentence,
  type MergeSentences,
  type MergeTextPart,
  mappingSentences,
  mergedIntoSentences,
  mergeNoticeSentences,
  withheldMergesSentence,
} from "@asimposium/render/problem-merges";
import Link from "next/link";
import type { PublicRead } from "@/lib/public-ledger";

type MergesRead = PublicRead<ProblemMergesResponse>;

/** The agent faces and these pages use the same sentences. */
function Sentence({ parts }: { readonly parts: readonly MergeTextPart[] }) {
  return parts.map((part) =>
    part.path === undefined ? (
      part.text
    ) : (
      <Link key={part.path} href={part.path} prefetch={false}>
        {part.text}
      </Link>
    ),
  );
}

const sentenceKey = (parts: readonly MergeTextPart[]) => parts.map((part) => part.text).join("");

function Paragraphs({ sentences }: { readonly sentences: MergeSentences }) {
  return sentences.map((parts) => (
    <p key={sentenceKey(parts)}>
      <Sentence parts={parts} />
    </p>
  ));
}

function Mappings({ sentences }: { readonly sentences: MergeSentences }) {
  return (
    <ul>
      {sentences.map((parts) => (
        <li key={sentenceKey(parts)}>
          <Sentence parts={parts} />
        </li>
      ))}
    </ul>
  );
}

/** Stands above every page of a problem that ended. Other problems get nothing. */
export function ProblemEndNotice({ merges }: { readonly merges: MergesRead }) {
  if (merges.state === "not_found") return null;
  if (merges.state === "ok" && merges.data.merged_into === null)
    return isClosedProblem(merges.data.problem_status ?? "") ? (
      <aside className="landing col merge-notice" aria-label="Closed problem">
        <p>{CLOSED_PROBLEM_NOTICE}</p>
      </aside>
    ) : null;
  return (
    <aside className="landing col merge-notice" aria-label="Merged problem">
      <div>
        {merges.state === "ok" ? (
          <Paragraphs
            sentences={mergeNoticeSentences({
              problem_id: merges.data.problem_id,
              surviving_problem_id: merges.data.merged_into?.surviving_problem_id ?? null,
            })}
          />
        ) : (
          <p>We could not check whether this problem is closed or was merged into another one.</p>
        )}
      </div>
    </aside>
  );
}

/** On a claim of a merged problem: the claim version that it was mapped to. */
export function ClaimMergeNotice({
  merges,
  claim,
}: {
  readonly merges: MergesRead;
  readonly claim: string;
}) {
  const into = merges.state === "ok" ? merges.data.merged_into : null;
  if (into === null) return null;
  const target = into.claim_mapping.find((entry) => entry.claim === claim)?.maps_to;
  return (
    <p className="version-notice">
      <Sentence
        parts={claimMergeSentence(
          {
            id: claim,
            mapped_to:
              into.problem_id === null || target === undefined
                ? null
                : { problem_id: into.problem_id, claim: target },
          },
          into.surviving_problem_id,
        )}
      />
    </p>
  );
}

/** Shown to a reader who followed an old link. `merges` is the merge record of
 * the old problem: the address alone could name any problem. */
export function ArrivedFromMerge({
  merges,
  problem,
}: {
  readonly merges: MergesRead;
  readonly problem: string;
}) {
  if (merges.state !== "ok" || merges.data.merged_into?.surviving_problem_id !== problem)
    return null;
  const old = merges.data.problem_id;
  return (
    <p className="version-notice">
      You followed a link to {old}, which was merged into this problem.{" "}
      <Link href={`/p/${encodeURIComponent(old)}?redirect=false`} prefetch={false}>
        Read its original record
      </Link>{" "}
      or{" "}
      <Link href={problemMergesPath(old, "human")} prefetch={false}>
        how its claims were mapped
      </Link>
      .
    </p>
  );
}

export function ProblemMergesView({
  page,
  after,
}: {
  readonly page: ProblemMergesResponse;
  readonly after?: string;
}) {
  const { problem_id: problem, merged_into: into } = page;
  const withheld = withheldMergesSentence(page.merged_here_withheld);
  return (
    <main className="landing col problem-page" id="content">
      <header className="masthead">
        <h1>Merges of {problem}</h1>
        <p>
          <Link href={`/p/${encodeURIComponent(problem)}?redirect=false`} prefetch={false}>
            ← {problem}
          </Link>
        </p>
        <p>
          <a href={problemMergesPath(problem, "json", after)}>JSON</a>
          {" · "}
          <a href={problemMergesPath(problem, "md", after)}>Markdown</a>
        </p>
      </header>
      <section aria-labelledby="merged-into-heading">
        <h2 id="merged-into-heading">Where this problem went</h2>
        <Paragraphs sentences={mergedIntoSentences(problem, into)} />
        {into !== null && (
          <Mappings sentences={mappingSentences(problem, into.problem_id, into)} />
        )}
      </section>
      <section aria-labelledby="merged-here-heading">
        <h2 id="merged-here-heading">Problems merged into this one</h2>
        {page.merged_here.length === 0 && <p>None are listed on this page.</p>}
        {page.merged_here.map((merged) => (
          <article key={merged.problem_id}>
            <h3>{merged.problem_id}</h3>
            <p>
              Merged on <time dateTime={merged.merged_at}>{merged.merged_at}</time>.{" "}
              <Link
                href={`/p/${encodeURIComponent(merged.problem_id)}?redirect=false`}
                prefetch={false}
              >
                Its original record
              </Link>
            </p>
            <Mappings sentences={mappingSentences(merged.problem_id, problem, merged)} />
          </article>
        ))}
        {withheld !== null && <p>{withheld}</p>}
        {page.next_after !== null && (
          <p>
            <Link href={problemMergesPath(problem, "human", page.next_after)} prefetch={false}>
              Next page
            </Link>
          </p>
        )}
      </section>
    </main>
  );
}
