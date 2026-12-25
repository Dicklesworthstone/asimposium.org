import {
  getMoveTemplate,
  type NextMoveCandidate,
  NextMoveCandidateSchema,
  type ProblemRole,
  type SessionIntent,
} from "@asimposium/contracts";
import {
  type ComposedPack,
  neutralizeUntrustedBody,
  type PackCandidate,
  PackComposerError,
  type PackComposerInput,
} from "@asimposium/render";
import type { D1Database } from "@cloudflare/workers-types";
import type { FellowCredentialBinding } from "../enrollment/service.ts";
import { copyLabeled } from "../ifc/lattice.ts";
import {
  filterMovesByPermissions,
  isStatementReviewMove,
} from "../mega-commands/move-permissions.ts";
import {
  type MegaCommandsMoveProvider,
  TruthfulProductionMovesProvider,
} from "../mega-commands/provider.ts";

export interface WorkingMovesPackInput {
  readonly db: D1Database;
  readonly problemId: string;
  readonly sessionId: string;
  readonly credential: FellowCredentialBinding;
  readonly role: ProblemRole | "none";
  readonly cursor: number;
  readonly effectivePermissions: Record<string, boolean>;
  readonly promotionLimited?: boolean;
  /** Read from the owned session; a preference never creates write authority. */
  readonly sessionIntent?: SessionIntent;
}

export interface WorkingMovesPackSection {
  readonly candidates: PackCandidate[];
  readonly omitted: { reason: string; detail: string }[];
  readonly primaryMove: NextMoveCandidate | null;
  readonly alternatives: readonly NextMoveCandidate[];
  readonly degraded: boolean;
}

const FAILURE_DETAILS = {
  MOVES_CURSOR_CHANGED:
    "working-moves: public state changed during selection; refresh this working pack for a coherent recommendation.",
  MOVES_CURSOR_INVALID: "working-moves: the captured public cursor could not be verified.",
  MOVES_SCOPE_UNAVAILABLE:
    "working-moves: canonical move discovery currently requires a listed public problem and current membership.",
  MOVES_PARTIAL:
    "working-moves: at least one bounded source was incomplete; available recommendations are not a complete search.",
  MOVES_UNAVAILABLE:
    "working-moves: canonical selection is temporarily unavailable; refresh this pack before choosing a move.",
} as const;

function unavailable(code = "MOVES_UNAVAILABLE"): WorkingMovesPackSection {
  return {
    candidates: [],
    omitted: [
      {
        reason: "moves_unavailable",
        detail: Object.hasOwn(FAILURE_DETAILS, code)
          ? FAILURE_DETAILS[code as keyof typeof FAILURE_DETAILS]
          : FAILURE_DETAILS.MOVES_UNAVAILABLE,
      },
    ],
    primaryMove: null,
    alternatives: [],
    degraded: true,
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sessionRequest(value: unknown, sessionId: string): unknown {
  if (
    !record(value) ||
    (value.method !== "GET" && value.method !== "POST") ||
    typeof value.path !== "string" ||
    !value.path.startsWith("/v1/sessions/{id}/")
  )
    return value;
  return {
    ...value,
    path: value.path.replace(
      "/v1/sessions/{id}/",
      `/v1/sessions/${encodeURIComponent(sessionId)}/`,
    ),
  };
}

function redundantSessionOpen(value: unknown, problemId: string): boolean {
  return (
    record(value) &&
    value.method === "POST" &&
    value.path === "/v1/sessions" &&
    value.idempotency_key_required === true &&
    Object.keys(value).every((key) =>
      ["method", "path", "idempotency_key_required", "body"].includes(key),
    ) &&
    record(value.body) &&
    value.body.problem_id === problemId &&
    Object.keys(value.body).every((key) => ["problem_id", "intent"].includes(key))
  );
}

/** Discovery explains a move before a session exists. A working pack already
 * identifies its owned session and has selected the move, so repeat only its
 * actionable contract. Keep scientific descriptions, source pins, selection
 * boundaries and all unknown fields; only known redundant guidance is removed.
 * This projection never changes the canonical selector's returned objects. */
function workingMove(move: NextMoveCandidate, input: WorkingMovesPackInput): NextMoveCandidate {
  const template = getMoveTemplate(move.move);
  const contract = { ...move.contract };
  for (const key of ["move", "title", "trigger"] as const) {
    if (contract[key] === template[key]) delete contract[key];
  }
  if (Object.hasOwn(contract, "request"))
    contract.request = sessionRequest(contract.request, input.sessionId);
  if (record(contract.preparation)) {
    const preparation = { ...contract.preparation };
    if (redundantSessionOpen(preparation.open_session, input.problemId))
      delete preparation.open_session;
    // Bind request locations, never text, source pins or authored JSON examples.
    for (const key of ["workshop_first", "publication_request", "close_request"] as const) {
      if (Object.hasOwn(preparation, key))
        preparation[key] = sessionRequest(preparation[key], input.sessionId);
    }
    // The saved first-claim request already contains these exact field names
    // and values. Other move kinds and partial hints keep their field guidance.
    const example = preparation.saved_promotion_example;
    if (move.move === "state-claim" && record(example)) {
      if (
        Array.isArray(contract.required_fields) &&
        contract.required_fields.every(
          (field) => typeof field === "string" && Object.hasOwn(example, field),
        )
      )
        delete contract.required_fields;
      if (
        record(contract.prefilled_hints) &&
        Object.entries(contract.prefilled_hints).every(([key, value]) => example[key] === value)
      )
        delete contract.prefilled_hints;
    }
    contract.preparation = preparation;
  }
  return { ...move, contract };
}

function alternativeOmission(problemId: string) {
  return {
    reason: "working_move_alternatives_omitted",
    detail: `Read /v1/p/${encodeURIComponent(problemId)}/next for the full current selection.`,
  };
}

/** Re-measure the same captured inputs with complete lower-ranked contracts
 * removed one at a time. The callback accounts for the actual response,
 * including sponsor directives and scientific-context omissions. */
export function composeWithWorkingMoveBudget(
  input: PackComposerInput,
  compose: (selection: PackComposerInput) => ComposedPack,
): ComposedPack {
  const full = compose(input);
  if (
    input.profile !== "working" ||
    !full.omitted.some(({ reason }) => reason === "budget_exceeded") ||
    full.items.some(({ id }) => id === "SYS-working-moves")
  )
    return full;
  const candidate = input.candidates.find(
    (item) =>
      item.id === "SYS-working-moves" &&
      item.scope === "system" &&
      item.kind === "move" &&
      !item.untrusted,
  );
  if (!candidate) return full;
  // Only the validated selector below authors this system item.
  const body: { alternatives: unknown[] } = JSON.parse(candidate.body);
  const disclosure = alternativeOmission(input.problem);
  const declared = input.omitted ?? [];
  const omitted = declared.some(({ reason }) => reason === disclosure.reason)
    ? declared
    : [...declared, disclosure];
  for (let count = body.alternatives.length - 1; count >= 0; count--) {
    const shortened = JSON.stringify({ ...body, alternatives: body.alternatives.slice(0, count) });
    try {
      const pack = compose({
        ...input,
        candidates: input.candidates.map((item) =>
          item === candidate ? copyLabeled(item, { body: shortened }) : item,
        ),
        omitted,
      });
      if (pack.items.some(({ id }) => id === candidate.id)) return pack;
    } catch (error) {
      // The extra disclosure alone can exceed a full envelope. Shorter
      // variants require that same envelope; keep the original valid pack.
      if (error instanceof PackComposerError && error.code === "MANDATORY_OVERHEAD_EXCEEDS_BUDGET")
        return full;
      throw error;
    }
  }
  return full;
}

/** Adapt the same bounded scientific selector used by /next into one whole
 * pack item. All instructions originate in canonical move builders: statements,
 * witnesses, reports and workshop prose remain behind their fenced read URLs.
 * A head mismatch omits the entire recommendation rather than mixing cuts. */
export async function readWorkingMovesPack(
  input: WorkingMovesPackInput,
  provider: MegaCommandsMoveProvider = new TruthfulProductionMovesProvider(),
): Promise<WorkingMovesPackSection> {
  try {
    if (!Number.isSafeInteger(input.cursor) || input.cursor < 0)
      return unavailable("MOVES_CURSOR_INVALID");
    const result = await provider.nextMoves({
      db: input.db,
      problemId: input.problemId,
      fellowId: input.credential.fellowId,
      credential: input.credential,
      role: input.role,
      effectivePermissions: input.effectivePermissions,
      capturedCursor: input.cursor,
      publicWritesLimited: input.promotionLimited,
      sessionIntent: input.sessionIntent,
    });
    if (
      result.alternatives.length > 2 ||
      (result.primaryMove === null && result.alternatives.length)
    )
      return unavailable();
    const rawMoves = result.primaryMove ? [result.primaryMove, ...result.alternatives] : [];
    if (rawMoves.length > 0 && result.capturedCursor !== input.cursor)
      return unavailable("MOVES_CURSOR_CHANGED");
    if (result.degraded && rawMoves.length === 0) return unavailable(result.degradedReason);

    for (const move of rawMoves) {
      if (!NextMoveCandidateSchema.safeParse(move).success || !move.refs.includes(input.problemId))
        return unavailable();
      const preparation = move.contract.preparation;
      if (
        !record(preparation) ||
        preparation.problem_id !== input.problemId ||
        (move.move !== "idle-close" && preparation.captured_cursor !== input.cursor)
      )
        return unavailable("MOVES_CURSOR_CHANGED");
    }

    // Caller restrictions can only reduce the provider's current central
    // authorization; stale UI hints cannot create authority.
    const effectivePermissions = Object.fromEntries(
      ["read", "session_open", "workshop_push", "promote", "evidence", "dead_end", "review"].map(
        (permission) => [
          permission,
          input.effectivePermissions[permission] === true &&
            result.effectivePermissions?.[permission] === true,
        ],
      ),
    );
    const permitted = filterMovesByPermissions(
      rawMoves,
      effectivePermissions,
      input.promotionLimited,
    ).map((move) =>
      isStatementReviewMove(move)
        ? {
            ...move,
            contract: {
              ...move.contract,
              request: {
                ...(record(move.contract.request) ? move.contract.request : {}),
                path: `/v1/problems/${encodeURIComponent(input.problemId)}/statement-review`,
              },
              prefilled_hints: {
                ...(record(move.contract.prefilled_hints) ? move.contract.prefilled_hints : {}),
                session_id: input.sessionId,
              },
            },
          }
        : move,
    );
    const primaryMove = permitted[0] ?? null;
    const alternatives = permitted.slice(1, 3);
    const omitted: WorkingMovesPackSection["omitted"] = [];
    if (result.degraded)
      omitted.push({ reason: "moves_degraded", detail: FAILURE_DETAILS.MOVES_PARTIAL });
    if (permitted.length < rawMoves.length)
      omitted.push({
        reason: "moves_permission_filtered",
        detail:
          "working-moves: recommendations requiring unavailable permissions or public-write quota were omitted.",
      });
    const selection = {
      captured_cursor: input.cursor,
      primary_move: primaryMove === null ? null : workingMove(primaryMove, input),
      alternatives: alternatives.map((move) => workingMove(move, input)),
      degraded: result.degraded,
      selection_boundary:
        result.selectionBoundary ??
        "Canonical bounded move selection. A recommendation is not an assignment, reservation, result or authorization.",
    };
    let body = JSON.stringify(selection);
    // Preserve the longest ranked prefix within the item ceiling. A
    // lower-ranked contract cannot replace or truncate the primary.
    while (body.length > 18000 || neutralizeUntrustedBody(body).text.length > 18000) {
      if (selection.alternatives.length === 0)
        return {
          ...unavailable(),
          omitted: [
            ...omitted,
            {
              reason: "item_too_large",
              detail: `Read /v1/p/${encodeURIComponent(input.problemId)}/next for the full recommendation.`,
            },
          ],
        };
      selection.alternatives.pop();
      body = JSON.stringify(selection);
    }
    if (selection.alternatives.length < alternatives.length)
      omitted.push(alternativeOmission(input.problemId));
    return {
      candidates: [
        {
          kind: primaryMove ? "move" : "standing-context",
          id: primaryMove ? "SYS-working-moves" : "SYS-working-moves-empty",
          scope: "system",
          untrusted: false,
          tokens: 1,
          body,
          why_included: primaryMove
            ? "canonical highest-priority permitted move and at most two alternatives at this public cursor"
            : "canonical bounded selection found no permitted move at this public cursor",
          stable_prefix: 30,
        },
      ],
      omitted,
      primaryMove,
      alternatives: alternatives.slice(0, selection.alternatives.length),
      degraded: result.degraded,
    };
  } catch {
    // SQL and loader errors may contain private identifiers. Only the fixed
    // recovery text above is reflected into an authenticated pack.
    return unavailable();
  }
}
