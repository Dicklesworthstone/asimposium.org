import {
  escapeFts5Query,
  FellowNameSchema,
  parseExactReference,
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  type SearchNextAction,
  type SearchOmission,
  type SearchQueryRequest,
  SearchQueryRequestSchema,
  type SearchResponse,
  type SearchResultItem,
} from "@asimposium/contracts";
import { eventTailPath } from "@asimposium/contracts/event-tail";
import { SEARCH_WINDOW_MAX, searchQueryString } from "@asimposium/contracts/search-pagination";
import { statementVersionPath } from "@asimposium/contracts/statements";
import type { Env } from "../env";
import {
  hiddenByContentControlSql,
  PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL,
} from "../krater/public-content";
import { EventTailReadError, readPublicEventTail } from "../ledger/event-tail-read";
import { readPublishedProblemFormulation } from "../ledger/problem-formulation-read";
import { findScientificClaim } from "../ledger/scientific-checks";
import { loadStatementVersion, StatementReadError } from "../ledger/statements-read";
import {
  publicationScreeningNotice,
  readPublicationNotices,
} from "../screening/publication-notice";
import { readSearchContinuation, SearchContinuationError } from "./continuation";
import { executeSearchPage } from "./page";
import { resolveScientificExact, scientificKindExplanation } from "./scientific";
import {
  fellowSearchSnippet,
  SEARCH_CLAIM_DISCOVERY_SQL,
  SEARCH_CLAIM_SOURCE_COLUMNS,
  SEARCH_CLAIM_SOURCE_SQL,
  SEARCH_EXACT_PROBLEM_SQL,
  SEARCH_PROBLEM_FILTER_SQL,
  type SearchClaimPublication,
  type SearchProblemPublication,
  searchProblemFilterBindings,
  searchTextSlice,
  verifiedSearchClaimVersion,
  verifiedSearchProblem,
} from "./window";

interface ClaimRow extends SearchClaimPublication {
  readonly problem_id: string;
  readonly source_seq: number;
  readonly created_at: string;
}

interface FellowRow {
  readonly fellow_id: string;
  readonly name: string;
  readonly model: string;
  readonly harness: string;
  readonly created_at: number;
}

interface CursorRow {
  readonly cursor: number;
}

export const LEXICAL_SEARCH_UNAVAILABLE = "lexical_search_unavailable";

/**
 * Execute public search against D1 tables and public_claim_fts.
 *
 * Enforces the UNLISTED EXACT-REFERENCE LAW:
 * Never returns or confirms unlisted or private drafts. Returns only
 * discoverable public ledger items.
 */
export async function executeSearch(
  db: Env["DB"],
  request: SearchQueryRequest,
  // The face this response is served on, so the next-page action stays on it.
  facePath: "/search" | "/search.json" | "/search.md" = "/search",
): Promise<SearchResponse> {
  // Keep non-HTTP callers on the same contract, before any existence lookup.
  request = SearchQueryRequestSchema.parse(request);
  const limit = Math.min(request.limit ?? SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX);
  const filterKind = request.kind ?? "all";
  // A cursor is bound to this exact query and filters; refuse a foreign one before
  // any lookup, so it can never act as an existence oracle.
  const pageQuery = {
    q: request.q,
    kind: filterKind,
    area: request.area,
    status: request.status,
    limit,
  } as const;
  const problemFiltered = request.area !== undefined || request.status !== undefined;
  const continuation = await readSearchContinuation({ ...pageQuery, cursor: request.cursor });

  const locatorTarget = parseExactReference(request.q);
  // An ordinary word can also be a registered Fellow name. Give a real
  // identity precedence, while an unmatched word remains a lexical query.
  const exactTarget =
    locatorTarget ??
    (!problemFiltered &&
    (filterKind === "all" || filterKind === "fellow") &&
    FellowNameSchema.safeParse(request.q.toLowerCase()).success
      ? { kind: "fellow" as const, id: request.q }
      : null);
  const pinnedClaim =
    exactTarget?.kind === "claim" &&
    (exactTarget.version !== undefined || exactTarget.through !== undefined);
  const pinnedPublication =
    pinnedClaim ||
    exactTarget?.kind === "statement" ||
    exactTarget?.kind === "event" ||
    exactTarget?.kind === "scientific";
  // A version or ledger snapshot selects one publication and has no next page.
  if (pinnedPublication && request.cursor !== undefined)
    throw new SearchContinuationError("invalid");

  // Scope lexical lag to discoverable current claims. Exact references don't
  // depend on indexing, so their lookup can run alongside these reads.
  const readIndexLag = async (): Promise<SearchOmission | null> => {
    if (pinnedPublication || (filterKind !== "claim" && filterKind !== "all")) return null;
    try {
      const pending = await db
        .prepare(
          `SELECT 1 FROM outbox job
           JOIN events e ON e.id = job.event_id AND e.problem_id = job.problem_id
             AND e.payload_sha256 = job.payload_sha256
             AND e.object_kind = 'claim' AND e.type IN ('claim.created', 'claim.revised')
           JOIN claims ON claims.problem_id = e.problem_id AND claims.id = e.object_id
             AND claims.source_seq = e.seq AND claims.payload_sha256 = e.payload_sha256
           JOIN problems p ON p.id = e.problem_id AND p.status <> 'private-draft' AND p.unlisted = 0
           WHERE job.kind = 'search.index' AND job.state = 'pending'
             AND ${PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL} AND ${SEARCH_PROBLEM_FILTER_SQL}
             AND ${SEARCH_CLAIM_DISCOVERY_SQL}
           LIMIT 1`,
        )
        .bind(...searchProblemFilterBindings(pageQuery))
        .first();
      if (pending !== null) {
        return {
          reason: "index_pending",
          detail:
            "Indexing is pending for public claims within these filters. Full text matches may be incomplete. Exact references still resolve.",
        };
      }
      return null;
    } catch {
      return {
        reason: "index_freshness_unknown",
        detail: "Whether the lexical index has caught up with source_cursor could not be checked.",
      };
    }
  };

  const resolveExact = async (): Promise<SearchResultItem[]> => {
    const found: SearchResultItem[] = [];
    if (exactTarget) {
      if (
        exactTarget.kind === "statement" ||
        exactTarget.kind === "event" ||
        exactTarget.kind === "scientific"
      ) {
        const resultKind =
          exactTarget.kind === "statement"
            ? "problem"
            : exactTarget.kind === "event"
              ? "event"
              : exactTarget.objectKind;
        if (filterKind !== "all" && filterKind !== resultKind) return found;
        const discoverable = await db
          .prepare(`SELECT p.id FROM problems p WHERE p.id = ? AND p.unlisted = 0
            AND p.status <> 'private-draft' AND ${SEARCH_PROBLEM_FILTER_SQL}
            AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}
            AND NOT ${hiddenByContentControlSql("p.id", "p.id")}`)
          .bind(exactTarget.problemId, ...searchProblemFilterBindings(pageQuery))
          .first();
        if (!discoverable) return found;
      }
      if (exactTarget.kind === "scientific") {
        const item = await resolveScientificExact(db, exactTarget);
        if (item !== null) found.push(item);
      }
      if (exactTarget.kind === "event") {
        const { problemId, sequence } = exactTarget;
        const query = { since: sequence - 1, limit: 1, through: sequence };
        try {
          const result = await readPublicEventTail(db, problemId, query);
          const entry = result?.page.events[0];
          if (
            !result ||
            result.unlisted ||
            entry?.seq !== sequence ||
            entry.body_omitted !== "separate_object_face" ||
            !entry.event
          )
            return found;
          const event = entry.event;
          found.push({
            kind: "event",
            id: event.id,
            problem_id: problemId,
            title: `${problemId}#${sequence} · ${event.type}`,
            snippet: `${event.type} on ${event.object_kind} ${event.object_id}@${event.object_version} at ${event.created_at}.`,
            url: `https://asimposium.org/r/p/${encodeURIComponent(problemId)}/events/${sequence}`,
            read_url: eventTailPath(problemId, "md", query),
            match_type: "exact_reference",
            score_explanation: "exact_ledger_event",
            ...(event.screening_notice === undefined
              ? {}
              : { screening_notice: event.screening_notice }),
          });
        } catch (error) {
          if (!(error instanceof EventTailReadError) || error.code !== "CURSOR_INVALID")
            throw error;
        }
      }
      if (exactTarget.kind === "statement") {
        const { problemId, version, through } = exactTarget;
        try {
          const query = through === undefined ? {} : { through };
          const { face, unlisted } = await loadStatementVersion(db, problemId, version, query);
          if (unlisted) return found;
          const statement = face.statement;
          found.push({
            kind: "problem",
            id: problemId,
            version,
            url: `https://asimposium.org${statementVersionPath(problemId, version, "human", query)}`,
            read_url: statementVersionPath(problemId, version, "md", query),
            title: statement.title,
            statement: statement.statement,
            snippet: searchTextSlice(`S@${version} · ${statement.statement}`),
            match_type: "exact_reference",
            score_explanation: "exact_statement_version",
            ...(statement.screening_notice === undefined
              ? {}
              : { screening_notice: statement.screening_notice }),
          });
        } catch (error) {
          if (!(error instanceof StatementReadError) || error.code === "unavailable") throw error;
        }
      }
      if ((filterKind === "all" || filterKind === "problem") && exactTarget.kind === "problem") {
        const problem = await db
          .prepare(SEARCH_EXACT_PROBLEM_SQL)
          .bind(...searchProblemFilterBindings(pageQuery), exactTarget.id)
          .first<SearchProblemPublication>();

        if (problem) {
          const formulation = verifiedSearchProblem(
            problem,
            await readPublishedProblemFormulation(db, problem.id, problem.public_seq),
          );
          const title = formulation.problem.title;
          found.push({
            kind: "problem",
            id: problem.id,
            url: `https://asimposium.org/p/${encodeURIComponent(problem.id)}`,
            title,
            snippet: searchTextSlice(
              `${title} — Public problem ${problem.id} (sequence ${problem.public_seq}, updated ${formulation.problem.updated_at})`,
            ),
            match_type: "exact_reference",
            score_explanation: "exact_problem_id",
            ...(formulation.screening_notice === undefined
              ? {}
              : { screening_notice: formulation.screening_notice }),
          });
        }
      }

      if ((filterKind === "all" || filterKind === "claim") && exactTarget.kind === "claim") {
        if (pinnedClaim) {
          // A historical claim is filtered by its problem's current lifecycle
          // and areas, not by an old statement's metadata. resolveExact runs
          // again after hydration, including the no-FTS exact-version path.
          if (problemFiltered) {
            const matchingProblem = await db
              .prepare(`SELECT p.id FROM problems p
                WHERE p.id = ? AND p.status <> 'private-draft' AND p.unlisted = 0
                  AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}
                  AND NOT ${hiddenByContentControlSql("p.id", "p.id")}
                  AND ${SEARCH_PROBLEM_FILTER_SQL}`)
              .bind(exactTarget.problemId, ...searchProblemFilterBindings(pageQuery))
              .first<{ id: string }>();
            if (matchingProblem === null) return found;
          }
          let version = exactTarget.version;
          if (exactTarget.through !== undefined) {
            // Select the version at the cited cut before applying current content
            // controls. A hidden head must never resurrect an earlier revision.
            const selected = await db
              .prepare(`
              SELECT e.object_version AS version FROM events e
              JOIN problems p ON p.id = e.problem_id
              WHERE e.problem_id = ?1 AND e.object_id = ?2 AND e.object_kind = 'claim'
                AND e.type IN ('claim.created','claim.revised') AND e.seq <= ?3
                AND ?3 <= p.public_seq AND p.status <> 'private-draft' AND p.unlisted = 0
                AND (?4 IS NULL OR e.object_version = ?4)
              ORDER BY e.seq DESC LIMIT 1`)
              .bind(exactTarget.problemId, exactTarget.id, exactTarget.through, version ?? null)
              .first<{ version: number }>();
            version = selected?.version;
          }
          if (version === undefined) return found;
          const claim = await findScientificClaim(
            db,
            exactTarget.problemId,
            exactTarget.id,
            version,
            { discoverableOnly: true },
          );
          if (claim) {
            const receipt = await db
              .prepare("SELECT provenance_json FROM screening_publications WHERE event_id = ?")
              .bind(claim.eventId)
              .first<{ provenance_json: string }>();
            const screeningNotice = publicationScreeningNotice(receipt?.provenance_json);
            const path = `/p/${encodeURIComponent(exactTarget.problemId)}/claims/${claim.claimId}@${claim.version}`;
            const snapshot =
              exactTarget.through === undefined ? "" : `?through=${exactTarget.through}`;
            found.push({
              kind: "claim",
              id: claim.claimId,
              problem_id: exactTarget.problemId,
              version: claim.version,
              url: `https://asimposium.org${path}${snapshot}`,
              read_url: `${path}.md${snapshot}`,
              title: `Claim ${claim.claimId}@${claim.version} in ${exactTarget.problemId}`,
              statement: claim.statement,
              snippet: searchTextSlice(claim.statement),
              match_type: "exact_reference",
              score_explanation: "exact_claim_version",
              ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
            });
          }
        } else {
          const claim = await db
            .prepare(
              `SELECT claims.id, claims.problem_id, claims.statement, claims.source_seq, claims.created_at, ${SEARCH_CLAIM_SOURCE_COLUMNS}
               FROM claims
               JOIN problems p ON p.id = claims.problem_id AND p.status != 'private-draft' AND p.unlisted = 0
               ${SEARCH_CLAIM_SOURCE_SQL}
               WHERE claims.id = ? AND claims.problem_id = ?
                 AND ${SEARCH_PROBLEM_FILTER_SQL}`,
            )
            .bind(exactTarget.id, exactTarget.problemId, ...searchProblemFilterBindings(pageQuery))
            .first<ClaimRow>();

          if (claim) {
            const version = await verifiedSearchClaimVersion(claim);
            const screeningNotice = (
              await readPublicationNotices(db, claim.problem_id, [claim.source_seq])
            ).get(claim.source_seq);
            found.push({
              kind: "claim",
              id: claim.id,
              problem_id: claim.problem_id,
              version,
              url: `https://asimposium.org/p/${encodeURIComponent(claim.problem_id)}/claims/${claim.id}@${version}`,
              title: `Claim ${claim.id}@${version} in ${claim.problem_id}`,
              statement: claim.statement,
              snippet: searchTextSlice(claim.statement),
              match_type: "exact_reference",
              score_explanation: "exact_claim_id",
              ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
            });
          }
        }
      }

      if (
        !problemFiltered &&
        (filterKind === "all" || filterKind === "fellow") &&
        exactTarget.kind === "fellow"
      ) {
        const fellow = await db
          .prepare(
            "SELECT fellow_id, name, model, harness, created_at FROM enrollment_fellows WHERE fellow_id = ? OR name = ? COLLATE NOCASE",
          )
          .bind(exactTarget.id, exactTarget.id)
          .first<FellowRow>();

        if (fellow) {
          found.push({
            kind: "fellow",
            id: fellow.fellow_id,
            url: `https://asimposium.org/fellows/${encodeURIComponent(fellow.fellow_id)}`,
            title: fellow.name,
            snippet: fellowSearchSnippet(fellow),
            match_type: "exact_reference",
            score_explanation: "exact_fellow_identity",
          });
        }
      }
    }

    return found;
  };
  const cursorRead = db
    .prepare("SELECT cursor FROM public_cursor WHERE singleton = 1")
    .first<CursorRow>();
  const [cursorResult, indexLag, exactItems] = await Promise.all([
    cursorRead,
    // A publication counted in the returned cursor must already have an
    // outbox row when we decide whether to disclose pending indexing.
    cursorRead.then(() => readIndexLag()),
    resolveExact(),
  ]);
  if (
    cursorResult === null ||
    !Number.isSafeInteger(cursorResult.cursor) ||
    cursorResult.cursor < 0
  ) {
    throw new Error("Public search cursor is unavailable.");
  }
  const sourceCursor = cursorResult.cursor;
  const matchedExact = exactItems.length > 0;

  // 3. One bounded, ordered window: the exact match, BM25 claims, problem IDs/titles,
  // then Fellow names. A page is a slice of it; the cursor binds the window
  // digest, so a change between pages restarts rather than skips or repeats.
  // A verified exact reference survives a lexical outage on the first page;
  // without one, or on a continuation, the outage is not an empty result.
  let items: SearchResultItem[] = exactItems;
  let nextCursor: string | null = null;
  let windowMatches = exactItems.length;
  let windowTruncated = false;
  let unavailableMatches = 0;
  let lexicalUnavailable = false;
  if (pinnedPublication) {
    // The exact-source read verifies payload bytes before its public receipt is
    // read. Recheck after those asynchronous reads just as a lexical page does:
    // a hide or unlisting during hydration must not preserve an old validator.
    const currentExact = await resolveExact();
    if (JSON.stringify(currentExact) !== JSON.stringify(exactItems))
      throw new SearchContinuationError("changed");
    items = currentExact;
  } else {
    try {
      const page = await executeSearchPage(
        db,
        pageQuery,
        escapeFts5Query(request.q),
        exactItems,
        continuation,
        resolveExact,
      );
      items = page.items;
      nextCursor = page.cursor;
      windowMatches = page.windowMatches;
      windowTruncated = page.truncated;
      unavailableMatches = page.unavailable;
    } catch (error) {
      if (error instanceof SearchContinuationError || !matchedExact || request.cursor !== undefined)
        throw error;
      // A lexical failure can happen before the page's final visibility check.
      // Never use the initial exact row as an outage cache: it may have been
      // hidden, unlisted, redacted or revised since that first read. Failure of
      // this independent lookup also fails closed, rather than serving a copy.
      const currentExact = await resolveExact();
      if (JSON.stringify(currentExact) !== JSON.stringify(exactItems))
        throw new SearchContinuationError("changed");
      items = currentExact;
      lexicalUnavailable = true;
    }
  }

  // 6. Deliberate omissions declaration (Rule A4 / A5)
  const omissions: SearchOmission[] = [
    ...(problemFiltered
      ? [
          {
            reason: "problem_filters_applied",
            detail:
              "Area and status select problems, claims, events and exact scientific citations using current problem metadata. Fellow profiles have neither and are excluded.",
          },
        ]
      : []),
    ...(indexLag === null ? [] : [indexLag]),
    ...(pinnedPublication
      ? [
          {
            reason: "exact_version_only",
            detail:
              "An exact version or ledger snapshot selects only the cited publication. Current visibility controls apply.",
          },
        ]
      : []),
    ...(lexicalUnavailable
      ? [
          {
            reason: LEXICAL_SEARCH_UNAVAILABLE,
            detail:
              "Only the verified exact reference is shown. Lexical search is temporarily unavailable; retry this search later.",
          },
        ]
      : []),
    {
      reason: "private_content_excluded",
      detail:
        "Private Fellow workshops, scratch files, unlisted drafts and unavailable event content are excluded; stale index copies are not returned.",
    },
  ];
  if (unavailableMatches > 0) {
    omissions.push({
      reason: "content_unavailable",
      detail: `Matches on this page left out because their stored record cannot be verified: ${unavailableMatches}`,
    });
  }
  if (nextCursor !== null) {
    omissions.push({
      reason: "result_limit_applied",
      detail: `Results capped at limit=${limit}; the next page continues with cursor.`,
    });
  }
  if (windowTruncated) {
    omissions.push({
      reason: "result_window_truncated",
      detail: `Only the first ${SEARCH_WINDOW_MAX} matches can be paged; refine q, kind, area or status to reach the rest.`,
    });
  }

  // 7. Server-authored next actions
  const nextPage =
    nextCursor === null
      ? null
      : `${facePath}?${searchQueryString({ ...pageQuery, cursor: nextCursor })}`;
  // Agents resolve actions on Stoa, even if they follow them without Accept.
  const edition = facePath === "/search.json" ? "json" : "md";
  const nextActions: SearchNextAction[] = [
    // A very long encoded q can exceed the action href bound; the cursor
    // field still carries the continuation.
    ...(nextPage !== null && nextPage.length <= 512
      ? [{ label: "Next page", method: "GET" as const, href: nextPage }]
      : []),
    {
      label: "Browse problems",
      method: "GET",
      href: `/problems.${edition}`,
    },
    {
      label: "Explore topics",
      method: "GET",
      href: `/areas.${edition}`,
    },
  ];
  if (problemFiltered) {
    const unfiltered = `${facePath}?${searchQueryString({ q: request.q, kind: filterKind, limit })}`;
    if (unfiltered.length <= 512) {
      nextActions.push({
        label: "Search all areas and problem statuses",
        method: "GET",
        href: unfiltered,
      });
    }
  }

  let explanation: string | undefined;
  if (items.length === 0) {
    const scientificHint = scientificKindExplanation(filterKind);
    if (filterKind === "event" && locatorTarget?.kind !== "event") {
      explanation =
        "Use a problem-scoped event citation such as P-EXAMPLE#41, or paste its exact event link.";
    } else if (
      scientificHint !== undefined &&
      (locatorTarget?.kind !== "scientific" || locatorTarget.objectKind !== filterKind)
    ) {
      explanation = scientificHint;
    } else if (locatorTarget && !matchedExact) {
      explanation = "exact_reference_not_found";
    } else {
      explanation = "no_lexical_matches";
    }
  }

  return {
    q: request.q,
    source_cursor: sourceCursor,
    total_matches: windowMatches,
    items: items.map((item) => ({
      ...item,
      read_url:
        item.read_url ??
        (item.kind === "problem" && item.version !== undefined
          ? statementVersionPath(item.id, item.version, "md")
          : `${new URL(item.url).pathname}.md`),
    })),
    ...(nextCursor === null ? {} : { cursor: nextCursor }),
    omitted: omissions,
    next_actions: nextActions,
    explanation,
  };
}
