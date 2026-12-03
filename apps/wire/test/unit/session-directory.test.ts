import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { D1Database } from "@cloudflare/workers-types";
import type { FellowCredentialBinding } from "../../src/enrollment/service.ts";
import {
  readSessionDirectory,
  SESSION_DIRECTORY_AFTER_SQL,
  SESSION_DIRECTORY_SQL,
  SessionDirectoryAuthorityChanged,
  SessionDirectoryUnavailable,
} from "../../src/sessions/session-directory.ts";

const session = (n: number) => `S-${String(n).padStart(26, "0")}`;
const opened = "2026-12-02T10:00:00.000Z";
const now = "2026-12-03T10:00:00.000Z";
const binding = {
  fellowId: "fellow-own",
  sponsorId: "sponsor-own",
  grantedResources: {},
  credentialId: "credential-own",
  tokenHash: "a".repeat(64),
  credentialProfile: "bearer",
  issuedAt: Date.now() - 10_000,
  expiresAt: Date.now() + 86_400_000,
  fellowStatus: "active",
  name: "recovery-fellow",
  model: "test-model",
  harness: "test-harness",
  grantedScopes: ["promote", "review"],
} as FellowCredentialBinding;

/** SQLite-backed unit evidence for the exact query, independent of route
 * authentication. The native session lifecycle journey owns runtime proof. */
function fixture() {
  const sql = new Database(":memory:");
  sql.exec(`CREATE TABLE sessions(session_id TEXT PRIMARY KEY, fellow_id TEXT, problem_id TEXT,
    intent TEXT, opened_at TEXT, idle_close_at TEXT, closed_at TEXT, handback TEXT);
    CREATE TABLE problems(id TEXT PRIMARY KEY, status TEXT, sponsor_id TEXT,
      created_by_fellow_id TEXT, admission_mode TEXT);
    CREATE TABLE problem_memberships(problem_id TEXT, fellow_id TEXT);
    CREATE TABLE problem_stewards(problem_id TEXT, sponsor_id TEXT);
    CREATE TABLE private_draft_erasures(problem_id TEXT PRIMARY KEY);
    CREATE TABLE content_controls(problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);
    CREATE TABLE enrollment_fellows(fellow_id TEXT PRIMARY KEY, sponsor_id TEXT, status TEXT,
      name TEXT, model TEXT, harness TEXT, created_at INTEGER);
    CREATE TABLE fellow_tokens(credential_id TEXT PRIMARY KEY, fellow_id TEXT, sponsor_id TEXT,
      token_hash TEXT, credential_profile TEXT, revoked_at INTEGER, issued_at INTEGER,
      expires_at INTEGER, granted_scopes_json TEXT, granted_resources_json TEXT);
    CREATE TABLE enrollment_grants(fellow_id TEXT PRIMARY KEY, sponsor_id TEXT, proposal_id TEXT,
      granted_at INTEGER, granted_scopes_json TEXT, granted_resources_json TEXT);
    CREATE TABLE enrollment_proposals(proposal_id TEXT PRIMARY KEY, fellow_id TEXT, status TEXT,
      enrollment_id TEXT, granted_scopes_json TEXT, granted_resources_json TEXT);
    CREATE TABLE enrollment_records(enrollment_id TEXT PRIMARY KEY, sponsor_id TEXT, requested_resources_json TEXT);
    CREATE TABLE sponsors(sponsor_id TEXT PRIMARY KEY, tombstoned_at INTEGER);
    CREATE TABLE enrollment_sponsor_security(sponsor_id TEXT PRIMARY KEY, panic_at INTEGER);`);
  sql.exec(
    readFileSync(
      new URL("../../../../db/migrations/0170_session_recovery_index.sql", import.meta.url),
      "utf8",
    ),
  );
  sql.query("INSERT INTO problems VALUES('P-4DSP','active',NULL,NULL,'open')").run();
  const authorize = (credential: FellowCredentialBinding) => {
    const scopes = JSON.stringify(credential.grantedScopes);
    const resources = JSON.stringify(credential.grantedResources);
    const proposal = `proposal-${credential.fellowId}`;
    const enrollment = `enrollment-${credential.fellowId}`;
    sql
      .query("INSERT OR REPLACE INTO enrollment_fellows VALUES(?,?,?,?,?,?,?)")
      .run(
        credential.fellowId,
        credential.sponsorId,
        credential.fellowStatus,
        credential.name,
        credential.model,
        credential.harness,
        credential.issuedAt - 1_000,
      );
    sql
      .query("INSERT OR REPLACE INTO fellow_tokens VALUES(?,?,?,?,?,NULL,?,?,?,?)")
      .run(
        credential.credentialId,
        credential.fellowId,
        credential.sponsorId,
        credential.tokenHash,
        credential.credentialProfile,
        credential.issuedAt,
        credential.expiresAt,
        scopes,
        resources,
      );
    sql
      .query("INSERT OR REPLACE INTO enrollment_grants VALUES(?,?,?,?,?,?)")
      .run(
        credential.fellowId,
        credential.sponsorId,
        proposal,
        credential.issuedAt - 1,
        scopes,
        resources,
      );
    sql
      .query("INSERT OR REPLACE INTO enrollment_proposals VALUES(?,?,'approved',?,?,?)")
      .run(proposal, credential.fellowId, enrollment, scopes, resources);
    sql
      .query("INSERT OR REPLACE INTO enrollment_records VALUES(?,?,?)")
      .run(enrollment, credential.sponsorId, resources);
    sql.query("INSERT OR REPLACE INTO sponsors VALUES(?,NULL)").run(credential.sponsorId);
  };
  authorize(binding);
  const reads: string[] = [];
  let unavailable = false;
  const db = {
    prepare(text: string) {
      let values: (string | number | null)[] = [];
      return {
        bind(...bindings: (string | number | null)[]) {
          values = bindings;
          return this;
        },
        async first() {
          reads.push(text);
          return unavailable ? null : sql.query(text).get(...values);
        },
      };
    },
  } as unknown as D1Database;
  const add = (
    n: number,
    options: {
      fellow?: string;
      problem?: string;
      openedAt?: string;
      closedAt?: string | null;
    } = {},
  ) =>
    sql
      .query("INSERT INTO sessions VALUES(?,?,?,'explore',?,?,?,'PRIVATE-HANDBACK-CANARY')")
      .run(
        session(n),
        options.fellow ?? binding.fellowId,
        options.problem ?? "P-4DSP",
        options.openedAt ?? opened,
        "2026-12-02T22:00:00.000Z",
        options.closedAt === undefined ? "2026-12-02T11:00:00.000Z" : options.closedAt,
      );
  return {
    sql,
    db,
    reads,
    add,
    authorize,
    fail() {
      unavailable = true;
    },
  };
}

test("session directory recovers closed history through stable bounded pages without private bodies", async () => {
  const f = fixture();
  for (let n = 1; n <= 7; n++) f.add(n);
  f.add(99, { fellow: "other-fellow" });
  let result = await readSessionDirectory(f.db, binding, { limit: "2" }, now);
  expect(result.page.items.map((item) => item.session_id)).toEqual([session(7), session(6)]);
  expect(result.page.omitted).toEqual(["page_limit"]);
  expect(await result.recheck(binding)).toBe(true);
  const recovered = result.page.items.map((item) => item.session_id);
  // Activity cannot reorder a page already traversed; deleting its final
  // anchor cannot break the continuation, which carries opening coordinates.
  f.sql.query("UPDATE sessions SET idle_close_at=? WHERE session_id=?").run(now, session(7));
  f.sql.query("DELETE FROM sessions WHERE session_id=?").run(session(6));
  f.add(100, { openedAt: "2026-12-03T09:00:00.000Z", closedAt: null });
  while (result.page.next_after !== null) {
    const query = new URL(result.page.next_url!, "https://a.asimposium.org").searchParams;
    expect(query.get("after")).toBe(result.page.next_after);
    expect(query.get("limit")).toBe("2");
    result = await readSessionDirectory(
      f.db,
      binding,
      { limit: "2", after: result.page.next_after },
      now,
    );
    recovered.push(...result.page.items.map((item) => item.session_id));
  }
  expect(recovered).toEqual([7, 6, 5, 4, 3, 2, 1].map(session));
  expect(new Set(recovered).size).toBe(recovered.length);
  expect(result.page.omitted).toEqual([]);
  expect(result.page.items[0]).toMatchObject({
    lifecycle_state: "closed",
    status_url: `/v1/sessions/${session(1)}`,
    workshop_url: `/v1/sessions/${session(1)}/workshop`,
    syntheses_url: `/v1/sessions/${session(1)}/syntheses`,
  });
  expect(JSON.stringify(result.page)).not.toContain("PRIVATE-");
  for (const query of f.reads)
    expect(query).not.toMatch(
      /handback|body_md|cas_hash|workshop_objects|synthesis_drafts|directives|provenance_json/,
    );
  f.sql.close();
});

test("session directory filters current access and grants while retaining archived recovery", async () => {
  const f = fixture();
  for (const row of [
    ["P-ARCHIVE", "active", null, null, "archived-read-only"],
    ["P-INVITE", "active", null, null, "invite-only"],
    ["P-PRIVATE", "private-draft", binding.sponsorId, "other-fellow", "open"],
    ["P-AUTHORED", "private-draft", binding.sponsorId, binding.fellowId, "open"],
    ["P-FOREIGN", "private-draft", "other-sponsor", binding.fellowId, "open"],
    ["P-HIDDEN", "active", null, null, "open"],
    ["P-ERASED", "active", null, null, "open"],
  ])
    f.sql.query("INSERT INTO problems VALUES(?,?,?,?,?)").run(...row);
  [
    "P-4DSP",
    "P-ARCHIVE",
    "P-INVITE",
    "P-PRIVATE",
    "P-AUTHORED",
    "P-FOREIGN",
    "P-HIDDEN",
    "P-ERASED",
  ].forEach((problem, i) => {
    f.add(i + 1, { problem, closedAt: i === 0 ? null : undefined });
  });
  f.sql.query("INSERT INTO content_controls VALUES('P-HIDDEN','problem','hidden',1)").run();
  f.sql.query("INSERT INTO private_draft_erasures VALUES('P-ERASED')").run();
  const read = async (credential = binding) => {
    f.authorize(credential);
    return (await readSessionDirectory(f.db, credential, {}, now)).page;
  };
  expect((await read()).items.map((item) => item.problem_id)).toEqual([
    "P-AUTHORED",
    "P-ARCHIVE",
    "P-4DSP",
  ]);
  expect((await read()).items.at(-1)?.lifecycle_state).toBe("idle-deadline-passed");
  f.sql.query("INSERT INTO problem_memberships VALUES('P-INVITE',?)").run(binding.fellowId);
  expect((await read()).items.map((item) => item.problem_id)).toContain("P-INVITE");
  expect(
    (await read({ ...binding, grantedResources: { problemBinding: "P-PRIVATE" } })).items.map(
      (item) => item.problem_id,
    ),
  ).toEqual(["P-PRIVATE"]);
  expect(
    (await read({ ...binding, grantedResources: { problemBinding: "P-FOREIGN" } })).items,
  ).toEqual([]);
  expect((await read({ ...binding, fellowId: "other-fellow" })).items).toEqual([]);
  f.sql.close();
});

test("session directory rechecks returned and lookahead metadata before releasing pagination", async () => {
  for (const mutation of [
    "UPDATE sessions SET fellow_id='other-fellow' WHERE session_id=?",
    "UPDATE sessions SET problem_id='P-MISSING' WHERE session_id=?",
    "UPDATE sessions SET closed_at=NULL WHERE session_id=?",
    "UPDATE sessions SET idle_close_at='2026-12-03T12:00:00.000Z' WHERE session_id=?",
  ]) {
    const f = fixture();
    f.add(1);
    f.add(2);
    const result = await readSessionDirectory(f.db, binding, { limit: "1" }, now);
    f.sql.query(mutation).run(session(1));
    expect(await result.recheck(binding)).toBe(false);
    f.sql.close();
  }
  const f = fixture();
  f.add(1);
  const result = await readSessionDirectory(f.db, binding, {}, now);
  await expect(
    result.recheck({ ...binding, grantedResources: { problemBinding: "P-OTHER" } }),
  ).rejects.toBeInstanceOf(SessionDirectoryAuthorityChanged);
  f.sql.query("UPDATE problems SET admission_mode='invite-only'").run();
  expect(await result.recheck(binding)).toBe(false);
  f.sql.close();
});

test("session directory distinguishes storage failure from empty history and uses the owner keyset index", async () => {
  const f = fixture();
  expect((await readSessionDirectory(f.db, binding, {}, now)).page.items).toEqual([]);
  for (const query of [SESSION_DIRECTORY_SQL, SESSION_DIRECTORY_AFTER_SQL]) {
    const plan = f.sql
      .query(`EXPLAIN QUERY PLAN ${query}`)
      .all(
        binding.fellowId,
        binding.sponsorId,
        null,
        null,
        null,
        null,
        null,
        opened,
        session(1),
        21,
      ) as { detail: string }[];
    expect(
      plan.some((row) => row.detail.includes("SEARCH s USING INDEX sessions_fellow_recovery_idx")),
    ).toBe(true);
    expect(plan.some((row) => row.detail.includes("TEMP B-TREE FOR ORDER BY"))).toBe(false);
    if (query === SESSION_DIRECTORY_AFTER_SQL)
      expect(plan.some((row) => row.detail.includes("(opened_at,session_id)<(?,?)"))).toBe(true);
  }
  f.fail();
  await expect(readSessionDirectory(f.db, binding, {}, now)).rejects.toBeInstanceOf(
    SessionDirectoryUnavailable,
  );
  f.sql.close();
});

test("session directory's final statement refuses credential and grant races even on an empty page", async () => {
  for (const mutation of [
    "UPDATE fellow_tokens SET revoked_at=unixepoch('subsec')*1000",
    "UPDATE fellow_tokens SET expires_at=unixepoch('subsec')*1000-1",
    "UPDATE enrollment_fellows SET sponsor_id='different-sponsor'",
    "UPDATE enrollment_fellows SET status='paused'",
    "UPDATE sponsors SET tombstoned_at=unixepoch('subsec')*1000",
    "UPDATE enrollment_grants SET granted_at=unixepoch('subsec')*1000",
    'UPDATE enrollment_grants SET granted_resources_json=\'{"problemBinding":"P-OTHER"}\'',
    "INSERT INTO enrollment_sponsor_security VALUES('sponsor-own',unixepoch('subsec')*1000)",
  ]) {
    const f = fixture();
    const empty = await readSessionDirectory(f.db, binding, {}, now);
    expect(empty.page.items).toEqual([]);
    f.sql.exec(mutation);
    await expect(empty.recheck(binding)).rejects.toBeInstanceOf(SessionDirectoryAuthorityChanged);
    f.sql.close();
  }
  const f = fixture();
  const restricted = { ...binding, fellowStatus: "suspicious_review" as const };
  f.authorize(restricted);
  f.add(1);
  const page = await readSessionDirectory(f.db, restricted, {}, now);
  expect(page.page.items).toHaveLength(1);
  expect(await page.recheck(restricted)).toBe(true);
  expect(f.reads).toHaveLength(2);
  f.sql.close();
});

test("session directory uses two statements at the maximum page size across distinct problems", async () => {
  const f = fixture();
  for (let n = 1; n <= 51; n++) {
    const problem = `P-HISTORY-${n}`;
    f.sql.query("INSERT INTO problems VALUES(?,'active',NULL,NULL,'open')").run(problem);
    f.add(n, { problem });
  }
  const result = await readSessionDirectory(f.db, binding, { limit: "50" }, now);
  expect(result.page.items).toHaveLength(50);
  expect(result.page.omitted).toEqual(["page_limit"]);
  expect(await result.recheck(binding)).toBe(true);
  expect(f.reads).toHaveLength(2);
  expect(new TextEncoder().encode(JSON.stringify(result.page)).byteLength).toBeLessThan(32 * 1024);
  f.sql.close();
});
