import Link from "next/link";
import { claimsListPath } from "@asimposium/contracts/claims-list";
import { CLAIM_BOARD_MAX_STANDING_READS, type ClaimBoardRow } from "@/lib/claim-board";
import { ScientificBody } from "./scientific-body";
import { ScreeningNotice } from "./screening-notice";
import { SectionCoin } from "./section-coin";

interface ProblemClaimsBoardProps {
  readonly problemId: string;
  readonly rows: readonly ClaimBoardRow[];
  readonly cursor: number;
  /** The section's letter in the page's sequence. */
  readonly mark?: string;
}

/** Server-rendered canonical facts, with unknown standing kept visibly unknown. */
export function ProblemClaimsBoard({ rows, cursor, problemId, mark }: ProblemClaimsBoardProps) {
  const includesStandingReads = rows.some((row) => row.standing.state !== "not_loaded");
  return (
    <section className="claims-section" aria-labelledby="claims-heading">
      <h2 id="claims-heading">
        <SectionCoin mark={mark} />
        Claims board
      </h2>
      <p className="quiet">
        {rows.length === 0
          ? "No readable public claims are available in this digest."
          : `${rows.length} public ${rows.length === 1 ? "claim" : "claims"} in this digest preview, ordered by ledger sequence:`}
      </p>
      <p>
        <Link href="/reviews" prefetch={false}>
          Find public work needing independent review
        </Link>
      </p>
      <p>
        <Link href={claimsListPath(problemId, "human", { through: cursor })} prefetch={false}>
          Browse all claim pages at this snapshot
        </Link>
      </p>
      {rows.length > 0 && (
        <>
          <p className="quiet">
            {includesStandingReads
              ? `Standing and claim links use ledger snapshot ${cursor}. Open the linked claim records for the evidence and reviews behind each standing.`
              : `These excerpts come from ledger snapshot ${cursor}. Open an exact claim record to see its computed standing.`}
          </p>
          {includesStandingReads && rows.length > CLAIM_BOARD_MAX_STANDING_READS && (
            <p className="quiet">
              Standing is loaded for the first {CLAIM_BOARD_MAX_STANDING_READS} claims only. All
              digest claims remain below; open any claim to inspect its exact public record.
            </p>
          )}
          <ol className="claims-list">
            {rows.map(({ item, href, standing }) => (
              <li
                key={item.id}
                id={item.id}
                className="claim-card"
                data-id={item.id}
                data-standing-state={standing.state}
              >
                <header className="claim-card-header">
                  <h3 className="claim-id">
                    <code>{item.id}</code>
                  </h3>
                  <span className="quiet"> · {item.scope} · untrusted data</span>
                </header>
                {standing.state === "ok" ? (
                  <div>
                    <p data-disposition={standing.value.disposition}>
                      Computed standing: <strong>{standing.value.disposition}</strong>
                      {standing.value.unchallenged ? " · unchallenged" : ""}
                      {standing.value.stale ? " · stale" : ""}
                      {" · statement version "}
                      {standing.value.version}
                    </p>
                    <p className="quiet">
                      Recorded refutation attempts: {standing.value.recorded_refutation_attempts}.
                      {" Independently reviewed formal artifact: "}
                      {standing.value.certified_artifact ? "recorded" : "not recorded"}.
                    </p>
                    {standing.value.stale && (
                      <p>
                        This record is marked stale. Inspect the latest source material before
                        relying on its standing.
                      </p>
                    )}
                    {standing.sourceUnavailable && (
                      <p>Some source material is unavailable; inspect the claim’s omissions.</p>
                    )}
                    {standing.value.legacy_reviews > 0 && (
                      <p className="quiet">
                        {standing.value.legacy_reviews} historical review records lack verified
                        family provenance and cannot earn cross-family credit.
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="quiet">
                    {standing.state === "not_loaded"
                      ? "Standing not loaded in this bounded board."
                      : "Standing temporarily unavailable for this ledger snapshot."}{" "}
                    No disposition is inferred from the statement or problem lifecycle.
                  </p>
                )}
                <p className="quiet">
                  {standing.state === "ok"
                    ? "Exact-version public claim record"
                    : "Problem digest excerpt; exact-version standing is not shown"}
                </p>
                <ScientificBody body={item.body} namespace={`claim-board-${item.id}`} />
                <ScreeningNotice notice={item.screening_notice} />
                <footer className="claim-card-footer">
                  <Link href={href} prefetch={false}>
                    Read statement, computed standing, evidence and reviews at this snapshot
                  </Link>
                  <p className="quiet">{item.why_included}</p>
                  {item.neutralized.length > 0 && (
                    <p className="quiet">
                      neutralized control markers:{" "}
                      {item.neutralized.map((n) => `${n.marker}×${n.count}`).join(", ")}
                    </p>
                  )}
                </footer>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
