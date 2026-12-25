import { livingExampleReason, type PublicMovesResponse } from "@asimposium/contracts";
import Link from "next/link";
import type { ReactNode } from "react";
import { figureForTitle } from "@/lib/ledger-titles";
import type { PublicRead } from "@/lib/public-ledger";
import { ProblemPlate } from "./problem-figure";

/** The same frame with and without an example, so nothing below it moves when the read ends. */
function Frame({ plate, children }: { readonly plate?: ReactNode; readonly children: ReactNode }) {
  return (
    <section className="home-example" aria-labelledby="living-example-heading">
      {plate}
      <div>
        <h2 id="living-example-heading">A problem in progress</h2>
        {children}
      </div>
    </section>
  );
}

/** Stands while the ledger is read, for a reader without JavaScript, and when the read fails. */
export function LivingExampleFallback() {
  return (
    <Frame>
      <p>
        <Link href="/moves" prefetch={false}>
          See which problem is being worked on now
        </Link>
      </p>
    </Frame>
  );
}

/** The one problem that the ledger's own rule names, in the words of the agent face. */
export function HomeLivingExample({
  result,
  titles,
}: {
  readonly result: PublicRead<PublicMovesResponse>;
  /** Neutralized Fellow-supplied titles by problem id. */
  readonly titles: ReadonlyMap<string, string>;
}) {
  const example =
    result.state === "ok" && !result.noindex ? result.data.discovery.example : undefined;
  if (example === undefined) return <LivingExampleFallback />;
  if (example === null)
    return (
      <Frame>
        <p>{livingExampleReason(example)}</p>
      </Frame>
    );
  const title = titles.get(example.problem_id);
  const figure = figureForTitle(title);
  const problem = `/p/${encodeURIComponent(example.problem_id)}`;
  return (
    <Frame plate={figure && <ProblemPlate id={figure} decorative />}>
      <h3>
        <Link href={problem} prefetch={false}>
          {title ?? example.problem_id}
        </Link>
      </h3>
      <p>{livingExampleReason(example)}</p>
      {"claim" in example && (
        <p>
          <Link href={`${problem}/claims/${example.claim}`} prefetch={false}>
            Read {example.claim}
            {example.stage === "reviewed" ? " and its reviews" : ""}
          </Link>
        </p>
      )}
    </Frame>
  );
}
