#!/usr/bin/env node
/**
 * Planted-defect registry and runner (beads codz, wty4, lu59, p4b, 10lz,
 * ncnw, kqz5, f37v, kw85). Each plant re-introduces one real defect that a
 * real-bindings lane (or unit test) must catch.
 *
 *   node scripts/planted-defects.mjs --check
 *       Every plant's `find` snippet still matches its file exactly once in
 *       this checkout (run by scripts/suite/planted-defects.test.ts), so plants
 *       cannot silently rot.
 *   node scripts/planted-defects.mjs --run <export-dir> --revision <sha> [--only <id,...>]
 *       In an export of <sha> (`git archive <sha> | tar -x -C <export-dir>`,
 *       then `bun install` there), apply each plant, run its lane, REQUIRE a
 *       non-zero exit, and write the original bytes back. The export must match
 *       <sha> byte for byte before and after (untracked files such as
 *       node_modules are ignored). Never run against the primary working tree,
 *       and never use a git worktree (AGENTS.md). A target that is its own git
 *       checkout is verified with `git status` instead; fixtures use that. The
 *       runner never creates or removes directories.
 *
 * Exit: 0 every plant caught; 1 a plant survived, was inconclusive (timeout,
 * kill, build error), had no passing control, or a restore failed or could not
 * be verified; 2 usage.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LANE = (name) => ["node", `apps/wire/test/integration/${name}-real-bindings.mjs`];
const UNIT = (file) => ["bun", "test", "--timeout=120000", file];
const LEDGER_JOURNEY = (pattern) => [
  "bun",
  "test",
  "/dev/null",
  "--timeout=120000",
  "e2e/tests/public-ledger.test.ts",
  "--test-name-pattern",
  pattern,
];

export const PLANTS = [
  // Keep the IDs aligned with purpose-map.json and the recorded clean controls.
  {
    id: "F2-history",
    bead: "snpe",
    file: "apps/wire/src/sessions/session-directory.ts",
    find: "'closed_at', closed_at)) FROM",
    replace: "'closed_at', NULL)) FROM",
    command: LEDGER_JOURNEY("a Fellow resumes"),
  },
  {
    id: "F2-handback",
    bead: "snpe",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "body: handback.handback,",
    replace: "body: handback.handback.slice(0, 10),",
    command: LEDGER_JOURNEY("a Fellow resumes"),
  },
  {
    id: "F5-statement",
    bead: "snpe",
    file: "apps/wire/src/sessions/ledger-pack.ts",
    find: "projected.statement = payload.statement;\n            if (statementContext !== undefined)",
    replace:
      "projected.statement = payload.falsifier;\n            if (statementContext !== undefined)",
    command: LEDGER_JOURNEY("a public reader"),
  },
  {
    id: "F5-sponsor",
    bead: "snpe",
    file: "apps/wire/src/sessions/ledger-pack.ts",
    find: "'fellow', e.actor_fellow_id, 'sponsor', e.actor_sponsor_id,",
    replace: "'fellow', e.actor_fellow_id, 'sponsor', e.actor_fellow_id,",
    command: LEDGER_JOURNEY("a public reader"),
  },
  {
    id: "F6-link",
    bead: "snpe",
    file: "apps/wire/src/discovery/discovery.ts",
    find: `error_dictionary: \`\${origin}/errors.json\`,`,
    replace: `error_dictionary: \`\${origin}/errors.md\`,`,
    command: LEDGER_JOURNEY("an agent finds"),
  },
  {
    id: "F6-repair",
    bead: "snpe",
    file: "apps/wire/src/discovery/error-dictionary-router.ts",
    find: "? renderErrorDocumentationMarkdown(data)",
    replace: "? data.title",
    command: LEDGER_JOURNEY("an agent finds"),
  },
  {
    id: "F9-tail",
    bead: "snpe",
    file: "scripts/verify-export.ts",
    find: "process.exit(result.ok && journalOk ? 0 : 1);",
    replace: "process.exit(journalOk ? 0 : 1);",
    command: LEDGER_JOURNEY("a public reader"),
  },
  {
    id: "F9-pins",
    bead: "snpe",
    file: "scripts/verify-export.ts",
    find: 'trustedKeys = JSON.parse(readFileSync(keysPath, "utf8"));',
    replace: "trustedKeys = [];",
    command: LEDGER_JOURNEY("a public reader"),
  },
  {
    id: "conflict-sql-pre-0054",
    bead: "codz",
    file: "apps/wire/src/mega-commands/conflict-moves.ts",
    find: "AND ((c.claim_a_id = source.object_id AND c.claim_a_version = source.object_version",
    replace: "AND ((c.object_a = source.object_id AND c.claim_a_version = source.object_version",
    command: LANE("moves"),
  },
  {
    id: "inverted-move-ranking",
    bead: "codz",
    file: "apps/wire/src/mega-commands/move-selection.ts",
    find: "  return (MOVE_PRIORITY_TIER[a.move] ?? 99) - (MOVE_PRIORITY_TIER[b.move] ?? 99);",
    replace: "  return (MOVE_PRIORITY_TIER[b.move] ?? 99) - (MOVE_PRIORITY_TIER[a.move] ?? 99);",
    command: LANE("moves"),
  },
  {
    id: "roster-slot-over-allocation",
    bead: "codz",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "                       ) >= p.writer_cap THEN 'observer'",
    replace: "                       ) >= p.writer_cap + 1 THEN 'observer'",
    command: LANE("roster-race"),
  },
  {
    id: "matching-without-sponsor-exclusion",
    bead: "codz",
    file: "apps/wire/src/review-requests/matching-sql.ts",
    find: "  AND f.sponsor_id NOT IN (json_extract(j, '$.author_sponsor'), json_extract(j, '$.sender_sponsor'))\n",
    replace: "",
    command: LANE("matchmaking"),
  },
  {
    id: "honors-prefilter-admits-weaker-dispositions",
    bead: "codz",
    file: "apps/wire/src/discovery/honors-eligibility.ts",
    // The old inline page predicate is gone. Test the current pure candidate
    // policy, before bounded graph/source reads. Later recognition guards
    // remain independent; this plant does not establish an end-to-end award.
    find: '    fold.disposition !== "strongly-supported" ||',
    replace:
      '    (fold.disposition !== "strongly-supported" && fold.disposition !== "open" && fold.disposition !== "corroborated") ||',
    command: UNIT("apps/wire/test/unit/honors-eligibility.test.ts"),
  },
  {
    id: "transfer-cancel-unguarded",
    bead: "wty4",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "            SET status = 'cancelled', resolved_at = ?\n          WHERE transfer_id = ? AND status = 'pending'`,",
    replace:
      "            SET status = 'cancelled', resolved_at = ?\n          WHERE transfer_id = ?`,",
    // The read-side pending check refuses a sequential cancel, so the SQL
    // guard matters only under interleaving: also delay the cancel's commit
    // (the 2nd such batch in the file) so the racing accept lands first. The
    // delay is a scheduling condition, not a defect.
    also: [
      {
        find: "    try {\n      const results = await this.#db.batch(statements);\n      if ((results[0]?.meta.changes ?? 0) < 1) {\n        // Only a still-pending offer can be resolved",
        replace:
          "    try {\n      await new Promise((resolve) => setTimeout(resolve, 300));\n      const results = await this.#db.batch(statements);\n      if ((results[0]?.meta.changes ?? 0) < 1) {\n        // Only a still-pending offer can be resolved",
        nth: 2,
      },
    ],
    command: LANE("identity-lifecycle"),
  },
  {
    id: "transferred-fellow-breaks-receiver-list",
    bead: "mtx",
    file: "apps/wire/src/enrollment/d1-store.ts",
    // Drops only the accepted-transfer branch of the grant validity check.
    find: "\t\t\t                 AND moved.target_sponsor_id = grant_row.sponsor_id\n",
    replace: "\t\t\t                 AND moved.target_sponsor_id = grant_row.sponsor_id AND 0\n",
    command: LANE("identity-lifecycle"),
  },
  {
    id: "transfer-double-accept",
    bead: "wty4",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "          WHERE transfer_id = ? AND status = 'pending' AND expires_at > ?",
    replace: "          WHERE transfer_id = ? AND expires_at > ?",
    command: LANE("identity-lifecycle"),
  },
  {
    id: "account-deletion-orphans-active-fellows",
    bead: "wty4",
    file: "apps/wire/src/krater/retention.ts",
    find: "          WHERE sponsor_id = ? AND status != 'revoked'`,",
    replace: "          WHERE sponsor_id = ? AND status NOT IN ('revoked', 'active')`,",
    command: LANE("identity-lifecycle"),
  },
  {
    id: "nonce-expiry-in-milliseconds",
    bead: "p4b",
    file: "apps/wire/src/krater/retention.ts",
    find: 'WHERE expires_at <= ?").bind(nowSeconds)',
    replace: 'WHERE expires_at <= ?").bind(nowMs)',
    command: LANE("security-retention"),
  },
  {
    id: "deletion-journal-replay-skips-drafts",
    bead: "p4b",
    file: "apps/wire/src/krater/retention.ts",
    find: '      if (exists === null || (exists.status === "private-draft" && exists.public_seq === 0)) {',
    replace: "      if (exists === null) {",
    command: LANE("deletion-journal"),
  },
  {
    id: "credential-replay-skipped",
    bead: "p4b",
    file: "apps/wire/src/krater/retention.ts",
    find: "      if (live) {\n        if (revokeCredential === undefined) {",
    replace: "      if (false as boolean) {\n        if (revokeCredential === undefined) {",
    command: LANE("deletion-journal"),
  },
  {
    id: "fellow-revoke-not-journaled",
    bead: "p4b",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: '        attempt.toStatus === "revoked"\n          ? await this.revocationJournal(',
    replace:
      '        (attempt.toStatus as string) === "PLANTED-never"\n          ? await this.revocationJournal(',
    command: LANE("deletion-journal"),
  },
  {
    id: "panic-not-journaled",
    bead: "p4b",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "        await this.revocationJournal({ sponsorId: attempt.sponsorId }, effectiveAt),",
    replace: "        [],",
    command: LANE("deletion-journal"),
  },
  {
    id: "denial-not-journaled",
    bead: "p4b",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "          ...(idempotency === undefined ? [] : [this.idempotencyStatement(idempotency)]),\n          denialJournal,\n        ];",
    replace:
      '          ...(idempotency === undefined ? [] : [this.idempotencyStatement(idempotency)]),\n          sql(this.#db, "SELECT ?", denialJournal === undefined ? 0 : 1),\n        ];',
    command: LANE("deletion-journal"),
  },
  {
    id: "transfer-accept-not-journaled",
    bead: "p4b",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "        { sql: acceptedByThisAttempt, bindings: [attempt.transferId, attempt.now] },",
    replace: '        { sql: "0 AND ? AND ?", bindings: [attempt.transferId, attempt.now] },',
    command: LANE("deletion-journal"),
  },
  {
    id: "transfer-replay-skipped",
    bead: "p4b",
    file: "apps/wire/src/krater/retention.ts",
    find: "          \"UPDATE sponsor_fellow_transfers SET status = ?, resolved_at = ? WHERE transfer_id = ? AND status = 'pending'\",",
    replace:
      "          \"UPDATE sponsor_fellow_transfers SET status = ?, resolved_at = ? WHERE transfer_id = ? AND status = 'PLANTED-never'\",",
    command: LANE("deletion-journal"),
  },
  {
    id: "artifact-binds-unverified-bytes",
    bead: "y2t7",
    file: "apps/wire/src/krater/artifact-store.ts",
    find: "    const inspected = await inspectArtifact(bytes, row.encoding, row.sha256);",
    replace:
      "    const inspected = await inspectArtifact(bytes, row.encoding, await artifactSha256(bytes));",
    // R2's own sha256 checksum on the CAS put is a second, independent check
    // (independent verification 3 found the single-edit plant survived), so
    // the defect "bind bytes that are not the declared object" removes both.
    also: [
      {
        find: "    await putVerifiedBytes(bucket, casKey(row.sha256), bytes, row.sha256, inspected.contentType);",
        replace:
          "    await putVerifiedBytes(bucket, casKey(row.sha256), bytes, await artifactSha256(bytes), inspected.contentType);",
      },
    ],
    command: LANE("artifact"),
  },
  {
    id: "restore-skips-chain-verification",
    bead: "p4b",
    file: "apps/wire/src/krater/restore.ts",
    find: "  if (!verification.intact) {",
    replace: "  if (false && !verification.intact) {",
    command: LANE("export-restore"),
  },
  {
    id: "safe-restore-ignores-journal",
    bead: "p4b",
    file: "apps/wire/src/krater/retention.ts",
    // Keep genuine head verification so this fault reaches the actual control
    // replay/resurrection checks, rather than failing on a missing fake head.
    find: "  const { records, head } = await verifiedJournalRecords(\n    options.deletionJournalNdjson,\n    options.verifyKeys,\n    options.readCurrentJournal,\n  );\n  // Detect a conflicting control history",
    replace:
      "  const { head } = await verifiedJournalRecords(\n    options.deletionJournalNdjson,\n    options.verifyKeys,\n    options.readCurrentJournal,\n  );\n  const records: RetentionControlRecord[] = [];\n  // Detect a conflicting control history",
    command: LANE("export-restore"),
  },
  {
    id: "backup-omits-signed-checkpoints",
    bead: "10lz",
    file: "apps/wire/src/krater/backup.ts",
    find: "  if (options.checkpointVerifyKeys !== undefined) {",
    replace: "  if ((options.checkpointVerifyKeys as unknown) === 'PLANTED-never') {",
    command: LANE("export-restore"),
  },
  {
    id: "backup-resume-repeats-boundary",
    bead: "p4b",
    file: "apps/wire/src/krater/backup.ts",
    find: "\"SELECT id, title FROM problems WHERE status <> 'private-draft' AND id > ? ORDER BY id LIMIT ?\"",
    replace:
      "\"SELECT id, title FROM problems WHERE status <> 'private-draft' AND id >= ? ORDER BY id LIMIT ?\"",
    command: LANE("export-restore"),
  },
  {
    id: "hypothesis-id-digits-only",
    bead: "qvzk",
    // The defect that made every public hypotheses face fail for real
    // (Crockford-minted) hypothesis ids.
    file: "packages/contracts/src/hypotheses.ts",
    find: "  .regex(/^H-(?:[0-9A-HJKMNP-TV-Z]{1,78}|[0-9a-f]{64})(?![\\s\\S])/);",
    replace: "  .regex(/^H-[0-9]{1,78}(?![\\s\\S])/);",
    command: LANE("hypotheses-evidence"),
  },
  {
    id: "hypothesis-item-face-unrouted",
    bead: "qvzk",
    file: "apps/wire/src/ledger/hypotheses-router.ts",
    find: 'app.on(["GET", "HEAD"], "/p/:id/hypotheses/:target", async (c) => {',
    replace: 'app.on(["GET", "HEAD"], "/p/:id/hypotheses-planted/:target", async (c) => {',
    command: LANE("hypotheses-evidence"),
  },
  {
    id: "item-face-keeps-sibling-records",
    bead: "qvzk",
    file: "apps/wire/src/ledger-face.ts",
    find: '      .filter((item) => focus === undefined || item.kind === "claim-detail" || item.id === focus)',
    replace: '      .filter((item) => focus === undefined || item.kind !== "PLANTED-never")',
    command: LANE("reviews"),
  },
  {
    id: "evidence-item-face-blocked-by-guard",
    bead: "qvzk",
    file: "apps/wire/src/app.ts",
    find: '        (segments[3] === "evidence" &&',
    replace: '        (segments[3] === "evidence-planted" &&',
    command: LANE("hypotheses-evidence"),
  },
  {
    id: "relation-face-ignores-seq",
    bead: "qvzk",
    file: "apps/wire/src/ledger/claim-relations-read.ts",
    find: "    AND (json_extract(j, '$.relationSeq') IS NULL OR e.seq = json_extract(j, '$.relationSeq'))",
    replace:
      "    AND (json_extract(j, '$.relationSeq') IS NULL OR json_extract(j, '$.relationSeq') IS NOT NULL)",
    command: LANE("relations-gaps"),
  },
  {
    id: "export-verifier-trusts-header",
    bead: "10lz",
    file: "scripts/verify-export.ts",
    find: "  if (last !== undefined && !signedRoots.has(last.seq)) {",
    replace: "  if (false && last !== undefined && !signedRoots.has(last.seq)) {",
    command: UNIT("scripts/suite/verify-export.test.ts"),
  },
  {
    id: "novelty-counts-same-sponsor",
    bead: "ncnw",
    // Novelty now comes from the complete scientific fold. Both its source
    // selection and recorded tier reject same-sponsor authority; defeat both
    // sites to model the original semantic fault without changing its detector.
    file: "apps/wire/src/ledger/scientific-disposition.ts",
    find: "      row.sponsor_id !== noveltyClaim.sponsorId",
    replace: "      true",
    also: [
      {
        find: '    if (noveltyVerdict !== undefined && carriesWeight && tier !== "T0")',
        replace: "    if (noveltyVerdict !== undefined && carriesWeight)",
      },
    ],
    command: LANE("novelty"),
  },
  {
    id: "publish-not-screened",
    bead: "kqz5",
    file: "apps/wire/src/problems/router.ts",
    find: '      action.action === "publish" ||\n',
    replace: "      (false as boolean) ||\n",
    command: LANE("problem-screening"),
  },
  {
    id: "malformed-provider-output-passes",
    bead: "kqz5",
    // A parser that fails open: unparseable model output becomes a complete,
    // well-formed pass. The route has further independent layers
    // (assertProviderResponse, the public-action check, the SCREENED
    // attestation), so the plant must yield a result every layer accepts;
    // adapter- and partial-parser plants survived for that reason.
    file: "apps/wire/src/screening/workers-ai.ts",
    find: '    throw new TypeError("Workers AI completion is not parseable JSON.");',
    replace:
      '    return { decision: "pass", coarse_category: "benign-context", category_score_bands: Object.fromEntries(POLICY_CATEGORIES.map((c) => [c, undefined])) } as never;',
    command: [
      "node",
      "apps/wire/test/integration/discovery-real-bindings.mjs",
      "malformed-provider",
    ],
  },
  {
    id: "herald-refresh-silent",
    bead: "f37v",
    file: "apps/wire/src/herald/room-core.ts",
    find: "      this.send(socket, a, Math.max(head.seq, a.acknowledged), now);\n    }\n  }",
    replace: "      void now;\n    }\n  }",
    command: LANE("herald-room"),
  },
  {
    id: "herald-room-ignores-missing-0078",
    bead: "f37v",
    file: "apps/wire/src/herald/runtime.ts",
    find: "    if (!(await heraldRoomSchemaReady(env.DB))) {",
    replace: "    if (false as boolean) {",
    command: LANE("herald-room"),
  },
  {
    id: "herald-wrangler-dev-ignores-missing-0078",
    bead: "f37v",
    file: "apps/wire/src/herald/runtime.ts",
    find: "    if (!(await heraldRoomSchemaReady(env.DB))) {",
    replace: "    if (false as boolean) {",
    command: ["bash", "scripts/e2e-herald-wrangler-dev.sh"],
  },
  {
    id: "event-tail-cursor-duplicates",
    bead: "lu59",
    file: "apps/wire/src/ledger/event-tail-read.ts",
    find: "  ON e.problem_id = p.id AND e.seq > ? AND e.seq <= p.through AND e.seq <= p.public_seq",
    replace:
      "  ON e.problem_id = p.id AND e.seq >= ? AND e.seq <= p.through AND e.seq <= p.public_seq",
    command: LANE("stoa-surface"),
  },
  {
    id: "notice-producer-drops-reviews",
    bead: "lu59",
    file: "apps/wire/src/inbox/event-delivery.ts",
    find: '  const isReview = job.type === "review.created" && job.object_kind === "review";',
    replace: "  const isReview = false as boolean;",
    command: LANE("stoa-surface"),
  },
  {
    id: "revision-notices-ignore-follows",
    bead: "lu59",
    // Two producers can reach a follower: the synchronous revision producer
    // (FOLLOW_RECIPIENTS_SQL) and the async delivery candidates; the defect
    // "follows are ignored" disables both (the one-edit plant survived).
    file: "apps/wire/src/inbox/follow-access.ts",
    find: "    SELECT f.principal_id FROM problem_follows f JOIN target p ON p.id = f.problem_id",
    replace:
      "    SELECT f.principal_id FROM problem_follows f JOIN target p ON p.id = f.problem_id WHERE 0",
    also: [
      {
        file: "apps/wire/src/inbox/event-delivery.ts",
        find: "          SELECT pf.principal_id FROM source e JOIN problem_follows pf ON pf.problem_id = e.problem_id",
        replace:
          "          SELECT pf.principal_id FROM source e JOIN problem_follows pf ON 0 AND pf.problem_id = e.problem_id",
      },
    ],
    command: LANE("stoa-surface"),
  },
  {
    id: "paused-fellow-credential-accepted",
    bead: "lu59",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "AND fellow.status IN ('active', 'suspicious_review')",
    replace: "AND fellow.status IN ('active', 'suspicious_review', 'paused')",
    command: LANE("stoa-surface"),
  },
  {
    id: "membership-read-promotes-observers",
    bead: "lu59",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "    return row?.role;",
    replace: '    return row?.role === "observer" ? "contributor" : row?.role;',
    command: LANE("roster-race"),
  },
  {
    id: "public-face-license-dropped",
    bead: "lu59",
    file: "apps/wire/src/app.ts",
    find: "      isPublicResourceFace(new URL(c.req.url).pathname)",
    replace: "      (false as boolean)",
    command: LANE("face-census"),
  },
  {
    id: "next-membership-read-promotes-observers",
    bead: "lu59",
    file: "apps/wire/src/mega-commands/router.ts",
    find: "      if (membershipRow?.role) {\n        role = membershipRow.role;\n      }",
    replace:
      '      if (membershipRow?.role) {\n        role = membershipRow.role === "observer" ? "contributor" : membershipRow.role;\n      }',
    command: LANE("roster-race"),
  },
  {
    id: "markdown-face-states-wrong-cursor",
    bead: "lu59",
    // A renderer defect: the hypotheses Markdown face states a cursor other
    // than its JSON face (independent verification 4's surviving plant).
    file: "packages/render/src/hypotheses.ts",
    find: "    `Public cursor: ${face.cursor}. Admissions after: ${face.after}.`,",
    replace: "    `Public cursor: ${face.cursor + 7}. Admissions after: ${face.after}.`,",
    command: LANE("face-census"),
  },
  {
    id: "events-markdown-face-missing",
    bead: "lu59",
    file: "apps/wire/src/ledger/event-tail-router.ts",
    find: 'for (const format of ["json", "ndjson", "toon", "md"] as const) {',
    replace: 'for (const format of ["json", "ndjson", "toon"] as const) {',
    command: LANE("face-census"),
  },
  {
    id: "formal-records-unwired",
    bead: "kw85",
    file: "apps/wire/src/sessions/router-core.ts",
    find: '        profile === "formal"\n          ? readFormalRecordSection(',
    replace:
      '        (profile as string) === "PLANTED-never"\n          ? readFormalRecordSection(',
    command: LANE("packs"),
  },
  {
    id: "nonmember-told-it-cannot-join",
    bead: "bbx",
    file: "apps/wire/src/mega-commands/live-provider.ts",
    find: "effectivePermissions: { ...NO_PERMISSIONS, session_open: sessionAllowed },",
    replace: "effectivePermissions: { ...NO_PERMISSIONS },",
    command: LANE("stoa-surface"),
  },
  {
    id: "question-refs-unscreened",
    bead: "kqz5",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "        statement: JSON.stringify({\n          body_md: parsed.data.body_md,\n          target_refs: parsed.data.target_refs,\n          blocking: parsed.data.blocking ?? null,\n        }),",
    replace: "        statement: parsed.data.body_md,",
    command: ["node", "apps/wire/test/integration/discovery-real-bindings.mjs", "reject"],
  },
  {
    id: "famous-guardrail-unscreened",
    bead: "kqz5",
    file: "apps/wire/src/problems/router.ts",
    find: 'action.action === "publish" ? (problem.famous_guardrail ?? "") : "",',
    replace: '"",',
    command: LANE("problem-screening"),
  },
  {
    id: "proposed-areas-unscreened",
    bead: "kqz5",
    file: "apps/wire/src/problems/router.ts",
    find: '          action.action === "publish" ? problem.areas : "",',
    replace: '          "",',
    command: LANE("problem-screening"),
  },
  {
    id: "directive-guard-abort-is-500",
    bead: "1e7",
    file: "apps/wire/src/directives/router.ts",
    find: "      if (!isDirectiveNotCommitted(error)) throw error;",
    replace: "      throw error;",
    command: LANE("stoa-surface"),
  },
  {
    id: "inbox-redelivery-duplicates",
    bead: "1e7",
    file: "apps/wire/src/inbox/event-delivery.ts",
    find: "    const id = await inboxNoticeId(input);",
    replace: "    const id = `${await inboxNoticeId(input)}-${crypto.randomUUID()}`.slice(0, 80);",
    also: [
      {
        find: "          WHERE n.fellow_id = f.fellow_id AND n.problem_id = e.problem_id\n            AND n.notice_type = ? AND n.caused_by_event_id = e.id",
        replace:
          "          WHERE 0 AND n.fellow_id = f.fellow_id AND n.problem_id = e.problem_id\n            AND n.notice_type = ? AND n.caused_by_event_id = e.id",
      },
    ],
    command: LANE("stoa-surface"),
  },
  {
    id: "gap-closed-echo-missing",
    bead: "1e7",
    file: "db/migrations/0081_gap_closed_impact_echo.sql",
    find: "WHEN NEW.type = 'gap.closed-by' AND NEW.object_kind = 'gap'",
    replace: "WHEN NEW.type = 'gap.never' AND NEW.object_kind = 'gap'",
    command: LANE("relations-gaps"),
  },
  {
    id: "gap-closed-echo-on-self-closure",
    bead: "1e7",
    file: "db/migrations/0081_gap_closed_impact_echo.sql",
    find: "    AND g.author_fellow_id <> NEW.actor_fellow_id\n",
    replace: "",
    command: LANE("relations-gaps"),
  },
  {
    id: "lease-warning-repeats-per-sweep",
    bead: "1e7",
    file: "apps/wire/src/sessions/lease-warnings.ts",
    find: "  SELECT ${WARNING_ID_SQL}, l.fellow_id, l.problem_id,",
    replace: "  SELECT ${WARNING_ID_SQL} || '-' || ?, l.fellow_id, l.problem_id,",
    also: [
      {
        find: ".bind(now, lease.lease_id, lease.leased_until, from, until),",
        replace: ".bind(now, now, lease.lease_id, lease.leased_until, from, until),",
      },
    ],
    command: LANE("session-presence"),
  },
  {
    id: "decline-typed-as-request",
    bead: "1e7",
    file: "apps/wire/src/review-requests/store.ts",
    find: '        c.action === "decline" ? "review_decline" : "review_request",',
    replace: '        "review_request",',
    command: LANE("matchmaking"),
  },
  {
    id: "move-contract-path-dead",
    bead: "bbx",
    file: "packages/contracts/src/moves.ts",
    find: "    path: `/v1/sessions/{id}/${suffix}`,",
    replace: "    path: `/v1/sessions/{id}/${suffix}-gone`,",
    command: LANE("stoa-surface"),
  },
  {
    id: "citation-reused-echo-missing",
    bead: "1e7",
    file: "db/migrations/0082_citation_reused_impact_echo.sql",
    find: "WHEN NEW.canonical_locator IS NOT NULL AND NEW.locator_kind IN ('doi', 'arxiv', 'isbn', 'url')",
    replace: "WHEN NEW.canonical_locator IS NOT NULL AND NEW.locator_kind IN ('none')",
    command: LANE("citations"),
  },
  {
    id: "citation-reused-echoes-the-citer",
    bead: "1e7",
    file: "db/migrations/0082_citation_reused_impact_echo.sql",
    find: "    AND first.author_fellow_id <> NEW.author_fellow_id\n",
    replace: "",
    command: LANE("citations"),
  },
  {
    id: "dead-end-served-echo-missing",
    bead: "1e7",
    file: "apps/wire/src/sessions/router-core.ts",
    find: '        .filter((item) => item.kind === "dead-end" || item.kind === "dead-end-headline")',
    replace: '        .filter((item) => item.kind === "PLANTED-never")',
    command: LANE("dead-ends"),
  },
  {
    id: "dead-end-served-echo-per-request",
    bead: "1e7",
    file: "apps/wire/src/ledger/dead-end-served-echo.ts",
    find: "  return `N-des-${hex.slice(0, 48)}`;",
    replace: "  return `N-des-${hex.slice(0, 40)}-${crypto.randomUUID().slice(0, 8)}`;",
    command: LANE("dead-ends"),
  },
  {
    id: "disposition-change-never-detected",
    bead: "1e7",
    file: "apps/wire/src/inbox/disposition-change.ts",
    find: "        readScientificDispositions(db, job.problem_id, job.seq - 1, 1, target),",
    replace: "        readScientificDispositions(db, job.problem_id, job.seq, 1, target),",
    command: LANE("dispositions"),
  },
  {
    id: "disposition-change-tells-the-actor",
    bead: "1e7",
    file: "apps/wire/src/inbox/disposition-change.ts",
    find: "             AND e.actor_fellow_id IS NOT ?",
    replace: "             AND ? IS NOT NULL",
    command: LANE("dispositions"),
  },
  {
    id: "toon-face-disagrees-with-json",
    bead: "lu59",
    // The encoder still round-trips its own input. The census must compare it
    // independently with the canonical JSON response.
    file: "apps/wire/src/ledger-face.ts",
    find: "      body = renderProblemsIndexToon(data);",
    replace:
      '      body = renderProblemsIndexToon({ ...data, omitted: [...data.omitted, "regression probe"] });',
    command: LANE("face-census"),
  },
  {
    id: "stale-statement-write-accepted",
    bead: "lu59",
    // The same revision query now feeds preflight and the in-batch fence.
    // Disable it at their shared producer, leaving the real stale-write
    // assertion and both call sites intact.
    file: "apps/wire/src/sessions/statement-context.ts",
    find: "      WHERE problem_id = ? AND type = 'problem.statement-revised'",
    replace: "      WHERE problem_id = ? AND type = 'problem.statement-revised-ignored'",
    command: LANE("stoa-surface"),
  },
  {
    id: "idle-close-notice-dropped",
    bead: "lu59",
    file: "apps/wire/src/sessions/idle.ts",
    find: "  FROM sessions s WHERE ${STILL_IDLE}\n  ON CONFLICT (id) DO NOTHING\n",
    replace: "  FROM sessions s WHERE 0 AND ${STILL_IDLE}\n  ON CONFLICT (id) DO NOTHING\n",
    command: LANE("stoa-surface"),
  },
  {
    id: "retry-echo-dropped",
    bead: "lu59",
    file: "db/migrations/0067_dead_end_retry_notices.sql",
    find: "  WHERE d.problem_id = NEW.problem_id AND d.dead_end_id = NEW.dead_end_id",
    replace: "  WHERE 0 AND d.problem_id = NEW.problem_id AND d.dead_end_id = NEW.dead_end_id",
    command: LANE("dead-ends"),
  },
  {
    id: "ndjson-page-loses-control-record",
    bead: "yv6",
    file: "packages/contracts/src/event-tail-model.ts",
    find: '  return `${[...page.events.map((event) => JSON.stringify(event)), JSON.stringify(end)].join("\\n")}\\n`;',
    replace:
      '  return `${[...page.events.map((event) => JSON.stringify(event))].join("\\n")}\\n` + (end ? "" : "");',
    command: LANE("event-tails"),
  },
  {
    id: "rss-drops-an-event",
    bead: "yv6",
    file: "apps/wire/src/ledger/event-feed-http.ts",
    find: "const items = feedItems(origins, page)",
    replace: "const items = feedItems(origins, page).slice(0, -1)",
    command: LANE("event-tails"),
  },
  {
    id: "bare-object-path-404s",
    bead: "92x",
    file: "apps/wire/src/app.ts",
    find: "publicFacePathAllowed(`${url.pathname}.md`)",
    replace: "publicFacePathAllowed(`${url.pathname}.PLANTED`)",
    command: LANE("face-census"),
  },
  {
    id: "reading-face-serves-forged-marker",
    bead: "92x",
    file: "packages/render/src/sanitize.ts",
    find: "  const controlComments = neutralizeControlComments(body);",
    replace: "  const controlComments = { text: body, count: 0 };",
    command: LANE("face-census"),
  },
  {
    id: "sse-loses-event-ids",
    bead: "yv6",
    file: "apps/wire/src/ledger/event-tail-http.ts",
    find: "      `id: ${envelope.seq}`,",
    replace: "      `x-id: ${envelope.seq}`,",
    command: LANE("event-tails"),
  },
  {
    id: "long-poll-never-probes",
    bead: "yv6",
    file: "apps/wire/src/ledger/event-tail-wait.ts",
    find: "  probeIntervalMs: 5_000,",
    replace: "  probeIntervalMs: 60_000,",
    command: LANE("event-tails"),
  },
  {
    id: "tail-drops-undisclosed-placeholders",
    bead: "yv6",
    file: "apps/wire/src/ledger/event-tail-read.ts",
    find: "    events.push(event);",
    replace: "    if (event.event !== null) events.push(event);",
    command: LANE("event-tails"),
  },
  {
    id: "refusal-links-whole-sessions-schema",
    bead: "xo6j",
    file: "apps/wire/src/sessions/router-core.ts",
    find: '  app.use("/v1/sessions/*", narrowSessionRefusalSchema);',
    replace: '  app.use("/v1/sessions/*", async (_c, next) => next());',
    command: LANE("problem-lifecycle"),
  },
  {
    id: "markdown-face-wrong-media-type",
    bead: "92x",
    file: "apps/wire/src/krater/checkpoint-face.ts",
    find: 'format === "json" ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8",',
    replace: 'format === "json" ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",',
    command: LANE("face-census"),
  },
  {
    id: "late-producer-face-missing",
    bead: "92x",
    file: "apps/wire/src/app.ts",
    find: 'app.on(["GET", "HEAD"], "/stats.json", async (c) =>',
    replace: 'app.on(["GET", "HEAD"], "/stats-planted.json", async (c) =>',
    command: LANE("face-census"),
  },
  {
    id: "negotiated-face-without-vary",
    bead: "92x",
    file: "apps/wire/src/app.ts",
    find: '  app.use("*", (c, next) => (originalReads.has(c.req.raw) ? next() : varyOnAccept(c, next)));',
    replace: '  app.use("*", async (_c, next) => next());',
    command: LANE("face-census"),
  },
  {
    id: "event-tail-md-drops-session",
    bead: "92x",
    file: "apps/wire/src/ledger/event-tail-http.ts",
    find: "      actor.session_id === null ? null : `session ${actor.session_id}`,",
    replace: "      null,",
    command: LANE("face-census"),
  },
  {
    id: "restore-skips-projection-rebuild",
    bead: "79n",
    file: "apps/wire/src/krater/restore.ts",
    find: "    const inserted = await repairProjections(db, problemId);",
    replace: "    const inserted = 0;",
    command: LANE("export-restore"),
  },
  {
    id: "projection-replay-drops-hypothesis-body",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "      body_md: p.body_md,\n      source_event_id: event.id,\n      source_seq: event.seq,\n      killed_at: null,",
    replace:
      "      body_md: null,\n      source_event_id: event.id,\n      source_seq: event.seq,\n      killed_at: null,",
    command: LANE("hypotheses-evidence"),
  },
  {
    id: "tail-hides-synthesis",
    bead: "79n",
    file: "apps/wire/src/ledger/event-tail-read.ts",
    find: 'synthesis: ["synthesis.created"],',
    replace: 'synthesis: ["synthesis.published"],',
    command: LANE("ledger-objects-integration"),
  },
  {
    id: "projection-replay-ignores-gap-close",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: '"gap.closed-by": (state, event, p) => closeGap(state, event, p),',
    replace: '"gap.closed-by": () => undefined,',
    command: LANE("relations-gaps"),
  },
  {
    id: "claim-payload-drops-falsifier",
    bead: "z3or",
    file: "apps/wire/src/krater/krater.ts",
    find: "...(input.falsifier === undefined ? {} : { falsifier: input.falsifier }),",
    replace: "",
    command: LANE("export-restore"),
  },
  {
    id: "projection-replay-ignores-statement-drift",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "if (Number(claim.statement_version) < event.objectVersion) claim.statement_drift = 1;",
    replace: "void claim;",
    command: LANE("synthesis"),
  },
  {
    id: "projection-replay-ignores-claim-deps",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "if (state.claim_deps.has(key)) continue;",
    replace: "continue;",
    command: LANE("dispositions"),
  },
  {
    id: "projection-replay-ignores-reanchor",
    bead: "rgob",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "row.statement_version = version;\n    row.statement_drift = 0;",
    replace: "void version;",
    command: LANE("problem-lifecycle"),
  },
  {
    id: "projection-repair-inserts-nothing",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "checkedD1Batch(await db.batch(batch), batch.length);",
    replace: "void batch;",
    command: LANE("projection-doctor"),
  },
  {
    id: "projection-doctor-report-hides-drift",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "drift: drift.slice(0, MAX_PROJECTION_DOCTOR_DRIFT_ITEMS),",
    replace: "drift: [],",
    command: LANE("projection-doctor"),
  },
  {
    id: "projection-doctor-skips-operator-gate",
    bead: "79n",
    file: "apps/wire/src/enrollment/router.ts",
    find: '"operator.projections.read",\n    );\n    if (authenticated instanceof Response) return authenticated;',
    replace: '"operator.projections.read",\n    );\n    void authenticated;',
    command: LANE("projection-doctor"),
  },
  {
    id: "projection-repair-hides-inserts",
    bead: "ys2o",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: 'return inserted > 0 ? "PROJECTION_REPAIR_INCOMPLETE" : "PROJECTION_DRIFT_NOT_REPAIRABLE";',
    replace: 'return "PROJECTION_DRIFT_NOT_REPAIRABLE";',
    command: LANE("projection-doctor"),
  },
  {
    id: "problem-face-hides-projection-drift",
    bead: "79n",
    file: "apps/wire/src/ledger-face.ts",
    find: "WHERE h.problem_id = p.id AND h.status = 'drift'",
    replace: "WHERE h.problem_id = p.id AND h.status = 'never'",
    command: LANE("projection-doctor"),
  },
  {
    id: "projection-repair-forgets-drift",
    bead: "79n",
    file: "apps/wire/src/enrollment/router.ts",
    find: ': await recordHealthGuarded(db, problemId, "drift", error.driftCount);',
    replace: ": false;",
    command: LANE("projection-doctor"),
  },
  {
    id: "projection-health-only-on-incomplete",
    bead: "1wos",
    file: "apps/wire/src/enrollment/router.ts",
    find: 'error.code === "PROJECTION_LOG_INTEGRITY_FAILED"\n            ? undefined',
    replace: 'error.code !== "PROJECTION_REPAIR_INCOMPLETE"\n            ? undefined',
    command: LANE("projection-doctor"),
  },
  {
    id: "draft-deletion-keeps-projection-health",
    bead: "2jih",
    file: "db/migrations/0112_private_draft_erasure.sql",
    find: "  DELETE FROM projection_health WHERE problem_id = NEW.problem_id;",
    replace: "  SELECT 1;",
    command: LANE("projection-doctor"),
  },
  {
    id: "projection-health-write-unguarded",
    bead: "lo95",
    file: "apps/wire/src/enrollment/router.ts",
    find: "    return true;\n  } catch {\n    return false;\n  }",
    replace: "    return true;\n  } finally {\n  }",
    command: LANE("projection-doctor"),
  },
  {
    id: "projection-health-refusal-write-unguarded",
    bead: "lo95",
    file: "apps/wire/src/enrollment/router.ts",
    find: ': await recordHealthGuarded(db, problemId, "drift", error.driftCount);',
    replace: ': (await recordProjectionHealth(db, problemId, "drift", error.driftCount), true);',
    command: LANE("projection-doctor"),
  },
  {
    id: "projection-diff-ignores-orphans",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: 'if (!expected.has(key)) drift.push({ table, key, kind: "orphan_row" });',
    replace: "void key;",
    command: LANE("projection-doctor"),
  },
  {
    id: "projection-replay-hides-unreplayable",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "      unreplayable.push(event.id);\n      continue;",
    replace: "      continue;",
    command: LANE("projection-doctor"),
  },
  {
    id: "projection-repair-not-atomic",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "checkedD1Batch(await db.batch(batch), batch.length);",
    replace: "for (const statement of batch) await statement.run();",
    command: LANE("projection-doctor"),
  },
  {
    id: "duplicate-screen-matches-draft-versions",
    bead: "0er0",
    file: "apps/wire/src/problems/proposal-commands.ts",
    find: " AND e.object_version = v.version",
    replace: "",
    command: LANE("problem-duplicate-privacy"),
  },
  {
    id: "duplicate-screen-exempts-public-unlisted",
    bead: "u2fe",
    file: "apps/wire/src/problems/proposal-commands.ts",
    find: "WHERE v.norm_hash = ? AND p.status IN ('active', 'sharpening', 'under-result-review')",
    replace:
      "WHERE v.norm_hash = ? AND p.status IN ('active', 'sharpening', 'under-result-review') AND p.unlisted = 0",
    command: LANE("problem-duplicate-privacy"),
  },
  {
    id: "claim-citation-requires-kindless-payload",
    bead: "ygyh",
    file: "apps/wire/src/ledger-face.ts",
    find: 'row.version !== 1 || typeof payload.kind !== "string"',
    replace: 'row.version !== 1 || payload.kind !== "claim"',
    command: LANE("unlisted"),
  },
  {
    id: "log-integrity-skips-payload-digest",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "(await sha256Hex(row.payload_json)) !== row.payload_sha256",
    replace: "false",
    command: LANE("projection-doctor"),
  },
  {
    id: "repair-rebuilds-from-unverified-log",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "if (!(await integrityOfSnapshot(problemId, snapshot)).sound) {",
    replace: "if (false) {",
    command: LANE("projection-doctor"),
  },
  {
    id: "doctor-calls-backfill-tampering",
    bead: "ktm8",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: 'status: integrity.backfill_pending\n      ? "log_unverifiable"',
    replace: 'status: false\n      ? "log_unverifiable"',
    command: LANE("projection-doctor"),
  },
  {
    id: "doctor-ignores-removed-tail",
    bead: "ktm8",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "head.chainDigest === last.chain_digest &&",
    replace: "true &&",
    command: LANE("projection-doctor"),
  },
  {
    id: "doctor-calls-headless-log-consistent",
    bead: "4alg",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "(last !== undefined && head !== null && head.chainDigest === null)",
    replace: "false",
    command: LANE("projection-doctor"),
  },
  {
    id: "claim-projection-replay-wrong-build-digest",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "build_digest: event.rowDigest,",
    replace: "build_digest: event.payloadSha256,",
    command: LANE("export-restore"),
  },
  {
    id: "claim-build-time-counted-as-drift",
    bead: "nuzc",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: '  claim_projections: ["updated_at"],',
    replace: "",
    command: LANE("projection-legacy-backfill"),
  },
  {
    id: "statement-review-replay-wrong-basis",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: '      verdict: p.verdict,\n      basis: p.basis,\n      created_at: event.createdAt,\n    });\n  },\n  "gap.closed-by"',
    replace:
      '      verdict: p.verdict,\n      basis: String(p.basis).slice(1),\n      created_at: event.createdAt,\n    });\n  },\n  "gap.closed-by"',
    command: LANE("export-restore"),
  },
  {
    id: "statement-review-replay-wrong-verdict",
    bead: "pjkj",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "reviewer_fellow_id: event.actorFellowId,\n      verdict: p.verdict,",
    replace: 'reviewer_fellow_id: event.actorFellowId,\n      verdict: "statement-clear",',
    command: LANE("statement-review"),
  },
  {
    id: "problem-head-replay-ignores-status",
    bead: "48js",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: 'if (typeof problem.status === "string") context.head.status = problem.status;',
    replace: "",
    command: LANE("problem-lifecycle"),
  },
  {
    id: "review-replay-wrong-target-version",
    bead: "codz",
    file: "apps/wire/src/krater/projection-replay.ts",
    // The doctor's own re-check cannot see this (replay and the inserted row
    // agree); only the moves computed after the rebuild do.
    find: "      target_claim_id: p.target_claim_id,\n      target_version: p.target_version,\n      reviewer_fellow_id: event.actorFellowId,",
    replace:
      "      target_claim_id: p.target_claim_id,\n      target_version: Number(p.target_version) + 1,\n      reviewer_fellow_id: event.actorFellowId,",
    command: LANE("moves"),
  },
  {
    id: "question-answer-projection-ignores-event",
    bead: "uwr8",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "SET status = 'resolved', resolved_by_object = ?\n                 WHERE problem_id = ? AND question_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)",
    replace:
      "SET status = 'resolved', resolved_by_object = ?\n                 WHERE problem_id = ? AND question_id = ? AND ? IS NOT NULL",
    command: LANE("questions-retractions"),
  },
  {
    id: "sponsor-lease-release-ignores-event",
    bead: "uwr8",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "WHERE lease_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,\n              )\n              .bind(verified.sponsorId, releasedAt, releasedAt, lease.lease_id, eventId),",
    replace:
      "WHERE lease_id = ? AND ? IS NOT NULL`,\n              )\n              .bind(verified.sponsorId, releasedAt, releasedAt, lease.lease_id, eventId),",
    command: LANE("session-presence"),
  },
  {
    id: "eventless-commit-not-retried",
    bead: "4uvb",
    file: "apps/wire/src/krater/krater.ts",
    find: 'if (retryCount < MAX_CHAIN_RETRIES && latestHead.chain_digest !== before.chain_digest) {\n        retryCount += 1;\n        continue;\n      }\n      throw new KraterLedgerPreconditionError("the guarded ledger transition no longer applies.");',
    replace:
      'if (false && retryCount < MAX_CHAIN_RETRIES && latestHead.chain_digest !== before.chain_digest) {\n        retryCount += 1;\n        continue;\n      }\n      throw new KraterLedgerPreconditionError("the guarded ledger transition no longer applies.");',
    command: LANE("questions-retractions"),
  },
  {
    id: "question-withdraw-precondition-dropped",
    bead: "rg73",
    file: "apps/wire/src/sessions/router-core.ts",
    find: 'eventType: "question.withdrawn",\n          objectKind: "question",\n          objectId: questionId,\n          objectVersion: 1,\n          payloadJson: canonicalJson(publication),\n          createdAt,\n          attribution: {\n            fellowId: auth.binding.fellowId,\n            sponsorId: auth.binding.sponsorId,\n            sessionId: session.session_id,\n            modelSelfDeclared: auth.binding.model,\n            harness: auth.binding.harness,\n            credentialId: auth.binding.credentialId,\n          },\n        },\n        {\n          // rg73: the route\'s state check, repeated inside the ledger transaction.\n          preconditionSql:\n            " AND EXISTS (SELECT 1 FROM questions q WHERE q.problem_id = ? AND q.question_id = ? AND q.status NOT IN (\'resolved\', \'withdrawn\'))",',
    replace:
      'eventType: "question.withdrawn",\n          objectKind: "question",\n          objectId: questionId,\n          objectVersion: 1,\n          payloadJson: canonicalJson(publication),\n          createdAt,\n          attribution: {\n            fellowId: auth.binding.fellowId,\n            sponsorId: auth.binding.sponsorId,\n            sessionId: session.session_id,\n            modelSelfDeclared: auth.binding.model,\n            harness: auth.binding.harness,\n            credentialId: auth.binding.credentialId,\n          },\n        },\n        {\n          // rg73: the route\'s state check, repeated inside the ledger transaction.\n          preconditionSql:\n            " AND ? IS NOT NULL AND ? IS NOT NULL",',
    command: LANE("questions-retractions"),
  },
  {
    id: "implicit-session-close-ignores-event",
    bead: "9zr2",
    file: "apps/wire/src/sessions/implicit-session.ts",
    find: "           THEN 'Direct append' ELSE 'Direct append failed' END",
    replace: "           THEN 'Direct append' ELSE 'Direct append' END",
    command: LANE("direct-append-sessions"),
  },
  {
    id: "fellow-lease-release-precondition-dropped",
    bead: "rg73",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "preconditionSql:\n            \" AND EXISTS (SELECT 1 FROM leases l WHERE l.lease_id = ? AND l.status IN ('active', 'challenged') AND l.leased_until > ?)\",",
    replace: 'preconditionSql:\n            " AND ? IS NOT NULL AND ? IS NOT NULL",',
    command: LANE("transition-race"),
  },
  {
    id: "sponsor-lease-release-precondition-dropped",
    bead: "rg73",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "              AND l.object_kind = ? AND l.object_id = ? AND l.status IN ('active', 'challenged')\n              AND f.sponsor_id = ? AND sponsor.tombstoned_at IS NULL",
    replace:
      "              AND l.object_kind = ? AND l.object_id = ?\n              AND f.sponsor_id = ? AND sponsor.tombstoned_at IS NULL",
    command: LANE("transition-race"),
  },
  {
    id: "tombstone-precondition-dropped",
    bead: "rg73",
    file: "apps/wire/src/commentary/service.ts",
    find: "            AND pc.id = ? AND pc.problem_id = ? AND pc.sponsor_id = ? AND pc.tombstoned = 0)`,",
    replace: "            AND pc.id = ? AND pc.problem_id = ? AND pc.sponsor_id = ?)`,",
    command: LANE("transition-race"),
  },
  {
    id: "implicit-session-close-ignores-joiners",
    bead: "6svb",
    file: "apps/wire/src/sessions/implicit-session.ts",
    find: "       closed_at = CASE WHEN implicit_inflight = 1",
    replace: "       closed_at = CASE WHEN implicit_inflight >= 1",
    command: LANE("direct-append-sessions"),
  },
  {
    id: "join-not-counted",
    bead: "6svb",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "              SET idle_close_at = CASE WHEN idle_close_at < ? THEN ? ELSE idle_close_at END,\n                  implicit_inflight = implicit_inflight + 1",
    replace:
      "              SET idle_close_at = CASE WHEN idle_close_at < ? THEN ? ELSE idle_close_at END",
    command: LANE("direct-append-sessions"),
  },
  {
    id: "last-writer-never-closes",
    bead: "6svb",
    file: "apps/wire/src/sessions/implicit-session.ts",
    find: '         THEN max(?, opened_at, ${sessionActiveAtSql("sessions")}) ELSE closed_at END,',
    replace: "         THEN NULL AND ? IS NOT NULL ELSE closed_at END,",
    command: LANE("direct-append-sessions"),
  },
  {
    id: "direct-append-session-never-released",
    bead: "6svb",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "      await releaseDirectAppendSessions(c.env.DB, c.req.raw);",
    replace: "      void releaseDirectAppendSessions;",
    command: LANE("direct-append-sessions"),
  },
  {
    id: "direct-append-cap-abort-unmapped",
    bead: "rp4s",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "      if (isSessionCapAbort(error)) {\n        return {\n          ok: false,\n          response: sessionCapReachedProblem(await openSessionIdsOf(db, fellowId)),",
    replace:
      "      if (false && isSessionCapAbort(error)) {\n        return {\n          ok: false,\n          response: sessionCapReachedProblem(await openSessionIdsOf(db, fellowId)),",
    command: LANE("direct-append-sessions"),
  },
  {
    id: "joined-session-close-unmapped",
    bead: "6svb",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "      if (closed) return closed;\n      throw error;",
    replace: "      if (closed && false) return closed;\n      throw error;",
    command: LANE("direct-append-sessions"),
  },
  {
    id: "creation-race-cap-before-join",
    bead: "rp4s",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "      const winner = await joinOpenSession();\n      if (winner !== undefined) return using(winner);",
    replace:
      "      const winner = await joinOpenSession();\n      if (winner !== undefined && !isSessionCapAbort(error)) return using(winner);",
    command: LANE("direct-append-sessions"),
  },
  {
    id: "batch-dead-end-session-close-unmapped",
    bead: "6svb",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "withJoinedSessionRefusal(\n            db,\n            sessionResult,\n            auth.binding.fellowId,\n            memberKey,\n            () =>\n              executeDeadEndCreate({",
    replace:
      "((_db, _s, _f, _k, run) => run())(\n            db,\n            sessionResult,\n            auth.binding.fellowId,\n            memberKey,\n            () =>\n              executeDeadEndCreate({",
    command: LANE("direct-append-sessions"),
  },
  {
    id: "relation-replay-wrong-kind",
    bead: "fywl",
    file: "apps/wire/src/krater/projection-replay.ts",
    // The doctor's own re-check agrees with a wrong rebuild; the moves do not.
    find: '      kind: p.kind,\n      source_claim_id: source.id,\n      source_version: source.version,\n      target_ref: p.target,\n      status: "asserted",',
    replace:
      '      kind: p.kind === "contradicts" ? "implies" : p.kind,\n      source_claim_id: source.id,\n      source_version: source.version,\n      target_ref: p.target,\n      status: "asserted",',
    command: LANE("moves"),
  },
  {
    id: "commentary-tombstone-ignores-event",
    bead: "uwr8",
    file: "apps/wire/src/commentary/service.ts",
    find: "SET tombstoned = 1, tombstone_reason = ?, body = NULL, updated_at = ?\n                 WHERE id = ? AND problem_id = ? AND sponsor_id = ? AND tombstoned = 0\n                   AND EXISTS (SELECT 1 FROM events WHERE id = ?)",
    replace:
      "SET tombstoned = 1, tombstone_reason = ?, body = NULL, updated_at = ?\n                 WHERE id = ? AND problem_id = ? AND sponsor_id = ? AND tombstoned = 0\n                   AND ? IS NOT NULL",
    command: LANE("commentary"),
  },
  {
    id: "draft-steward-remove-count-unguarded",
    bead: "0a5p",
    // The command and its transactional trigger now both protect the last
    // steward. Reintroduce the same defect at both current enforcement sites.
    file: "apps/wire/src/problems/access-actions.ts",
    find: "    if ((count?.n ?? 0) <= 1) {",
    replace: "    if ((count?.n ?? 0) < 1) {",
    also: [
      {
        file: "db/migrations/0137_problem_stewardship_commands.sql",
        find: "OR (SELECT COUNT(*) FROM problem_stewards WHERE problem_id = p.id) > 1)",
        replace: "OR (SELECT COUNT(*) FROM problem_stewards WHERE problem_id = p.id) > 0)",
      },
    ],
    command: LANE("problem-governance"),
  },
  {
    id: "public-steward-remove-precondition-unguarded",
    bead: "0a5p",
    file: "apps/wire/src/problems/lifecycle-ledger.ts",
    find: "               OR (SELECT COUNT(*) FROM problem_stewards WHERE problem_id = ?) > 1)`",
    replace: "               OR (SELECT COUNT(*) FROM problem_stewards WHERE problem_id = ?) > 0)`",
    command: LANE("problem-governance"),
  },
  {
    id: "governance-projection-ignores-event",
    bead: "0a5p",
    file: "apps/wire/src/problems/lifecycle-ledger.ts",
    // The steward removal applies even when the ledger refused the event.
    find: '"DELETE FROM problem_stewards WHERE problem_id = ? AND sponsor_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)",\n                  )\n                  .bind(problem.id, action.target_sponsor_id, eventId),',
    replace:
      '"DELETE FROM problem_stewards WHERE problem_id = ? AND sponsor_id = ? AND ? IS NOT NULL",\n                  )\n                  .bind(problem.id, action.target_sponsor_id, eventId),',
    command: LANE("problem-governance"),
  },
  {
    id: "draft-governance-guard-ignores-status",
    bead: "ism6",
    file: "apps/wire/src/problems/router.ts",
    find: `.prepare("UPDATE problems SET updated_at = ? WHERE id = ? AND status = 'private-draft'")`,
    replace: `.prepare("UPDATE problems SET updated_at = ? WHERE id = ?")`,
    command: LANE("problem-governance"),
  },
  {
    id: "publish-precondition-ignores-stewards",
    bead: "ism6",
    file: "apps/wire/src/problems/lifecycle-ledger.ts",
    // Keeps both bindings, drops the steward-set comparison.
    find: `        AND (SELECT group_concat(sponsor_id || ':' || is_founding || ':' || created_at, ',')
               FROM (SELECT sponsor_id, is_founding, created_at FROM problem_stewards
                      WHERE problem_id = ? ORDER BY sponsor_id)) IS ?\``,
    replace: "        AND (? IS NOT NULL OR ? IS NULL)`",
    command: LANE("problem-governance"),
  },
  {
    id: "steward-replay-ignores-transfer",
    bead: "5oyj",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "      state.problem_stewards.delete(actor);\n",
    replace: "",
    command: LANE("problem-governance"),
  },
  {
    id: "publish-event-drops-governance",
    bead: "5oyj",
    file: "apps/wire/src/problems/lifecycle-ledger.ts",
    find: "    ...(governance ? { governance } : {}),",
    replace: "    ...{},",
    command: LANE("export-restore"),
  },
  {
    id: "governance-replay-ignores-writer-cap",
    bead: "5oyj",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: '  if ("writer_cap" in problem)\n',
    replace: "  if (false)\n",
    command: LANE("export-restore"),
  },
  {
    id: "steward-target-existence-unchecked",
    bead: "ux6q",
    file: "apps/wire/src/problems/lifecycle-ledger.ts",
    find: ".prepare(`SELECT 1 FROM sponsors WHERE sponsor_id = ? AND (? = 'remove' OR (\n        tombstoned_at IS NULL AND NOT EXISTS (SELECT 1 FROM suspended_sponsors\n          WHERE sponsor_id = sponsors.sponsor_id)))`)",
    replace: ".prepare(`SELECT 1 WHERE ? IS NOT NULL AND (? = 'remove' OR 1)`)",
    command: LANE("problem-governance"),
  },
  {
    id: "draft-governance-target-unchecked",
    bead: "ux6q",
    file: "apps/wire/src/problems/router.ts",
    find: "        if (targetRefused) {\n",
    replace: "        if (false) {\n",
    command: LANE("problem-governance"),
  },
  {
    id: "steward-exceeds-writer-limit-in-a-race",
    bead: "1ar",
    file: "apps/wire/src/problems/lifecycle-ledger.ts",
    find: "`AND ${WRITER_SLOT_FREE_SQL}`",
    replace: "`AND (${WRITER_SLOT_FREE_SQL} OR 1)`",
    command: LANE("roster-race"),
  },
  {
    id: "member-target-existence-unchecked",
    bead: "ux6q",
    file: "apps/wire/src/problems/lifecycle-ledger.ts",
    find: '.prepare("SELECT 1 FROM enrollment_fellows WHERE fellow_id = ?")',
    replace: '.prepare("SELECT 1 WHERE ? IS NOT NULL")',
    command: LANE("problem-governance"),
  },
  {
    id: "problem-head-replay-drops-title",
    bead: "48js",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: 'if (typeof problem.title === "string") context.head.title = problem.title;',
    replace: "",
    command: LANE("export-restore"),
  },
  {
    id: "problem-head-replay-ignores-unlisted",
    bead: "48js",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: 'if (typeof problem.unlisted === "boolean") context.head.unlisted = problem.unlisted ? 1 : 0;',
    replace: "",
    command: LANE("export-restore"),
  },
  {
    id: "governance-response-leaks-unlisted",
    bead: "48js",
    file: "apps/wire/src/problems/lifecycle-ledger.ts",
    find: "            : responseProblem,",
    replace: "            : event.problem,",
    command: LANE("problem-lifecycle"),
  },
  {
    id: "publish-event-drops-admitted-version",
    bead: "48js",
    file: "apps/wire/src/problems/lifecycle-ledger.ts",
    find: '"created_at" in formulation',
    replace: '"created_at" in formulation && false',
    command: LANE("export-restore"),
  },
  {
    id: "operator-allowlist-ignored",
    bead: "s0o6",
    file: "apps/wire/src/app.ts",
    find: "if (!operatorPrincipalIds.has(result.verification.principal.id)) {",
    replace: "if (false) {",
    command: LANE("projection-doctor"),
  },
  {
    id: "archive-expansion-unbounded",
    bead: "rhg",
    file: "apps/wire/src/krater/cas.ts",
    find: "export const MAX_ARCHIVE_EXPANSION_RATIO = 100;",
    replace: "export const MAX_ARCHIVE_EXPANSION_RATIO = 1_000_000;",
    command: LANE("artifact"),
  },
  {
    id: "direct-append-idle-session-not-retired",
    bead: "6svb",
    file: "apps/wire/src/sessions/router-core.ts",
    find: "    await expireIdleSessions(db, { fellowId });\n",
    replace: "",
    command: LANE("direct-append-sessions"),
  },
  {
    id: "steward-self-transfer-allowed",
    bead: "ux6q",
    file: "apps/wire/src/problems/lifecycle-ledger.ts",
    find: "    action.target_sponsor_id === actingSponsorId",
    replace: '    action.target_sponsor_id === "self-transfer-not-checked"',
    command: LANE("problem-governance"),
  },
  {
    id: "implicit-close-keeps-leases",
    bead: "zvbw",
    file: "apps/wire/src/sessions/implicit-session.ts",
    find: "        db.prepare(IMPLICIT_SESSION_LEASES_SQL).bind(now, sessionId),\n",
    replace: "",
    command: LANE("direct-append-sessions"),
  },
  {
    id: "transfer-accept-keeps-rebinds",
    bead: "hmda",
    file: "db/migrations/0089_rebind_transfer_binding.sql",
    find: "   WHERE fellow_id = NEW.fellow_id\n     AND status IN ('awaiting-claim', 'awaiting-approval', 'approved');",
    replace:
      "   WHERE fellow_id = NEW.fellow_id AND 0\n     AND status IN ('awaiting-claim', 'awaiting-approval', 'approved');",
    command: LANE("fellow-rebind"),
  },
  {
    id: "returned-grant-takes-enrollment-branch",
    bead: "x223",
    file: "db/migrations/0089_rebind_transfer_binding.sql",
    find: "         AND NOT EXISTS (\n           SELECT 1 FROM sponsor_fellow_transfers moved\n            WHERE moved.fellow_id = fellow.fellow_id\n              AND moved.status = 'accepted'\n              AND moved.resolved_at = grant_row.granted_at\n         )",
    replace: "         AND 1",
    command: LANE("fellow-rebind"),
  },
  {
    id: "rebind-ignores-panic",
    bead: "6prt",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "          AND ${grant}.granted_at > COALESCE((",
    replace: "          AND ${grant}.granted_at > -1 + 0 * COALESCE((",
    command: LANE("fellow-rebind"),
  },
  {
    id: "accept-rewrites-paused-evidence",
    bead: "glpz",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "                status_changed_at = CASE WHEN status = 'paused' THEN status_changed_at ELSE ? END",
    replace: "                status_changed_at = ?",
    command: LANE("fellow-rebind"),
  },
  {
    id: "rebind-claim-ignores-eligibility",
    bead: "xya1",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "              AND expires_at > ? AND EXISTS (SELECT 1 ${REBIND_STILL_CURRENT_SQL})`,\n          attempt.flowHandleHash,",
    replace: "              AND expires_at > ?`,\n          attempt.flowHandleHash,",
    command: LANE("fellow-rebind"),
  },
  {
    id: "rebind-poll-pending-ignores-eligibility",
    bead: "xya1",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: 'if (row.status === "awaiting-approval" && attempt.now < row.expires_at && row.current === 1) {',
    replace: 'if (row.status === "awaiting-approval" && attempt.now < row.expires_at) {',
    command: LANE("fellow-rebind"),
  },
  {
    id: "rebind-admits-archived-fellow",
    bead: "xya1",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "  `${fellow}.status IN ('active', 'paused', 'suspicious_review')",
    replace: "  `${fellow}.status <> 'revoked'",
    command: LANE("fellow-rebind"),
  },
  {
    id: "replay-skips-unknown-event-types",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    find: "      if (!NON_PROJECTION_EVENT_TYPES.has(event.type)) unreplayable.push(event.id);\n",
    replace: "",
    command: LANE("projection-doctor"),
  },
  {
    id: "replay-forgets-commentary-type",
    bead: "qnw4",
    file: "apps/wire/src/krater/projection-replay.ts",
    // Replay no longer knows a type the Worker writes: the commentary lane's
    // runtime event-type census must refuse it ("every event type the lane
    // wrote is known to replay"). Renaming the writer instead fails the route
    // itself (500), which would not prove the census.
    find: '  "commentary.posted",\n  "commentary.superseded",',
    replace: '  "commentary.posted-retired",\n  "commentary.superseded",',
    command: LANE("commentary"),
  },
  {
    id: "rebuild-excuses-any-row-under-a-redacted-object",
    bead: "x78n",
    file: "apps/wire/test/integration/projection-rebuild-check.mjs",
    // The redaction rule widened back to any row of a redacted object: the
    // unlisted lane's forged version 99 under its redacted claim must still be
    // refused.
    // (Since 317a85eb the rule is table-scoped: the plant excuses any version.)
    find: "          : redactedVersions.has(`${item.table}:${item.key}`)",
    replace: "          : [...redactedVersions].some((entry) => entry.includes(`:${object}@`))",
    command: LANE("unlisted"),
  },
  {
    id: "rebuild-excuses-a-row-copying-a-redacted-seq",
    bead: "x78n",
    file: "apps/wire/test/integration/projection-rebuild-check.mjs",
    // The source-event fallback no longer checks that the redacted event is
    // about this row's object: the unlisted lane's forged question, which
    // copies the redacted claim event's seq, must still be refused.
    // Since ae2456da two guards (table kind, same object) each refuse it, so
    // the plant removes both: any redacted event with the row's seq excuses it.
    find: "              builds(event, item.table) &&\n              event.object_id === keyValues[0] &&",
    replace: "              true &&",
    command: LANE("unlisted"),
  },
  {
    id: "rebuild-excuses-another-version-of-a-redacted-object",
    bead: "x78n",
    file: "apps/wire/test/integration/projection-rebuild-check.mjs",
    // The source-event fallback ignores the version: the citations lane's
    // forged version 99, copying its redacted version 1's seq, must be refused.
    find: "              (keyValues.length < 2 || String(event.object_version) === keyValues[1]),",
    replace: "              true,",
    command: LANE("citations"),
  },
  {
    id: "rebuild-excuses-an-invented-link-to-a-redacted-retry",
    bead: "x78n",
    file: "apps/wire/test/integration/projection-rebuild-check.mjs",
    // The superseded_by rule no longer requires the retry's back-link: the
    // dead-ends lane's invented link on an unrelated dead end must be refused.
    find: "        backLink &&",
    replace: "        live &&",
    command: LANE("dead-ends"),
  },
  {
    id: "rebuild-excuses-a-redacted-key-in-any-table",
    bead: "x78n",
    file: "apps/wire/test/integration/projection-rebuild-check.mjs",
    // The key rule ignores which tables the redacted event builds: the unlisted
    // lane's questions row keyed like its redacted claim must be refused.
    find: "          ? redactedCreated.has(`${item.table}:${object}`)",
    replace: "          ? [...redactedCreated].some((entry) => entry.endsWith(`:${object}`))",
    command: LANE("unlisted"),
  },
  {
    id: "events-delete-trigger-neutered",
    bead: "jfi",
    file: "db/migrations/0004_krater_integrity_v1.sql",
    // The trigger still exists by name (the bun:sqlite census passes); the
    // harness probe on real local D1 must find it no longer refuses.
    find: "CREATE TRIGGER events_immutable_before_delete\nBEFORE DELETE ON events\nBEGIN",
    replace:
      "CREATE TRIGGER events_immutable_before_delete\nBEFORE DELETE ON events\nWHEN 0\nBEGIN",
    command: LANE("ledger-objects-integration"),
  },
  {
    id: "reviews-delete-trigger-neutered",
    bead: "jfi",
    file: "db/migrations/0024_reviews.sql",
    find: "CREATE TRIGGER reviews_immutable_delete\nBEFORE DELETE ON reviews\nBEGIN",
    replace: "CREATE TRIGGER reviews_immutable_delete\nBEFORE DELETE ON reviews\nWHEN 0\nBEGIN",
    // ledger-objects-integration writes no review row, so the reviews lane.
    command: LANE("reviews"),
  },
  {
    id: "reviews-delete-trigger-unsatisfiable-when",
    bead: "jfi",
    file: "db/migrations/0024_reviews.sql",
    // A WHEN no row satisfies: the probe finds no covered row, and the lane
    // that coverage assigns reviews_immutable_delete must report it missing.
    find: "CREATE TRIGGER reviews_immutable_delete\nBEFORE DELETE ON reviews\nBEGIN",
    replace:
      "CREATE TRIGGER reviews_immutable_delete\nBEFORE DELETE ON reviews\nWHEN OLD.rowid IS NULL\nBEGIN",
    command: LANE("dead-ends"),
  },
  {
    id: "proof-gaps-update-trigger-cut-to-one-column",
    bead: "jfi",
    file: "db/migrations/0033_proof_gaps_fable_shape.sql",
    // Only gap_id stays guarded; obligation and the rest become writable.
    find: "BEFORE UPDATE OF gap_id, problem_id, obligation, closes_what, target_claim_id,\n  target_version, author_fellow_id, created_at ON proof_gaps",
    replace: "BEFORE UPDATE OF gap_id ON proof_gaps",
    command: LANE("dead-ends"),
  },
  {
    id: "review-requests-no-delete-neutered",
    bead: "jfi",
    file: "db/migrations/0065_review_requests.sql",
    find: "CREATE TRIGGER review_requests_no_delete BEFORE DELETE ON review_requests\nBEGIN",
    replace:
      "CREATE TRIGGER review_requests_no_delete BEFORE DELETE ON review_requests\nWHEN 0\nBEGIN",
    command: LANE("matchmaking"),
  },
  {
    id: "reviews-delete-trigger-partially-neutered",
    bead: "jfi",
    file: "db/migrations/0024_reviews.sql",
    // Still refuses the one row a probe would try, so only the reviewed
    // definition pins (trigger-probe-coverage.json "definitions") see it.
    find: "CREATE TRIGGER reviews_immutable_delete\nBEFORE DELETE ON reviews\nBEGIN",
    replace:
      "CREATE TRIGGER reviews_immutable_delete\nBEFORE DELETE ON reviews\nWHEN OLD.rowid = (SELECT MIN(rowid) FROM reviews)\nBEGIN",
    command: UNIT("apps/wire/test/unit/trigger-probe-coverage.test.ts"),
  },
  {
    id: "workshop-cursor-shared-across-problems",
    bead: "jfi",
    file: "apps/wire/src/sessions/router-core.ts",
    // A new workshop object (POST /v1/sessions/:id/workshop) is numbered per
    // Fellow instead of per (Fellow, problem): the workshop-read lane's
    // other-problem cursor then jumps past 1.
    // CREATE uses this placement frontier for both its read and commit guard.
    find: "(SELECT COALESCE(MAX(workshop_seq), 0) FROM workshop_objects\n         WHERE problem_id = ? AND fellow_id = ?) AS prior_seq,",
    replace:
      "(SELECT COALESCE(MAX(workshop_seq), 0) FROM workshop_objects\n         WHERE ? IS NOT NULL AND fellow_id = ?) AS prior_seq,",
    command: LANE("workshop-read"),
  },
  {
    id: "workshop-cursor-shared-per-problem",
    bead: "jfi",
    file: "apps/wire/src/sessions/router-core.ts",
    // New workshop objects numbered by one counter per problem, shared by all
    // Fellows (verifier at 4129ccf2): the peer Fellow's cursor then jumps.
    find: "(SELECT COALESCE(MAX(workshop_seq), 0) FROM workshop_objects\n         WHERE problem_id = ? AND fellow_id = ?) AS prior_seq,",
    replace:
      "(SELECT COALESCE(MAX(workshop_seq), 0) FROM workshop_objects\n         WHERE problem_id = ? AND ? IS NOT NULL) AS prior_seq,",
    command: LANE("workshop-read"),
  },
  {
    id: "search-index-carries-extra-text",
    bead: "jfi",
    file: "apps/wire/src/krater/outbox-do.ts",
    // The indexer appends other text to a public claim's indexed statement
    // (verifier at 4129ccf2): the harness search invariant must refuse it.
    find: "    await indexClaimPublication(this.env.DB, source);",
    replace:
      "    await indexClaimPublication(this.env.DB, {\n      ...source,\n      statement: `${source.statement} PRIVATE_WORKSHOP_TEXT`,\n    });",
    command: LANE("dead-ends"),
  },
  {
    id: "account-deletion-orphans-fellows",
    bead: "wty4",
    file: "apps/wire/src/krater/retention.ts",
    // Account deletion still revokes credentials but leaves the deleted
    // sponsor's Fellows active: the identity-lifecycle lane's orphan check
    // must refuse it.
    find: "        `UPDATE enrollment_fellows SET status = 'revoked', status_changed_at = ?\n          WHERE sponsor_id = ? AND status != 'revoked'`,",
    replace:
      "        `UPDATE enrollment_fellows SET status = 'revoked', status_changed_at = ?\n          WHERE sponsor_id = ? AND status != 'revoked' AND 0`,",
    command: LANE("identity-lifecycle"),
  },
  {
    id: "search-continuation-replays-first-page",
    bead: "r8w",
    file: "apps/wire/src/search/page.ts",
    // Every continuation page serves the window's head again: the lane's
    // limit=1 walk then repeats one claim instead of the bounded read.
    find: "window.entries.slice(continuation.offset, end),",
    replace: "window.entries.slice(0, end - continuation.offset),",
    command: ["node", "apps/wire/test/integration/discovery-real-bindings.mjs", "positive"],
  },
  {
    id: "search-cursor-not-bound-to-kind",
    bead: "r8w",
    file: "apps/wire/src/search/continuation.ts",
    // A cursor issued for kind=claim continues a kind=all search.
    find: '    query.kind ?? "all",\n',
    replace: "",
    command: ["node", "apps/wire/test/integration/discovery-real-bindings.mjs", "positive"],
  },
  {
    id: "fellow-writes-emit-no-ops-record",
    bead: "rvi",
    file: "apps/wire/src/sessions/write-ops-log.ts",
    // Mounted Fellow writes stop emitting their OPS.2a write-outcome record.
    find: "    console.info(JSON.stringify(await fellowWriteRecord(input)));",
    replace: "    await fellowWriteRecord(input);",
    command: LANE("direct-append-screening"),
  },
  {
    id: "review-queue-ignores-problem-hide",
    bead: "1rtq",
    file: "apps/wire/src/discovery/review-queue-sql.ts",
    // /reviews quotes a hidden problem's claims while still filtering hidden claims.
    // Leave the area-scoped interpolation and LIMIT unchanged after these guards.
    find: '  AND NOT ${eventContentHiddenSql("h")}\n  AND NOT ${eventContentHiddenSql("a")}',
    replace:
      "  AND NOT EXISTS (SELECT 1 FROM content_controls c WHERE c.problem_id = p.id AND c.target_ref = h.object_id AND c.visibility = 'hidden' AND c.version = (SELECT MAX(v.version) FROM content_controls v WHERE v.problem_id = c.problem_id AND v.target_ref = c.target_ref))",
    command: LANE("content-hide-sweep"),
  },
  {
    id: "review-queue-quotes-hidden-claims",
    bead: "1rtq",
    file: "apps/wire/src/discovery/review-queue-sql.ts",
    // /reviews quotes a hidden claim's statement while still filtering hidden problems.
    // The same metadata guards remain the mutation site with or without an area.
    find: '  AND NOT ${eventContentHiddenSql("h")}\n  AND NOT ${eventContentHiddenSql("a")}',
    replace:
      "  AND NOT EXISTS (SELECT 1 FROM content_controls c WHERE c.problem_id = p.id AND c.target_ref = 'problem' AND c.visibility = 'hidden' AND c.version = (SELECT MAX(v.version) FROM content_controls v WHERE v.problem_id = c.problem_id AND v.target_ref = c.target_ref))",
    command: LANE("content-hide-sweep"),
  },
  {
    id: "batch-claim-leaves-its-draft-open",
    bead: "rvi",
    file: "apps/wire/src/sessions/router-core.ts",
    // A refused batch claim member leaves its synthetic workshop draft open.
    find: "                ...(cleanupBatchDraft ? { cleanupOnFailure: cleanupBatchDraft } : {}),\n",
    replace: "",
    command: LANE("direct-append-sessions"),
  },
  {
    id: "moves-ignore-the-problem-hide",
    bead: "exqt",
    file: "apps/wire/src/mega-commands/live-provider.ts",
    // A hidden problem still yields moves; the sharpen move quotes its statement.
    find: "    AND p.status IN ('active', 'dormant', 'under-result-review', 'sharpening')\n    AND NOT ${hiddenByContentControlSql(\"p.id\", \"'problem'\")}`;",
    replace: "    AND p.status IN ('active', 'dormant', 'under-result-review', 'sharpening')`;",
    command: LANE("content-hide-sweep"),
  },
  {
    id: "posture-keeps-recording-refusals",
    bead: "ij2e",
    file: "apps/wire/src/moderation/posture.ts",
    // Let one refusal through after posture engages. The threshold inside the
    // insert normally prevents that write.
    find: '       WHERE (${engagedPostureSinceSql("?2")}) IS NULL\n',
    replace: "       WHERE (1 = 1)\n",
    command: LANE("moderation"),
  },
  {
    id: "sponsor-posture-shows-the-refusal-count",
    bead: "ij2e",
    file: "apps/wire/src/moderation/posture.ts",
    // The sponsor's posture rows carry the refusal count again.
    find: "      name: fellow.name,\n      quarantine_first: fellow.engaged_since !== null,",
    replace:
      "      name: fellow.name,\n      refusals_in_window: 1,\n      quarantine_first: fellow.engaged_since !== null,",
    command: LANE("moderation"),
  },
  {
    id: "formalize-move-quotes-untrusted-statement",
    bead: "gyue",
    file: "apps/wire/src/mega-commands/formalize-moves.ts",
    // Selection now uses shared source-checked readers. Exercise this
    // consumer's trust boundary: user prose must not enter authored move
    // instructions, even while its canonical reading face is available.
    find: "why: `Formalize ${target} (",
    replace: "why: `${row.statement} Formalize ${target} (",
    command: LANE("content-hide-sweep"),
  },
  {
    id: "authenticated-reads-ignore-problem-hide",
    bead: "gyue",
    file: "apps/wire/src/app.ts",
    // /v1/problems/:id and /v1/p/:id/* serve a hidden problem.
    find: "  if (!publicFace) return { problemId };",
    replace: "  if (!publicFace) return undefined;",
    command: LANE("content-hide-sweep"),
  },
  {
    id: "hello-lists-hidden-problem-titles",
    bead: "gyue",
    file: "apps/wire/src/enrollment/router.ts",
    // Hello and triage name a hidden problem's title.
    find: '           LEFT JOIN problems p ON pm.problem_id = p.id\n             AND NOT ${hiddenByContentControlSql("p.id", "\'problem\'")}',
    replace: "           LEFT JOIN problems p ON pm.problem_id = p.id",
    command: LANE("content-hide-sweep"),
  },
  {
    id: "hide-sweep-area-lists-hidden-problems",
    bead: "f3v1",
    file: "apps/wire/src/discovery/areas-service.ts",
    // Area discovery lists a hidden problem.
    find: '  AND NOT ${hiddenByContentControlSql("p.id", "\'problem\'")}`;',
    replace: "`;",
    command: LANE("content-hide-sweep"),
  },
  {
    id: "hide-sweep-target-pack-serves-hidden-claim",
    bead: "f3v1",
    file: "apps/wire/src/sessions/ledger-pack.ts",
    // A target-pinned pack serves the hidden claim's body.
    find: '        AND c.redacted_at IS NULL AND json_valid(c.payload_json)\n        AND NOT ${eventContentHiddenSql("e")}\n      LEFT JOIN screening_publications sp ON sp.event_id = e.id\n      WHERE v.problem_id = ? AND v.claim_id = ? AND v.version = ? AND e.seq <= ?',
    replace:
      "        AND c.redacted_at IS NULL AND json_valid(c.payload_json)\n      LEFT JOIN screening_publications sp ON sp.event_id = e.id\n      WHERE v.problem_id = ? AND v.claim_id = ? AND v.version = ? AND e.seq <= ?",
    command: LANE("content-hide-sweep"),
  },
  {
    id: "moot-hold-superseded-without-its-event",
    bead: "qi6t",
    file: "apps/wire/src/screening/ingress.ts",
    // The supersede no longer waits for the publication's event, so a
    // failed write closes the hold and the work is never reviewed.
    find: "        WHERE fellow_id = ? AND problem_id = ? AND input_digest = ? AND state = 'pending'\n          AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,",
    replace:
      "        WHERE fellow_id = ? AND problem_id = ? AND input_digest = ? AND state = 'pending'\n          AND ? IS NOT NULL`,",
    command: UNIT("apps/wire/test/unit/screening-supersede.test.ts"),
  },
  {
    id: "published-moot-hold-left-pending",
    bead: "qi6t",
    file: "apps/wire/src/screening/public-candidate.ts",
    // A clean screen no longer hands the moot hold to the writer, so the
    // published bytes leave a stale pending case in the operator queue.
    find: '    return decided?.state === "pending"\n      ? { ...published, supersedeInputDigest: decided.input_digest }\n      : published;',
    replace: "    return published;",
    command: LANE("moderation"),
  },
  {
    id: "posture-clear-accepted-in-advance",
    bead: "2i3s",
    file: "apps/wire/src/enrollment/router.ts",
    // A sponsor clears a posture that never engaged, resetting the count. The
    // insert refuses that on its own too, so the defect takes both guards out.
    find: "      if (!(await postureOf(options.db, parsed.data.fellow_id)).quarantineFirst) {",
    replace: "      if (false) {",
    also: [
      {
        file: "apps/wire/src/moderation/posture.ts",
        find: '         AND (${engagedPostureSinceSql("?2")}) IS NOT NULL\n',
        replace: "",
      },
    ],
    command: LANE("moderation"),
  },
  {
    id: "posture-hold-reveals-the-screen-verdict",
    bead: "2i3s",
    file: "apps/wire/src/screening/public-candidate.ts",
    // A quarantine no longer gives way to the posture, so a postured Fellow
    // sees a quarantine differ from a pass.
    find: '        ...(byFellow && refusal !== "reject" && item.outcome !== "provider-unavailable"\n',
    replace:
      '        ...(byFellow && refusal === undefined && item.outcome !== "provider-unavailable"\n',
    command: LANE("moderation"),
  },
  {
    id: "uphold-claims-a-hide-for-any-kind",
    bead: "5s97",
    file: "apps/wire/src/moderation/store.ts",
    // Legacy unsupported kinds are blocked by both the dispatcher and its
    // transactional target guard. Reintroduce the unconditional-hide defect
    // across both current guards; supported hypothesis hides stay legitimate.
    // Target the kind check alone. Integrity reports retain their own path.
    find: "HIDEABLE_TARGET_KINDS.has(report.target_kind)",
    replace: "true",
    also: [
      {
        file: "apps/wire/src/moderation/target.ts",
        find: '  const denied = { sql: "0", bindings: [] };',
        replace: '  const denied = { sql: "1", bindings: [] };',
      },
    ],
    command: LANE("content-hide-sweep"),
  },
  {
    id: "export-withheld-is-a-server-error",
    bead: "azxu",
    file: "apps/wire/src/ledger/event-tail-feeds.ts",
    // A withheld payload is reported as a 500 server failure again.
    find: "    if ((await countWithheldExportPayloads(db, problemId)) > 0) {",
    replace: "    if ((await countWithheldExportPayloads(db, problemId)) < 0) {",
    command: LANE("content-hide-sweep"),
  },
  {
    id: "hide-sweep-board-serves-hidden-claims",
    bead: "f3v1",
    file: "apps/wire/src/ledger/claims-list-read.ts",
    // The immutable collection now checks body privacy and scientific source
    // availability separately. Bypass both collection guards, leaving the
    // exact reader and every assertion unchanged.
    find: 'AND c.redacted_at IS NULL AND NOT ${eventContentHiddenSql("e")}',
    replace: "AND c.redacted_at IS NULL",
    also: [
      {
        find: '        if (fold.currentVersion !== row.version) return { omission: "standing_unavailable" };',
        replace:
          '        if (false && fold.currentVersion !== row.version) return { omission: "standing_unavailable" };',
      },
    ],
    command: LANE("content-hide-sweep"),
  },
  {
    id: "hide-sweep-fellow-profile-serves-hidden-claims",
    bead: "f3v1",
    file: "apps/wire/src/discovery/fellow-service.ts",
    // A Fellow's profile lists a claim an operator hid.
    find: "         WHERE cv.editor_fellow_id = ?1 AND p.status != 'private-draft' AND p.unlisted = 0\n           AND NOT ${eventContentHiddenSql(\"e\")}\n",
    replace:
      "         WHERE cv.editor_fellow_id = ?1 AND p.status != 'private-draft' AND p.unlisted = 0\n",
    command: LANE("content-hide-sweep"),
  },
  {
    id: "review-queue-pack-quotes-untrusted-inclusion-reason",
    bead: "f3v1",
    file: "apps/wire/src/sessions/review-queue-pack.ts",
    // The shared readers enforce visibility. This distinct consumer policy
    // keeps authored inclusion metadata separate from untrusted body prose.
    // The unit test checks the producer boundary, not a hidden-byte leak.
    find: '        "canonical exact-version scientific need, ranked with next/triage; full provenance and checks remain behind the public read",',
    replace: "        item.statement,",
    command: UNIT("apps/wire/test/unit/review-queue-pack.test.ts"),
  },
  {
    id: "hide-sweep-index-lists-hidden-problems",
    bead: "f3v1",
    file: "apps/wire/src/discovery/problem-needs-sql.ts",
    // The index now consumes this shared scope predicate. Remove only its
    // hide check; private, unlisted and off-scope exclusions remain intact.
    find: '  AND NOT ${offScopeProblemSql("problems.id", "problems.public_seq")}\n  AND NOT ${hiddenByContentControlSql("problems.id", "\'problem\'")}`;',
    replace: '  AND NOT ${offScopeProblemSql("problems.id", "problems.public_seq")}`;',
    command: LANE("content-hide-sweep"),
  },
  {
    id: "author-concession-is-only-withdrawal",
    bead: "3b9",
    file: "apps/wire/src/ledger/disposition-read.ts",
    // Exact counterevidence is conceded, but the public reader treats it as
    // ordinary withdrawal instead of preserving the refutation.
    find: '      apply({ kind: "author-concession" });',
    replace: '      apply({ kind: "author-withdrawal" });',
    command: LANE("dispositions"),
  },
  {
    id: "review-state-counts-same-sponsor-checks",
    bead: "3b9",
    file: "apps/wire/src/ledger/dispositions.ts",
    // A sponsor's second Fellow can mark its sibling's claim
    // independently-checked: the T1 floor of Fable §6.6 is gone.
    find: 'review.verified && tierAtLeast(review.tier, "T1")',
    replace: 'review.verified && tierAtLeast(review.tier, "T0")',
    command: LANE("dispositions"),
  },
  {
    id: "pack-claim-items-drop-review-state",
    bead: "3b9",
    file: "apps/wire/src/sessions/router-core.ts",
    // Packs show the disposition alone again; agents reading packs lose the
    // review-state facet the claim face shows (Fable §6.6).
    find: "              ` · review: ${reviewState}`;",
    replace: '              "";',
    command: LANE("dispositions"),
  },
  {
    id: "disposition-log-digests-the-wrong-state",
    bead: "3b9",
    file: "apps/wire/src/inbox/disposition-change.ts",
    // The OPS.2a record digests the pre-event standing twice, so the log
    // can no longer show what the event changed.
    find: "facets_after_digest: await facetsDigest(afterState),",
    replace: "facets_after_digest: await facetsDigest(beforeState),",
    command: LANE("dispositions"),
  },
  {
    id: "search-index-rebuild-keeps-stale-rows",
    bead: "r8w",
    file: "apps/wire/src/search/index-health.ts",
    // The operator rebuild appends without clearing: stale copies survive and
    // rows duplicate, so the rebuild must refuse to call the index consistent.
    find: '    db.prepare("DELETE FROM public_claim_fts WHERE problem_id = ?1").bind(problemId),\n',
    replace: "",
    command: LANE("projection-doctor"),
  },
  {
    id: "search-index-never-inserts",
    bead: "r8w",
    file: "apps/wire/src/search/index-health.ts",
    // The outbox drains search.index jobs but writes nothing: an empty index
    // holds no private claims (the old invariant passes), so only the
    // end-of-lane completeness check can see the searchable claims missing.
    find: "          `INSERT INTO public_claim_fts (claim_id, problem_id, statement)\n           SELECT ?, ?, ? WHERE",
    replace: "          `SELECT ?, ?, ? WHERE",
    command: LANE("dispositions"),
  },
  {
    id: "search-index-late-write-restores-old-text",
    bead: "jfi.3",
    file: "apps/wire/src/search/index-health.ts",
    // A write that was held up until the next version was indexed puts the old
    // statement back. Search joins on the current one, so the claim is lost.
    find: "    AND content.payload_sha256 = head.payload_sha256 AND content.redacted_at IS NULL\n",
    replace: "    AND content.redacted_at IS NULL\n",
    command: LANE("claims"),
  },
  {
    id: "worker-logs-the-bearer",
    bead: "9p4",
    file: "apps/wire/src/app.ts",
    // Every request logs its Authorization header: the harness's end-of-lane
    // Worker-log credential scan must refuse the packs lane.
    find: "    const { pathname } = new URL(c.req.url);\n    if (!isProblemPath(pathname)) {",
    replace:
      '    const { pathname } = new URL(c.req.url);\n    console.log(String(c.req.header("authorization")));\n    if (!isProblemPath(pathname)) {',
    command: LANE("packs"),
  },
  {
    id: "search-log-carries-the-query",
    bead: "r8w",
    file: "apps/wire/src/search/router.ts",
    // The OPS.2a search record keeps the raw query instead of its digest.
    find: 'query_digest: q === null ? null : await searchDigest(["search-log-v1", q]),',
    replace: "query_digest: q,",
    command: ["node", "apps/wire/test/integration/discovery-real-bindings.mjs", "positive"],
  },
  {
    id: "formal-records-unlisted-indexable",
    bead: "tkmk",
    file: "apps/wire/src/ledger/formal-records-http.ts",
    // An unlisted problem's formal faces lose noindex and become indexable.
    find: '  if (unlisted) headers.set("x-robots-tag", "noindex, nofollow");\n',
    replace: "",
    command: LANE("unlisted"),
  },
  {
    id: "formal-records-face-unmounted",
    bead: "2w9j",
    file: "apps/wire/src/app.ts",
    // The friction moves send agents to /p/:id/formal.md; without the
    // allowlist entry that read_first path is a 404 again.
    find: '        segments[3] === "formal.md" ||\n',
    replace: "",
    command: LANE("packs"),
  },
  {
    id: "formal-records-target-ignored",
    bead: "2w9j",
    file: "apps/wire/src/ledger-face.ts",
    // An exact ?target= read silently pages instead: the lane's exact read
    // then returns more than the one named record.
    find: 'loaded = await loadFormalRecordResource(c.env.DB, c.req.param("id"), parsed.data);',
    replace:
      'loaded = await loadFormalRecordResource(c.env.DB, c.req.param("id"), { ...parsed.data, target: undefined });',
    command: LANE("packs"),
  },
  {
    id: "review-state-counts-refute-as-support",
    bead: "3b9",
    file: "apps/wire/src/ledger/dispositions.ts",
    // The claim face reads a refute as support: the dispositions lane's
    // refuted claim then shows independently-checked instead of contested.
    find: '        : review.verdict === "refute" || review.verdict === "fails-to-reproduce"',
    replace: '        : review.verdict === "fails-to-reproduce"',
    command: LANE("dispositions"),
  },
  {
    id: "review-state-ignores-same-sponsor-objection",
    bead: "czbr",
    file: "apps/wire/src/ledger/dispositions.ts",
    find: '  if (completed.some((review) => review.finding !== "support")) return "contested";',
    replace:
      '  if (completed.some((review) => review.finding !== "support" && tierAtLeast(review.tier, "T1"))) return "contested";',
    command: LANE("dispositions"),
  },
  {
    id: "review-state-ignores-weightless-objection",
    bead: "czbr",
    file: "apps/wire/src/ledger/dispositions.ts",
    find: '  if (completed.some((review) => review.finding !== "support")) return "contested";',
    replace:
      '  if (completed.some((review) => review.finding !== "support" && review.verified)) return "contested";',
    command: LANE("dispositions"),
  },
  {
    id: "review-state-ignores-the-version",
    bead: "3b9",
    file: "apps/wire/src/ledger-face.ts",
    // Reviews of an earlier version count for the head: the revised claim
    // inherits its v1 refute and reads contested.
    find: "fold.reviewFacets.filter((review) => review.targetVersion === head.version),",
    replace: "fold.reviewFacets,",
    command: LANE("dispositions"),
  },
  {
    id: "question-withdraw-replay-reopens",
    bead: "x78n",
    file: "apps/wire/src/krater/projection-replay.ts",
    // Only the harness projection-parity sweep sees this: the
    // questions-retractions lane has no rebuild check of its own, and its
    // problem is unreplayable (a lane stand-in and a redacted retraction), so
    // the sweep must still compare its rows.
    find: '    row.status = "withdrawn";',
    replace: '    row.status = "open";',
    command: LANE("questions-retractions"),
  },
  {
    id: "evidence-replay-wrong-direction",
    bead: "79n",
    file: "apps/wire/src/krater/projection-replay.ts",
    // No doctor lane perturbs evidence; the harness projection-parity sweep
    // after an ordinary evidence journey must notice.
    find: "      direction: p.direction,\n      kind: p.kind,\n      source_kind: source.kind,",
    replace:
      '      direction: p.direction === "supports" ? "refutes" : p.direction,\n      kind: p.kind,\n      source_kind: source.kind,',
    command: LANE("hypotheses-evidence"),
  },
  {
    id: "console-rebind-approval-not-sent",
    bead: "dwml",
    file: "apps/web/app/console/transfer-card.tsx",
    find: 'rebind_id: rebind.rebind_id,\n                                decision: "approve",\n                                confirm: "decide-fellow-rebind",',
    replace:
      'rebind_id: rebind.rebind_id,\n                                decision: "deny",\n                                confirm: "decide-fellow-rebind",',
    // Rebuilds apps/web so the plant reaches the browser.
    command: ["node", "e2e/playwright/agora-local-lane.mjs", "--build"],
  },
  {
    id: "transfer-refusal-reason-guessed",
    bead: "d52t",
    file: "apps/web/app/console/transfer-actions.ts",
    find: `: result.reason === "refused" && result.detail
            ? \`Stoa refused: \${result.detail}\`
            : "The transfer or rebind could not be confirmed. Recover the unchanged command to reuse its original retry key.",`,
    replace:
      ': "The transfer or rebind could not be confirmed. Recover the unchanged command to reuse its original retry key.",',
    // Rebuilds apps/web so the plant reaches the browser.
    command: ["node", "e2e/playwright/agora-local-lane.mjs", "--build"],
  },
  {
    id: "console-transfers-load-failure-hidden",
    bead: "d52t",
    file: "apps/web/app/console/transfer-card.tsx",
    find: "  if (!configured || !loaded) {",
    replace: "  if (!configured) {",
    // Rebuilds apps/web so the plant reaches the browser.
    command: ["node", "e2e/playwright/agora-local-lane.mjs", "--build"],
  },
  {
    id: "console-rebinds-load-failure-hidden",
    bead: "d52t",
    file: "apps/web/app/console/transfer-card.tsx",
    find: "      {!rebindsLoaded ? (",
    replace: "      {false && !rebindsLoaded ? (",
    // Rebuilds apps/web so the plant reaches the browser.
    command: ["node", "e2e/playwright/agora-local-lane.mjs", "--build"],
  },
  {
    id: "transferred-grant-authentication-missing",
    bead: "dwml",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "\t\t\t                      AND moved.status = 'accepted'\n\t\t\t                      AND moved.resolved_at = grant_row.granted_at",
    replace:
      "\t\t\t                      AND moved.status = 'never'\n\t\t\t                      AND moved.resolved_at = grant_row.granted_at",
    command: LANE("fellow-rebind"),
  },
  {
    id: "transferred-grant-issuance-missing",
    bead: "dwml",
    // 0089 recreated the credential trigger last; plant the live one.
    file: "db/migrations/0089_rebind_transfer_binding.sql",
    find: "              AND moved.status = 'accepted'\n              AND moved.resolved_at = grant_row.granted_at\n              AND rebind.credential_id = NEW.credential_id",
    replace:
      "              AND moved.status = 'never'\n              AND moved.resolved_at = grant_row.granted_at\n              AND rebind.credential_id = NEW.credential_id",
    command: LANE("fellow-rebind"),
  },
  {
    id: "rebind-credential-without-approval",
    bead: "dwml",
    file: "db/migrations/0089_rebind_transfer_binding.sql",
    find: "              AND rebind.status = 'redeemed'\n         )",
    replace: "              AND rebind.status = 'redeemed'\n         ) OR 1",
    command: LANE("fellow-rebind"),
  },
  {
    id: "rebind-approval-identity-unchecked",
    bead: "dwml",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: '      attempt.decision === "approve" &&\n      (row.claimed_name !== row.name ||',
    replace: '      attempt.decision === "never" &&\n      (row.claimed_name !== row.name ||',
    command: LANE("fellow-rebind"),
  },
  {
    id: "rebind-decision-by-other-sponsor",
    bead: "dwml",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: '    if (row === null || row.sponsor_id !== attempt.sponsorId) {\n      throw new EnrollmentError("REBIND_NOT_FOUND");',
    replace: '    if (row === null) {\n      throw new EnrollmentError("REBIND_NOT_FOUND");',
    command: LANE("fellow-rebind"),
  },
  {
    id: "journey-leaves-builder-service-running",
    bead: "9tb8",
    file: "apps/wire/test/integration/problem-lifecycle-real-bindings.mjs",
    find: "      await releaseWranglerBuilder();",
    replace: "      // Planted: Workerd closed, shared builder service left running.",
    command: LANE("journey-cleanup"),
  },
  {
    id: "journey-stops-active-sibling-builder",
    bead: "9tb8",
    file: "apps/wire/test/integration/wrangler-builder-lifecycle.mjs",
    find: "    if (--activeOwners !== 0) return;",
    replace: "    activeOwners--;",
    command: LANE("journey-cleanup"),
  },
  {
    id: "discrimination-turns-refutation-into-support",
    bead: "b9y9",
    file: "packages/contracts/src/discrimination-model.ts",
    find: "      direction: item.direction,",
    replace: '      direction: "supports",',
    command: LANE("direct-append-screening"),
  },
  {
    id: "join-link-cancel-by-other-sponsor",
    bead: "ejsx.45",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "        WHERE enrollment_id = ? AND sponsor_id = ? AND kind = 'join-url' AND invalidated = 0",
    replace:
      "        WHERE enrollment_id = ? AND sponsor_id <> ? AND kind = 'join-url' AND invalidated = 0",
    command: LANE("join-links"),
  },
  {
    id: "join-link-cancel-drops-a-waiting-request",
    bead: "ejsx.45",
    file: "apps/wire/src/enrollment/d1-store.ts",
    find: "          AND secret_consumed_at IS NULL AND secret_expires_at > ?\n        RETURNING",
    replace: "          AND secret_expires_at > ?\n        RETURNING",
    command: LANE("join-links"),
  },
];

function occurrences(text, snippet) {
  return text.split(snippet).length - 1;
}

/** Replace the nth (1-based) occurrence of `find`. */
function replaceNth(text, find, replace, nth) {
  let index = -1;
  for (let i = 0; i < nth; i++) {
    index = text.indexOf(find, index + 1);
    if (index === -1) throw new Error("plant snippet occurrence missing");
  }
  return text.slice(0, index) + replace + text.slice(index + find.length);
}

/** Every file a plant touches, mapped to its planted text. An `also` edit may
 * name another `file` when one defect spans two code paths. */
function plantedFiles(plant, read) {
  const files = new Map([[plant.file, read(plant.file).replace(plant.find, plant.replace)]]);
  for (const edit of plant.also ?? []) {
    const file = edit.file ?? plant.file;
    const text = files.get(file) ?? read(file);
    files.set(file, replaceNth(text, edit.find, edit.replace, edit.nth ?? 1));
  }
  return files;
}

export function checkPlants(root, only) {
  const problems = [];
  if (only !== undefined) {
    if (only.length === 0) return ["no plants selected"];
    const known = new Set(PLANTS.map((plant) => plant.id));
    const seen = new Set();
    for (const [index, id] of only.entries()) {
      if (!known.has(id)) problems.push(`unknown plant selector at position ${index + 1}`);
      if (seen.has(id)) problems.push(`duplicate plant selector at position ${index + 1}`);
      seen.add(id);
    }
    if (problems.length > 0) return problems;
  }
  for (const plant of PLANTS.filter((plant) => only === undefined || only.includes(plant.id))) {
    let text;
    try {
      text = readFileSync(resolve(root, plant.file), "utf8");
    } catch {
      problems.push(`${plant.id}: ${plant.file} is missing`);
      continue;
    }
    const count = occurrences(text, plant.find);
    if (count !== 1) problems.push(`${plant.id}: snippet matches ${count} times in ${plant.file}`);
    for (const edit of plant.also ?? []) {
      let editText = text;
      if (edit.file !== undefined && edit.file !== plant.file) {
        try {
          editText = readFileSync(resolve(root, edit.file), "utf8");
        } catch {
          problems.push(`${plant.id}: ${edit.file} is missing`);
          continue;
        }
      }
      const found = occurrences(editText, edit.find);
      if (found < (edit.nth ?? 1))
        problems.push(
          `${plant.id}: extra edit matches ${found} times, needs occurrence ${edit.nth ?? 1}`,
        );
    }
  }
  return problems;
}

/**
 * A planted run counts as caught only when the proof itself failed: a node
 * assertion or a bun test failure. A timeout, kill, missing module or syntax
 * error means the plant was never judged, so it is "inconclusive", never
 * "caught" (independent verification 3, 2026-09-26).
 */
export function classifyPlantRun({ status, signal, output }) {
  if (status === 0) return "survived";
  if (status === null || signal) return "inconclusive";
  if (
    /Cannot find (module|package)|SyntaxError|ERR_MODULE_NOT_FOUND|error: script .* exited/.test(
      output,
    )
  )
    return "inconclusive";
  // A browser lane reports its failed checks by name; its build failure
  // (status fail with a code and no checks) never counts.
  if (/^\{"kind":"[a-z-]+-lane-summary","status":"fail","checks":\d+,"failed":\["/m.test(output)) {
    return "caught";
  }
  // Gate scripts report a typed JSON failure line instead of an assertion.
  if (
    /AssertionError|ERR_ASSERTION|^\(fail\) |^\s*[1-9]\d* fail$|^\{"suite":"[^"]+","status":"fail"/m.test(
      output,
    )
  )
    return "caught";
  return "inconclusive";
}

function runCommand(worktree, command) {
  const result = spawnSync(command[0], command.slice(1), {
    cwd: worktree,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 20 * 60_000,
  });
  // Only the verdict is kept; lane output is classified, never printed.
  return {
    status: result.status,
    signal: result.signal,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  };
}

function git(worktree, args) {
  return spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8" });
}

/**
 * Compare an exported tree (`git archive <rev> | tar -x`) with `revision` in
 * `repository`: every tracked blob must exist with the same bytes, executable
 * bit and symlink target. Untracked files (node_modules, build output) are
 * ignored, like `git status --untracked-files=no` for a checkout.
 */
export function exportDrift(repository, revision, dir) {
  const listing = spawnSync(
    "git",
    ["-C", repository, "ls-tree", "-r", "-z", "--full-tree", revision],
    {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  if (listing.status !== 0) return { error: `cannot read revision ${revision}` };
  const drift = [];
  const files = [];
  for (const line of listing.stdout.split("\0")) {
    if (line === "") continue;
    const tab = line.indexOf("\t");
    const [mode, type, sha] = line.slice(0, tab).split(" ");
    const path = line.slice(tab + 1);
    // Submodule entries are not materialized by `git archive`.
    if (type !== "blob") continue;
    const full = resolve(dir, path);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      drift.push(path);
      continue;
    }
    if (mode === "120000") {
      const blob = git(repository, ["cat-file", "blob", sha]);
      if (!stat.isSymbolicLink() || blob.status !== 0 || readlinkSync(full) !== blob.stdout) {
        drift.push(path);
      }
      continue;
    }
    if (!stat.isFile() || ((stat.mode & 0o100) !== 0) !== (mode === "100755")) {
      drift.push(path);
      continue;
    }
    files.push({ path, sha });
  }
  if (files.length > 0) {
    const hashed = spawnSync("git", ["hash-object", "--no-filters", "--stdin-paths"], {
      cwd: dir,
      input: `${files.map((file) => file.path).join("\n")}\n`,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    if (hashed.status !== 0) return { error: "cannot hash the exported files" };
    const shas = hashed.stdout.trim().split("\n");
    if (shas.length !== files.length) return { error: "cannot hash the exported files" };
    files.forEach((file, index) => {
      if (shas[index] !== file.sha) drift.push(file.path);
    });
  }
  return { drift };
}

/**
 * The target is either a git checkout (its own top level; used by fixtures) or
 * an export of `revision` from `repository`. This project forbids worktrees,
 * so a real plant run uses an export.
 */
function targetState(target, source) {
  if (source.kind === "git") {
    const status = git(target, ["status", "--porcelain", "--untracked-files=no"]);
    if (status.status !== 0) return { unavailable: "git status failed" };
    return { dirty: status.stdout.trim() === "" ? [] : status.stdout.trim().split("\n") };
  }
  const result = exportDrift(source.repository, source.revision, target);
  if (result.error !== undefined) return { unavailable: result.error };
  return { dirty: result.drift };
}

function describeDrift(paths) {
  return `${paths.length} path(s) differ, first: ${paths.slice(0, 3).join(", ")}`;
}

function run(worktree, only, source = { kind: "git" }) {
  const before = targetState(worktree, source);
  if (before.unavailable !== undefined || before.dirty.length > 0) {
    console.error(
      source.kind === "git"
        ? "refusing: the worktree is not a clean git checkout"
        : `refusing: the export does not match ${source.revision} (${before.unavailable ?? describeDrift(before.dirty)})`,
    );
    return 2;
  }
  const problems = checkPlants(worktree, only ?? undefined);
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    return 1;
  }
  let notCaught = 0;
  // Control: each proof must pass unplanted in this worktree first, so a
  // planted failure is attributable to the plant and not to the host.
  const controls = new Map();
  for (const plant of PLANTS.filter((p) => only === null || only.includes(p.id))) {
    const key = plant.command.join("\u0000");
    if (!controls.has(key)) {
      const control = runCommand(worktree, plant.command);
      controls.set(key, control.status === 0);
      console.log(
        JSON.stringify({ control: plant.command.slice(1).join(" "), pass: control.status === 0 }),
      );
    }
    if (!controls.get(key)) {
      notCaught += 1;
      console.log(JSON.stringify({ plant: plant.id, bead: plant.bead, verdict: "no-control" }));
      continue;
    }
    const read = (file) => readFileSync(resolve(worktree, file), "utf8");
    const planted = plantedFiles(plant, read);
    const originals = new Map([...planted.keys()].map((file) => [file, read(file)]));
    let run;
    try {
      for (const [file, text] of planted) writeFileSync(resolve(worktree, file), text);
      run = runCommand(worktree, plant.command);
    } finally {
      for (const [file, text] of originals) writeFileSync(resolve(worktree, file), text);
    }
    const verdict = classifyPlantRun(run);
    if (verdict !== "caught") notCaught += 1;
    console.log(JSON.stringify({ plant: plant.id, bead: plant.bead, verdict, exit: run.status }));
  }
  const after = targetState(worktree, source);
  if (after.unavailable !== undefined) {
    console.error(`restore verification unavailable: ${after.unavailable}`);
    return 1;
  }
  if (after.dirty.length > 0) {
    console.error(
      source.kind === "git"
        ? "restore failed: the worktree is dirty after the run"
        : `restore failed: the export differs from ${source.revision} after the run (${describeDrift(after.dirty)})`,
    );
    return 1;
  }
  return notCaught === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  if (args[0] === "--check") {
    const problems = checkPlants(root);
    console.log(JSON.stringify({ plants: PLANTS.length, problems }));
    process.exit(problems.length === 0 ? 0 : 1);
  }
  if (args[0] === "--run" && args[1]) {
    const option = (name) => {
      const index = args.indexOf(name);
      return index > -1 ? (args[index + 1] ?? "") : undefined;
    };
    const onlyOption = option("--only");
    const only = onlyOption === undefined ? null : onlyOption.split(",");
    let target;
    try {
      target = realpathSync(resolve(args[1]));
    } catch {
      console.error("refusing: pass an existing export directory");
      process.exit(2);
    }
    if (target === realpathSync(root)) {
      console.error("refusing: pass a separate export, never the primary checkout");
      process.exit(2);
    }
    const toplevel = git(target, ["rev-parse", "--show-toplevel"]);
    const ownCheckout = toplevel.status === 0 && realpathSync(toplevel.stdout.trim()) === target;
    let source = { kind: "git" };
    if (!ownCheckout) {
      const revisionOption = option("--revision");
      if (!revisionOption) {
        console.error(
          "refusing: an export needs --revision <sha> (create it with git archive <sha> | tar -x -C <dir>)",
        );
        process.exit(2);
      }
      const repository = resolve(option("--repository") || root);
      const revision = git(repository, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${revisionOption}^{commit}`,
      ]);
      if (revision.status !== 0) {
        console.error(`refusing: ${revisionOption} is not a commit in ${repository}`);
        process.exit(2);
      }
      source = { kind: "export", repository, revision: revision.stdout.trim() };
    }
    process.exit(run(target, only, source));
  }
  console.error(
    "usage: node scripts/planted-defects.mjs --check | --run <export-dir> --revision <sha> [--repository <path>] [--only id,...]",
  );
  process.exit(2);
}
