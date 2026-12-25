/**
 * A sponsor ends a prohibition that it gave to a Fellow (ejsx.94).
 *
 * The mounted application with real service envelopes over the migrated SQLite schema. This is
 * route-unit evidence. The native lane `stoa-surface` runs the same path on Workerd and D1.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import {
  type ActiveDirectiveResponse,
  ActiveDirectiveResponseSchema,
  SponsorDirectiveListResponseSchema,
  type SponsorDirectiveReceipt,
  SponsorDirectiveReceiptSchema,
} from "@asimposium/contracts/directives";
import { mintServiceEnvelope, serviceEnvelopeHeaders } from "../../../web/lib/service-envelope.ts";
import { createApp } from "../../src/app.ts";
import { toHex } from "../../src/auth/canonical.ts";
import { readActiveSponsorDirectives } from "../../src/directives/active.ts";
import { recordDirectiveDisclosure } from "../../src/directives/disclosure-store.ts";
import { readSponsorDataExportPage } from "../../src/enrollment/account-export.ts";
import type { Env } from "../../src/env.ts";
import { hardDeletePrivateDraft } from "../../src/krater/retention.ts";
import {
  DISCLOSURE_OTHER,
  DISCLOSURE_PROBLEM,
  DISCLOSURE_SPONSOR,
  directiveDisclosureFixture,
} from "../support/directive-disclosure.ts";

const ORIGIN = "https://a.asimposium.org";
const ROUTE = "/v1/sponsors/directives";
const IN_FORCE = `${ROUTE}/prohibitions`;
const closing: (() => void)[] = [];
afterEach(() => {
  for (const close of closing.splice(0)) close();
});

async function board() {
  const f = await directiveDisclosureFixture({ publishProblem: true });
  closing.push(() => f.sql.close());
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("privateKey" in keys)) throw new Error("Expected an Ed25519 key pair");
  let beforeBatch: (() => void) | undefined;
  const env = {
    DB: {
      ...f.db,
      async batch(statements: Parameters<typeof f.db.batch>[0]) {
        const callback = beforeBatch;
        beforeBatch = undefined;
        callback?.();
        return f.db.batch(statements);
      },
    },
    STOA_ORIGIN: ORIGIN,
    AGORA_ORIGIN: "https://asimposium.org",
    ENROLLMENT_REPLAY_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    SERVICE_ENVELOPE_KEYS: JSON.stringify([
      {
        kid: "prohibitions",
        notBefore: 0,
        publicKeyHex: toHex(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey))),
      },
    ]),
  } as unknown as Env;
  const app = createApp();
  let calls = 0;
  const signed = async (
    sponsor: string,
    method: "GET" | "POST",
    action: string,
    body: string,
    route = ROUTE,
    key = `prohibition-${++calls}`,
  ) => {
    const envelope = await mintServiceEnvelope({
      privateKey: keys.privateKey,
      kid: "prohibitions",
      now: Math.floor(Date.now() / 1000),
      method,
      route,
      action,
      principalId: sponsor,
      body,
    });
    return app.request(
      ORIGIN + route,
      {
        method,
        headers: {
          ...serviceEnvelopeHeaders(envelope),
          ...(method === "POST"
            ? { "content-type": "application/json", "idempotency-key": key }
            : {}),
        },
        ...(method === "POST" ? { body } : {}),
      },
      env,
    );
  };
  const fellowId = f.binding.fellowId;
  f.sql
    .query(
      `INSERT INTO problem_memberships(problem_id, fellow_id, role, joined_at)
         VALUES (?, ?, 'contributor', '2026-12-25T00:00:00Z')`,
    )
    .run(DISCLOSURE_PROBLEM, fellowId);
  const send = (body: object, options: { sponsor?: string; key?: string } = {}) =>
    signed(
      options.sponsor ?? DISCLOSURE_SPONSOR,
      "POST",
      "issue-directive",
      JSON.stringify({ fellow_id: fellowId, ...body }),
      ROUTE,
      options.key,
    );
  const issue = async (body: object): Promise<SponsorDirectiveReceipt> => {
    const response = await send(body);
    expect(response.status, await response.clone().text()).toBe(201);
    return SponsorDirectiveReceiptSchema.parse(await response.json());
  };
  const end = (id: string, options?: { sponsor?: string; key?: string }) =>
    send({ verb: "unforbid", directive_id: id }, options);
  const list = async (route = ROUTE, sponsor = DISCLOSURE_SPONSOR) => {
    const response = await signed(sponsor, "GET", "list-directives", "", route);
    expect(response.status, await response.clone().text()).toBe(200);
    return SponsorDirectiveListResponseSchema.parse(await response.json()).directives;
  };
  const readActive = (path = `/v1/directives/active?problem_id=${DISCLOSURE_PROBLEM}`) =>
    app.request(ORIGIN + path, { headers: { authorization: `Bearer ${f.token}` } }, env);
  const active = async (path?: string): Promise<ActiveDirectiveResponse> => {
    const response = await readActive(path);
    expect(response.status, await response.clone().text()).toBe(200);
    return ActiveDirectiveResponseSchema.parse(await response.json());
  };
  const setStatus = (status: "active" | "paused" | "revoked") =>
    f.service.transitionFellow(
      f.principal,
      {
        fellow_id: fellowId,
        status,
        confirm: "change-fellow-lifecycle",
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      },
      { idempotencyKey: `status-${++calls}` },
    );
  const stored = () => f.sql.query("SELECT rowid, * FROM sponsor_directives ORDER BY rowid").all();
  /** One more Fellow of this sponsor, through a join link for one problem. */
  const enroll = async (problem: string): Promise<string> => {
    const { enrollmentId: enrollment_id, secret } = await f.service.mint(f.principal, {
      requested_scopes: ["review", "promote"],
      problem_binding: problem,
    });
    const claim = { enrollment_id, secret, name: "bound", model: "test/model", harness: "curl" };
    const { flowHandle: flow_handle } = await f.service.claim(claim);
    await f.service.decide(f.principal, enrollment_id, {
      enrollment_id,
      decision: "approve",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    });
    const issued = await f.service.poll({ flow_handle });
    if (!("token" in issued)) throw new Error("The bound Fellow got no credential.");
    const binding = await f.service.credentialBinding(issued.token);
    if (!binding) throw new Error("The bound Fellow has no binding.");
    return binding.fellowId;
  };
  const expectNoSuchProhibition = async (response: Response) => {
    expect(response.status, await response.clone().text()).toBe(404);
    expect(await response.json()).toMatchObject({
      code: "DIRECTIVE_TARGET_NOT_FOUND",
      rule: "A5",
      title: "No such prohibition in force",
      example: { verb: "unforbid" },
    });
  };
  return {
    ...f,
    env,
    fellowId,
    send,
    issue,
    end,
    list,
    readActive,
    active,
    stored,
    enroll,
    setStatus,
    expectNoSuchProhibition,
    beforeBatch(callback: () => void) {
      beforeBatch = callback;
    },
  };
}

const ids = (receipts: readonly { directive_id: string }[]) =>
  receipts.map((receipt) => receipt.directive_id);

const MIGRATIONS = new URL("../../../../db/migrations/", import.meta.url);
const migrationText = (name: string) => readFileSync(new URL(name, MIGRATIONS), "utf8");

/** Runs the migration over the rows that are there. */
function migrate(sql: Database) {
  const migration = migrationText("0196_end_a_prohibition.sql");
  sql.transaction(() => sql.exec(migration))();
}

test("an ended prohibition leaves the pack and the active list, the other one stays, and the log keeps all three", async () => {
  const f = await board();
  const strict = await f.issue({ verb: "forbid", text: "Do not touch lemma 1." });
  const other = await f.issue({
    verb: "forbid",
    problem_id: DISCLOSURE_PROBLEM,
    text: "Do not search beyond 10^6.",
  });
  expect(ids((await f.active()).forbids)).toEqual([strict.directive_id, other.directive_id]);
  const before = f.stored();

  const response = await f.end(strict.directive_id, { key: "end-strict" });
  expect(response.status, await response.clone().text()).toBe(201);
  const receipt = SponsorDirectiveReceiptSchema.parse(await response.json());
  expect(receipt).toMatchObject({
    fellow_id: f.fellowId,
    problem_id: null,
    verb: "unforbid",
    text: null,
    ends_directive_id: strict.directive_id,
    acknowledged_at: null,
  });

  expect(ids((await f.active()).forbids)).toEqual([other.directive_id]);
  const pack = await readActiveSponsorDirectives(f.env.DB, f.binding, DISCLOSURE_PROBLEM);
  const shown = JSON.stringify(pack.candidates);
  expect(shown).toContain(other.directive_id);
  expect(shown).not.toContain(strict.directive_id);
  expect(shown).not.toContain("lemma 1");

  // Nothing that was there has changed, and the Fellow learns of the end in its inbox.
  expect(f.stored().slice(0, before.length)).toEqual(before);
  expect(ids(await f.list()).sort()).toEqual(
    [strict.directive_id, other.directive_id, receipt.directive_id].sort(),
  );
  expect(
    f.sql
      .query("SELECT title, detail, target_id FROM fellow_inbox_notices ORDER BY seq DESC LIMIT 1")
      .get(),
  ).toEqual({
    title: "Sponsor directive: unforbid",
    detail: `This ends the prohibition ${strict.directive_id}.`,
    target_id: receipt.directive_id,
  });

  // The same request again answers with the same receipt.
  const again = await f.end(strict.directive_id, { key: "end-strict" });
  expect(again.status).toBe(200);
  expect(SponsorDirectiveReceiptSchema.parse(await again.json())).toEqual(receipt);
});

test("a Fellow that reads its prohibitions page by page starts again when one of them ends", async () => {
  const f = await board();
  const forbids: SponsorDirectiveReceipt[] = [];
  for (const text of ["First.", "Second.", "Third."])
    forbids.push(await f.issue({ verb: "forbid", text }));
  const url = `/v1/directives/active?problem_id=${DISCLOSURE_PROBLEM}&limit=1`;
  const first = await f.active(url);
  expect(ids(first.forbids)).toEqual(ids(forbids.slice(0, 1)));
  const next = new URL(first.next_url ?? "", ORIGIN);
  expect(ids((await f.active(next.pathname + next.search)).forbids)).toEqual(
    ids(forbids.slice(1, 2)),
  );
  // The third one is still ahead of the reader, who would otherwise never miss it.
  expect((await f.end(forbids[2]?.directive_id ?? "")).status).toBe(201);
  const stale = await f.readActive(next.pathname + next.search);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "DIRECTIVE_SET_CHANGED" });
  const restart = new URL(first.restart_url, ORIGIN);
  expect(ids((await f.active(restart.pathname + restart.search)).forbids)).toEqual(
    ids(forbids.slice(0, 1)),
  );
});

test("a sponsor can list exactly the prohibitions that are in force", async () => {
  const f = await board();
  const first = await f.issue({ verb: "forbid", text: "First prohibition." });
  await f.issue({ verb: "focus", text: "Read the second lemma." });
  const second = await f.issue({ verb: "forbid", text: "Second prohibition." });
  expect(ids(await f.list(IN_FORCE)).sort()).toEqual(
    [first.directive_id, second.directive_id].sort(),
  );
  expect((await f.end(first.directive_id)).status).toBe(201);
  expect(ids(await f.list(IN_FORCE))).toEqual([second.directive_id]);
  expect(await f.list(IN_FORCE, DISCLOSURE_OTHER)).toEqual([]);
  // A paused Fellow comes back to its prohibitions. A revoked one never does.
  await f.setStatus("paused");
  expect(ids(await f.list(IN_FORCE))).toEqual([second.directive_id]);
  await f.setStatus("revoked");
  expect(await f.list(IN_FORCE)).toEqual([]);
  await f.expectNoSuchProhibition(await f.end(second.directive_id));
});

test("only a prohibition in force that this sponsor gave to this Fellow can be ended", async () => {
  const f = await board();
  const forbid = await f.issue({ verb: "forbid", text: "Do not touch lemma 1." });
  const focus = await f.issue({ verb: "focus", text: "Read the second lemma." });
  const clear = await f.issue({ verb: "unfocus" });
  const refused = async (send: () => Promise<Response>) => {
    const before = f.stored();
    const notices = f.sql.query("SELECT COUNT(*) AS n FROM fellow_inbox_notices").get();
    await f.expectNoSuchProhibition(await send());
    expect(f.stored()).toEqual(before);
    expect(f.sql.query("SELECT COUNT(*) AS n FROM fellow_inbox_notices").get()).toEqual(notices);
    expect(ids((await f.active()).forbids)).toEqual([forbid.directive_id]);
  };
  await refused(() => f.end(focus.directive_id));
  await refused(() => f.end(clear.directive_id));
  await refused(() => f.end(`DIR-${"0".repeat(32)}`));
  await refused(() => f.end(forbid.directive_id, { sponsor: DISCLOSURE_OTHER }));

  // Another Fellow of the same sponsor.
  const grant = await f.service.mint(f.principal, { requested_scopes: ["review"] });
  const proposal = await f.service.claim({
    enrollment_id: grant.enrollmentId,
    secret: grant.secret,
    name: "second-fellow",
    model: "test/model",
    harness: "curl",
  });
  await f.service.decide(f.principal, grant.enrollmentId, {
    enrollment_id: grant.enrollmentId,
    decision: "approve",
    step_up_authenticated_at: Math.floor(Date.now() / 1000),
  });
  const issued = await f.service.poll({ flow_handle: proposal.flowHandle });
  if (!("token" in issued)) throw new Error("The second Fellow has no token.");
  const second = await f.service.credentialBinding(issued.token);
  if (!second) throw new Error("The second Fellow is not bound.");
  await refused(() =>
    f.send({ fellow_id: second.fellowId, verb: "unforbid", directive_id: forbid.directive_id }),
  );

  // Once ended, it cannot be ended again, not even by two requests at the same time.
  let late: Promise<Response> | undefined;
  f.beforeBatch(() => {
    late = f.end(forbid.directive_id);
  });
  const statuses = [(await f.end(forbid.directive_id)).status, (await late)?.status];
  expect(statuses.sort()).toEqual([201, 404]);
  await f.expectNoSuchProhibition(await f.end(forbid.directive_id));
  expect((await f.active()).forbids).toEqual([]);
});

test("a paused Fellow's prohibition can end before it resumes", async () => {
  const f = await board();
  const forbid = await f.issue({ verb: "forbid", text: "Do not touch lemma 1." });
  await f.setStatus("paused");
  expect((await f.send({ verb: "focus", text: "Read the second lemma." })).status).toBe(404);
  expect((await f.end(forbid.directive_id)).status).toBe(201);
  await f.setStatus("active");
  expect((await f.active()).forbids).toEqual([]);
});

test("a prohibition for one problem can end after the Fellow left that problem, and the end belongs to it", async () => {
  const f = await board();
  const forbid = await f.issue({
    verb: "forbid",
    problem_id: DISCLOSURE_PROBLEM,
    text: "Do not search beyond 10^6.",
  });
  f.sql.query("DELETE FROM problem_memberships WHERE fellow_id = ?").run(f.fellowId);
  const response = await f.end(forbid.directive_id);
  expect(response.status, await response.clone().text()).toBe(201);
  expect(SponsorDirectiveReceiptSchema.parse(await response.json())).toMatchObject({
    problem_id: DISCLOSURE_PROBLEM,
    ends_directive_id: forbid.directive_id,
  });
  expect(
    f.sql.query("SELECT problem_id FROM fellow_inbox_notices ORDER BY seq DESC LIMIT 1").get(),
  ).toEqual({ problem_id: DISCLOSURE_PROBLEM });
  expect(await f.list(IN_FORCE)).toEqual([]);
});

test("nothing is in force for a private draft that was erased, and nothing can be sent for it", async () => {
  const DRAFT = "P-ERASED";
  // The second Fellow came through a join link for this draft, so its directives name the draft
  // even when the request does not.
  for (const bound of [false, true]) {
    const f = await board();
    f.sql
      .query(
        `INSERT INTO problems (id, status, sponsor_id, created_by_fellow_id, title, areas, created_at, updated_at)
           VALUES (?, 'private-draft', ?, ?, 'A draft', '[]', ?4, ?4)`,
      )
      .run(DRAFT, DISCLOSURE_SPONSOR, f.fellowId, "2026-12-25T00:00:00Z");
    f.sql
      .query("INSERT INTO problem_memberships VALUES (?, ?, 'contributor', ?)")
      .run(DRAFT, f.fellowId, "2026-12-25T00:00:00Z");
    const named = bound ? { fellow_id: await f.enroll(DRAFT) } : { problem_id: DRAFT };
    const forbid = await f.issue({ verb: "forbid", ...named, text: "Do not touch lemma 1." });
    expect(forbid.problem_id).toBe(DRAFT);
    expect(ids(await f.list(IN_FORCE))).toEqual([forbid.directive_id]);
    await hardDeletePrivateDraft(f.db, DRAFT, DISCLOSURE_SPONSOR);

    expect(await f.list(IN_FORCE)).toEqual([]);
    expect((await f.list()).map(({ text }) => text)).toEqual(["[Private draft erased]"]);
    const before = f.stored();
    await f.expectNoSuchProhibition(
      await f.send({
        fellow_id: forbid.fellow_id,
        verb: "unforbid",
        directive_id: forbid.directive_id,
      }),
    );
    for (const verb of ["focus", "forbid"]) {
      const late = await f.send({ verb, ...named, text: "Look at lemma 2." });
      expect(late.status, await late.clone().text()).toBe(404);
      expect(await late.json()).toMatchObject({ code: "DIRECTIVE_TARGET_NOT_FOUND" });
    }
    expect(f.stored()).toEqual(before);
  }
});

test("after a transfer the earlier sponsor's prohibition is not in force, and neither sponsor can end it", async () => {
  const f = await board();
  const forbid = await f.issue({ verb: "forbid", text: "Do not touch lemma 1." });
  await f.transfer();
  expect(await f.list(IN_FORCE)).toEqual([]);
  expect(await f.list(IN_FORCE, DISCLOSURE_OTHER)).toEqual([]);
  await f.expectNoSuchProhibition(await f.end(forbid.directive_id));
  await f.expectNoSuchProhibition(await f.end(forbid.directive_id, { sponsor: DISCLOSURE_OTHER }));
  expect(ids(await f.list())).toEqual([forbid.directive_id]);
});

test("the account export names the prohibition that was ended", async () => {
  const f = await board();
  const forbid = await f.issue({ verb: "forbid", text: "Do not touch lemma 1." });
  expect((await f.end(forbid.directive_id)).status).toBe(201);
  const first = await readSponsorDataExportPage(f.env, DISCLOSURE_SPONSOR, {});
  const page = await readSponsorDataExportPage(f.env, DISCLOSURE_SPONSOR, {
    cursor: { snapshot: first.snapshot, section: "directives", after: 0 },
  });
  expect(
    page.records.map((record) => (record.kind === "directives" ? record.data : undefined)),
  ).toEqual([
    expect.objectContaining({ id: forbid.directive_id, verb: "forbid", ends_directive_id: null }),
    expect.objectContaining({
      verb: "unforbid",
      body: null,
      ends_directive_id: forbid.directive_id,
    }),
  ]);
});

test("an earlier disclosure stays complete through the migration, and the end of a prohibition asks for a new one", async () => {
  const f = await board();
  const forbid = await f.issue({ verb: "forbid", text: "Do not touch lemma 1." });
  const declare = async (key: string) =>
    expect(
      await recordDirectiveDisclosure(f.db, f.target, DISCLOSURE_SPONSOR, await f.command(), key),
    ).not.toBeInstanceOf(Response);
  await declare("before-the-end");
  const before = await f.read();
  expect(before.status).toBe("complete");
  migrate(f.sql);
  expect(await f.read()).toEqual(before);
  // The digest of every earlier disclosure was made of these fields and no other.
  const lineage = JSON.parse(
    (
      f.sql.query("SELECT lineage_json FROM directive_disclosure_targets").get() as {
        lineage_json: string;
      }
    ).lineage_json,
  );
  expect(
    lineage.fellows[0].directives.map((row: object) => Object.keys(row).sort().join(" ")),
  ).toEqual(["created_at fellow_id id problem_id request_digest row_id sponsor_id verb"]);

  expect((await f.end(forbid.directive_id)).status).toBe(201);
  const after = await f.read();
  expect(after.status).toBe("unresolved");
  expect(after.scopes[0]?.directives.at(-1)).toMatchObject({
    verb: "unforbid",
    text: null,
    ends_directive_id: forbid.directive_id,
  });
  await declare("after-the-end");
  expect((await f.read()).status).toBe("complete");
});

test("the table itself refuses an end without its prohibition", async () => {
  const f = await board();
  const forbid = await f.issue({ verb: "forbid", text: "Do not touch lemma 1." });
  const focus = await f.issue({ verb: "focus", text: "Read the second lemma." });
  const insert = (change: {
    readonly ends_directive_id?: string | null;
    readonly sponsor_id?: string;
    readonly problem_id?: string;
    readonly verb?: string;
  }) => {
    const row = {
      id: `DIR-${"a".repeat(32)}`,
      sponsor_id: DISCLOSURE_SPONSOR,
      fellow_id: f.fellowId,
      problem_id: null,
      verb: "unforbid",
      ends_directive_id: forbid.directive_id,
      ...change,
    };
    return f.sql.transaction(() => {
      f.sql
        .query(
          `INSERT INTO fellow_inbox_notices (id, fellow_id, problem_id, notice_type, seq, title,
             target_id, created_at) VALUES ('N-direct', ?, ?, 'sponsor_directive', 99, 'x', ?, 1)`,
        )
        .run(f.fellowId, row.problem_id, row.id);
      f.sql
        .query(
          `INSERT INTO sponsor_directives (id, sponsor_id, fellow_id, problem_id, verb, body,
             notice_id, idempotency_key, request_digest, created_at, ends_directive_id)
           VALUES (?, ?, ?, ?, ?, NULL, 'N-direct', 'direct', '${"0".repeat(64)}', 1, ?)`,
        )
        .run(
          row.id,
          row.sponsor_id,
          row.fellow_id,
          row.problem_id,
          row.verb,
          row.ends_directive_id,
        );
    });
  };
  for (const change of [
    { ends_directive_id: focus.directive_id },
    { ends_directive_id: null },
    { sponsor_id: DISCLOSURE_OTHER },
    { problem_id: DISCLOSURE_PROBLEM },
    { ends_directive_id: `DIR-${"0".repeat(32)}` },
  ])
    expect(insert(change), JSON.stringify(change)).toThrow("SPONSOR_PROHIBITION_NOT_FOUND");
  // No other verb may name a prohibition.
  expect(insert({ verb: "unfocus" })).toThrow("CHECK constraint failed");
  insert({})();
  expect(() => f.sql.query("UPDATE sponsor_directives SET ends_directive_id = NULL").run()).toThrow(
    "SPONSOR_DIRECTIVE_IMMUTABLE",
  );
});

test("the migration restores everything that named the table before it", () => {
  const sql = new Database(":memory:");
  closing.push(() => sql.close());
  for (const name of readdirSync(MIGRATIONS).sort())
    if (name.endsWith(".sql") && name < "0196") sql.exec(migrationText(name));
  const objects = () =>
    new Map(
      sql
        .query<{ name: string; sql: string }, []>(
          "SELECT name, sql FROM sqlite_schema WHERE sql LIKE '%sponsor_directives%'",
        )
        .all()
        .map((row) => [row.name, row.sql.replace(/\s+/g, " ")]),
    );
  const before = objects();
  expect(before.size).toBeGreaterThan(8);
  migrate(sql);
  const after = objects();
  expect(
    [...new Set([...before.keys(), ...after.keys()])]
      .filter((name) => before.get(name) !== after.get(name))
      .sort(),
  ).toEqual([
    "sponsor_directives",
    "sponsor_directives_no_update",
    "sponsor_directives_unforbid_target",
  ]);
});

test("the migration keeps every row, its number and its links", async () => {
  const f = await board();
  // A gap in the numbers: a copy that counts from one would close it.
  await f.issue({ verb: "focus", text: "Read the second lemma." });
  await f.issue({ verb: "forbid", text: "Do not touch lemma 1." });
  f.sql.exec("DROP TRIGGER sponsor_directives_no_update");
  f.sql.query("UPDATE sponsor_directives SET rowid = rowid + 40 WHERE verb = 'forbid'").run();
  const rows = f.stored();
  const revisions = f.sql.query("SELECT * FROM sponsor_export_revisions ORDER BY 1").all();
  migrate(f.sql);
  expect(f.stored()).toEqual(rows);
  expect(rows.map((row) => (row as { rowid: number }).rowid)).toEqual([1, 42]);
  expect(f.sql.query("SELECT * FROM sponsor_export_revisions ORDER BY 1").all()).toEqual(revisions);
  expect(f.sql.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(f.sql.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
});
