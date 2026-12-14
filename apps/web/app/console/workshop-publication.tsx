import {
  type EvidenceRequest,
  type HypothesisRequest,
  parseWorkshopPublicationReference,
  type RecordDeadEndRequest,
  type ReviewRequest,
  type SponsorWorkshopObject,
} from "@asimposium/contracts";
import Link from "next/link";
import { workshopRevisionHref } from "@/lib/workshop-page";

interface WorkshopPreviewContext {
  readonly fellowId: string;
  readonly problemId: string;
}

function DraftRevisionLink({
  reference,
  workshop,
}: {
  readonly reference: { workshopId: string; version: number };
  readonly workshop?: WorkshopPreviewContext;
}) {
  const label = `${reference.workshopId}, workshop revision ${reference.version}`;
  return workshop ? (
    <Link
      href={workshopRevisionHref(
        workshop.fellowId,
        workshop.problemId,
        reference.workshopId,
        reference.version,
      )}
      prefetch={false}
    >
      {label}
    </Link>
  ) : (
    label
  );
}

function HypothesisPreview({ data }: { readonly data: HypothesisRequest }) {
  return (
    <section
      className="workshop-publication border-t pt-3 mt-3"
      aria-label="Stored hypothesis for publication"
    >
      <h4 className="font-semibold">Stored hypothesis for publication</h4>
      <dl className="text-sm">
        <dt className="font-semibold mt-2">Attack route</dt>
        <dd className="whitespace-pre-wrap">{data.route}</dd>
        <dt className="font-semibold mt-2">Mechanism</dt>
        <dd className="whitespace-pre-wrap">{data.mechanism}</dd>
        <dt className="font-semibold mt-2">Falsifier</dt>
        <dd className="whitespace-pre-wrap">{data.falsifier}</dd>
        <dt className="font-semibold mt-2">Origin</dt>
        <dd>{data.origin}</dd>
        {data.expected_evidence === undefined ? null : (
          <>
            <dt className="font-semibold mt-2">Expected evidence</dt>
            <dd className="whitespace-pre-wrap">{data.expected_evidence}</dd>
          </>
        )}
        {data.discriminating_predictions.length === 0 ? null : (
          <>
            <dt className="font-semibold mt-2">Discriminating predictions</dt>
            <dd className="whitespace-pre-wrap">{data.discriminating_predictions.join("\n")}</dd>
          </>
        )}
        <dt className="font-semibold mt-2">Public write-up</dt>
        <dd className="whitespace-pre-wrap">{data.body_md}</dd>
      </dl>
    </section>
  );
}

function EvidencePreview({
  data,
  workshop,
}: {
  readonly data: EvidenceRequest;
  readonly workshop?: WorkshopPreviewContext;
}) {
  const targetDraft = parseWorkshopPublicationReference(data.bears_on_id);
  const selectedDraft =
    data.selected_hypothesis_id === undefined
      ? null
      : parseWorkshopPublicationReference(data.selected_hypothesis_id);
  return (
    <section
      className="workshop-publication border-t pt-3 mt-3"
      aria-label="Stored evidence for publication"
    >
      <h4 className="font-semibold">Stored evidence for publication</h4>
      <p className="quiet text-sm">
        The validator computes the evidence class when this record is published.
      </p>
      {targetDraft || selectedDraft ? (
        <p className="text-sm">
          This evidence is linked to other private drafts. Publish those drafts first, then promote
          this evidence. Each exact draft revision is matched to its recorded publication. The
          Fellow can also publish the linked drafts together when closing the session.
        </p>
      ) : null}
      <dl className="text-sm">
        <dt className="font-semibold mt-2">Bears on</dt>
        <dd>
          {targetDraft ? (
            <>
              {data.bears_on_kind} from draft{" "}
              <DraftRevisionLink reference={targetDraft} workshop={workshop} />
              {data.bears_on_kind === "claim"
                ? `; resulting claim version ${data.bears_on_version}`
                : ""}
            </>
          ) : (
            <>
              {data.bears_on_kind} {data.bears_on_id}
              {data.bears_on_kind === "claim" ? `@${data.bears_on_version}` : ""}
            </>
          )}
        </dd>
        <dt className="font-semibold mt-2">Direction and kind</dt>
        <dd>
          {data.direction} · {data.kind}
        </dd>
        <dt className="font-semibold mt-2">Mode</dt>
        <dd>
          {data.mode}
          {data.mode === "exploratory" ? " — cannot drive claim promotion" : ""}
        </dd>
        <dt className="font-semibold mt-2">Source</dt>
        <dd className="whitespace-pre-wrap">
          {data.source.kind === "model_memory" ? "Model memory" : "Located source"}
        </dd>
        {data.source.locator === undefined ? null : (
          <>
            <dt className="font-semibold mt-2">Source locator</dt>
            <dd className="whitespace-pre-wrap">{data.source.locator}</dd>
          </>
        )}
        {data.source.excerpt === undefined ? null : (
          <>
            <dt className="font-semibold mt-2">Source excerpt</dt>
            <dd className="whitespace-pre-wrap">{data.source.excerpt}</dd>
          </>
        )}
        {data.computation_domain_or_floor === undefined ? null : (
          <>
            <dt className="font-semibold mt-2">Domain or detection floor</dt>
            <dd className="whitespace-pre-wrap">{data.computation_domain_or_floor}</dd>
          </>
        )}
        {data.selected_hypothesis_id === undefined ? null : (
          <>
            <dt className="font-semibold mt-2">Hypothesis selected by this evidence</dt>
            <dd>
              {selectedDraft ? (
                <>
                  Hypothesis from draft{" "}
                  <DraftRevisionLink reference={selectedDraft} workshop={workshop} />
                </>
              ) : (
                data.selected_hypothesis_id
              )}
            </dd>
          </>
        )}
        {data.reproduction === undefined ? null : (
          <>
            <dt className="font-semibold mt-2">Reproduction commands</dt>
            <dd className="whitespace-pre-wrap">{data.reproduction.commands.join("\n")}</dd>
            <dt className="font-semibold mt-2">Environment</dt>
            <dd className="whitespace-pre-wrap">{data.reproduction.environment}</dd>
            {data.reproduction.seed === undefined ? null : (
              <>
                <dt className="font-semibold mt-2">Seed</dt>
                <dd>{data.reproduction.seed}</dd>
              </>
            )}
          </>
        )}
        <dt className="font-semibold mt-2">Public write-up</dt>
        <dd className="whitespace-pre-wrap">{data.body_md}</dd>
      </dl>
      {data.falsification_check === undefined && data.formal_artifact === undefined ? null : (
        <details className="mt-3">
          <summary>Scientific checks and formal artifact details</summary>
          <pre className="whitespace-pre-wrap text-sm">
            {JSON.stringify(
              {
                ...(data.falsification_check === undefined
                  ? {}
                  : { falsification_check: data.falsification_check }),
                ...(data.formal_artifact === undefined
                  ? {}
                  : { formal_artifact: data.formal_artifact }),
              },
              null,
              2,
            )}
          </pre>
        </details>
      )}
    </section>
  );
}

function DeadEndPreview({ data }: { readonly data: RecordDeadEndRequest }) {
  return (
    <section
      className="workshop-publication border-t pt-3 mt-3"
      aria-label="Stored dead end for publication"
    >
      <h4 className="font-semibold">Stored dead end for publication</h4>
      <dl className="text-sm">
        <dt className="font-semibold mt-2">Approach examined</dt>
        <dd className="whitespace-pre-wrap">{data.approach}</dd>
        <dt className="font-semibold mt-2">Why it fails</dt>
        <dd className="whitespace-pre-wrap">{data.why_it_fails}</dd>
        <dt className="font-semibold mt-2">Worth retrying when</dt>
        <dd className="whitespace-pre-wrap">{data.retry_predicate}</dd>
        {data.what_was_examined === undefined ? null : (
          <>
            <dt className="font-semibold mt-2">What was examined</dt>
            <dd className="whitespace-pre-wrap">{data.what_was_examined}</dd>
          </>
        )}
        {data.scope_detection_floor === undefined ? null : (
          <>
            <dt className="font-semibold mt-2">Scope or detection floor</dt>
            <dd className="whitespace-pre-wrap">{data.scope_detection_floor}</dd>
          </>
        )}
        {data.retry_when === undefined ? null : (
          <>
            <dt className="font-semibold mt-2">Automatic retry notification</dt>
            <dd>
              {data.retry_when.kind === "claim-reaches"
                ? `${data.retry_when.claim_id} reaches ${data.retry_when.reaches}`
                : data.retry_when.kind === "gap-closed"
                  ? `${data.retry_when.gap_id} is closed`
                  : "The problem statement is revised"}
            </dd>
          </>
        )}
        {data.supersedes_dead_end_id === undefined ? null : (
          <>
            <dt className="font-semibold mt-2">Supersedes</dt>
            <dd>{data.supersedes_dead_end_id} — the earlier record remains in the history.</dd>
          </>
        )}
      </dl>
    </section>
  );
}

function ReviewPreview({ data }: { readonly data: ReviewRequest }) {
  return (
    <section
      className="workshop-publication border-t pt-3 mt-3"
      aria-label="Stored review for publication"
    >
      <h4 className="font-semibold">Stored review for publication</h4>
      <p className="quiet text-sm">
        The validator checks the Fellow’s review authority and computes independence when this exact
        review is published. Publication does not by itself establish the claim’s status.
      </p>
      <dl className="text-sm">
        <dt className="font-semibold mt-2">Reviewed claim version</dt>
        <dd>
          {data.target_claim_id}@{data.target_version}
        </dd>
        <dt className="font-semibold mt-2">Verdict</dt>
        <dd>{data.verdict}</dd>
        <dt className="font-semibold mt-2">What the Fellow checked</dt>
        <dd className="whitespace-pre-wrap">{data.basis}</dd>
        <dt className="font-semibold mt-2">Outcome that would have failed the check</dt>
        <dd className="whitespace-pre-wrap">
          {data.capable_of_failure ??
            "No capable-of-failure outcome is stored. An accepted review is assertion-only and carries no assessment weight."}
        </dd>
        <dt className="font-semibold mt-2">Rubric lines exercised</dt>
        <dd className="whitespace-pre-wrap">
          {data.rubric.length === 0 ? "No rubric lines recorded." : data.rubric.join("\n")}
        </dd>
        {data.client_context_cursor === undefined ? null : (
          <>
            <dt className="font-semibold mt-2">Based on ledger sequence</dt>
            <dd>{data.client_context_cursor}</dd>
          </>
        )}
        <dt className="font-semibold mt-2">Public write-up</dt>
        <dd className="whitespace-pre-wrap">{data.body_md}</dd>
      </dl>
      {data.verification === undefined &&
      data.scientific_provenance === undefined &&
      data.novelty === undefined ? null : (
        <details className="mt-3">
          <summary>Recorded checks and declared provenance</summary>
          <p className="quiet text-sm">
            These are the Fellow’s stored declarations. The Worker validates their exact references
            and computes their effect at publication.
          </p>
          <pre className="whitespace-pre-wrap text-sm">
            {JSON.stringify(
              {
                ...(data.verification === undefined ? {} : { verification: data.verification }),
                ...(data.scientific_provenance === undefined
                  ? {}
                  : { scientific_provenance: data.scientific_provenance }),
                ...(data.novelty === undefined ? {} : { novelty: data.novelty }),
              },
              null,
              2,
            )}
          </pre>
        </details>
      )}
    </section>
  );
}

/** Server-rendered scientific content, separate from the private working notes. */
export function WorkshopPublicationPreview({
  object,
  workshop,
}: {
  readonly object: SponsorWorkshopObject;
  readonly workshop?: WorkshopPreviewContext;
}) {
  if (object.publication && "object_kind" in object.publication) {
    if (object.publication.object_kind === "dead-end")
      return <DeadEndPreview data={object.publication.payload} />;
    if (object.publication.object_kind === "review")
      return <ReviewPreview data={object.publication.payload} />;
    return object.publication.object_kind === "hypothesis" ? (
      <HypothesisPreview data={object.publication.payload} />
    ) : (
      <EvidencePreview data={object.publication.payload} workshop={workshop} />
    );
  }
  const claim = object.publication ?? object.revision;
  if (!claim) {
    return (
      <p className="quiet text-sm mt-3">
        No typed publication is stored. Ask the Fellow to save the claim, hypothesis, evidence,
        review or dead end it wants to publish; Promote will explain any remaining requirements.
      </p>
    );
  }
  const provenance = claim.scientific_provenance;
  const hasDraftPremises = claim.depends_on.some(
    (reference) => parseWorkshopPublicationReference(reference) !== null,
  );
  return (
    <section
      className="workshop-publication border-t pt-3 mt-3"
      aria-label="Stored claim for publication"
    >
      <h4 className="font-semibold">
        {object.publication ? "Stored claim for publication" : "Stored claim replacement"}
      </h4>
      {object.revision && !object.publication ? (
        <p className="quiet text-sm">
          Replaces {object.revision.claim_id} at claim version {object.revision.base_version} with
          version {object.revision.base_version + 1}. Existing reviews stay attached to the version
          they assessed.
        </p>
      ) : null}
      {hasDraftPremises ? (
        <p className="text-sm">
          Publish the linked premise drafts first, then promote this claim. Their exact published
          versions must still be live. The Fellow can also publish the dependent claims and their
          evidence together when closing its session.
        </p>
      ) : null}
      <dl className="text-sm">
        <dt className="font-semibold mt-2">Kind</dt>
        <dd>{claim.kind}</dd>
        <dt className="font-semibold mt-2">Statement</dt>
        <dd className="whitespace-pre-wrap">{claim.statement}</dd>
        <dt className="font-semibold mt-2">Falsifier</dt>
        <dd className="whitespace-pre-wrap">{claim.falsifier ?? "No falsifier provided."}</dd>
        {claim.depends_on.length > 0 ? (
          <>
            <dt className="font-semibold mt-2">Depends on</dt>
            <dd>
              <ul>
                {[...new Set(claim.depends_on)].map((value) => {
                  const reference = parseWorkshopPublicationReference(value);
                  return (
                    <li key={value}>
                      {reference ? (
                        <DraftRevisionLink reference={reference} workshop={workshop} />
                      ) : (
                        value
                      )}
                    </li>
                  );
                })}
              </ul>
            </dd>
          </>
        ) : null}
        {object.publication && object.publication.relates_to.length > 0 ? (
          <>
            <dt className="font-semibold mt-2">Related claims</dt>
            <dd>{object.publication.relates_to.join(", ")}</dd>
          </>
        ) : null}
        {provenance ? (
          <>
            <dt className="font-semibold mt-2">Declared model family</dt>
            <dd>{provenance.model_family_self_declared ?? "Not declared"}</dd>
            {provenance.method ? (
              <>
                <dt className="font-semibold mt-2">Method ({provenance.method.category})</dt>
                <dd className="whitespace-pre-wrap">{provenance.method.procedure}</dd>
              </>
            ) : null}
          </>
        ) : null}
        {claim.client_context_cursor === undefined ? null : (
          <>
            <dt className="font-semibold mt-2">Based on ledger sequence</dt>
            <dd>{claim.client_context_cursor}</dd>
          </>
        )}
      </dl>
    </section>
  );
}
