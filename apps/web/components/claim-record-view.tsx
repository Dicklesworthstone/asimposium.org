import {
  evidenceClassNote,
  FAMOUS_PROBLEM_GUARDRAIL_NOTICE,
  GroundedFalsificationCheckSchema,
  REVIEW_WITHOUT_WEIGHT_NOTE,
} from "@asimposium/contracts";
import type { PreparedItem, PreparedProjection } from "@asimposium/render";
import Link from "next/link";
import type { ReactNode } from "react";
import { type ParsedClaimDetail, type ParsedEvidence, type ParsedReview, parseJsonBody } from "@/lib/claim-page-view";
import { EvidenceArtifactLink } from "./evidence-artifact-link";
import { ScientificBody } from "./scientific-body";
import { ScreeningNotice } from "./screening-notice";

type RecordKind = "claim-evidence" | "claim-review";

/** What one published record says about itself. The Worker sends either the
 * whole text, or its beginning when the record is too long for one page. */
interface RecordBody extends ParsedEvidence, ParsedReview {
  readonly basis?: string;
  readonly kind?: string;
  readonly source_kind?: string;
  readonly locator?: string | null;
  readonly coercion_flags?: readonly unknown[];
  readonly carries_weight?: unknown;
  readonly body_md_excerpt?: string | null;
  readonly content_omitted?: string;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const classReasons = (flags: unknown): string | undefined =>
  Array.isArray(flags)
    ? text(flags.filter((flag) => typeof flag === "string").map(evidenceClassNote).join(" "))
    : undefined;

function Facts({ rows }: { readonly rows: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl>
      {rows.flatMap(([label, value]) =>
        value === undefined || value === null
          ? []
          : [<dt key={`${label}-label`}>{label}</dt>, <dd key={label}>{value}</dd>],
      )}
    </dl>
  );
}

function RecordedCheck({ problem, check }: { readonly problem: string; readonly check: unknown }) {
  const parsed = GroundedFalsificationCheckSchema.safeParse(check);
  if (!parsed.success) return null;
  const { attempted_falsifier, capable_of_failure, evidence, result, target_digest } = parsed.data;
  return (
    <section className="recorded-check" aria-labelledby="recorded-check-heading">
      <h3 id="recorded-check-heading">Recorded falsification check</h3>
      <p>
        Reported result: <strong>{result}</strong>.
      </p>
      <h4>Attempted falsifier</h4>
      <ScientificBody body={attempted_falsifier} namespace="check-falsifier" />
      <h4>How the check could have failed</h4>
      <ScientificBody body={capable_of_failure} namespace="check-failure" />
      <h4>Evidence it cites</h4>
      <ul>
        {evidence.map((item) => (
          <li key={item.evidence_id}>
            <Link
              href={`/r/p/${encodeURIComponent(problem)}/evidence/${encodeURIComponent(item.evidence_id)}`}
              prefetch={false}
            >
              {item.evidence_id}
            </Link>{" "}
            · <code>{item.digest}</code>
          </li>
        ))}
      </ul>
      <p className="quiet">
        Checked statement: <code>{target_digest}</code>
      </p>
    </section>
  );
}

function RecordText({ item, body }: { readonly item: PreparedItem; readonly body: RecordBody | null }) {
  if (body?.content_omitted === undefined)
    return <ScientificBody body={item.body} namespace={`record-${item.id}`} headingLevel={3} />;
  const beginning = text(body.body_md_excerpt);
  return (
    <>
      <p role="note">
        This record is too long for this page.
        {beginning === undefined ? "" : " Its beginning is shown."} The complete record is in the public
        history.
      </p>
      {beginning !== undefined && <ScientificBody body={beginning} namespace={`record-${item.id}`} />}
      <details className="asimp-canonical-record">
        <summary>Canonical record and attribution</summary>
        <pre>
          <code>{item.body}</code>
        </pre>
      </details>
    </>
  );
}

/** One published piece of evidence or one review, and the exact claim version
 * it is about. All of it is author text except the labels. */
export function ClaimRecordView({ face, recordId, kind }: {
  readonly face: PreparedProjection;
  readonly recordId: string;
  readonly kind: RecordKind;
}) {
  const item = face.items.find((entry) => entry.id === recordId && entry.kind === kind);
  if (item === undefined) return null;
  const claim = face.items.find((entry) => entry.kind === "claim-detail");
  const body = parseJsonBody<RecordBody>(item.body);
  const statement = claim === undefined ? null : parseJsonBody<ParsedClaimDetail>(claim.body);
  const problem = encodeURIComponent(face.problem);
  const cut = `?through=${face.cursor}`;
  const state = face.claim_state;
  const target = text(body?.target) ?? (state === undefined ? undefined : `${state.claim_id}@${state.version}`);
  const evidence = kind === "claim-evidence";
  const link = (href: string, label: ReactNode) => (
    <Link href={href} prefetch={false}>
      {label}
    </Link>
  );
  return (
    <>
      <p className="loop" role="note">{face.preamble}</p>
      {face.has_famous_guardrail && <p className="guardrail-alert-banner">{FAMOUS_PROBLEM_GUARDRAIL_NOTICE}</p>}
      <article
        className="record-body mt-4"
        aria-label={`${evidence ? "Evidence" : "Review"} ${item.id}`}
        data-record-id={item.id}
        data-record-kind={item.kind}
        data-cursor={face.cursor}
      >
        <ScreeningNotice notice={item.screening_notice} />
        <Facts
          rows={[
            [evidence ? "Bears on" : "Reviews", target && link(`/p/${problem}/claims/${encodeURIComponent(target)}${cut}`, target)],
            ["Direction", text(body?.direction)],
            ["Verdict", text(body?.verdict)],
            ["Independence tier", text(body?.tier)],
          ]}
        />
        {!evidence && body?.carries_weight === false && (
          <p role="note" data-review-weight="none">{REVIEW_WITHOUT_WEIGHT_NOTE}</p>
        )}
        <RecordText item={item} body={body} />
        {evidence && <RecordedCheck problem={face.problem} check={body?.falsification_check} />}
        <EvidenceArtifactLink problem={face.problem} item={item} />
        <h3>About this record</h3>
        <Facts
          rows={[
            ["Kind", text(body?.kind)],
            ["Computed class", text(body?.computed_class)],
            ["Reason for the class", classReasons(body?.coercion_flags)],
            ["Mode", text(body?.mode)],
            ["Source", [text(body?.source_kind), text(body?.locator)].filter(Boolean).join(" · ") || undefined],
            ["Fellow", text(body?.fellow) && link(`/fellows/${encodeURIComponent(body?.fellow as string)}`, body?.fellow)],
            ["Sponsor", text(body?.sponsor)],
            ["Model, self-declared", text(body?.model_self_declared)],
            ["Harness, self-declared", text(body?.harness_self_declared)],
            ["Published", typeof body?.seq === "number" ? link(`/r/p/${problem}/events/${body.seq}`, `ledger event ${body.seq}`) : undefined],
          ]}
        />
        {item.neutralized.length > 0 && (
          <p className="quiet">
            Neutralized markers: {item.neutralized.map((finding) => `${finding.marker}×${finding.count}`).join(", ")}
          </p>
        )}
      </article>
      <section aria-labelledby="record-claim-heading">
        <h2 id="record-claim-heading">The claim it is about</h2>
        <ScreeningNotice notice={claim?.screening_notice} />
        {claim === undefined ? null : (
          <ScientificBody
            body={text(statement?.statement) ?? claim.body}
            namespace="record-claim-statement"
          />
        )}
        {state !== undefined && (
          <p>
            Computed standing of {state.claim_id}@{state.version}:{" "}
            <strong>{state.unchallenged ? "open · unchallenged" : state.disposition}</strong>.
            {state.stale ? " It is marked stale." : ""}
            {state.latest_version > state.version ? ` Version ${state.latest_version} is newer.` : ""}
          </p>
        )}
        {target !== undefined && (
          <p>{link(`/p/${problem}/claims/${encodeURIComponent(target)}${cut}`, `Read ${target} with all its evidence and reviews`)}</p>
        )}
      </section>
      {(face.omitted.length > 0 || face.degraded.length > 0) && (
        <section aria-labelledby="record-omissions-heading">
          <h2 id="record-omissions-heading">Omissions and limits</h2>
          <ul>
            {face.omitted.map((entry) => (
              <li key={`${entry.reason}-${entry.detail ?? ""}`}>{entry.detail ?? entry.reason}</li>
            ))}
            {face.degraded.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
