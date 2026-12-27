import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL } from "../../src/krater/public-content.ts";

/**
 * W2.1 (asimposiumorg-jfi): ledger immutability triggers proven by behaviour on
 * real local D1, not by name.
 *
 * A guard trigger is a BEFORE UPDATE/DELETE trigger whose whole body is
 * `SELECT RAISE(ABORT, '...')`. It is probed when its WHEN is absent, constant
 * (a neutering `WHEN 0` guards nothing, so it is probed as unconditional) or
 * reads only OLD (the probe picks a row the condition covers). A WHEN that
 * reads NEW is a transition rule, not immutability, and is not probed here;
 * Exceptions exercise a forbidden event seq change and a forbidden directive
 * body change, preserving their obligations after lawful-erasure support.
 * A guard that gives way to an operator's removal alone (migration 0191) is
 * probed on a row that no removal names: there it must refuse as before. That
 * it gives way only to the marker is proven in the content-removal lane.
 *
 * Probe ids: a DELETE or plain UPDATE trigger is probed as `name`; an
 * `UPDATE OF a, b` trigger once per guarded column, as `name:a`, `name:b`, so
 * a trigger cut down to fewer columns leaves the others writable and fails.
 * Every probe must be refused with the trigger's own RAISE message. Probes
 * address rows by rowid, so a guarded WITHOUT ROWID table would make the probe
 * throw (loudly); none exists today.
 *
 * trigger-probe-coverage.json lists, per lane, the probe ids that lane must
 * reach, so a trigger that silently stops being probed (an unsatisfiable WHEN,
 * a lane that no longer writes the row) fails that lane. Ids may be added
 * freely; removing one needs a stated reason in the same commit.
 */

const PURE_RAISE_BODY =
  /\bBEGIN\s+SELECT\s+RAISE\s*\(\s*ABORT\s*,\s*'([^']+)'\s*\)\s*;\s*END\s*;?\s*$/i;

/** `WHEN NOT (EXISTS (a removal names this row) AND …)`: refuses every other row.
 * Since 0194 the guard of a private copy also asks that the removal is still open. */
const REMOVAL_EXCEPTION =
  /^\s*NOT\s*\(\s*(EXISTS\s*\(\s*SELECT 1 FROM content_redaction_rows(?: r JOIN content_removals h ON h\.removal_id = r\.removal_id)?\s+WHERE [^()]*\))\s*AND\b/;

/** How a trigger is probed, or why it is not ({ kind: "skip", reason }). */
export function classifyGuardTrigger(name, table, sql) {
  const operation = /\bBEFORE\s+(UPDATE|DELETE)\b/i.exec(sql)?.[1]?.toUpperCase();
  if (operation === undefined) return { kind: "skip", reason: "not-before-update-or-delete" };
  const message = PURE_RAISE_BODY.exec(sql)?.[1];
  if (message === undefined) return { kind: "skip", reason: "conditional-body" };
  const clause = /\bWHEN\b([\s\S]*?)\bBEGIN\b/i.exec(sql)?.[1];
  // Journaled erasure is the sole allowed body rewrite. Keep this historical
  // obligation alive with a forbidden content change, not a no-op UPDATE.
  if (name === "sponsor_directives_no_update" && table === "sponsor_directives") {
    return { kind: "directive-update", name, table, message, filter: "1", ids: [name] };
  }
  // Pending proposals may become accepted, but their deliberately handed-off
  // scientific bytes must never change before or after that transition.
  if (name === "problem_statement_proposal_immutable" && table === "problem_statement_proposals") {
    return { kind: "statement-proposal-update", name, table, message, filter: "1", ids: [name] };
  }
  const removal = REMOVAL_EXCEPTION.exec(clause ?? "")?.[1]?.replace(/\bOLD\./g, "probe_row.");
  const readsRow = clause !== undefined && removal === undefined && /\b(OLD|NEW)\./.test(clause);
  if (readsRow && /\bNEW\./.test(clause) && table !== "events") {
    return { kind: "skip", reason: "transition-rule" };
  }
  const filter =
    removal !== undefined
      ? `NOT ${removal}`
      : readsRow && table !== "events"
        ? clause.replace(/\bOLD\./g, "probe_row.")
        : "1";
  if (operation === "DELETE") return { kind: "delete", name, table, message, filter, ids: [name] };
  if (table === "events") {
    return { kind: "events-update", name, table, message, filter, ids: [name] };
  }
  const of = /\bUPDATE\s+OF\s+([\s\S]*?)\s+ON\b/i.exec(sql)?.[1];
  const columns = of === undefined ? null : of.split(",").map((column) => column.trim());
  return {
    kind: "update",
    name,
    table,
    message,
    filter,
    columns,
    ids: columns === null ? [name] : columns.map((column) => `${name}:${column}`),
  };
}

/**
 * Refusing BEFORE UPDATE/DELETE triggers (transition rules included), each
 * digested over its exact stored SQL. The unit test
 * compares these with the reviewed pins in trigger-probe-coverage.json.
 */
export function refusingTriggerDigests(triggers) {
  return Object.fromEntries(
    triggers
      .filter(
        (trigger) =>
          /\bBEFORE\s+(UPDATE|DELETE)\b/i.test(trigger.sql) && /\bRAISE\s*\(/i.test(trigger.sql),
      )
      .map((trigger) => [
        trigger.name,
        // Raw bytes: a normalization that strips "--" or folds whitespace could
        // hide a change inside a string literal (verifier at 4129ccf2).
        createHash("sha256").update(trigger.sql).digest("hex"),
      ])
      .sort(([left], [right]) => (left < right ? -1 : 1)),
  );
}

const COVERAGE = JSON.parse(
  readFileSync(new URL("./trigger-probe-coverage.json", import.meta.url), "utf8"),
);

export async function assertLedgerTriggersRefuse(db, lane) {
  const triggers = (
    await db
      .prepare("SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY name")
      .all()
  ).results;
  const probed = [];
  const accepted = [];
  const refusedOtherwise = [];
  const unexpectedRefusals = [];
  let skippedTransitionRules = 0;
  const attempt = async (id, statement, message) => {
    probed.push(id);
    try {
      await statement.run();
      accepted.push(id);
    } catch (error) {
      // Refused, but by this trigger? A foreign key or another trigger can
      // refuse the same statement (every event has dependent rows), which would
      // hide a neutered trigger. The refusal must carry its own RAISE message.
      if (!String(error?.message ?? error).includes(message)) {
        refusedOtherwise.push(id);
        // These probes contain only schema identifiers and an internal rowid,
        // never scientific payloads or credentials. Preserve a bounded cause
        // chain so a transport failure cannot masquerade as another DB guard.
        const causes = [];
        let current = error;
        for (let depth = 0; current != null && depth < 3; depth += 1) {
          causes.push({
            name: typeof current?.name === "string" ? current.name.slice(0, 80) : typeof current,
            message: String(current?.message ?? current).slice(0, 512),
          });
          current = current?.cause;
        }
        unexpectedRefusals.push({ id, causes });
      }
    }
  };
  for (const { name, tbl_name: table, sql } of triggers) {
    const probe = classifyGuardTrigger(name, table, sql);
    if (probe.kind === "skip") {
      if (probe.reason === "transition-rule") skippedTransitionRules += 1;
      continue;
    }
    const row = await db
      .prepare(`SELECT rowid AS rid, * FROM ${table} AS probe_row WHERE ${probe.filter} LIMIT 1`)
      .first();
    if (row === null) continue;
    if (probe.kind === "delete") {
      await attempt(
        name,
        db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).bind(row.rid),
        probe.message,
      );
    } else if (probe.kind === "directive-update") {
      await attempt(
        name,
        db
          .prepare(
            "UPDATE sponsor_directives SET body = COALESCE(body, '') || ' [forbidden probe]' WHERE rowid = ?",
          )
          .bind(row.rid),
        probe.message,
      );
    } else if (probe.kind === "statement-proposal-update") {
      await attempt(
        name,
        db
          .prepare(`UPDATE problem_statement_proposals
          SET payload_json = json_set(payload_json, '$.motivation', 'Forbidden replacement')
          WHERE rowid = ?`)
          .bind(row.rid),
        probe.message,
      );
    } else if (probe.kind === "events-update") {
      await attempt(
        name,
        db.prepare("UPDATE events SET seq = seq + 1000000 WHERE rowid = ?").bind(row.rid),
        probe.message,
      );
    } else {
      const columns = probe.columns ?? [Object.keys(row).find((key) => key !== "rid")];
      for (const column of columns) {
        await attempt(
          probe.columns === null ? name : `${name}:${column}`,
          db.prepare(`UPDATE ${table} SET ${column} = ${column} WHERE rowid = ?`).bind(row.rid),
          probe.message,
        );
      }
    }
  }
  const required = COVERAGE.lanes[lane];
  const missing = required === undefined ? [] : required.filter((id) => !probed.includes(id));
  console.log(
    JSON.stringify({
      stage: "ledger-trigger-probes",
      lane,
      probed,
      accepted,
      refused_otherwise: refusedOtherwise,
      unexpected_refusal_diagnostics: unexpectedRefusals,
      coverage_missing: missing,
      coverage_known: required !== undefined,
      skipped_transition_rules: skippedTransitionRules,
    }),
  );
  assert.deepEqual(accepted, [], "every guard trigger refuses its probe");
  assert.deepEqual(refusedOtherwise, [], "each probe is refused by its own trigger");
  assert.deepEqual(missing, [], "this lane still probes every trigger its coverage lists");
}

/**
 * W2.1 (jfi) public search holds only public claims, by behaviour rather than
 * by table names: every FTS row is a claim of a published problem (never a
 * private draft or an unpublished one). After the current index job settles,
 * the indexed text is exactly the claim's current statement. Workshop bytes
 * cannot ride along under a real claim id. Unlisted and redacted claims
 * may stay indexed: search filters those at query time (search/window.ts).
 * When a revision is redacted before its index job runs, the job writes
 * nothing and the prior version stays: search leaves it out as well, because
 * its text is not the claim's current one.
 *
 * Workshop cursors are checked in the workshop-read lane instead: an object's
 * workshop_seq moves to the pair's next value when it is revised or its
 * session closes, so per-pair gaps are normal and only independence between
 * pairs is the invariant.
 */
export async function assertSearchHoldsOnlyPublicClaims(db, { seeded = () => false } = {}) {
  const readInvalidRows = async () => {
    const { results } = await db
      .prepare(
        `SELECT fts.claim_id, fts.problem_id,
                CASE
                  WHEN claim.id IS NULL THEN 'missing_claim'
                  WHEN problem.id IS NULL THEN 'missing_problem'
                  WHEN problem.public_seq = 0 OR problem.status = 'private-draft'
                    THEN 'unpublished_problem'
                  ELSE 'statement_mismatch'
                END AS reason,
                head.id AS head_event_id,
                head.seq AS head_seq,
                head.object_version AS head_version,
                index_job.state AS head_index_state,
                EXISTS (SELECT 1 FROM event_content content WHERE content.event_id = head.id
                  AND content.redacted_at IS NOT NULL) AS head_redacted,
                (SELECT MAX(version.version) FROM claim_versions version
                  WHERE version.problem_id = fts.problem_id AND version.claim_id = fts.claim_id
                    AND version.statement IS fts.statement
                    AND version.version < head.object_version) AS indexed_prior_version
           FROM public_claim_fts fts
           LEFT JOIN claims claim ON claim.problem_id = fts.problem_id AND claim.id = fts.claim_id
           LEFT JOIN problems problem ON problem.id = fts.problem_id
           LEFT JOIN events head ON head.problem_id = claim.problem_id
             AND head.seq = claim.source_seq AND head.object_kind = 'claim'
           LEFT JOIN outbox index_job ON index_job.dedupe_key = 'search.index:' || head.id
          WHERE claim.id IS NULL OR problem.id IS NULL
             OR fts.statement IS NOT claim.statement
             OR problem.public_seq = 0 OR problem.status = 'private-draft'`,
      )
      .all();
    return results;
  };
  const requireCurrentRows = async (invalid) => {
    const indexed = (await db.prepare("SELECT COUNT(*) AS n FROM public_claim_fts").first()).n;
    console.log(
      JSON.stringify({
        stage: "public-search-invariant",
        indexed,
        non_public: invalid.map((row) => `${row.problem_id}/${row.claim_id}`),
        ...(invalid.length === 0 ? {} : { details: invalid }),
      }),
    );
    assert.deepEqual(invalid, [], "public claim search holds only public claims");
  };

  // A known prior version can remain while the current head's job is pending,
  // and for good when that head was redacted before the job ran.
  // Missing/unpublished ownership and any other statement bytes fail at once.
  const isPriorVersion = (row) =>
    row.reason === "statement_mismatch" && row.indexed_prior_version !== null;
  const staysForGood = (row) => isPriorVersion(row) && row.head_redacted === 1;
  const initial = await readInvalidRows();
  const unexpected = initial.filter(
    (row) => !(isPriorVersion(row) && (row.head_index_state === "pending" || staysForGood(row))),
  );
  if (unexpected.length > 0) await requireCurrentRows(unexpected);
  if (initial.length > 0) {
    console.log(JSON.stringify({ stage: "public-search-pending-revisions", details: initial }));
  }

  // r8w / Rule A6: the incrementally maintained index equals a rebuild from
  // the durable public claims. Every claim search may return (published,
  // listed problem, content available and not hidden) has an FTS row with its
  // current statement. The outbox fills the index after commit, so wait for
  // pending search.index jobs first; any claim whose own job is still pending
  // is excluded by name, never silently.
  const pendingIndexJobs = async () =>
    (
      await db
        .prepare(
          "SELECT COUNT(*) AS n FROM outbox WHERE kind = 'search.index' AND state <> 'delivered'",
        )
        .first()
    ).n;
  for (let attempt = 0; attempt < 50 && (await pendingIndexJobs()) > 0; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await requireCurrentRows((await readInvalidRows()).filter((row) => !staysForGood(row)));
  const searchable = `FROM claims
      JOIN problems problem ON problem.id = claims.problem_id
     WHERE problem.public_seq > 0 AND problem.status <> 'private-draft' AND problem.unlisted = 0
       AND ${PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL}`;
  const indexPending = `EXISTS (SELECT 1 FROM outbox
      JOIN events source ON source.id = outbox.event_id
     WHERE outbox.kind = 'search.index' AND outbox.state <> 'delivered'
       AND source.problem_id = claims.problem_id AND source.object_id = claims.id)`;
  const unindexed = (
    await db
      .prepare(
        `SELECT claims.problem_id, claims.id, ${indexPending} AS pending ${searchable}
           AND NOT EXISTS (SELECT 1 FROM public_claim_fts fts
             WHERE fts.problem_id = claims.problem_id AND fts.claim_id = claims.id
               AND fts.statement = claims.statement)`,
      )
      .all()
  ).results;
  const searchableCount = (await db.prepare(`SELECT COUNT(*) AS n ${searchable}`).first()).n;
  // A lane's seeded fixture problems were inserted directly, without the
  // outbox, so their index state proves nothing; they are counted, not checked.
  const seededRows = unindexed.filter((row) => seeded(row.problem_id));
  const stillPending = unindexed.filter((row) => !seeded(row.problem_id) && row.pending);
  const missing = unindexed.filter((row) => !seeded(row.problem_id) && !row.pending);
  console.log(
    JSON.stringify({
      stage: "public-search-completeness",
      searchable: searchableCount,
      missing: missing.map((row) => `${row.problem_id}/${row.id}`),
      excluded_pending_index: stillPending.map((row) => `${row.problem_id}/${row.id}`),
      excluded_seeded_fixture: seededRows.length,
    }),
  );
  assert.deepEqual(
    missing.map((row) => `${row.problem_id}/${row.id}`),
    [],
    "every searchable public claim is in the lexical index with its current statement",
  );
}
