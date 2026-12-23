/**
 * Removing the text of public objects for good (asimposiumorg-r8l). Hiding can be
 * undone; this cannot. The event keeps its number, author, type, time and digest, so
 * the chain and every checkpoint still verify. This module decides what is text, finds
 * every place that holds it, and builds the one transaction that clears them all. The
 * operator command and the replay after a restore both use it.
 *
 * Nothing in here logs, returns or throws a removed text.
 */
import {
  CONTENT_REMOVAL_MAX_EVENTS,
  CONTENT_REMOVAL_MAX_ROWS,
  type ContentRemovalCategory,
  canonicalJson,
  REMOVED_TEXT_MARKER,
} from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement, R2Bucket } from "@cloudflare/workers-types";
import { reviewCarriesWeight } from "../ledger/review-weight.ts";
import { type AuthoredText, authoredText, isSaidIn, normHash } from "../split/policy.ts";
import { CAS_KEY_PREFIX } from "./cas.ts";
import { claimContentDigest } from "./claim-version.ts";
import { checkedD1Batch, checkedD1Rows, REDACTED_PAYLOAD_JSON } from "./public-content.ts";

type Json = Record<string, unknown>;
const MARK = REMOVED_TEXT_MARKER;
const MARK_SQL = `'${MARK}'`;

/** What a row loses. Nothing outside these columns ever changes. */
interface Clearing {
  /** Text columns that always hold something. */
  readonly text?: readonly string[];
  /** Text columns that may be empty. What was empty stays empty. */
  readonly optional?: readonly string[];
  /** Other columns, each with its value in SQL. */
  readonly other?: Readonly<Record<string, string>>;
}
const clearingSql = ({ text = [], optional = [], other = {} }: Clearing) =>
  [
    ...text.map((column) => `${column} = ${MARK_SQL}`),
    ...optional.map((column) => `${column} = iif(${column} IS NULL, NULL, ${MARK_SQL})`),
    ...Object.entries(other).map(([column, value]) => `${column} = ${value}`),
  ].join(", ");
const clearedColumns = ({ text = [], optional = [], other = {} }: Clearing) => [
  ...text,
  ...optional,
  ...Object.keys(other),
];

export class ContentRemovalError extends Error {
  readonly code: "TOO_LARGE" | "CHANGED_MEANWHILE" | "UNAVAILABLE";
  constructor(code: "TOO_LARGE" | "CHANGED_MEANWHILE" | "UNAVAILABLE") {
    super(`CONTENT_REMOVAL_${code}`);
    this.code = code;
    this.name = "ContentRemovalError";
  }
}

/** One event whose text goes, with its content as it still stands. */
export interface RemovalEvent {
  readonly id: string;
  readonly problemId: string;
  readonly seq: number;
  readonly type: string;
  readonly objectKind: string;
  readonly objectId: string | null;
  readonly objectVersion: number | null;
  readonly payloadSha256: string;
  readonly fellowId: string | null;
  readonly sponsorId: string | null;
  readonly payload: Json;
}

/** What is kept of an event: everything a projection needs except its text. */
export interface RetainedContent {
  readonly payload: Json;
  readonly norm_hash?: string;
  readonly content_digest?: string;
}

/* ------------------------------------------------------------------ text or not */

/** Fields whose value is an id, a time, a digest or a word from a closed list. */
const STRUCTURAL_KEYS: ReadonlySet<string> = new Set([
  "action",
  "admission_mode",
  "author_fellow_id",
  "bears_on_id",
  "bears_on_kind",
  "citation_id",
  "claim_id",
  "closed_by",
  "commentary_id",
  "computed_class",
  "conflict_id",
  "content_digest",
  "coverage_digest",
  "created_at",
  "created_by_fellow_id",
  "dead_end_id",
  "decision",
  "digest",
  "direction",
  "directive_id",
  "disputed_by",
  "event_id",
  "expected_last_event_id",
  "fellow_id",
  "gap_id",
  "hypothesis_id",
  "id",
  "independence_policy",
  "killed_by_evidence_id",
  "kind",
  "lease_id",
  "leased_at",
  "leased_by",
  "leased_until",
  "locator_kind",
  "mode",
  "norm_hash",
  "object_id",
  "object_kind",
  "object_ref",
  "operation",
  "origin",
  "outcome",
  "previous_status",
  "problem_id",
  "publication_event_id",
  "published_by_principal_id",
  "question_id",
  "reaches",
  "recorded_at",
  "resolution_direction",
  "resolved_at",
  "resolved_by_object",
  "retraction_id",
  "retraction_kind",
  "retrieved_at",
  "scope_id",
  "selected_hypothesis_id",
  "session_id",
  "source",
  "source_fellow_id",
  "source_kind",
  "source_provenance",
  "sponsor_id",
  "status",
  "steward_accepted_by",
  "successor_hypothesis_id",
  "supersedes_commentary_id",
  "supersedes_dead_end_id",
  "synthesis_id",
  "target",
  "target_claim_id",
  "target_digest",
  "target_event_id",
  "target_id",
  "target_kind",
  "target_object",
  "target_sponsor_id",
  "tier",
  "updated_at",
  "verdict",
]);
/** Containers whose own fields are judged one by one. */
const CONTAINER_KEYS: ReadonlySet<string> = new Set([
  "admitted_version",
  "claims",
  "dependency_pins",
  "disclosures",
  "governance",
  "problem",
  "publication_review",
  "retry_when",
  "revision_review",
  "source",
  "stewards",
  "target",
]);
/** Who wrote it (Rule A3), and the pins that prove a concession. Never text. */
const VERBATIM_KEYS: ReadonlySet<string> = new Set([
  "acting_principal",
  "concession",
  "scientific_author",
]);
const STRUCTURAL_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:@/#+-]{0,199}(?![\s\S])/;
const FLAG_VALUE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?![\s\S])/;
/** What the server noted about a source, `p8_model_memory_caps_at_assertion` for one. */
const COERCION_FLAG = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*(?![\s\S])/;
const OBJECT_REFERENCE = /^(?:P-[A-Z0-9-]+\/)?[A-Z]+-[A-Z0-9]+(?:@[0-9]+)?(?![\s\S])/;
const DIGEST = /^(?:sha256:)?[0-9a-f]{64}(?![\s\S])/;
const LOW_SUBSTANCE = "low-substance-dead-end";
/** The rubric values that say what a review found, not why (ledger/review-weight.ts). */
const FINDINGS: ReadonlySet<unknown> = new Set(["statement-defect", "statement-fails-review"]);

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The "norm hash" of a citation is its address or title in plain words, no digest. */
const isStructural = (key: string, value: string): boolean =>
  key === "norm_hash"
    ? DIGEST.test(value)
    : STRUCTURAL_KEYS.has(key) && STRUCTURAL_VALUE.test(value);

function collectTexts(value: unknown, texts: Set<string>): void {
  if (typeof value === "string") texts.add(value);
  else if (Array.isArray(value)) for (const item of value) collectTexts(item, texts);
  else if (isObject(value))
    for (const [key, item] of Object.entries(value))
      if (typeof item !== "string" || !isStructural(key, item)) collectTexts(item, texts);
}

/** The same shape with every string replaced, for values a reader needs non-empty. */
export function blankText(value: unknown): unknown {
  if (typeof value === "string") return MARK;
  if (Array.isArray(value)) return value.slice(0, 1).map(blankText);
  if (isObject(value))
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, blankText(item)]));
  return value;
}

function keepStructure(value: Json, texts: Set<string>): Json {
  const kept: Json = {};
  for (const [key, item] of Object.entries(value)) {
    if (VERBATIM_KEYS.has(key) || item === null || ["number", "boolean"].includes(typeof item)) {
      kept[key] = item;
    } else if (typeof item === "string") {
      const structural = isStructural(key, item);
      if (!structural) texts.add(item);
      kept[key] = structural ? item : MARK;
    } else if (CONTAINER_KEYS.has(key)) {
      const inner = (part: unknown) => (isObject(part) ? keepStructure(part, texts) : null);
      kept[key] = Array.isArray(item) ? item.map(inner) : inner(item);
    } else if (key === "famous_guardrail" || key === "resolution_no_claim_boundary") {
      // The guard still binds after its wording is gone, so it may not vanish.
      collectTexts(item, texts);
      kept[key] = blankText(item);
    } else if (Array.isArray(item)) {
      const allowed =
        key === "coercion_flags" || key === "areas"
          ? (part: unknown) =>
              typeof part === "string" && (key === "areas" ? FLAG_VALUE : COERCION_FLAG).test(part)
          : key === "rubric"
            ? (part: unknown) => FINDINGS.has(part)
            : key === "target_refs"
              ? (part: unknown) => typeof part === "string" && OBJECT_REFERENCE.test(part)
              : () => false;
      for (const part of item) if (!allowed(part)) collectTexts(part, texts);
      kept[key] = item.filter(allowed);
    } else {
      collectTexts(item, texts);
      kept[key] = {};
    }
  }
  return kept;
}

/** Split one payload into what stays and the texts that go. */
export function splitContent(type: string, payload: Json): { kept: Json; texts: Set<string> } {
  const texts = new Set<string>();
  const kept = keepStructure(payload, texts);
  if (type === "review.created") {
    // A review that carried weight must keep it and an empty one must stay empty:
    // no standing may rise or fall because a wording is gone.
    const weighty = reviewCarriesWeight({
      basis: payload.basis,
      capableOfFailure: payload.capable_of_failure,
      bodyMd: payload.body_md,
    });
    if ("capable_of_failure" in payload) kept.capable_of_failure = weighty ? MARK : null;
    kept.rubric = Array.isArray(kept.rubric) ? kept.rubric : [];
  }
  if (type === "dead_end.recorded" && JSON.stringify(payload).includes(LOW_SUBSTANCE))
    kept.flags = [LOW_SUBSTANCE];
  if (type === "citation.recorded" || type === "citation.corrected")
    kept.norm_hash = `citation:removed:${payload.citation_id}@${Number(payload.version ?? 1)}`;
  return { kept, texts };
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** What a projection is rebuilt from once the text is gone. Digests are taken now,
 * because nothing can compute them later. */
export async function retainContent(type: string, payload: Json): Promise<RetainedContent> {
  const { kept } = splitContent(type, payload);
  const statement = payload.statement;
  if ((type === "claim.created" || type === "claim.revised") && typeof statement === "string") {
    const falsifier = typeof payload.falsifier === "string" ? payload.falsifier : null;
    return {
      payload: kept,
      norm_hash: await normHash(statement),
      content_digest: await claimContentDigest(
        { kind: String(payload.kind), statement, falsifier },
        sha256Hex,
      ),
    };
  }
  const problem = payload.problem;
  if (isObject(problem) && typeof problem.statement === "string")
    return { payload: kept, norm_hash: await normHash(problem.statement) };
  return { payload: kept };
}

/** True when the event holds text at all. A lease release or a relation does not. */
export function holdsText(type: string, payload: Json): boolean {
  return splitContent(type, payload).texts.size > 0;
}

/** Screening cases: the text itself, and what stood next to somebody else's text. */
const SCREENING_CASES = [
  { cases: "screening_cases", appeals: "screening_case_appeals", author: "fellow_id" },
  {
    cases: "sponsor_screening_cases",
    appeals: "sponsor_screening_case_appeals",
    author: "sponsor_id",
  },
] as const;

const jsonRows = async <T>(statement: D1PreparedStatement): Promise<T[]> =>
  checkedD1Rows(await statement.all<T>(), "CONTENT_REMOVAL_READ_UNAVAILABLE");

/* ------------------------------------------------------------ what to search for */

/** Shorter texts are too common to look for, and too easy to guess from a digest. */
const WHOLE_FIELD_CHARS = 24;
const SENTENCE_CHARS = 40;
const MAX_FIELDS = 240;
const MAX_SENTENCES = 40;

/** A text as it stands in a column, inside JSON, and inside JSON inside JSON. */
function spellings(text: string): string[] {
  const once = JSON.stringify(text).slice(1, -1);
  return [...new Set([text, once, JSON.stringify(once).slice(1, -1)])];
}

/** Whole fields first, then their longest sentences, which find partial copies. One
 * coined word, such as constructed-counterexample, is a term that many use: finding it
 * elsewhere does not make a copy. */
function searchTerms(texts: ReadonlySet<string>): string[] {
  const fields = [...texts]
    .map((text) => text.trim())
    .filter((text) => text.length >= WHOLE_FIELD_CHARS && text !== MARK && !FLAG_VALUE.test(text));
  if (fields.length > MAX_FIELDS) throw new ContentRemovalError("TOO_LARGE");
  const sentences = fields
    .flatMap((text) => text.split(/\n+|(?<=[.!?])\s+/))
    .map((text) => text.trim())
    .filter((text) => text.length >= SENTENCE_CHARS)
    .sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  const terms = new Set(fields);
  for (const sentence of new Set(sentences)) {
    if (terms.size >= fields.length + MAX_SENTENCES) break;
    terms.add(sentence);
  }
  return [...new Set([...terms].flatMap(spellings))];
}

/* -------------------------------------------------- a removed text is sent again */

/** Digests by which one removed text is known again after its words are gone: of the
 * whole, and of the parts that an author wrote. */
export interface TextDigests {
  readonly whole: string;
  readonly parts: readonly string[];
}

/** Digests of the texts that are long enough for a removal to know them again. */
const longDigests = async (texts: Iterable<string>): Promise<string[]> =>
  Promise.all(
    [...new Set(texts)].filter((text) => text.length >= WHOLE_FIELD_CHARS).map(sha256Hex),
  );

/** What a removal keeps to know its texts again. A short text could be guessed from
 * its digest and is left out. So a text whose parts are all short is known only as a
 * whole, and a text that is short itself is not known again at all. */
export async function removedTextDigests(texts: Iterable<string>): Promise<TextDigests[]> {
  const digests = new Map<string, TextDigests>();
  for (const text of texts) {
    const said = authoredText(text);
    if (text === MARK || said.whole.length < WHOLE_FIELD_CHARS) continue;
    const whole = await sha256Hex(said.whole);
    const parts = await longDigests(said.values.flatMap(({ paragraphs }) => paragraphs));
    digests.set(whole, { whole, parts: parts.filter((part) => part !== whole).sort() });
  }
  return [...digests.values()].sort((a, b) => (a.whole < b.whole ? -1 : 1));
}

/** The removed text is said again, whatever else stands there. */
const isKnownIn = ({ whole, parts }: TextDigests, digests: ReadonlySet<string>): boolean =>
  digests.has(whole) || (parts.length > 0 && parts.every((part) => digests.has(part)));

/** Newer decisions of a person that are compared. With more, the text stays held. */
const MAX_NEWER_RELEASES = 200;
const PERSONS_RELEASES = SCREENING_CASES.map(
  ({ cases, appeals }) => `SELECT
      coalesce(json_extract(c.contextual_input_json, '$.current_candidate.statement'),
        json_extract(c.candidate_json, '$.statement')) AS statement,
      coalesce(json_extract(c.contextual_input_json, '$.current_candidate.falsifier'),
        json_extract(c.candidate_json, '$.falsifier')) AS falsifier,
      coalesce(a.decided_at, c.decided_at) AS released_at
    FROM ${cases} c LEFT JOIN ${appeals} a ON a.case_id = c.case_id AND a.state = 'released'
    WHERE (c.state = 'released' AND c.decided_by <> ?2)
      OR (c.state = 'rejected' AND a.decided_by <> ?2)`,
).join(" UNION ALL ");

/**
 * True when an operator removed a text of this statement for good and no person has
 * released it since. It binds every author on every problem: a text that endangers
 * somebody does not become harmless when another account sends it. The removal and the
 * releases are decisions of persons, and the newest one counts. A screen that passes
 * the text, or a hold that ended because an outage was over, is no such decision.
 */
export async function removedTextNeedsPerson(
  db: D1Database,
  sent: AuthoredText,
  automaton: string,
): Promise<boolean> {
  const digests = await longDigests(sent.all);
  const rows = await jsonRows<{
    removal_id: string;
    text_no: number;
    text_digest: string;
    is_whole: number;
    removed_at: string;
  }>(
    db
      .prepare(
        `SELECT t.removal_id, t.text_no, t.text_digest, t.is_whole, r.created_at AS removed_at
           FROM (SELECT DISTINCT removal_id, text_no FROM content_removed_texts
                  WHERE text_digest IN (SELECT value FROM json_each(?))) known
           JOIN content_removed_texts t
             ON t.removal_id = known.removal_id AND t.text_no = known.text_no
           JOIN content_removals r ON r.removal_id = t.removal_id`,
      )
      .bind(JSON.stringify(digests)),
  );
  const known = new Map<string, { whole: string; parts: string[]; removedAt: string }>();
  for (const row of rows) {
    const key = `${row.removal_id}/${row.text_no}`;
    const text = known.get(key) ?? { whole: "", parts: [], removedAt: row.removed_at };
    if (row.is_whole === 1) text.whole = row.text_digest;
    else text.parts.push(row.text_digest);
    known.set(key, text);
  }
  const sentDigests = new Set(digests);
  const removed = [...known.values()].filter((text) => isKnownIn(text, sentDigests));
  const oldest = removed.map(({ removedAt }) => removedAt).sort()[0];
  if (oldest === undefined) return false;
  const releases = await jsonRows<{
    statement: string | null;
    falsifier: string | null;
    released_at: string;
  }>(
    db
      .prepare(
        `SELECT statement, falsifier, released_at FROM (${PERSONS_RELEASES}) WHERE released_at > ?1
          ORDER BY released_at DESC LIMIT ${MAX_NEWER_RELEASES}`,
      )
      .bind(oldest, automaton),
  );
  const released: { at: string; digests: ReadonlySet<string> }[] = [];
  for (const { statement, falsifier, released_at: at } of releases) {
    if (statement === null) continue;
    const read = authoredText(statement, falsifier);
    // The person read these words, and nothing that is missing here.
    if (isSaidIn(read, sent)) released.push({ at, digests: new Set(await longDigests(read.all)) });
  }
  return removed.some(
    (text) =>
      !released.some(({ at, digests: said }) => at > text.removedAt && isKnownIn(text, said)),
  );
}

/* ------------------------------------------- the object's own rows in the ledger */

interface OwnRows {
  readonly table: string;
  /** The row's name in the answer and in every trigger of migration 0191. */
  readonly key: string;
  /** How an event names the row. */
  readonly match: string;
  /** What goes, or null when the whole row is a copy and is deleted. */
  readonly set: Clearing | null;
}

const retainedOf = (type: string, table: string, id: string, path: string) =>
  `(SELECT json_extract(kept.retained_json, '$.payload.${path}')
    FROM events source JOIN content_redactions kept ON kept.event_id = source.id
    WHERE source.problem_id = ${table}.problem_id AND source.object_id = ${table}.${id}
      AND source.type = '${type}')`;

const CITATION_TEXT: Clearing = {
  text: ["title"],
  optional: ["locator", "canonical_locator", "excerpt"],
  other: {
    authors_json: "'[]'",
    norm_hash: "'citation:removed:' || citation_id || '@' || version",
  },
};

/** Every ledger table with text, by the kind of event that writes it. */
const OWN_ROWS = {
  claims: {
    table: "claims",
    key: "problem_id || '/' || id",
    match: "problem_id || '/' || id || '#' || source_seq",
    set: { text: ["statement"] },
  },
  claim_versions: {
    table: "claim_versions",
    key: "problem_id || '/' || claim_id || '/' || version",
    match: "problem_id || '/' || claim_id || '/' || version",
    set: { text: ["statement"], optional: ["falsifier"] },
  },
  public_claim_fts: {
    table: "public_claim_fts",
    key: "problem_id || '/' || claim_id",
    match: `problem_id || '/' || claim_id || '#' || (SELECT current.source_seq FROM claims current
      WHERE current.problem_id = public_claim_fts.problem_id AND current.id = public_claim_fts.claim_id)`,
    set: null,
  },
  public_claim_embeddings: {
    table: "public_claim_embeddings",
    key: "problem_id || '/' || claim_id || '/' || version",
    match: "event_id",
    set: null,
  },
  reviews: {
    table: "reviews",
    key: "problem_id || '/' || review_id",
    match: "problem_id || '/' || review_id",
    set: {
      text: ["basis", "body_md"],
      other: {
        capable_of_failure: retainedOf(
          "review.created",
          "reviews",
          "review_id",
          "capable_of_failure",
        ),
        rubric_json: `coalesce(${retainedOf("review.created", "reviews", "review_id", "rubric")}, '[]')`,
      },
    },
  },
  evidence: {
    table: "evidence",
    key: "problem_id || '/' || evidence_id",
    match: "problem_id || '/' || evidence_id",
    set: {
      text: ["body_md"],
      optional: ["locator", "excerpt", "computation_domain_or_floor"],
      other: { reproduction_json: "iif(reproduction_json IS NULL, NULL, '{}')" },
    },
  },
  hypotheses: {
    table: "hypotheses",
    key: "problem_id || '/' || hypothesis_id",
    match: "problem_id || '/' || hypothesis_id",
    set: {
      text: ["route", "mechanism", "falsifier", "body_md"],
      optional: ["expected_evidence"],
      other: {
        discriminating_predictions_json: "iif(discriminating_predictions_json IS NULL, NULL, '[]')",
      },
    },
  },
  hypothesis_kill: {
    table: "hypotheses",
    key: "problem_id || '/' || hypothesis_id",
    match: "kill_event_id",
    set: { optional: ["kill_reason"] },
  },
  dead_ends: {
    table: "dead_ends",
    key: "problem_id || '/' || dead_end_id",
    match: "problem_id || '/' || dead_end_id",
    set: {
      text: ["approach", "why_it_fails", "retry_predicate"],
      optional: ["what_was_examined", "scope_detection_floor"],
    },
  },
  questions: {
    table: "questions",
    key: "problem_id || '/' || question_id",
    match: "problem_id || '/' || question_id",
    set: {
      text: ["body_md"],
      optional: ["blocking"],
      other: {
        target_refs_json: `coalesce(${retainedOf("question.asked", "questions", "question_id", "target_refs")}, '[]')`,
      },
    },
  },
  retractions: {
    table: "retractions",
    key: "problem_id || '/' || retraction_id",
    match: "problem_id || '/' || retraction_id",
    set: { text: ["reason"] },
  },
  citations: {
    table: "citations",
    key: "problem_id || '/' || citation_id",
    match: "problem_id || '#' || seq",
    set: CITATION_TEXT,
  },
  citation_versions: {
    table: "citation_versions",
    key: "problem_id || '/' || citation_id || '/' || version",
    match: "problem_id || '#' || seq",
    set: CITATION_TEXT,
  },
  proof_gaps: {
    table: "proof_gaps",
    key: "problem_id || '/' || gap_id",
    match: "problem_id || '/' || gap_id",
    set: { text: ["obligation", "closes_what"] },
  },
  conflicts: {
    table: "conflicts",
    key: "problem_id || '/' || conflict_id",
    match: "problem_id || '/' || conflict_id",
    set: {
      text: [
        "aligned_definitions",
        "aligned_scope",
        "aligned_quantifiers",
        "smallest_disagreement",
      ],
      other: { agreed_facts_json: "'[]'", discriminating_tests_json: "'[]'" },
    },
  },
  conflict_resolution: {
    table: "conflicts",
    key: "problem_id || '/' || conflict_id",
    match: "problem_id || '/' || conflict_id",
    set: { optional: ["resolution"] },
  },
  syntheses: {
    table: "syntheses",
    key: "problem_id || '/' || synthesis_id",
    match: "problem_id || '/' || synthesis_id",
    set: { text: ["body_md"], other: { anchors_json: "'[]'", omitted_json: "'[]'" } },
  },
  problem_statement_versions: {
    table: "problem_statement_versions",
    key: "problem_id || '/' || version",
    match: "problem_id || '/' || version",
    set: {
      text: ["statement", "falsifier", "motivation"],
      optional: ["scope", "out_of_scope", "success_criteria", "distinct_because"],
    },
  },
  problem_statement_reviews: {
    table: "problem_statement_reviews",
    key: "problem_id || '/' || version || '/' || reviewer_fellow_id",
    match: "problem_id || '/' || version || '/' || reviewer_fellow_id",
    set: { text: ["basis"] },
  },
  problem_commentaries: {
    table: "problem_commentaries",
    key: "id",
    match: "event_id",
    set: { optional: ["body"], other: { relates_to_json: "'[]'" } },
  },
  directive_disclosure_records: {
    table: "directive_disclosure_records",
    key: "event_id",
    match: "event_id",
    set: { other: { public_payload_json: `'{"removed":true}'` } },
  },
  leases: {
    table: "leases",
    key: "lease_id",
    match: "lease_id",
    set: { text: ["objective", "deliverable"] },
  },
  lease_challenge: {
    table: "leases",
    key: "lease_id",
    match: "lease_id",
    set: { optional: ["challenge_reason"] },
  },
} as const satisfies Record<string, OwnRows>;
type OwnRowsName = keyof typeof OWN_ROWS;

/** The rows one event wrote. Leases share the ids of the object they hold, so the
 * type of the event decides, never the object alone. */
function ownRowsOf(event: RemovalEvent): [OwnRowsName, string][] {
  const { problemId, objectId, objectVersion, payload, id, seq } = event;
  const named = (key: string) => String(payload[key] ?? objectId);
  switch (event.type) {
    case "claim.created":
    case "claim.revised":
      return [
        ["claims", `${problemId}/${objectId}#${seq}`],
        ["claim_versions", `${problemId}/${objectId}/${objectVersion}`],
        ["public_claim_fts", `${problemId}/${objectId}#${seq}`],
        ["public_claim_embeddings", id],
      ];
    case "review.created":
      return [["reviews", `${problemId}/${objectId}`]];
    case "evidence.created":
      return [["evidence", `${problemId}/${objectId}`]];
    case "hypothesis.created":
      return [["hypotheses", `${problemId}/${objectId}`]];
    case "hypothesis.killed":
      return [["hypothesis_kill", id]];
    case "dead_end.recorded":
      return [["dead_ends", `${problemId}/${named("dead_end_id")}`]];
    case "question.asked":
      return [["questions", `${problemId}/${named("question_id")}`]];
    case "object.retracted":
      return [["retractions", `${problemId}/${named("retraction_id")}`]];
    case "citation.recorded":
    case "citation.corrected":
      return [
        ["citations", `${problemId}#${seq}`],
        ["citation_versions", `${problemId}#${seq}`],
      ];
    case "gap.filed":
      return [["proof_gaps", `${problemId}/${objectId}`]];
    case "conflict.normalized":
      return [["conflicts", `${problemId}/${named("conflict_id")}`]];
    case "conflict.resolved":
      return [["conflict_resolution", `${problemId}/${named("conflict_id")}`]];
    case "synthesis.created":
      return [["syntheses", `${problemId}/${objectId}`]];
    case "problem.admitted":
    case "problem.statement-revised":
      return [["problem_statement_versions", `${problemId}/${objectVersion}`]];
    case "problem.statement-reviewed":
      return [
        [
          "problem_statement_reviews",
          `${problemId}/${Number(payload.statement_version ?? objectVersion)}/${event.fellowId}`,
        ],
      ];
    case "commentary.posted":
    case "commentary.superseded":
      return [["problem_commentaries", id]];
    case "directive.disclosure-recorded":
      return [["directive_disclosure_records", id]];
    case "lease.acquired":
    case "question.leased":
      return [["leases", String(payload.lease_id)]];
    case "lease.challenged":
      return [["lease_challenge", String(payload.lease_id)]];
    default:
      return [];
  }
}

/* ------------------------------------------------------- the author's own copies */

const REMOVED_EVENTS = "(SELECT value FROM json_each(?2))";
const OWNERS = "(SELECT value FROM json_each(?3))";

interface PrivateCopy {
  readonly key: string;
  /** Rows that belong to a removed event whatever they say. */
  readonly linked: string;
  /** Rows of the same Fellow or sponsor, if they hold a removed text. */
  readonly own: string;
  readonly set: Clearing;
}

/** The publication a saved revision became: the next published one of its draft. */
const publicationOf = (table: string, version: string) =>
  `(SELECT later.publication_event_id FROM workshop_revisions later
    WHERE later.workshop_id = ${table}.workshop_id AND later.version >= ${table}.${version}
      AND later.publication_event_id IS NOT NULL ORDER BY later.version LIMIT 1)`;
const workshopCopy = (table: string, version: string, key: string): PrivateCopy => ({
  key,
  linked: `${publicationOf(table, version)} IN ${REMOVED_EVENTS}`,
  // The source of an object that is still public goes together with that object.
  own: `fellow_id IN ${OWNERS} AND ${publicationOf(table, version)} IS NULL`,
  set: {
    text: ["title", "body_md"],
    other: {
      relates_to_json: "'[]'",
      cas_hash: "NULL",
      ledger_intent_json: "NULL",
      revision_json: "NULL",
      publication_json: "NULL",
    },
  },
});

const PRIVATE_COPIES: Readonly<Record<string, PrivateCopy>> = {
  workshop_revisions: workshopCopy(
    "workshop_revisions",
    "version",
    "workshop_id || '/' || version",
  ),
  workshop_objects: workshopCopy("workshop_objects", "current_version", "workshop_id"),
  problem_statement_proposals: {
    key: "proposal_id",
    linked: `accepted_event_id IN ${REMOVED_EVENTS}`,
    own: `(fellow_id IN ${OWNERS} OR sponsor_id IN ${OWNERS})`,
    set: { other: { payload_json: `'{"removed":true}'` } },
  },
  sponsor_problem_briefs: {
    key: "id",
    linked: "0",
    own: `sponsor_id IN ${OWNERS}`,
    set: {
      text: ["title", "statement", "falsifier", "motivation"],
      optional: ["scope", "out_of_scope", "success_criteria"],
      other: { famous_guardrail: "NULL" },
    },
  },
  synthesis_drafts: {
    key: "synthesis_id",
    linked: `published_event_id IN ${REMOVED_EVENTS}`,
    own: `author_fellow_id IN ${OWNERS} AND published_event_id IS NULL`,
    set: {
      text: ["body_md", "selection_policy"],
      other: { anchors_json: "'[]'", omitted_json: "'[]'", closing_resolution_json: "NULL" },
    },
  },
  // Every pinned claim is copied here in full, those of other people too. Without the
  // copy nobody can check the declaration any more, so it stops counting.
  directive_disclosure_targets: {
    key: "problem_id || '/' || claim_id || '/' || claim_version",
    linked: `EXISTS (SELECT 1 FROM json_each(directive_disclosure_targets.lineage_json, '$.pins') pin
      WHERE json_extract(pin.value, '$.event_id') IN ${REMOVED_EVENTS})`,
    own: "0",
    set: {
      other: {
        invalidated: "1",
        lineage_json: `json_set(lineage_json, '$.pins', (
          SELECT json_group_array(json(json_set(pin.value, '$.payload_json', ${MARK_SQL})))
            FROM json_each(directive_disclosure_targets.lineage_json, '$.pins') pin))`,
      },
    },
  },
  sessions: {
    key: "session_id",
    linked: "0",
    own: `fellow_id IN ${OWNERS}`,
    set: { optional: ["handback"] },
  },
};

const CASE_CANDIDATE = `candidate_json || char(10) ||
  coalesce(json_extract(contextual_input_json, '$.current_candidate'), '')`;
const CASE_CONTEXT = "coalesce(json_extract(contextual_input_json, '$.context'), '')";

/* -------------------------------------------------------------- the whole search */

/** Not searched: the removal's own records hold no text, the search indexes are
 * rebuilt from a searched table, and the last ones are not the site's. */
const UNSEARCHED: ReadonlySet<string> = new Set([
  "content_redaction_files",
  "content_redaction_rows",
  "content_redactions",
  "content_removals",
  "content_removed_texts",
  "private_workshop_search",
  "d1_migrations",
]);
/** Both columns of a case that repeat a text. They follow rules of their own below. */
const CASE_TEXT = ["candidate_json", "contextual_input_json"];
const SCREENING_TABLES: ReadonlySet<string> = new Set(SCREENING_CASES.map(({ cases }) => cases));

const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
const TERMS = "WITH terms(term) AS MATERIALIZED (SELECT value FROM json_each(?1))";
const holds = (expressions: readonly string[]) =>
  expressions.length === 0
    ? "0"
    : `EXISTS (SELECT 1 FROM terms WHERE ${expressions.map((e) => `instr(${e}, term) > 0`).join(" OR ")})`;
const columnsHold = (columns: readonly string[]) => holds(columns.map(identifier));

interface SearchedTable {
  readonly name: string;
  readonly key: string;
  readonly columns: readonly string[];
}

/** Every table of the database with its text columns, read from the database itself:
 * a table added later is searched without anybody remembering this file. */
async function searchedTables(db: D1Database): Promise<SearchedTable[]> {
  const err = "CONTENT_REMOVAL_SCHEMA_UNAVAILABLE";
  const roster = checkedD1Rows(
    await db.prepare("PRAGMA table_list").all<{ schema: string; name: string; type: string }>(),
    err,
  ).filter(
    ({ schema, name, type }) =>
      schema === "main" &&
      (type === "table" || type === "virtual") &&
      !name.startsWith("sqlite_") &&
      !name.startsWith("_cf_") &&
      !UNSEARCHED.has(name),
  );
  const described = checkedD1Batch(
    await db.batch(roster.map(({ name }) => db.prepare(`PRAGMA table_xinfo(${identifier(name)})`))),
    roster.length,
  );
  const ownKeys = new Map<string, string>(
    Object.values(OWN_ROWS).map(({ table, key }) => [table, key]),
  );
  return roster.flatMap(({ name }, index) => {
    const columns = (described[index]?.results ?? []) as {
      name: string;
      type: string;
      pk: number;
      hidden: number;
    }[];
    if (columns.length === 0) throw new ContentRemovalError("UNAVAILABLE");
    const text = columns
      .filter(
        ({ name: column, type, hidden }) =>
          hidden !== 1 &&
          !/INT|REAL|BLOB/i.test(type) &&
          column !== name &&
          column !== "rank" &&
          !(SCREENING_TABLES.has(name) && CASE_TEXT.includes(column)),
      )
      .map((column) => column.name);
    const primary = columns
      .filter(({ pk }) => pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => identifier(column.name));
    const key = SCREENING_TABLES.has(name)
      ? "case_id || '/notes'"
      : (ownKeys.get(name) ??
        PRIVATE_COPIES[name]?.key ??
        (primary.length === 0 ? "CAST(rowid AS TEXT)" : primary.join(" || '/' || ")));
    return text.length === 0 ? [] : [{ name, key, columns: text }];
  });
}

/* -------------------------------------------------------------------- the plan */

export interface RemovalRow {
  readonly table: string;
  readonly key: string;
}
export interface RemovalFile {
  readonly store: "private" | "public";
  readonly sha256: string;
}
export interface RemovalPlan {
  readonly problemId: string;
  readonly publicSeq: number;
  readonly events: readonly { readonly id: string; readonly retained: RetainedContent }[];
  readonly texts: ReadonlySet<string>;
  readonly cleared: readonly RemovalRow[];
  readonly quoted: readonly (RemovalRow & { readonly targetId: string | null })[];
  readonly files: readonly RemovalFile[];
  readonly terms: readonly string[];
  readonly tables: readonly SearchedTable[];
  readonly own: ReadonlyMap<OwnRowsName, readonly string[]>;
  readonly head: Readonly<Record<string, string | null>>;
  readonly caseContexts: ReadonlySet<string>;
}

/** The problem's own row restates its latest formulation. Fold the log once with the
 * text and once without it: what differs is what has to go. */
async function problemHead(
  db: D1Database,
  problemId: string,
  removed: ReadonlyMap<string, RetainedContent>,
): Promise<Record<string, string | null>> {
  const rows = await jsonRows<{
    id: string;
    type: string;
    payload_json: string;
    redacted_at: string | null;
    retained_json: string | null;
  }>(
    db
      .prepare(
        `SELECT e.id, e.type, c.payload_json, c.redacted_at, kept.retained_json
           FROM events e JOIN event_content c ON c.event_id = e.id
           LEFT JOIN content_redactions kept ON kept.event_id = e.id
          WHERE e.problem_id = ? AND e.object_kind = 'problem' ORDER BY e.seq`,
      )
      .bind(problemId),
  );
  const fold = (without: boolean) => {
    const head: Record<string, string | null> = {};
    for (const row of rows) {
      const retained = removed.get(row.id);
      const payload =
        row.redacted_at !== null
          ? row.retained_json === null
            ? undefined
            : (JSON.parse(row.retained_json) as RetainedContent).payload
          : without && retained !== undefined
            ? retained.payload
            : (JSON.parse(row.payload_json) as Json);
      const problem = payload?.problem;
      if (!isObject(problem)) continue;
      for (const key of ["title", "resolution_summary"] as const)
        if (typeof problem[key] === "string") head[key] = problem[key];
      if (problem.resolution_no_claim_boundary != null)
        head.resolution_no_claim_boundary = JSON.stringify(problem.resolution_no_claim_boundary);
    }
    return head;
  };
  const [before, after] = [fold(false), fold(true)];
  const changed = Object.fromEntries(
    Object.entries(after).filter(([key, value]) => before[key] !== value),
  );
  if (rows.some(({ id, type }) => type === "problem.admitted" && removed.has(id))) {
    const live = await db
      .prepare("SELECT famous_guardrail FROM problems WHERE id = ?")
      .bind(problemId)
      .first<{ famous_guardrail: string | null }>();
    if (live?.famous_guardrail != null)
      changed.famous_guardrail = JSON.stringify(blankText(JSON.parse(live.famous_guardrail)));
  }
  return changed;
}

/** Bodies over one kilobyte lie in R2, and the row holds only their beginning. */
async function spilledCopies(
  db: D1Database,
  bucket: R2Bucket | undefined,
  owners: string,
  terms: readonly string[],
): Promise<Set<string>> {
  const found = new Set<string>();
  if (bucket === undefined || terms.length === 0) return found;
  const hashes = await jsonRows<{ hash: string }>(
    db
      .prepare(
        `SELECT DISTINCT cas_hash AS hash FROM (
           SELECT cas_hash, fellow_id FROM workshop_objects
           UNION SELECT cas_hash, fellow_id FROM workshop_revisions)
         WHERE cas_hash IS NOT NULL AND fellow_id IN (SELECT value FROM json_each(?1))
         ORDER BY cas_hash LIMIT 501`,
      )
      .bind(owners),
  );
  if (hashes.length > 500) throw new ContentRemovalError("TOO_LARGE");
  for (const { hash } of hashes) {
    const body = await bucket.get(CAS_KEY_PREFIX + hash.replace(/^sha256:/, ""));
    const text = body === null ? "" : await body.text();
    if (terms.some((term) => text.includes(term))) found.add(hash);
  }
  return found;
}

/** Find every row that holds a removed text, and decide it. Reads only. */
export async function planContentRemoval(
  db: D1Database,
  events: readonly RemovalEvent[],
  options: {
    /** Private store, to look into bodies that do not fit into a row. */
    readonly bucket?: R2Bucket | undefined;
    /** When an earlier removal is applied to a restored database: what the journal
     * kept of its events, and those that the backup already carried without text. */
    readonly restored?: {
      readonly problemId: string;
      readonly retained: ReadonlyMap<string, RetainedContent>;
      readonly withoutText: readonly string[];
    };
  } = {},
): Promise<RemovalPlan> {
  const { restored } = options;
  const problemId = restored?.problemId ?? events[0]?.problemId;
  if (problemId === undefined || events.length > CONTENT_REMOVAL_MAX_EVENTS)
    throw new ContentRemovalError("TOO_LARGE");
  const texts = new Set<string>();
  const kept = new Map<string, RetainedContent>();
  const matches = new Map<OwnRowsName, string[]>();
  for (const event of events) {
    for (const text of splitContent(event.type, event.payload).texts) texts.add(text);
    kept.set(
      event.id,
      restored?.retained.get(event.id) ?? (await retainContent(event.type, event.payload)),
    );
    for (const [name, match] of ownRowsOf(event))
      matches.set(name, [...(matches.get(name) ?? []), match]);
  }
  const terms = searchTerms(texts);
  const eventIds = JSON.stringify(events.map(({ id }) => id));
  const sponsors = [...new Set(events.flatMap(({ sponsorId }) => sponsorId ?? []))];
  const ownerRows = await jsonRows<{ fellow_id: string }>(
    db
      .prepare(
        "SELECT fellow_id FROM enrollment_fellows WHERE sponsor_id IN (SELECT value FROM json_each(?))",
      )
      .bind(JSON.stringify(sponsors)),
  );
  const owners = JSON.stringify([
    ...new Set([
      ...sponsors,
      ...events.flatMap(({ fellowId }) => fellowId ?? []),
      ...ownerRows.map(({ fellow_id }) => fellow_id),
    ]),
  ]);

  /** Table → row → the columns that go. */
  const cleared = new Map<string, Map<string, Set<string>>>();
  const clear = (table: string, key: string, columns: readonly string[]) => {
    const rows = cleared.get(table) ?? new Map<string, Set<string>>();
    rows.set(key, new Set([...(rows.get(key) ?? []), ...columns]));
    cleared.set(table, rows);
  };
  for (const { id } of events) clear("event_content", id, ["payload_json"]);

  const tables = await searchedTables(db);
  const own = new Map<OwnRowsName, string[]>();
  for (const [name, list] of matches) {
    const { table, key, match } = OWN_ROWS[name];
    const rows = await jsonRows<{ key: string; match: string }>(
      db
        .prepare(
          `SELECT DISTINCT ${key} AS key, ${match} AS match FROM ${table}
            WHERE ${match} IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify(list)),
    );
    if (rows.length === 0) continue;
    own.set(
      name,
      rows.map((row) => String(row.match)),
    );
    const { set } = OWN_ROWS[name];
    const all = tables.find((searched) => searched.name === table)?.columns ?? [];
    for (const row of rows) clear(table, row.key, set === null ? all : clearedColumns(set));
  }
  const head = await problemHead(db, problemId, kept);
  if (Object.keys(head).length > 0) clear("problems", problemId, Object.keys(head));

  const spilled = await spilledCopies(db, options.bucket, owners, terms);
  for (const [table, rule] of Object.entries(PRIVATE_COPIES)) {
    const columns = tables.find(({ name }) => name === table)?.columns;
    if (columns === undefined) throw new ContentRemovalError("UNAVAILABLE");
    const inFile = columns.includes("cas_hash")
      ? "cas_hash IN (SELECT value FROM json_each(?4))"
      : "?4 IS NULL";
    const rows = await jsonRows<{ key: string }>(
      db
        .prepare(
          `${TERMS} SELECT ${rule.key} AS key FROM ${table}
            WHERE (${rule.linked}) OR ((${rule.own}) AND (${columnsHold(clearedColumns(rule.set))} OR ${inFile}))`,
        )
        .bind(JSON.stringify(terms), eventIds, owners, JSON.stringify([...spilled])),
    );
    for (const { key } of rows) clear(table, key, clearedColumns(rule.set));
  }

  // A case holds the text itself, or shows it as surroundings of another text. Its
  // digest names no author: the same words sent by somebody else have the same one.
  const quoted: (RemovalRow & { targetId: string | null })[] = [];
  const caseContexts = new Set<string>();
  const contextTerms = JSON.stringify([
    ...terms,
    ...events.map(({ id }) => id),
    ...[...texts].filter((text) => text.trim().length >= 12).flatMap(spellings),
  ]);
  for (const { cases, appeals, author } of SCREENING_CASES) {
    const rows = await jsonRows<{ key: string; mine: number; says: number; shows: number }>(
      db
        .prepare(
          `${TERMS}, surroundings(term) AS MATERIALIZED (SELECT value FROM json_each(?4)),
           judged AS (SELECT case_id AS key,
             (EXISTS (SELECT 1 FROM screening_publications p JOIN events e ON e.id = p.event_id
                WHERE p.event_id IN ${REMOVED_EVENTS}
                  AND json_extract(p.provenance_json, '$.input_digest') = ${cases}.input_digest
                  AND e.problem_id = ${cases}.problem_id AND e.actor_${author} = ${cases}.${author})
              OR (${author} IN ${OWNERS} AND ${holds([CASE_CANDIDATE])})) AS mine,
             ${holds([CASE_CANDIDATE])} AS says,
             EXISTS (SELECT 1 FROM surroundings WHERE instr(${CASE_CONTEXT}, term) > 0) AS shows
            FROM ${cases})
           SELECT * FROM judged WHERE mine OR says OR shows`,
        )
        .bind(JSON.stringify(terms), eventIds, owners, contextTerms),
    );
    for (const row of rows) {
      if (row.mine === 1 || row.shows === 1) clear(cases, row.key, CASE_TEXT);
      if (row.mine !== 1 && row.shows === 1) caseContexts.add(`${cases}/${row.key}`);
      if (row.mine !== 1 && row.says === 1)
        quoted.push({ table: cases, key: `${row.key}/candidate`, targetId: null });
    }
    const whole = rows.filter(({ mine }) => mine === 1).map(({ key }) => key);
    const linkedAppeals = await jsonRows<{ key: string }>(
      db
        .prepare(
          `SELECT appeal_id AS key FROM ${appeals}
            WHERE case_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify(whole)),
    );
    for (const { key } of linkedAppeals) clear(appeals, key, ["statement"]);
  }

  // Everything else that still holds the text belongs to other people or to the
  // site's own records. It is named in the answer, never changed.
  for (let start = 0; start < tables.length && terms.length > 0; start += 20) {
    const part = tables.slice(start, start + 20);
    const results = checkedD1Batch(
      await db.batch<{ key: string; target: string | null }>(
        part.map(({ name, key, columns }) =>
          db
            .prepare(
              `${TERMS} SELECT DISTINCT ${key} AS key, ${
                name === "event_content"
                  ? `(SELECT e.problem_id || '/#' || e.seq FROM events e JOIN problems p ON p.id = e.problem_id
                      WHERE e.id = event_content.event_id AND e.seq <= p.public_seq AND p.status <> 'private-draft')`
                  : "NULL"
              } AS target FROM ${identifier(name)} WHERE ${columnsHold(columns)}
               LIMIT ${CONTENT_REMOVAL_MAX_ROWS + 1}`,
            )
            .bind(JSON.stringify(terms)),
        ),
      ),
      part.length,
    );
    for (const [index, { name, key: keySql, columns }] of part.entries())
      for (const { key, target } of results[index]?.results ?? []) {
        const gone = cleared.get(name)?.get(String(key));
        if (gone === undefined) {
          quoted.push({ table: name, key: String(key), targetId: target });
          continue;
        }
        // One row can carry two texts, such as a hypothesis and why it was killed.
        const rest = columns.filter((column) => !gone.has(column));
        if (rest.length === 0) continue;
        const remains = await jsonRows<{ found: number }>(
          db
            .prepare(
              `${TERMS} SELECT 1 AS found FROM ${identifier(name)}
                WHERE ${keySql} = ?2 AND ${columnsHold(rest)} LIMIT 1`,
            )
            .bind(JSON.stringify(terms), key),
        );
        if (remains.length > 0) quoted.push({ table: name, key: `${key}/rest`, targetId: null });
      }
  }

  const clearedRows = [...cleared].flatMap(([table, rows]) =>
    [...rows.keys()].map((key) => ({ table, key })),
  );
  if (clearedRows.length > CONTENT_REMOVAL_MAX_ROWS || quoted.length > CONTENT_REMOVAL_MAX_ROWS)
    throw new ContentRemovalError("TOO_LARGE");
  const files = await jsonRows<{ store: "private" | "public"; sha256: string }>(
    db
      .prepare(
        `SELECT store, sha256 FROM (
           SELECT 'private' AS store, sha256 FROM artifact_publications
             WHERE event_id IN (SELECT value FROM json_each(?1)) OR evidence_event_id IN (SELECT value FROM json_each(?1))
           UNION SELECT 'public', sha256 FROM artifact_publications
             WHERE event_id IN (SELECT value FROM json_each(?1)) OR evidence_event_id IN (SELECT value FROM json_each(?1))
           UNION SELECT 'private', replace(cas_hash, 'sha256:', '') FROM workshop_objects
             WHERE cas_hash IS NOT NULL AND workshop_id IN (SELECT value FROM json_each(?2))
           UNION SELECT 'private', replace(cas_hash, 'sha256:', '') FROM workshop_revisions
             WHERE cas_hash IS NOT NULL AND workshop_id || '/' || version IN (SELECT value FROM json_each(?3)))
         ORDER BY store, sha256`,
      )
      .bind(
        eventIds,
        JSON.stringify([...(cleared.get("workshop_objects")?.keys() ?? [])]),
        JSON.stringify([...(cleared.get("workshop_revisions")?.keys() ?? [])]),
      ),
  );
  const cursor = await db
    .prepare("SELECT public_seq FROM problems WHERE id = ?")
    .bind(problemId)
    .first<{ public_seq: number }>();
  if (cursor === null) throw new ContentRemovalError("UNAVAILABLE");
  return {
    problemId,
    publicSeq: cursor.public_seq,
    events: [
      ...[...kept].map(([id, retained]) => ({ id, retained })),
      ...(restored?.withoutText ?? []).flatMap((id) => {
        const retained = restored?.retained.get(id);
        return retained === undefined ? [] : [{ id, retained }];
      }),
    ],
    texts,
    cleared: clearedRows,
    quoted,
    files: files.map(({ store, sha256 }) => ({ store, sha256 })),
    terms,
    tables,
    own,
    head,
    caseContexts,
  };
}

/* -------------------------------------------------------------- the transaction */

export interface RemovalHeader {
  readonly removalId: string;
  readonly operatorId: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly category: ContentRemovalCategory;
  readonly auditEventId: string;
  readonly idempotencyKeyHash: string;
  readonly requestDigest: string;
  readonly stepUpAuthenticatedAt: number;
  readonly createdAt: string;
}

/** SQLite has no way to raise an error outside a trigger; this overflows on purpose. */
const refuseUnless = (condition: string) =>
  `SELECT CASE WHEN ${condition} THEN 0 ELSE abs(-9223372036854775807 - 1) END`;

const headerStatement = (
  db: D1Database,
  header: RemovalHeader,
  problemId: string,
  eventCount: number,
) =>
  db
    .prepare(
      `INSERT INTO content_removals (removal_id, operator_id, problem_id, target_kind, target_id,
         category, audit_event_id, idempotency_key_hash, request_digest, step_up_authenticated_at,
         event_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      header.removalId,
      header.operatorId,
      problemId,
      header.targetKind,
      header.targetId,
      header.category,
      header.auditEventId,
      header.idempotencyKeyHash,
      header.requestDigest,
      header.stepUpAuthenticatedAt,
      eventCount,
      header.createdAt,
    );
const textStatement = (db: D1Database, removalId: string, texts: readonly TextDigests[]) =>
  db
    .prepare(
      `INSERT INTO content_removed_texts (removal_id, text_no, text_digest, is_whole)
       SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
         FROM json_each(?2)`,
    )
    .bind(
      removalId,
      JSON.stringify(
        texts.flatMap(({ whole, parts }, index) => [
          [index, whole, 1],
          ...parts.map((part) => [index, part, 0]),
        ]),
      ),
    );
const sealStatement = (db: D1Database, removalId: string) =>
  db
    .prepare("UPDATE content_removals SET sealed_at = created_at WHERE removal_id = ?")
    .bind(removalId);

/** For a restored database that never heard of the problem: there is nothing to clear,
 * but the removed text must still be known when somebody sends it again. */
export const removalWithoutProblemStatements = (
  db: D1Database,
  header: RemovalHeader,
  problemId: string,
  texts: readonly TextDigests[],
): D1PreparedStatement[] => [
  headerStatement(db, header, problemId, 0),
  textStatement(db, header.removalId, texts),
  sealStatement(db, header.removalId),
];

/**
 * One transaction: record, clear, search again, seal. If a single statement fails or
 * the last search still finds the text, nothing at all is changed. `effects` are the
 * caller's own statements (audit, public log, journal).
 */
export function contentRemovalStatements(
  db: D1Database,
  plan: RemovalPlan,
  header: RemovalHeader,
  removedTexts: readonly TextDigests[],
  effects: readonly D1PreparedStatement[],
): D1PreparedStatement[] {
  const id = header.removalId;
  const byTable = new Map<string, string[]>();
  for (const { table, key } of plan.cleared)
    byTable.set(table, [...(byTable.get(table) ?? []), key]);
  const keys = (table: string) => JSON.stringify(byTable.get(table) ?? []);
  const statements: D1PreparedStatement[] = [
    headerStatement(db, header, plan.problemId, plan.events.length),
    // A version added since the search would keep its text unseen.
    db
      .prepare(refuseUnless("(SELECT public_seq FROM problems WHERE id = ?1) = ?2"))
      .bind(plan.problemId, plan.publicSeq),
    db
      .prepare(
        `INSERT INTO content_redactions (event_id, removal_id, retained_json)
         SELECT json_extract(value, '$[0]'), ?1, json_extract(value, '$[1]') FROM json_each(?2)`,
      )
      .bind(
        id,
        JSON.stringify(plan.events.map((event) => [event.id, canonicalJson(event.retained)])),
      ),
    db
      .prepare(
        `INSERT INTO content_redaction_rows (table_name, row_key, removal_id, outcome, target_id)
         SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?1,
           json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?2)`,
      )
      .bind(
        id,
        JSON.stringify([
          ...plan.cleared.map(({ table, key }) => [table, key, "cleared", null]),
          ...plan.quoted.map(({ table, key, targetId }) => [table, key, "quoted", targetId]),
        ]),
      ),
    textStatement(db, id, removedTexts),
    db
      .prepare(
        `INSERT INTO content_redaction_files (store, sha256, removal_id)
         SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?1 FROM json_each(?2)`,
      )
      .bind(id, JSON.stringify(plan.files.map(({ store, sha256 }) => [store, sha256]))),
    db
      .prepare(
        `UPDATE event_content SET payload_json = '${REDACTED_PAYLOAD_JSON}', redacted_at = ?2,
           redaction_reason = ?3
          WHERE redacted_at IS NULL
            AND event_id IN (SELECT event_id FROM content_redactions WHERE removal_id = ?1)`,
      )
      .bind(id, header.createdAt, header.category),
  ];
  // The search tables first: their rows are found through the claims they copy.
  const names = [...plan.own.keys()].sort(
    (a, b) => Number(OWN_ROWS[a].set !== null) - Number(OWN_ROWS[b].set !== null),
  );
  for (const name of names) {
    const { table, match, set } = OWN_ROWS[name];
    const where = `WHERE ${match} IN (SELECT value FROM json_each(?))`;
    statements.push(
      db
        .prepare(
          set === null
            ? `DELETE FROM ${table} ${where}`
            : `UPDATE ${table} SET ${clearingSql(set)} ${where}`,
        )
        .bind(JSON.stringify(plan.own.get(name))),
    );
  }
  const head = Object.entries(plan.head);
  if (head.length > 0)
    statements.push(
      db
        .prepare(`UPDATE problems SET ${head.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`)
        .bind(...head.map(([, value]) => value), plan.problemId),
    );
  for (const [table, rule] of Object.entries(PRIVATE_COPIES))
    if (byTable.has(table))
      statements.push(
        db
          .prepare(
            `UPDATE ${table} SET ${clearingSql(rule.set)}
              WHERE ${rule.key} IN (SELECT value FROM json_each(?))`,
          )
          .bind(keys(table)),
      );
  for (const { cases, appeals } of SCREENING_CASES) {
    const all = byTable.get(cases) ?? [];
    const contexts = all.filter((key) => plan.caseContexts.has(`${cases}/${key}`));
    const whole = all.filter((key) => !plan.caseContexts.has(`${cases}/${key}`));
    if (whole.length > 0)
      statements.push(
        db
          .prepare(
            `UPDATE ${cases} SET contextual_input_json = NULL,
               candidate_json = json_object('kind', json_extract(candidate_json, '$.kind'),
                 'statement', ${MARK_SQL}, 'falsifier', NULL),
               decided_at = iif(state = 'pending', ?2, decided_at),
               state = iif(state = 'pending', 'superseded', state)
              WHERE case_id IN (SELECT value FROM json_each(?1))`,
          )
          .bind(JSON.stringify(whole), header.createdAt),
      );
    if (contexts.length > 0)
      statements.push(
        db
          .prepare(
            `UPDATE ${cases} SET contextual_input_json = json_remove(contextual_input_json, '$.context')
              WHERE case_id IN (SELECT value FROM json_each(?1))`,
          )
          .bind(JSON.stringify(contexts)),
      );
    if (byTable.has(appeals))
      statements.push(
        db
          .prepare(
            `UPDATE ${appeals} SET statement = ${MARK_SQL}
              WHERE appeal_id IN (SELECT value FROM json_each(?1))`,
          )
          .bind(keys(appeals)),
      );
  }
  // An index keeps the words of a deleted row until its segments are merged.
  for (const [index, copied] of [
    ["public_claim_fts", "public_claim_fts"],
    ["private_workshop_search", "workshop_objects"],
  ] as const)
    if (byTable.has(copied))
      statements.push(db.prepare(`INSERT INTO ${index}(${index}) VALUES ('optimize')`));
  statements.push(...effects);
  if (plan.terms.length > 0) {
    const terms = JSON.stringify(plan.terms);
    const listed = (table: string) =>
      `(SELECT row_key FROM content_redaction_rows WHERE removal_id = ?2
          AND table_name = '${table}' AND outcome = 'quoted')`;
    for (const { name, key, columns } of plan.tables)
      statements.push(
        db
          .prepare(
            `${TERMS} ${refuseUnless(`NOT EXISTS (SELECT 1 FROM ${identifier(name)}
              WHERE ${columnsHold(columns)} AND ${key} NOT IN ${listed(name)}
                AND ${key} || '/rest' NOT IN ${listed(name)})`)}`,
          )
          .bind(terms, id),
      );
    for (const { cases } of SCREENING_CASES)
      statements.push(
        db
          .prepare(
            `${TERMS} ${refuseUnless(`NOT EXISTS (SELECT 1 FROM ${cases} WHERE ${holds([CASE_CONTEXT])}
              OR (${holds([CASE_CANDIDATE])} AND case_id || '/candidate' NOT IN ${listed(cases)}))`)}`,
          )
          .bind(terms, id),
      );
  }
  statements.push(sealStatement(db, id));
  return statements;
}

/** A plan that no longer fits the database fails as a whole; the caller plans again. */
export function removalChangedMeanwhile(error: unknown): boolean {
  return /integer overflow/i.test(String(error instanceof Error ? error.message : error));
}

/* ------------------------------------------------------------------ the events */

interface ContentRow {
  id: string;
  problem_id: string;
  seq: number;
  type: string;
  object_kind: string;
  object_id: string | null;
  object_version: number | null;
  payload_sha256: string;
  actor_fellow_id: string | null;
  actor_sponsor_id: string | null;
  payload_json: string;
}

/** Load events by a trusted condition, only those whose text is still there. */
export async function readRemovalEvents(
  db: D1Database,
  condition: string,
  bindings: readonly (string | number)[],
): Promise<RemovalEvent[]> {
  const rows = await jsonRows<ContentRow>(
    db
      .prepare(
        `SELECT e.id, e.problem_id, e.seq, e.type, e.object_kind, e.object_id, e.object_version,
                e.payload_sha256, e.actor_fellow_id, e.actor_sponsor_id, c.payload_json
           FROM events e JOIN event_content c ON c.event_id = e.id
          WHERE c.redacted_at IS NULL AND (${condition}) ORDER BY e.seq LIMIT 1001`,
      )
      .bind(...bindings),
  );
  return rows.flatMap((row) => {
    const payload: unknown = JSON.parse(row.payload_json);
    if (!isObject(payload) || !holdsText(row.type, payload)) return [];
    return [
      {
        id: row.id,
        problemId: row.problem_id,
        seq: row.seq,
        type: row.type,
        objectKind: row.object_kind,
        objectId: row.object_id,
        objectVersion: row.object_version,
        payloadSha256: row.payload_sha256,
        fellowId: row.actor_fellow_id,
        sponsorId: row.actor_sponsor_id,
        payload,
      },
    ];
  });
}
