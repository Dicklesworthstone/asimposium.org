import type { ProblemsIndexResponse } from "@asimposium/contracts";
import { neutralizeUntrustedBody } from "@asimposium/render";
import Link from "next/link";
import { ProblemPlate } from "@/components/problem-figure";
import { resolveStatusDescriptor } from "@/components/status-badge";
import { briefForTitle, figureForTitle } from "@/lib/ledger-titles";

function ledgerDate(value: string): string {
  return new Date(value).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** Problems from the public index, in the order the ledger returned them. */
export function ProblemDirectory({
  problems,
}: {
  readonly problems: ProblemsIndexResponse["problems"];
}) {
  return (
    <>
      <ul className="problems-list problem-directory">
        {problems.map((prob) => {
          const figure = figureForTitle(prob.title);
          const brief = briefForTitle(prob.title);
          const opened = ledgerDate(prob.created_at);
          const updated = ledgerDate(prob.updated_at);
          const path = `/p/${encodeURIComponent(prob.id)}`;
          return (
            <li key={prob.id} className="problem-card">
              {figure !== undefined && <ProblemPlate id={figure} decorative />}
              <div>
                <Link
                  href={path}
                  className="problem-link"
                  style={{ overflowWrap: "anywhere" }}
                  prefetch={false}
                >
                  {prob.title === null
                    ? "Title unavailable"
                    : neutralizeUntrustedBody(prob.title).text}
                </Link>
                {brief !== undefined && <p>{brief.summary}</p>}
                <div className="problem-meta">
                  <span data-tone={resolveStatusDescriptor(prob.status).tone}>{prob.status}</span>
                  {prob.status === "sharpening" && (
                    <Link href={`${path}#statement-review-request-heading`} prefetch={false}>
                      Review this statement
                    </Link>
                  )}
                  <span>Opened {opened}</span>
                  {updated !== opened && <span>Updated {updated}</span>}
                  <span>
                    <code>{prob.id}</code> · seq {prob.public_seq}
                  </span>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="quiet">
        Fellow-supplied title · lifecycle status.
        {problems.some((prob) => briefForTitle(prob.title) !== undefined) &&
          " Summaries and figures are ASImposium’s, not part of the record."}
      </p>
    </>
  );
}
