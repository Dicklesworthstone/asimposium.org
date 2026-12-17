import {
  ProblemIdSchema,
  type ScientificExactReferenceTarget,
  type ScientificSearchKind,
  type ScreeningPublicationNotice,
  type SearchKindFilter,
  type SearchResultItem,
  scientificSearchPath,
} from "@asimposium/contracts";
import type { Env } from "../env";
import { hiddenByContentControlSql } from "../krater/public-content";
import { CitationReadError } from "../ledger/citation-read";
import { loadSingleCitation } from "../ledger/citations";
import { ConflictReadError, loadProblemConflicts } from "../ledger/conflicts";
import { loadProblemDeadEnds } from "../ledger/dead-ends";
import { HypothesisReadError } from "../ledger/hypotheses-read";
import { loadPublicHypothesisItem } from "../ledger/hypotheses-service";
import { loadHypothesisEvidenceItem } from "../ledger/hypothesis-evidence-read";
import { ProofGapReadError } from "../ledger/proof-gaps-read";
import { loadProofGaps } from "../ledger/proof-gaps-service";
import { loadProblemQuestions, QuestionReadError } from "../ledger/questions";
import { loadProblemRetractions, RetractionReadError } from "../ledger/retractions";
import { loadDiscoverableSynthesis } from "../ledger/synthesis";
import { SynthesisReadError } from "../ledger/synthesis-read";
import { readPublicClaimSnapshot } from "../sessions/ledger-pack";
import { searchTextSlice } from "./window";

const KIND_EXAMPLES: Readonly<Record<ScientificSearchKind, string>> = {
  hypothesis: "P-EXAMPLE#H-1",
  evidence: "P-EXAMPLE#E-1",
  review: "P-EXAMPLE#R-1",
  gap: "P-EXAMPLE#G-1",
  conflict: "P-EXAMPLE#CF-1",
  citation: "P-EXAMPLE#L-1",
  "dead-end": "P-EXAMPLE#DE-1",
  synthesis: "P-EXAMPLE#SYNTH-1",
  question: "P-EXAMPLE#Q-1",
  retraction: "/r/p/P-EXAMPLE/retractions/R-1",
};

/** Explain exact-citation-only lookup for non-FTS scientific filters without probing existence. */
export function scientificKindExplanation(kind: SearchKindFilter): string | undefined {
  if (!(kind in KIND_EXAMPLES)) return undefined;
  const scientificKind = kind as ScientificSearchKind;
  if (scientificKind === "retraction") {
    return `Use an explicit retraction link such as ${KIND_EXAMPLES.retraction} (short R- references resolve to reviews).`;
  }
  return `Use a problem-scoped ${scientificKind} citation such as ${KIND_EXAMPLES[scientificKind]}, or paste its exact record link.`;
}

function buildScientificItem(
  target: ScientificExactReferenceTarget,
  fields: {
    readonly title: string;
    readonly snippet: string;
    readonly version?: number;
    readonly screeningNotice?: ScreeningPublicationNotice;
  },
): SearchResultItem {
  return {
    kind: target.objectKind,
    id: target.id,
    problem_id: target.problemId,
    url: `https://asimposium.org${scientificSearchPath(target, "human")}`,
    read_url: scientificSearchPath(target, "md"),
    title: fields.title,
    snippet: searchTextSlice(fields.snippet),
    match_type: "exact_reference",
    score_explanation: "exact_scientific_reference",
    ...(fields.version === undefined ? {} : { version: fields.version }),
    ...(fields.screeningNotice === undefined ? {} : { screening_notice: fields.screeningNotice }),
  };
}

async function resolveEvidenceOrReview(
  db: Env["DB"],
  target: ScientificExactReferenceTarget & { readonly objectKind: "evidence" | "review" },
): Promise<SearchResultItem | null> {
  const isEvidence = target.objectKind === "evidence";
  const table = isEvidence ? "evidence" : "reviews";
  const idColumn = isEvidence ? "evidence_id" : "review_id";
  const claimColumn = isEvidence ? "bears_on_id" : "target_claim_id";
  const versionColumn = isEvidence ? "bears_on_version" : "target_version";

  const pinned = await db
    .prepare(
      `SELECT t.${claimColumn} AS claim_id, t.${versionColumn} AS version,
              t.source_seq, COALESCE(?, p.public_seq) AS cursor, p.public_seq, p.unlisted
       FROM ${table} t
       JOIN problems p ON p.id = t.problem_id
         AND p.status <> 'private-draft' AND p.unlisted = 0
         AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}
         AND NOT ${hiddenByContentControlSql("p.id", "p.id")}
       WHERE t.problem_id = ? AND t.${idColumn} = ?
       LIMIT 1`,
    )
    .bind(target.through ?? null, target.problemId, target.id)
    .first<{
      claim_id: string;
      version: number | null;
      source_seq: number;
      cursor: number;
      public_seq: number;
      unlisted: number;
    }>();
  if (
    !pinned ||
    pinned.unlisted === 1 ||
    pinned.cursor < pinned.source_seq ||
    pinned.cursor > pinned.public_seq
  )
    return null;

  if (isEvidence && pinned.version === null) {
    const item = await loadHypothesisEvidenceItem(db, target.problemId, target.id, pinned.cursor);
    if (item === null || item.unlisted || item.face.content === null) return null;
    const withdrawn = item.face.withdrawn ? " (withdrawn)" : "";
    return buildScientificItem(target, {
      title: `${item.face.evidence_id} — evidence on ${item.face.bears_on.id}${withdrawn}`,
      snippet: item.face.content.body_md,
      screeningNotice: item.face.screening_notice,
    });
  }

  if (
    !/^C-[0-9]+$/.test(pinned.claim_id) ||
    pinned.version === null ||
    !Number.isSafeInteger(pinned.version) ||
    pinned.version < 1
  ) {
    return null;
  }

  const snapshot = await readPublicClaimSnapshot(
    db,
    target.problemId,
    pinned.cursor,
    pinned.claim_id,
    pinned.version,
    target.id,
  ).catch((error: unknown) => {
    if (error instanceof ProofGapReadError && error.code !== "unavailable") return null;
    throw error;
  });
  if (snapshot === null) return null;
  if (snapshot.fold.currentVersion !== pinned.version) {
    throw new Error("Claim scientific timeline unavailable");
  }
  const expectedKind = isEvidence ? "claim-evidence" : "claim-review";
  const candidate = snapshot.section.candidates.find(
    (entry) => entry.scope === "ledger" && entry.kind === expectedKind && entry.id === target.id,
  );
  if (!candidate) return null;

  const parsed = JSON.parse(candidate.body) as Record<string, unknown>;
  const text =
    typeof parsed.body_md === "string"
      ? parsed.body_md
      : typeof parsed.body_md_excerpt === "string"
        ? parsed.body_md_excerpt
        : null;
  if (text === null) return null;

  const status = parsed.scientific_status as { withdrawal?: unknown } | undefined;
  const withdrawn = status?.withdrawal === "withdrawn" ? " (withdrawn)" : "";
  const claimRef = `${pinned.claim_id}@${pinned.version}`;
  const title = isEvidence
    ? `${target.id} — evidence on ${claimRef}${withdrawn}`
    : `${target.id} — ${typeof parsed.verdict === "string" ? `${parsed.verdict} ` : ""}review on ${claimRef}${withdrawn}`;
  return buildScientificItem(target, {
    title,
    snippet: text,
    screeningNotice: candidate.screening_notice,
  });
}

/**
 * Resolve one exact scientific citation through its canonical public reader.
 * Callers must already verify the enclosing problem is discoverable (public,
 * listed, not hidden, matching area/status filters) and recheck visibility after
 * hydration. Hidden/redacted/out-of-range targets stay non-enumerating (null);
 * integrity or storage failures rethrow so search fails closed with 503.
 */
export async function resolveScientificExact(
  db: Env["DB"],
  target: ScientificExactReferenceTarget,
): Promise<SearchResultItem | null> {
  const { objectKind, problemId, id, version, through } = target;

  if (objectKind === "hypothesis") {
    try {
      const result = await loadPublicHypothesisItem(
        db,
        problemId,
        id,
        through === undefined ? {} : { through: String(through) },
      );
      if (result === null || result.unlisted) return null;
      const item = result.face.hypotheses[0];
      if (!item || item.content === null || item.status === "unavailable") return null;
      return buildScientificItem(target, {
        title: `${item.hypothesis_id} — ${item.status} hypothesis`,
        snippet: `${item.content.route} — ${item.content.mechanism}`,
        screeningNotice: item.screening_notice,
      });
    } catch (error) {
      if (error instanceof HypothesisReadError && error.code === "CURSOR_INVALID") return null;
      throw error;
    }
  }

  if (objectKind === "evidence" || objectKind === "review") {
    return resolveEvidenceOrReview(db, { ...target, objectKind });
  }

  // Canonical contracts for the remaining seven kinds require ProblemIdSchema.
  if (!ProblemIdSchema.safeParse(problemId).success) return null;

  if (objectKind === "gap") {
    try {
      const result = await loadProofGaps(db, problemId, {
        target: id,
        ...(through === undefined ? {} : { through }),
      });
      if (result.unlisted) return null;
      const item = result.face.gaps[0];
      if (!item || item.content === null || item.status === "unavailable") return null;
      return buildScientificItem(target, {
        title: `${item.gap_id} — ${item.status} proof gap`,
        snippet: item.content.obligation,
        screeningNotice: item.screening_notice,
      });
    } catch (error) {
      if (error instanceof ProofGapReadError && error.code !== "unavailable") return null;
      throw error;
    }
  }

  if (objectKind === "conflict") {
    try {
      const result = await loadProblemConflicts(db, problemId, {
        target: id,
        ...(through === undefined ? {} : { through }),
      });
      if (!result.problem || result.problem.unlisted === 1 || result.target_status === "not-found")
        return null;
      if (result.target_status === "unavailable") throw new ConflictReadError("unavailable");
      const item = result.conflicts[0];
      if (!item) return null;
      return buildScientificItem(target, {
        title: `${item.conflict_id} — ${item.status} conflict`,
        snippet: item.smallest_disagreement,
        screeningNotice: item.screening_notice,
      });
    } catch (error) {
      if (error instanceof ConflictReadError && error.code === "query") return null;
      throw error;
    }
  }

  if (objectKind === "citation") {
    try {
      const selector = version === undefined ? id : `${id}@${version}`;
      const result = await loadSingleCitation(
        db,
        problemId,
        selector,
        through === undefined ? {} : { through },
      );
      if (result === null || result.problem.unlisted === 1) return null;
      const item = result.citation;
      const authors = item.authors.slice(0, 3).join(", ");
      const byline = authors
        ? ` (${authors}${item.year == null ? "" : `, ${item.year}`})`
        : item.year == null
          ? ""
          : ` (${item.year})`;
      const excerpt = item.excerpt ? ` — ${item.excerpt}` : "";
      return buildScientificItem(target, {
        title: searchTextSlice(`${item.citation_id}@${item.version} — ${item.title}`, 0, 240),
        snippet: `${item.title}${byline}${excerpt}`,
        version: item.version,
        screeningNotice: item.screening_notice,
      });
    } catch (error) {
      if (error instanceof CitationReadError && error.code === "CURSOR_INVALID") return null;
      throw error;
    }
  }

  if (objectKind === "dead-end") {
    const result = await loadProblemDeadEnds(db, problemId, {
      target: id,
      includeSuperseded: true,
    });
    if (result.corruptSource) throw new Error("Dead-end source unavailable");
    if (result.items.length !== 1) return null;
    const item = result.items[0];
    if (!item) return null;
    return buildScientificItem(target, {
      title: `${item.dead_end_id} — ${item.superseded_by ? "superseded dead end" : "dead end"}`,
      snippet: `${item.approach} — ${item.why_it_fails}`,
      screeningNotice: item.screening_notice,
    });
  }

  if (objectKind === "synthesis") {
    try {
      const item = await loadDiscoverableSynthesis(db, problemId, id);
      if (!item) return null;
      return buildScientificItem(target, {
        title: `${item.synthesis_id} — synthesis (through #${item.covers_through})`,
        snippet: item.body_md,
        version: 1,
        screeningNotice: item.screening_notice,
      });
    } catch (error) {
      if (error instanceof SynthesisReadError && error.code === "CURSOR_INVALID") return null;
      throw error;
    }
  }

  if (objectKind === "question") {
    try {
      const result = await loadProblemQuestions(db, problemId, {
        target: id,
        ...(through === undefined ? {} : { through }),
      });
      if (!result.problem || result.problem.unlisted === 1 || result.target_status === "not-found")
        return null;
      if (result.target_status === "unavailable")
        throw new QuestionReadError("CONTENT_UNAVAILABLE");
      const item = result.questions[0];
      if (!item) return null;
      return buildScientificItem(target, {
        title: `${item.question_id} — ${item.status} question`,
        snippet: item.body_md,
        screeningNotice: item.screening_notice,
      });
    } catch (error) {
      if (error instanceof QuestionReadError && error.code === "CURSOR_INVALID") return null;
      throw error;
    }
  }

  try {
    const result = await loadProblemRetractions(db, problemId, {
      target: id,
      ...(through === undefined ? {} : { through }),
    });
    if (!result.problem || result.problem.unlisted === 1 || result.target_status === "not-found")
      return null;
    if (result.target_status === "unavailable") throw new RetractionReadError("SOURCE_UNAVAILABLE");
    const item = result.retractions[0];
    if (!item) return null;
    return buildScientificItem(target, {
      title: `${item.retraction_id} — retraction of ${item.target_object}`,
      snippet: item.reason,
      screeningNotice: item.screening_notice,
    });
  } catch (error) {
    if (error instanceof RetractionReadError && error.code === "CURSOR_INVALID") return null;
    throw error;
  }
}
