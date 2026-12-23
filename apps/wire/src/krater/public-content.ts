/** What stands in event_content once a payload is gone. */
export const REDACTED_PAYLOAD_JSON = '{"control":"redacted"}';

/** Problems created before titles had to say something can have an empty one. An archive,
 * an export and a problem's detail then name the problem by its id. */
export function problemTitleOrId(problem: { id: string; title: string | null }): string {
  return problem.title?.trim() ? problem.title : problem.id;
}

/** Fail closed when D1 reports `{ success: false }` or omits `results[]`. */
export function checkedD1Rows<T>(
  result: { readonly success?: boolean; readonly results?: T[] } | null | undefined,
  message = "D1 read failed",
): T[] {
  if (!result || result.success === false || !Array.isArray(result.results)) {
    throw new Error(message);
  }
  return result.results;
}

/** Fail closed when D1 batch returns fewer statements or any `{ success: false }`. */
export function checkedD1Batch<T extends { readonly success?: boolean }>(
  results: readonly T[] | null | undefined,
  expectedLength: number,
  message = "D1 batch failed",
): readonly T[] {
  if (
    !Array.isArray(results) ||
    results.length !== expectedLength ||
    results.some((part) => !part || part.success === false)
  ) {
    throw new Error(message);
  }
  return results;
}

/**
 * Fable §9.1 L2 / §10.2: a target whose current (latest-version) content
 * control hides it. Visibility lives in content_controls, never on the event:
 * a restore is a later control row, so the content returns unchanged.
 * `problemExpr` and `targetExpr` are SQL expressions from the consuming query.
 * The reserved literal `'problem'` denotes the whole scope, including older
 * controls stored under that problem's own ID. Each spelling keeps its own
 * version history: restoring one cannot override a still-hidden other spelling.
 * Other target expressions retain exact object/version/event semantics.
 */
export function hiddenByContentControlSql(problemExpr: string, targetExpr: string): string {
  const targets =
    targetExpr === "'problem'"
      ? `hidden_control.target_ref IN ('problem', ${problemExpr})`
      : `hidden_control.target_ref = ${targetExpr}`;
  return `EXISTS (
  SELECT 1 FROM content_controls hidden_control
  WHERE hidden_control.problem_id = ${problemExpr}
    AND ${targets}
    AND hidden_control.visibility = 'hidden'
    AND hidden_control.version = (
      SELECT MAX(latest_control.version) FROM content_controls latest_control
      WHERE latest_control.problem_id = hidden_control.problem_id
        AND latest_control.target_ref = hidden_control.target_ref
    )
)`;
}

/** Current controls for the exact immutable event supplying a work product.
 * A whole-object restore cannot override an independently hidden version or
 * event, and a historical cursor never overrides present-day controls.
 * `eventAlias` is a code-owned SQL alias, not request input. This checks only
 * controls; callers still establish public scope, digest and byte availability.
 */
export function eventContentHiddenSql(eventAlias: string): string {
  const problem = `${eventAlias}.problem_id`;
  return `(${hiddenByContentControlSql(problem, "'problem'")}
    OR ${hiddenByContentControlSql(problem, `${eventAlias}.object_id`)}
    OR ${hiddenByContentControlSql(problem, `${eventAlias}.object_id || '@' || ${eventAlias}.object_version`)}
    OR ${hiddenByContentControlSql(problem, `'#' || ${eventAlias}.seq`)})`;
}

/**
 * Read-side law for the current `claims` row (use that exact SQL table name).
 * A retained projection is not publication authority. Its same-problem source
 * event must be public, digest-bound, and still have available content.
 * Content a current control hides (problem, claim, exact version or event) is
 * unavailable exactly like redacted content, and returns on restore.
 * Keep this in the consuming SELECT so redaction cannot race a separate probe.
 */
export const PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL = `(EXISTS (
  SELECT 1 FROM events public_event
  JOIN event_content public_content
    ON public_content.event_id = public_event.id
   AND public_content.payload_sha256 = public_event.payload_sha256
  JOIN problems public_problem ON public_problem.id = public_event.problem_id
  WHERE public_event.problem_id = claims.problem_id
    AND public_event.object_id = claims.id AND public_event.object_kind = 'claim'
    AND public_event.type IN ('claim.created', 'claim.revised')
    AND public_event.seq = claims.source_seq
    AND public_event.payload_sha256 = claims.payload_sha256
    AND public_event.seq <= public_problem.public_seq
    AND public_content.redacted_at IS NULL
    AND NOT ${eventContentHiddenSql("public_event")}
))`;
