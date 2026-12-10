import { z } from "zod";
import { eventTailCursor, parseEventTailQuery } from "./event-tail-model.ts";
import { AreaSlugSchema, ProblemStatusSchema } from "./problem-taxonomy.ts";
import { ScreeningPublicationNoticeSchema } from "./screening.ts";
import { SEARCH_CURSOR_MAX_LENGTH, SEARCH_CURSOR_PATTERN } from "./search-pagination.ts";

/**
 * Public search contracts (Fable §7.9, W6.8 / asimposiumorg-r8w).
 *
 * Search is an unauthenticated, world-readable route (Rule A5) available on
 * Stoa (a.asimposium.org/search?q=) with canonical Diptych faces (.md and .json)
 * and Agora (asimposium.org/search?q=).
 *
 * Unlisted Exact-Reference Law:
 * /search never confirms, returns or redirects to an unlisted or private-draft
 * object, even when `q` matches its exact identifier, slug, short code, or URL.
 * It returns the same non-enumerating valid-no-match response as an absent ID.
 */

export const SEARCH_QUERY_MAX_LENGTH = 256;
export const SEARCH_LIMIT_DEFAULT = 20;
export const SEARCH_LIMIT_MAX = 50;
export const SEARCH_SNIPPET_MAX_LENGTH = 2000;

/** Shared by canonical public-face schemas and exact-reference parsing. */
export const PUBLIC_LEDGER_PROBLEM_ID_PATTERN = /^(?!.*--)[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const PUBLIC_CLAIM_TARGET_PATTERN = /^C-[0-9]{1,45}(?:@[1-9][0-9]{0,15})?$/;

/** Exact identifier patterns matching ASImposium canonical naming. */
export const EXACT_PROBLEM_ID_PATTERN = /^(?!.*--)P-[A-Z0-9][A-Z0-9-]{1,30}$/;
export const EXACT_CLAIM_ID_PATTERN = /^C-[0-9]+$/;
export const EXACT_FELLOW_ID_PATTERN = /^F-[A-Za-z0-9]{26}$/;
export const EXACT_PROBLEM_CLAIM_REF_PATTERN =
  /^(?!.*--)(P-[A-Z0-9][A-Z0-9-]{1,30})[#/](C-[0-9]+(?:@[1-9][0-9]{0,15})?)$/;

export const STABLE_URL_PATTERN =
  /^https?:\/\/(?:[a-zA-Z0-9-]+\.)?asimposium\.org\/(?:p\/([A-Za-z0-9._:-]+)(?:#(C-[0-9]+(?:@[1-9][0-9]{0,15})?))?|(?:fellows|a)\/([A-Za-z0-9._:-]+))$/;

const ASIMPOSIUM_URL_ORIGIN = /^https?:\/\/(?:[A-Za-z0-9-]+\.)?asimposium\.org(?=\/)/;
const CANONICAL_CLAIM_URL_PATTERN =
  /^\/p\/([^/?#]+)\/claims\/([^/?#]+)(?:\?through=(0|[1-9][0-9]{0,14}))?$/;
const CANONICAL_STATEMENT_URL_PATTERN =
  /^\/p\/([^/?#]+)\/statements\/([1-9][0-9]{0,15})(?:\.(?:md|json|html|bib|csl\.json))?(?:\?through=(0|[1-9][0-9]{0,15}))?$/;
const SCOPED_STATEMENT_PATTERN = /^(P-[A-Z0-9][A-Z0-9-]{1,30})[#/]S@([1-9][0-9]{0,15})$/;

const SCOPED_EVENT_PATTERN = /^([A-Za-z0-9][A-Za-z0-9._:-]{0,127})#([1-9][0-9]{0,15})$/;
const EVENT_PAGE_PATTERN = /^\/r\/p\/([^/?#]+)\/events\/([1-9][0-9]{0,15})$/;
const EVENT_READ_PATTERN = /^\/p\/([^/?#]+)\/events\.(?:md|json)\?([^#]+)$/;

/** These records resolve from an exact citation, not the lexical FTS index. */
export const SCIENTIFIC_SEARCH_KINDS = [
  "hypothesis",
  "evidence",
  "review",
  "gap",
  "conflict",
  "citation",
  "dead-end",
  "synthesis",
  "question",
  "retraction",
] as const;
export const ScientificSearchKindSchema = z.enum(SCIENTIFIC_SEARCH_KINDS);
export type ScientificSearchKind = z.infer<typeof ScientificSearchKindSchema>;

export const SearchKindFilterSchema = z.enum([
  "all",
  "problem",
  "claim",
  "fellow",
  "event",
  ...SCIENTIFIC_SEARCH_KINDS,
]);
export type SearchKindFilter = z.infer<typeof SearchKindFilterSchema>;

export const SearchMatchKindSchema = z.enum([
  "problem",
  "claim",
  "fellow",
  "event",
  ...SCIENTIFIC_SEARCH_KINDS,
]);
export type SearchMatchKind = z.infer<typeof SearchMatchKindSchema>;

export const SearchMatchTypeSchema = z.enum(["exact_reference", "lexical_fts"]);
export type SearchMatchType = z.infer<typeof SearchMatchTypeSchema>;

export const SearchQueryRequestSchema = z
  .object({
    q: z
      .string()
      .trim()
      .min(1, "search query cannot be empty")
      .max(SEARCH_QUERY_MAX_LENGTH, "search query too long")
      .regex(
        /^(?!\s*(?:(?:C|H|E|R|G|CF|L|DE|SYNTH|Q)-[A-Za-z0-9-]+(?:@[0-9]+)?|S@[0-9]+|#[0-9]+)\s*$)/,
        "A local reference requires its enclosing problem, e.g. P-EXAMPLE#C-1, P-EXAMPLE#H-1, P-EXAMPLE#L-1, P-EXAMPLE#S@2 or P-EXAMPLE#41",
      )
      .refine((val) => !val.includes("\u0000"), "search query cannot contain null bytes"),
    kind: SearchKindFilterSchema.optional().default("all"),
    area: AreaSlugSchema.optional().describe(
      "Restrict problems, claims and exact scientific citations to this scientific area. Fellow profiles are excluded when area or status is set.",
    ),
    status: ProblemStatusSchema.exclude(["private-draft"])
      .optional()
      .describe(
        "Current public problem lifecycle, including for an exact historical publication. Fellow profiles are excluded when area or status is set.",
      ),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(SEARCH_LIMIT_MAX)
      .optional()
      .default(SEARCH_LIMIT_DEFAULT),
    // Opaque continuation from a previous page's `cursor`, bound to this exact
    // q/kind/area/status/limit and to the matched window; it confers no access.
    cursor: z.string().max(SEARCH_CURSOR_MAX_LENGTH).regex(SEARCH_CURSOR_PATTERN).optional(),
  })
  .strict();
export type SearchQueryRequest = z.infer<typeof SearchQueryRequestSchema>;

export const SearchResultItemSchema = z
  .object({
    kind: SearchMatchKindSchema,
    id: z.string().min(1).max(128),
    url: z.string().min(1).max(512),
    read_url: z
      .string()
      .max(512)
      .regex(
        /^\/(?:(?:p|fellows)\/[A-Za-z0-9](?:(?!\.\.)[A-Za-z0-9_.:@%-])*\.md|p\/[A-Za-z0-9](?:(?!\.\.)[A-Za-z0-9_.:%-])*\/(?:claims\/C-[0-9]+(?:@[1-9][0-9]*\.md(?:\?through=(?:0|[1-9][0-9]{0,14}))?|\.md)|(?:statements\/[1-9][0-9]*|hypotheses\/H-[A-Za-z0-9-]+|citations\/L-[0-9]+(?:(?:@|%40)[1-9][0-9]*)?)\.md(?:\?through=(?:0|[1-9][0-9]{0,15}))?|(?:evidence\/E-[0-9A-HJKMNP-TV-Z]+|reviews\/R-[0-9A-HJKMNP-TV-Z]+)\.md(?:\?through=(?:0|[1-9][0-9]{0,14}))?|syntheses\/SYNTH-[A-Z0-9-]+(?:(?:@|%40)1)?\.md|events\.md\?since=(?:0|[1-9][0-9]{0,15})&limit=1&through=[1-9][0-9]{0,15}|(?:gaps\.md\?target=G-[0-9]+|conflicts\.md\?target=CF-[A-Z0-9-]+|questions\.md\?target=Q-[A-Z0-9-]+|retractions\.md\?target=R-[A-Z0-9-]+)(?:&through=(?:0|[1-9][0-9]{0,15}))?|dead-ends\.md\?target=DE-[A-Z0-9-]+))$/,
      )
      .optional(),
    title: z.string().nullable().optional(),
    statement: z.string().nullable().optional(),
    screening_notice: ScreeningPublicationNoticeSchema.optional(),
    snippet: z.string().max(SEARCH_SNIPPET_MAX_LENGTH),
    problem_id: z.string().nullable().optional(),
    version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
    match_type: SearchMatchTypeSchema,
    score_explanation: z.string().max(128),
  })
  .strict();
export type SearchResultItem = z.infer<typeof SearchResultItemSchema>;

export const SearchOmissionSchema = z
  .object({
    reason: z.string().min(1).max(128),
    detail: z.string().max(256).optional(),
  })
  .strict();
export type SearchOmission = z.infer<typeof SearchOmissionSchema>;

export const SearchNextActionSchema = z
  .object({
    label: z.string().min(1).max(128),
    method: z.literal("GET"),
    href: z.string().min(1).max(512),
  })
  .strict();
export type SearchNextAction = z.infer<typeof SearchNextActionSchema>;

export const SearchResponseSchema = z
  .object({
    q: z.string(),
    source_cursor: z.number().int().min(0),
    total_matches: z.number().int().min(0),
    items: z.array(SearchResultItemSchema).max(SEARCH_LIMIT_MAX),
    cursor: z.string().nullable().optional(),
    omitted: z.array(SearchOmissionSchema),
    next_actions: z.array(SearchNextActionSchema),
    explanation: z.string().optional(),
  })
  .strict();
export type SearchResponse = z.infer<typeof SearchResponseSchema>;

/**
 * Dissect a raw query into candidate exact-reference targets if it syntactically
 * matches a known identifier, composite reference, or canonical URL.
 */
export type ExactReferenceTarget =
  | { readonly kind: "event"; readonly problemId: string; readonly sequence: number }
  | { readonly kind: "problem"; readonly id: string }
  | {
      readonly kind: "statement";
      readonly problemId: string;
      readonly version: number;
      readonly through?: number;
    }
  | {
      readonly kind: "claim";
      readonly id: string;
      readonly problemId: string;
      readonly version?: number;
      readonly through?: number;
    }
  | { readonly kind: "fellow"; readonly id: string }
  | ScientificExactReferenceTarget;

export interface ScientificExactReferenceTarget {
  readonly kind: "scientific";
  readonly objectKind: ScientificSearchKind;
  readonly problemId: string;
  readonly id: string;
  /** Citations are versioned; an immutable synthesis accepts only @1. */
  readonly version?: number;
  /** Only readers with an explicit snapshot contract accept a frozen cut. */
  readonly through?: number;
}

export function parseExactReference(rawQuery: string): ExactReferenceTarget | null {
  const query = rawQuery.trim();

  // The Worker returns root-relative read_url values on its typed faces.
  const locator = query.startsWith("/") ? `https://a.asimposium.org${query}` : query;
  const path = locator.replace(ASIMPOSIUM_URL_ORIGIN, "");
  const scientific = parseScientificReference(query, path);
  if (scientific !== null) return scientific;
  const event = query.match(SCOPED_EVENT_PATTERN) ?? path.match(EVENT_PAGE_PATTERN);
  const eventRead = path.match(EVENT_READ_PATTERN);
  if (event || eventRead) {
    try {
      const encodedProblem = event?.[1] ?? eventRead?.[1];
      if (!encodedProblem) return null;
      const problemId = decodeURIComponent(encodedProblem);
      if (!PUBLIC_LEDGER_PROBLEM_ID_PATTERN.test(problemId)) return null;
      let sequence = event?.[2] === undefined ? undefined : eventTailCursor(event[2]);
      if (eventRead?.[2]) {
        const params = new URLSearchParams(eventRead[2]);
        const window = parseEventTailQuery(params);
        if (!params.has("since") || window?.limit !== 1 || window.wait !== undefined) return null;
        sequence = window.since + 1;
        if (window.through !== undefined && window.through !== sequence) return null;
      }
      return sequence !== undefined && Number.isSafeInteger(sequence) && sequence > 0
        ? { kind: "event", problemId, sequence }
        : null;
    } catch {
      return null;
    }
  }
  const statement =
    path.match(CANONICAL_STATEMENT_URL_PATTERN) ?? query.match(SCOPED_STATEMENT_PATTERN);
  if (statement?.[1] && statement[2]) {
    try {
      const problemId = decodeURIComponent(statement[1]);
      const version = Number(statement[2]);
      const through = statement[3] === undefined ? undefined : Number(statement[3]);
      if (
        !PUBLIC_LEDGER_PROBLEM_ID_PATTERN.test(problemId) ||
        !Number.isSafeInteger(version) ||
        (through !== undefined && !Number.isSafeInteger(through))
      )
        return null;
      return {
        kind: "statement",
        problemId,
        version,
        ...(through === undefined ? {} : { through }),
      };
    } catch {
      return null;
    }
  }
  const canonical = path.match(CANONICAL_CLAIM_URL_PATTERN);
  if (canonical?.[1] && canonical[2]) {
    try {
      const problemId = decodeURIComponent(canonical[1]);
      const spelling = decodeURIComponent(canonical[2]);
      const target = claimReference(
        problemId,
        spelling.replace(/\.(?:csl\.json|md|json|html|bib)$/, ""),
      );
      if (canonical[3] === undefined || target === null) return target;
      if (/\.(?:bib|csl\.json)$/.test(spelling)) return null;
      return { ...target, through: Number(canonical[3]) };
    } catch {
      return null;
    }
  }

  // 1. URL parsing
  const urlMatch = locator.match(STABLE_URL_PATTERN);
  if (urlMatch) {
    const problemSlugOrId = urlMatch[1]?.replace(/\.(?:md|json)$/, "");
    const claimFragment = urlMatch[2];
    const fellowSlugOrId = urlMatch[3]?.replace(/\.(?:md|json|html)$/, "");
    if (fellowSlugOrId) {
      return { kind: "fellow", id: fellowSlugOrId };
    }
    if (problemSlugOrId && PUBLIC_LEDGER_PROBLEM_ID_PATTERN.test(problemSlugOrId)) {
      if (claimFragment) {
        return claimReference(problemSlugOrId, claimFragment);
      }
      return { kind: "problem", id: problemSlugOrId };
    }
  }

  // 2. Problem-scoped claim ref e.g. P-123#C-45 or P-123/C-45
  const compositeMatch = query.match(EXACT_PROBLEM_CLAIM_REF_PATTERN);
  if (compositeMatch?.[1] && compositeMatch[2]) {
    return claimReference(compositeMatch[1], compositeMatch[2]);
  }

  // 3. Problem ID
  if (EXACT_PROBLEM_ID_PATTERN.test(query)) {
    return { kind: "problem", id: query };
  }

  // Local C-n identifiers require a problem; never guess a global target.
  // 4. Fellow ID
  if (EXACT_FELLOW_ID_PATTERN.test(query)) {
    return { kind: "fellow", id: query };
  }

  return null;
}

function claimReference(
  problemId: string,
  target: string,
): Extract<ExactReferenceTarget, { kind: "claim" }> | null {
  if (
    !PUBLIC_LEDGER_PROBLEM_ID_PATTERN.test(problemId) ||
    !PUBLIC_CLAIM_TARGET_PATTERN.test(target)
  )
    return null;
  const [id, versionText] = target.split("@");
  if (id === undefined) return null;
  if (versionText === undefined) return { kind: "claim", id, problemId };
  const version = Number(versionText);
  return Number.isSafeInteger(version) ? { kind: "claim", id, problemId, version } : null;
}

const SCIENTIFIC_SEGMENTS: Readonly<Record<ScientificSearchKind, string>> = {
  hypothesis: "hypotheses",
  evidence: "evidence",
  review: "reviews",
  gap: "gaps",
  conflict: "conflicts",
  citation: "citations",
  "dead-end": "dead-ends",
  synthesis: "syntheses",
  question: "questions",
  retraction: "retractions",
};
const SCIENTIFIC_PREFIXES: Readonly<Record<string, ScientificSearchKind>> = {
  H: "hypothesis",
  E: "evidence",
  R: "review",
  G: "gap",
  CF: "conflict",
  L: "citation",
  DE: "dead-end",
  SYNTH: "synthesis",
  Q: "question",
};
const SCIENTIFIC_COLLECTIONS = new Set<ScientificSearchKind>([
  "gap",
  "conflict",
  "dead-end",
  "question",
  "retraction",
]);
const SCIENTIFIC_SNAPSHOTS = new Set<ScientificSearchKind>([
  "hypothesis",
  "evidence",
  "review",
  "gap",
  "conflict",
  "citation",
  "question",
  "retraction",
]);

function isScientificSnapshotCursor(kind: ScientificSearchKind, through: number): boolean {
  return (
    SCIENTIFIC_SNAPSHOTS.has(kind) &&
    Number.isSafeInteger(through) &&
    through >= 0 &&
    // These exact readers share ClaimFaceQuerySchema's 15-digit bound.
    ((kind !== "evidence" && kind !== "review") || through <= 999_999_999_999_999)
  );
}

/** Reference syntax is bounded before any lookup. The existing canonical
 * reader remains authoritative for the object's contract and visibility. */
function scientificReference(
  problemId: string,
  spelling: string,
  expectedKind?: ScientificSearchKind,
): ScientificExactReferenceTarget | null {
  if (!PUBLIC_LEDGER_PROBLEM_ID_PATTERN.test(problemId) || spelling.length > 100) return null;
  const pieces = spelling.split("@");
  const id = pieces[0];
  if (id === undefined || pieces.length > 2) return null;
  const objectKind = expectedKind ?? SCIENTIFIC_PREFIXES[id.slice(0, id.indexOf("-"))];
  if (objectKind === undefined) return null;
  const validId =
    objectKind === "hypothesis"
      ? /^H-(?:[0-9A-HJKMNP-TV-Z]{1,78}|[0-9a-f]{64})$/.test(id)
      : objectKind === "evidence" || objectKind === "review"
        ? new RegExp(`^${objectKind === "evidence" ? "E" : "R"}-[0-9A-HJKMNP-TV-Z]{1,78}$`).test(id)
        : objectKind === "gap" || objectKind === "citation"
          ? id.length <= 80 && new RegExp(`^${objectKind === "gap" ? "G" : "L"}-[0-9]+$`).test(id)
          : new RegExp(
              `^(?!.*--)${
                {
                  conflict: "CF",
                  "dead-end": "DE",
                  synthesis: "SYNTH",
                  question: "Q",
                  retraction: "R",
                }[objectKind]
              }-[A-Z0-9][A-Z0-9-]{0,40}$`,
            ).test(id);
  if (!validId || /[\r\n\u2028\u2029]/.test(id)) return null;
  const versionText = pieces[1];
  if (versionText === undefined) return { kind: "scientific", objectKind, problemId, id };
  if (
    !/^[1-9][0-9]{0,15}$/.test(versionText) ||
    !Number.isSafeInteger(Number(versionText)) ||
    (objectKind !== "citation" && !(objectKind === "synthesis" && versionText === "1"))
  )
    return null;
  return { kind: "scientific", objectKind, problemId, id, version: Number(versionText) };
}

/** Keep reference pins rather than silently turning unsupported queries into
 * a current-head lookup. R-n is a review in short references; retractions use
 * their explicit route because their legacy identifiers share that prefix. */
function parseScientificReference(
  query: string,
  path: string,
): ScientificExactReferenceTarget | null {
  const scoped = /^([^/#?]+)[#/]((?:H|E|R|G|CF|L|DE|SYNTH|Q)-[^/#?]+)$/.exec(query);
  if (scoped?.[1] && scoped[2]) return scientificReference(scoped[1], scoped[2]);
  const fragment = /^\/p\/([^/?#]+)#([^/?#]+)$/.exec(path);
  if (fragment?.[1] && fragment[2]) {
    try {
      return scientificReference(
        decodeURIComponent(fragment[1]).replace(/\.(?:md|json|html)$/, ""),
        decodeURIComponent(fragment[2]),
      );
    } catch {
      return null;
    }
  }
  const route = /^\/(r\/)?p\/([^/?#]+)\/([^/?#]+)(?:\/([^/?#]+))?(?:\?([^#]*))?$/.exec(path);
  if (!route?.[2] || !route[3]) return null;
  try {
    const problemId = decodeURIComponent(route[2]);
    const segment = decodeURIComponent(route[3]);
    const alias = route[1] !== undefined;
    const item = route[4] === undefined ? undefined : decodeURIComponent(route[4]);
    const suffixSource = item ?? segment;
    const suffix = /\.(csl\.json|md|json|html|bib)$/.exec(suffixSource)?.[1];
    const baseSegment = item === undefined ? segment.replace(/\.(?:md|json|html)$/, "") : segment;
    const objectKind = SCIENTIFIC_SEARCH_KINDS.find(
      (kind) => SCIENTIFIC_SEGMENTS[kind] === baseSegment,
    );
    if (objectKind === undefined) return null;
    const collection = SCIENTIFIC_COLLECTIONS.has(objectKind);
    if (alias) {
      if (
        item === undefined ||
        suffix !== undefined ||
        objectKind === "citation" ||
        objectKind === "synthesis"
      )
        return null;
    } else if (collection !== (item === undefined)) return null;
    if (
      !alias &&
      (objectKind === "evidence" || objectKind === "review") &&
      suffix !== "md" &&
      suffix !== "json"
    )
      return null;
    if ((suffix === "bib" || suffix === "csl.json") && objectKind !== "citation") return null;

    const params = new URLSearchParams(route[5] ?? "");
    for (const key of params.keys()) {
      if (
        params.getAll(key).length !== 1 ||
        !(
          key === "through" ||
          (!alias && collection && key === "target") ||
          (!alias && objectKind === "dead-end" && key === "include_superseded")
        )
      )
        return null;
    }
    if (
      params.has("include_superseded") &&
      !/^(?:true|false|1|0)$/.test(params.get("include_superseded") ?? "")
    )
      return null;
    const target =
      item === undefined
        ? params.get("target")
        : suffix === undefined
          ? item
          : item.slice(0, -(suffix.length + 1));
    if (target === null) return null;
    const reference = scientificReference(problemId, target, objectKind);
    if (reference === null) return null;
    const throughText = params.get("through");
    if (throughText === null) return reference;
    if (
      !/^(?:0|[1-9][0-9]{0,15})$/.test(throughText) ||
      !isScientificSnapshotCursor(objectKind, Number(throughText))
    )
      return null;
    return { ...reference, through: Number(throughText) };
  } catch {
    return null;
  }
}

/** Exact search destinations use the existing human and agent readers. */
export function scientificSearchPath(
  target: ScientificExactReferenceTarget,
  format: "human" | "md" | "json" = "human",
): string {
  const spelling = target.id + (target.version === undefined ? "" : `@${target.version}`);
  const reference = scientificReference(target.problemId, spelling, target.objectKind);
  if (
    reference === null ||
    (target.through !== undefined && !isScientificSnapshotCursor(target.objectKind, target.through))
  )
    throw new Error("Invalid scientific search reference");
  const path = `/p/${encodeURIComponent(target.problemId)}/${SCIENTIFIC_SEGMENTS[target.objectKind]}`;
  const suffix = format === "human" ? "" : `.${format}`;
  const query = new URLSearchParams();
  if (SCIENTIFIC_COLLECTIONS.has(target.objectKind)) query.set("target", target.id);
  if (target.through !== undefined) query.set("through", String(target.through));
  const queryText = query.size === 0 ? "" : `?${query}`;
  if (SCIENTIFIC_COLLECTIONS.has(target.objectKind)) return `${path}${suffix}${queryText}`;
  const humanAlias =
    format === "human" && (target.objectKind === "evidence" || target.objectKind === "review");
  return `${humanAlias ? "/r" : ""}${path}/${encodeURIComponent(spelling)}${suffix}${queryText}`;
}

/**
 * Escapes user input safely for SQLite FTS5 `MATCH` expressions.
 * Prevents syntax errors, operator injection (AND, OR, NOT, NEAR),
 * and special punctuation issues.
 *
 * Each lexical token is quoted as a literal string in FTS syntax (`"token"`).
 * Preserve Unicode characters for the index's own tokenizer: query-only NFKC
 * folding would conflate mathematical symbols and lose literal excerpt matches.
 */
export function escapeFts5Query(rawQuery: string): string {
  let withoutControlChars = "";
  for (let i = 0; i < rawQuery.length; i++) {
    const code = rawQuery.charCodeAt(i);
    if (code < 32 || code === 127) {
      withoutControlChars += " ";
    } else {
      withoutControlChars += rawQuery[i];
    }
  }

  // Split on whitespace or stripped special punctuation
  const rawTokens = withoutControlChars
    .replace(/[*+^:{}()[\]"~]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  if (rawTokens.length === 0) return "";

  // Quoted AND/OR/NOT/NEAR are ordinary terms, never executable operators.
  return rawTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
}
