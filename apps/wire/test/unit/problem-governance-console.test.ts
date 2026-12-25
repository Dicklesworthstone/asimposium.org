import { afterEach, expect, setSystemTime, test } from "bun:test";
import assert from "node:assert/strict";
import {
  PROBLEM_STATUSES,
  ProblemAccessActionReceiptSchema,
  ProblemAreasResponseSchema,
  ProblemFaceResponseSchema,
  type ProblemLifecycleActionRequest,
  ProblemLifecycleActionRequestSchema,
  SponsorProblemGovernanceResponseSchema,
  SponsorProblemListResponseSchema,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { mintServiceEnvelope, serviceEnvelopeHeaders } from "../../../web/lib/service-envelope.ts";
import { createApp } from "../../src/app.ts";
import { toHex } from "../../src/auth/canonical.ts";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import type { Env } from "../../src/env.ts";
import { sha256Hex } from "../../src/krater/krater.ts";
import { diffProjections } from "../../src/krater/projection-replay.ts";
import { hardDeletePrivateDraft } from "../../src/krater/retention.ts";
import {
  independentOfFormulation,
  readPublishedProblemFormulation,
  readPublishedProblemGovernance,
  readStatementWriters,
  wroteStatement,
} from "../../src/ledger/problem-formulation-read.ts";
import {
  applyPrivateProblemAccessAction,
  replayPrivateProblemAccessAction,
} from "../../src/problems/access-actions.ts";
import { getProblemCreationBudget } from "../../src/problems/creation-quota.ts";
import { readSponsorProblemGovernance } from "../../src/problems/governance-read.ts";
import {
  applyPublicProblemGovernance,
  type PublicProblemGovernanceAction,
} from "../../src/problems/lifecycle-ledger.ts";
import { readProblemPublicationPreview } from "../../src/problems/publication-preview.ts";
import { acceptPrivateStatementProposal } from "../../src/problems/statement-revision-proposals.ts";
import {
  FELLOW,
  OTHER,
  PROBLEM,
  publicationContextFixture,
  SPONSOR,
} from "../support/publication-context.ts";
import { reviewedStatementRevisionFixture } from "../support/statement-proposal.ts";

type Fixture = Awaited<ReturnType<typeof publicationContextFixture>>;
type Problem = Parameters<typeof applyPublicProblemGovernance>[1];
const fixtures: Fixture[] = [];
afterEach(() => {
  setSystemTime();
  for (const fixture of fixtures.splice(0)) fixture.sql.close();
});
async function fixture() {
  const f = await publicationContextFixture();
  fixtures.push(f);
  f.sql
    .query(
      "UPDATE problems SET status='private-draft', created_by_fellow_id=?, admission_mode='approval-required' WHERE id=?",
    )
    .run(FELLOW, PROBLEM);
  return f;
}
const problem = (f: Fixture) =>
  f.sql.query("SELECT * FROM problems WHERE id=?").get(PROBLEM) as Problem;
const request = (key: string) =>
  new Request(`https://a.asimposium.org/v1/sponsors/problems/${PROBLEM}/lifecycle`, {
    method: "POST",
    headers: { "idempotency-key": key },
  });
const mode = (value: "open" | "invite-only" | "approval-required") => ({
  action: "set-admission-mode" as const,
  mode: value,
});
async function receipt(response: Response) {
  expect(response.status).toBe(200);
  return ProblemAccessActionReceiptSchema.parse(
    ((await response.json()) as { governance_action: unknown }).governance_action,
  );
}
async function signedApp(f: Fixture) {
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("privateKey" in key)) throw new Error("Expected an Ed25519 key pair");
  const env = {
    DB: f.db,
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
    ENROLLMENT_REPLAY_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    SERVICE_ENVELOPE_KEYS: JSON.stringify([
      {
        kid: "governance",
        notBefore: 0,
        publicKeyHex: toHex(new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey))),
      },
    ]),
  } as Env;
  const app = createApp();
  const call = async (
    path: string,
    action: string,
    sponsor = SPONSOR,
    command?: ProblemLifecycleActionRequest,
    idempotencyKey = "console-access",
    query = "",
  ) => {
    const method = command ? "POST" : "GET",
      body = command ? JSON.stringify(command) : "";
    const envelope = await mintServiceEnvelope({
      privateKey: key.privateKey,
      kid: "governance",
      now: Math.floor(Date.now() / 1000),
      method,
      route: path,
      action,
      principalId: sponsor,
      body,
    });
    return app.request(
      `https://a.asimposium.org${path}${query}`,
      {
        method,
        headers: {
          ...serviceEnvelopeHeaders(envelope),
          ...(command
            ? { "content-type": "application/json", "idempotency-key": idempotencyKey }
            : {}),
        },
        ...(command ? { body } : {}),
      },
      env,
    );
  };
  return { app, env, call };
}

test("signed governance read isolates member metadata and includes non-owner stewards in the console list", async () => {
  const f = await fixture(),
    { app, env, call } = await signedApp(f);
  f.sql
    .query("INSERT INTO sponsors(sponsor_id,created_at,last_seen_at) VALUES('usr_steward',?,?)")
    .run(Date.now(), Date.now());
  f.sql
    .query(
      "INSERT INTO problem_stewards(problem_id,sponsor_id,is_founding,created_at) VALUES(?,'usr_steward',0,?)",
    )
    .run(PROBLEM, new Date().toISOString());
  f.sql
    .query(
      "INSERT INTO problem_memberships(problem_id,fellow_id,role,joined_at) VALUES(?,?,'observer',?)",
    )
    .run(PROBLEM, FELLOW, new Date().toISOString());
  const path = `/v1/sponsors/problems/${PROBLEM}/governance`;
  const ownerResponse = await call(path, "problem-governance-read");
  expect(ownerResponse.status).toBe(200);
  expect(ownerResponse.headers.get("cache-control")).toBe("private, no-store");
  expect(ownerResponse.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  const owner = SponsorProblemGovernanceResponseSchema.parse(await ownerResponse.json());
  expect(owner.authority).toEqual({ owner: true, steward: false, can_edit_access: true });
  expect(owner.members.map((member) => member.fellow_id)).toEqual([FELLOW]);
  expect(JSON.stringify(owner)).not.toContain("context-1");
  expect(owner.member_counts).toEqual({ total: 1, observer: 1, contributor: 0, steward: 0 });
  const steward = SponsorProblemGovernanceResponseSchema.parse(
    await (await call(path, "problem-governance-read", "usr_steward")).json(),
  );
  expect(steward.authority).toEqual({ owner: false, steward: true, can_edit_access: true });
  const listed = (await (
    await call("/v1/sponsors/problems", "list-sponsor-problems", "usr_steward")
  ).json()) as { problems: { id: string }[] };
  expect(listed.problems.map((item) => item.id)).toContain(PROBLEM);
  const foreign = await call(path, "problem-governance-read", "usr_foreign");
  const absent = await call(
    path.replace(PROBLEM, "P-MISSING"),
    "problem-governance-read",
    "usr_foreign",
  );
  expect(foreign.status).toBe(404);
  expect(await foreign.text()).toBe(await absent.text());
  expect(foreign.headers.get("cache-control")).toBe("private, no-store");
  expect((await app.request(`https://a.asimposium.org${path}`, {}, env)).status).toBe(403);
  expect((await call(path, "list-sponsor-problems")).status).toBe(401);
  expect(
    (await call(path, "problem-governance-read", SPONSOR, undefined, "unused", "?after=x&after=y"))
      .status,
  ).toBe(400);
  expect(
    (
      await call(
        path,
        "problem-governance-read",
        SPONSOR,
        undefined,
        "unused",
        "?problem_id=P-FOREIGN",
      )
    ).status,
  ).toBe(400);
  f.sql
    .query("DELETE FROM problem_stewards WHERE problem_id=? AND sponsor_id='usr_steward'")
    .run(PROBLEM);
  expect((await call(path, "problem-governance-read", "usr_steward")).status).toBe(404);
  f.sql.query("UPDATE sponsors SET tombstoned_at=? WHERE sponsor_id=?").run(Date.now(), SPONSOR);
  expect(await readSponsorProblemGovernance(f.db, PROBLEM, SPONSOR)).toBeUndefined();
});

test("membership pages disclose their continuation and complete role counts without enumerating unrelated Fellows", async () => {
  const f = await fixture(),
    now = new Date().toISOString();
  for (let i = 0; i < 103; i++) {
    const id = `F-MEMBER-${String(i).padStart(3, "0")}`;
    const memberSponsor = `usr_member_${i}`;
    f.sql
      .query("INSERT INTO sponsors(sponsor_id,created_at,last_seen_at) VALUES(?,?,?)")
      .run(memberSponsor, Date.now(), Date.now());
    f.sql
      .query(
        "INSERT INTO enrollment_fellows(fellow_id,sponsor_id,name,model,harness,created_at) VALUES(?,?,?,'model','harness',?)",
      )
      .run(id, memberSponsor, `member-${i}`, Date.now());
    f.sql
      .query("INSERT INTO problem_memberships(problem_id,fellow_id,role,joined_at) VALUES(?,?,?,?)")
      .run(PROBLEM, id, i === 0 ? "steward" : i < 3 ? "observer" : "contributor", now);
  }
  const first = await readSponsorProblemGovernance(f.db, PROBLEM, SPONSOR);
  expect(first?.members).toHaveLength(100);
  expect(first?.has_more).toBe(true);
  expect(first?.next_after).toBe("F-MEMBER-099");
  expect(first?.member_counts).toEqual({ total: 103, observer: 2, contributor: 100, steward: 1 });
  const last = await readSponsorProblemGovernance(f.db, PROBLEM, SPONSOR, {
    after: first?.next_after ?? "",
  });
  expect(last?.members.map((member) => member.fellow_id)).toEqual([
    "F-MEMBER-100",
    "F-MEMBER-101",
    "F-MEMBER-102",
  ]);
  expect(last?.has_more).toBe(false);
  expect(last?.next_after).toBeNull();
  expect(last?.member_counts).toEqual(first?.member_counts);
  const { call } = await signedApp(f);
  const continuation = await call(
    `/v1/sponsors/problems/${PROBLEM}/governance/after/${encodeURIComponent(first?.next_after ?? "")}`,
    "problem-governance-read",
  );
  expect(continuation.status).toBe(200);
  assert.ok(last);
  expect(SponsorProblemGovernanceResponseSchema.parse(await continuation.json())).toEqual(last);
  expect(JSON.stringify(first)).not.toContain("context-0");
  f.sql.query("UPDATE problems SET status='retired' WHERE id=?").run(PROBLEM);
  expect(
    (await readSponsorProblemGovernance(f.db, PROBLEM, SPONSOR))?.authority.can_edit_access,
  ).toBe(false);
});

test("private access retries retain exact receipts without overwriting later decisions or emitting public events", async () => {
  const f = await fixture(),
    { call } = await signedApp(f);
  const path = `/v1/sponsors/problems/${PROBLEM}/lifecycle`;
  const first = await receipt(
    await call(path, "problem-lifecycle", SPONSOR, mode("invite-only"), "first-mode"),
  );
  expect(first).toMatchObject({
    action: "set-admission-mode",
    mode: "invite-only",
    problem_id: PROBLEM,
    event_id: null,
  });
  await receipt(await call(path, "problem-lifecycle", SPONSOR, mode("open"), "later-mode"));
  expect(
    await receipt(
      await call(path, "problem-lifecycle", SPONSOR, mode("invite-only"), "first-mode"),
    ),
  ).toEqual(first);
  expect(problem(f).admission_mode).toBe("open");
  expect(
    (await call(path, "problem-lifecycle", SPONSOR, mode("approval-required"), "first-mode"))
      .status,
  ).toBe(409);
  const add = {
    action: "manage-member" as const,
    operation: "set-role" as const,
    target_fellow_id: OTHER,
    role: "observer" as const,
  };
  const added = await receipt(await call(path, "problem-lifecycle", SPONSOR, add, "member-add"));
  expect(added).toMatchObject({ target_fellow_id: OTHER, operation: "set-role", role: "observer" });
  const removed = await receipt(
    await call(
      path,
      "problem-lifecycle",
      SPONSOR,
      { action: "manage-member", operation: "remove", target_fellow_id: OTHER },
      "member-remove",
    ),
  );
  expect(removed).toMatchObject({ target_fellow_id: OTHER, operation: "remove", role: null });
  expect(await receipt(await call(path, "problem-lifecycle", SPONSOR, add, "member-add"))).toEqual(
    added,
  );
  expect((await readSponsorProblemGovernance(f.db, PROBLEM, SPONSOR))?.members).toEqual([]);
  expect(f.sql.query("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
  expect(f.sql.query("SELECT COUNT(*) AS n FROM outbox").get()).toEqual({ n: 0 });
  const preview = await readProblemPublicationPreview(f.db, PROBLEM, SPONSOR);
  if (!preview) throw new Error("missing publication preview");
  expect(
    (
      await applyPublicProblemGovernance(
        f.db,
        problem(f),
        SPONSOR,
        {
          action: "publish",
          reviewed_statement_version: preview.problem.current_statement_version,
          reviewed_digest: preview.review_digest,
        },
        request("publish-after-access"),
      )
    ).status,
  ).toBe(200);
  expect(
    await receipt(
      await call(path, "problem-lifecycle", SPONSOR, mode("invite-only"), "first-mode"),
    ),
  ).toEqual(first);
  expect(problem(f).admission_mode).toBe("open");
  expect(f.sql.query("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 1 });
});

test("commit-time loss of private stewardship aborts membership and replay together", async () => {
  const f = await fixture();
  f.sql
    .query("INSERT INTO sponsors(sponsor_id,created_at,last_seen_at) VALUES('usr_steward',?,?)")
    .run(Date.now(), Date.now());
  f.sql
    .query(
      "INSERT INTO problem_stewards(problem_id,sponsor_id,is_founding,created_at) VALUES(?,'usr_steward',0,?)",
    )
    .run(PROBLEM, new Date().toISOString());
  let raced = false;
  const db = {
    prepare: f.db.prepare.bind(f.db),
    async batch(statements: Parameters<D1Database["batch"]>[0]) {
      if (!raced) {
        raced = true;
        f.sql
          .query("DELETE FROM problem_stewards WHERE problem_id=? AND sponsor_id='usr_steward'")
          .run(PROBLEM);
      }
      return f.db.batch(statements);
    },
  } as D1Database;
  const denied = await applyPrivateProblemAccessAction(
    db,
    PROBLEM,
    "usr_steward",
    { action: "manage-member", operation: "set-role", target_fellow_id: OTHER },
    request("authority-race"),
  );
  expect(denied.status).toBe(409);
  expect(f.sql.query("SELECT COUNT(*) AS n FROM problem_memberships").get()).toEqual({ n: 0 });
  expect(f.sql.query("SELECT COUNT(*) AS n FROM private_problem_access_replays").get()).toEqual({
    n: 0,
  });
});

test("public access receipts bind exact targets and removing a member affects only that workspace", async () => {
  const f = await fixture(),
    { call } = await signedApp(f);
  await publishLineageProblem(f);
  await f.seedProblem("P-OTHER");
  f.sql
    .query(
      "INSERT INTO problem_memberships(problem_id,fellow_id,role,joined_at) VALUES('P-OTHER',?,'contributor',?)",
    )
    .run(OTHER, new Date().toISOString());
  const identityBefore = f.sql
    .query("SELECT * FROM enrollment_fellows WHERE fellow_id=?")
    .get(OTHER);
  const path = `/v1/sponsors/problems/${PROBLEM}/lifecycle`;
  const add = {
    action: "manage-member" as const,
    operation: "set-role" as const,
    target_fellow_id: OTHER,
    role: "contributor" as const,
  };
  const added = await receipt(await call(path, "problem-lifecycle", SPONSOR, add, "public-add"));
  expect(added.event_id).toStartWith("PG-");
  const removed = await receipt(
    await call(
      path,
      "problem-lifecycle",
      SPONSOR,
      { action: "manage-member", operation: "remove", target_fellow_id: OTHER },
      "public-remove",
    ),
  );
  expect(removed).toMatchObject({ action: "manage-member", target_fellow_id: OTHER, role: null });
  expect(await receipt(await call(path, "problem-lifecycle", SPONSOR, add, "public-add"))).toEqual(
    added,
  );
  expect(
    f.sql.query("SELECT problem_id,role FROM problem_memberships WHERE fellow_id=?").all(OTHER),
  ).toEqual([{ problem_id: "P-OTHER", role: "contributor" }]);
  expect(f.sql.query("SELECT * FROM enrollment_fellows WHERE fellow_id=?").get(OTHER)).toEqual(
    identityBefore,
  );
  expect(
    (
      await call(
        path,
        "problem-lifecycle",
        SPONSOR,
        { action: "manage-member", operation: "set-role", target_fellow_id: "F-MISSING" },
        "missing-member",
      )
    ).status,
  ).toBe(422);
  f.sql.query("UPDATE problems SET status='retired' WHERE id=?").run(PROBLEM);
  expect(
    (await call(path, "problem-lifecycle", SPONSOR, mode("open"), "closed-problem")).status,
  ).toBe(422);
});

test("a steward admits no contributor beyond the writer limit, on a draft or a public problem", async () => {
  for (const published of [false, true]) {
    const f = await fixture(),
      { call } = await signedApp(f);
    if (published) await publishLineageProblem(f);
    const path = `/v1/sponsors/problems/${PROBLEM}/lifecycle`;
    const send = (command: ProblemLifecycleActionRequest, key: string) =>
      call(path, "problem-lifecycle", SPONSOR, command, `${key}-${published}`);
    const admit = (target: string, role?: "observer" | "contributor") => ({
      action: "manage-member" as const,
      operation: "set-role" as const,
      target_fellow_id: target,
      ...(role ? { role } : {}),
    });
    const contributors = () =>
      f.sql
        .query(
          "SELECT fellow_id FROM problem_memberships WHERE problem_id=? AND role='contributor'",
        )
        .all(PROBLEM);
    const events = () => f.sql.query("SELECT COUNT(*) AS n FROM events").get();
    expect((await send({ action: "set-writer-cap", writer_cap: 1 }, "limit")).status).toBe(200);
    await receipt(await send(admit(FELLOW, "contributor"), "first"));
    const before = events();
    for (const [name, command] of [
      ["named", admit(OTHER, "contributor")],
      ["left-out", admit(OTHER)],
    ] as const) {
      const refused = await send(command, `second-${name}`);
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({
        code: "ROSTER_FULL",
        detail: expect.stringContaining("Nothing was changed."),
        fix_hint: expect.stringContaining("at most 16"),
        example: admit(OTHER, "observer"),
      });
    }
    expect(events()).toEqual(before);
    expect(contributors()).toEqual([{ fellow_id: FELLOW }]);

    // The example works, who writes already stays, and a place that is given up can be taken.
    await receipt(await send(admit(OTHER, "observer"), "observer"));
    await receipt(await send(admit(FELLOW, "contributor"), "again"));
    await receipt(await send(admit(FELLOW, "observer"), "gives-up"));
    await receipt(await send(admit(OTHER, "contributor"), "takes"));
    expect(contributors()).toEqual([{ fellow_id: OTHER }]);
    expect((await send({ action: "set-writer-cap", writer_cap: null }, "none")).status).toBe(200);
    await receipt(await send(admit(FELLOW, "contributor"), "without-limit"));
    expect(contributors()).toHaveLength(2);

    const tooMany = await send(
      { action: "set-writer-cap", writer_cap: 17 } as ProblemLifecycleActionRequest,
      "too-many",
    );
    expect(tooMany.status).toBe(422);
    expect(await tooMany.json()).toMatchObject({
      code: "PROBLEM_LIFECYCLE_BODY_INVALID",
      detail: expect.stringContaining("from 1 to 16"),
      example: { action: "set-writer-cap", writer_cap: 16 },
    });
  }
});

test("the last writer place cannot be given twice, even when both commands saw it free", async () => {
  const admitOther = {
    action: "manage-member",
    operation: "set-role",
    target_fellow_id: OTHER,
  } as const;
  for (const published of [false, true]) {
    const f = await fixture();
    if (published) await publishLineageProblem(f);
    f.sql.query("UPDATE problems SET writer_cap=1 WHERE id=?").run(PROBLEM);
    const before = f.sql.query("SELECT COUNT(*) AS n FROM events").get();
    let taken = false;
    const db = {
      prepare: f.db.prepare.bind(f.db),
      async batch(statements: Parameters<D1Database["batch"]>[0]) {
        if (!taken) {
          taken = true;
          f.sql
            .query(
              "INSERT INTO problem_memberships(problem_id,fellow_id,role,joined_at) VALUES(?,?,'contributor',?)",
            )
            .run(PROBLEM, FELLOW, new Date().toISOString());
        }
        return f.db.batch(statements);
      },
    } as D1Database;
    const refused = published
      ? await applyPublicProblemGovernance(
          db,
          problem(f),
          SPONSOR,
          admitOther,
          request("last-place"),
        )
      : await applyPrivateProblemAccessAction(
          db,
          PROBLEM,
          SPONSOR,
          admitOther,
          request("last-place"),
        );
    expect(taken).toBe(true);
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual(
      published ? [409, "OBJECT_VERSION_CONFLICT"] : [422, "ROSTER_FULL"],
    );
    expect(
      f.sql
        .query("SELECT fellow_id, role FROM problem_memberships WHERE problem_id=?")
        .all(PROBLEM),
    ).toEqual([{ fellow_id: FELLOW, role: "contributor" }]);
    expect(f.sql.query("SELECT COUNT(*) AS n FROM events").get()).toEqual(before);
  }
});

test("private access receipts expire after 24 hours and journaled erasure prevents restored replay resurrection", async () => {
  const f = await fixture();
  const started = Date.now();
  await receipt(
    await applyPrivateProblemAccessAction(
      f.db,
      PROBLEM,
      SPONSOR,
      mode("invite-only"),
      request("expiring"),
    ),
  );
  setSystemTime(started + 25 * 60 * 60 * 1000);
  await receipt(
    await applyPrivateProblemAccessAction(
      f.db,
      PROBLEM,
      SPONSOR,
      mode("open"),
      request("expiring"),
    ),
  );
  expect(problem(f).admission_mode).toBe("open");
  expect(f.sql.query("SELECT COUNT(*) AS n FROM private_problem_access_replays").get()).toEqual({
    n: 1,
  });
  const retained = f.sql.query("SELECT * FROM private_problem_access_replays").get() as {
    problem_id: string;
    sponsor_id: string;
    key_hash: string;
    request_digest: string;
    receipt_json: string;
    created_at: string;
    expires_at: string;
  };
  await hardDeletePrivateDraft(f.db, PROBLEM, SPONSOR);
  expect(f.sql.query("SELECT COUNT(*) AS n FROM private_problem_access_replays").get()).toEqual({
    n: 0,
  });
  expect(await readSponsorProblemGovernance(f.db, PROBLEM, SPONSOR)).toBeUndefined();
  expect(
    await replayPrivateProblemAccessAction(
      f.db,
      PROBLEM,
      SPONSOR,
      mode("open"),
      request("expiring"),
    ),
  ).toBeUndefined();
  expect(() =>
    f.sql
      .query("INSERT INTO private_problem_access_replays VALUES(?,?,?,?,?,?,?)")
      .run(
        retained.problem_id,
        retained.sponsor_id,
        retained.key_hash,
        retained.request_digest,
        retained.receipt_json,
        retained.created_at,
        retained.expires_at,
      ),
  ).toThrow("PRIVATE_PROBLEM_ACCESS_NOT_CURRENT");
});

test("account tombstoning removes private access receipts and blocks both reads and new commands", async () => {
  const f = await fixture();
  await receipt(
    await applyPrivateProblemAccessAction(
      f.db,
      PROBLEM,
      SPONSOR,
      mode("invite-only"),
      request("account-erased"),
    ),
  );
  expect(f.sql.query("SELECT COUNT(*) AS n FROM private_problem_access_replays").get()).toEqual({
    n: 1,
  });
  f.sql.query("UPDATE sponsors SET tombstoned_at=? WHERE sponsor_id=?").run(Date.now(), SPONSOR);
  expect(f.sql.query("SELECT COUNT(*) AS n FROM private_problem_access_replays").get()).toEqual({
    n: 0,
  });
  expect(await readSponsorProblemGovernance(f.db, PROBLEM, SPONSOR)).toBeUndefined();
  expect(
    (
      await applyPrivateProblemAccessAction(
        f.db,
        PROBLEM,
        SPONSOR,
        mode("open"),
        request("after-account-erased"),
      )
    ).status,
  ).toBe(409);
  expect(problem(f).admission_mode).toBe("invite-only");
});

const lineageProblem = (f: Fixture, id: string) =>
  f.sql.query("SELECT * FROM problems WHERE id=?").get(id) as Problem;
const lineageAction = (
  f: Fixture,
  id: string,
  action: PublicProblemGovernanceAction,
  key: string,
  db = f.db,
) => applyPublicProblemGovernance(db, lineageProblem(f, id), SPONSOR, action, request(key));
async function publishLineageProblem(f: Fixture, id = PROBLEM, seeded = id === PROBLEM) {
  if (!seeded) await f.seedProblem(id, "private-draft");
  f.sql.query("UPDATE problems SET created_by_fellow_id=? WHERE id=?").run(FELLOW, id);
  const preview = await readProblemPublicationPreview(f.db, id, SPONSOR);
  if (!preview) throw new Error("lineage publication preview missing");
  const response = await lineageAction(
    f,
    id,
    {
      action: "publish",
      reviewed_statement_version: preview.problem.current_statement_version,
      reviewed_digest: preview.review_digest,
    },
    `publish-${id}`,
  );
  expect(response.status, await response.clone().text()).toBe(200);
}
function lineageState(f: Fixture) {
  return {
    problems: f.sql.query("SELECT * FROM problems ORDER BY id").all(),
    events: f.sql.query("SELECT * FROM events ORDER BY problem_id,seq").all(),
    content: f.sql.query("SELECT * FROM event_content ORDER BY event_id").all(),
    statements: f.sql
      .query("SELECT * FROM problem_statement_versions ORDER BY problem_id,version")
      .all(),
    forks: f.sql.query("SELECT * FROM problem_forks ORDER BY problem_id").all(),
    creationAdmissions: f.sql
      .query("SELECT * FROM problem_creation_admissions ORDER BY problem_id")
      .all(),
    merges: f.sql.query("SELECT * FROM problem_merges ORDER BY problem_id").all(),
    idempotency: f.sql.query("SELECT * FROM idempotency ORDER BY problem_id,idempotency_key").all(),
    checkpoints: f.sql
      .query("SELECT * FROM integrity_checkpoints ORDER BY problem_id,checkpoint_seq")
      .all(),
    outbox: f.sql.query("SELECT * FROM outbox ORDER BY id").all(),
    global: f.sql.query("SELECT * FROM public_cursor").all(),
  };
}
function beforeLineageBatch(f: Fixture, mutate: () => void | Promise<void>) {
  let happened = false;
  const db = {
    prepare: f.db.prepare.bind(f.db),
    async batch(statements: Parameters<D1Database["batch"]>[0]) {
      if (
        !happened &&
        statements.some((statement) =>
          /INSERT INTO idempotency/.test((statement as unknown as { text: string }).text),
        )
      ) {
        happened = true;
        await mutate();
      }
      return f.db.batch(statements);
    },
  } as D1Database;
  return { db, happened: () => happened };
}
function hideLineageSource(f: Fixture, id: string, target = "problem") {
  f.sql
    .query(`INSERT INTO content_controls(control_id,problem_id,target_kind,target_ref,
    visibility,source,reason_category,actor,reason,version,created_at)
    VALUES(?,?,'problem',?,'hidden','operator','privacy','operator-test',
    'Temporarily unavailable for review.',1,?)`)
    .run(`CC-${id}-${target}`, id, target, new Date().toISOString());
}

test("the owner's answers say what the public page does, through hiding and restoring (ejsx.77)", async () => {
  const f = await fixture();
  const { app, call, env } = await signedApp(f);
  const answers = async () => {
    const governance = SponsorProblemGovernanceResponseSchema.parse(
      await (
        await call(`/v1/sponsors/problems/${PROBLEM}/governance`, "problem-governance-read")
      ).json(),
    );
    const { problems } = SponsorProblemListResponseSchema.parse(
      await (await call("/v1/sponsors/problems", "list-sponsor-problems")).json(),
    );
    const page = await app.request(`https://a.asimposium.org/p/${PROBLEM}.json`, {}, env);
    return [
      governance.problem.public_page,
      problems.find((entry) => entry.id === PROBLEM)?.public_page,
      page.status,
    ];
  };
  expect(await answers()).toEqual(["unpublished", "unpublished", 404]);
  await publishLineageProblem(f);
  let version = 0;
  const control = (visibility: "hidden" | "visible", target = "problem") =>
    f.sql
      .query(`INSERT INTO content_controls(control_id,problem_id,target_kind,target_ref,
        visibility,source,reason_category,actor,reason,version,created_at)
        VALUES(?,?,'problem',?,?,'operator','privacy','operator-test','Reviewed.',?,?)`)
      .run(`CC-${++version}`, PROBLEM, target, visibility, version, new Date().toISOString());
  for (const status of PROBLEM_STATUSES.filter((candidate) => candidate !== "private-draft")) {
    f.sql.query("UPDATE problems SET status=? WHERE id=?").run(status, PROBLEM);
    expect(await answers(), status).toEqual(["readable", "readable", 200]);
    control("hidden");
    expect(await answers(), status).toEqual(["hidden", "hidden", 404]);
    control("visible");
  }
  expect(await answers()).toEqual(["readable", "readable", 200]);
  // A control may also name the problem by its id. A hidden claim is not a hidden problem.
  control("hidden", "C-1");
  expect(await answers()).toEqual(["readable", "readable", 200]);
  control("hidden", PROBLEM);
  expect(await answers()).toEqual(["hidden", "hidden", 404]);
});

test("private draft forks cannot publish their source formulation through governance", async () => {
  const f = await fixture(),
    { call } = await signedApp(f);
  const before = lineageState(f);
  const response = await call(
    `/v1/sponsors/problems/${PROBLEM}/lifecycle`,
    "problem-lifecycle",
    SPONSOR,
    { action: "fork", title: "Private fork" },
    "private-fork",
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
  expect(lineageState(f)).toEqual(before);
});

test("forks freeze the parent's local event cursor and exact replay does not create another child", async () => {
  const f = await fixture();
  await publishLineageProblem(f);
  await publishLineageProblem(f, "P-UNRELATED");
  await f.write({ ...f.input("Unrelated public activity."), problemId: "P-UNRELATED" });
  const parentCursor = lineageProblem(f, PROBLEM).public_seq;
  const global = f.sql.query("SELECT cursor FROM public_cursor WHERE singleton=1").get() as {
    cursor: number;
  };
  expect(global.cursor).toBeGreaterThan(parentCursor);
  const action = { action: "fork", title: "Independent variant" } as const;
  const response = await lineageAction(f, PROBLEM, action, "fork-local-cursor");
  expect(response.status, await response.clone().text()).toBe(200);
  const body = (await response.json()) as { forked_problem_id: string };
  const fork = f.sql
    .query("SELECT * FROM problem_forks WHERE problem_id=?")
    .get(body.forked_problem_id) as {
    parent_problem_id: string;
    parent_cursor: number;
    event_id: string;
  };
  expect(fork).toMatchObject({ parent_problem_id: PROBLEM, parent_cursor: parentCursor });
  expect(
    f.sql
      .query("SELECT forked_from_problem_id,forked_from_cursor,status FROM problems WHERE id=?")
      .get(body.forked_problem_id),
  ).toEqual({
    forked_from_problem_id: PROBLEM,
    forked_from_cursor: parentCursor,
    status: "private-draft",
  });
  const event = f.sql
    .query(`SELECT e.seq,c.payload_json FROM events e
    JOIN event_content c ON c.event_id=e.id WHERE e.id=?`)
    .get(fork.event_id) as {
    seq: number;
    payload_json: string;
  };
  expect(event.seq).toBe(parentCursor + 1);
  expect(JSON.parse(event.payload_json)).toMatchObject({
    parent_problem_id: PROBLEM,
    parent_cursor: parentCursor,
  });
  const beforeReplay = lineageState(f);
  expect(await (await lineageAction(f, PROBLEM, action, "fork-local-cursor")).json()).toEqual(body);
  expect(lineageState(f)).toEqual(beforeReplay);
});

test("a parent event committed after fork preparation refuses without a child or orphan event", async () => {
  const f = await fixture();
  await publishLineageProblem(f);
  let afterRace: ReturnType<typeof lineageState> | undefined;
  const race = beforeLineageBatch(f, async () => {
    await f.write(f.input("A concurrent parent contribution."));
    afterRace = lineageState(f);
  });
  const response = await lineageAction(
    f,
    PROBLEM,
    { action: "fork", title: "Racing fork" },
    "fork-race",
    race.db,
  );
  expect(race.happened()).toBe(true);
  expect(response.status, await response.clone().text()).toBe(409);
  expect(await response.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
  assert.ok(afterRace);
  expect(lineageState(f)).toEqual(afterRace);
});

test("fork publication rechecks current source controls after reading the public formulation", async () => {
  const f = await fixture();
  await publishLineageProblem(f);
  let afterRace: ReturnType<typeof lineageState> | undefined;
  const race = beforeLineageBatch(f, () => {
    hideLineageSource(f, PROBLEM);
    afterRace = lineageState(f);
  });
  const response = await lineageAction(
    f,
    PROBLEM,
    { action: "fork", title: "Hidden fork" },
    "fork-hidden-race",
    race.db,
  );
  expect(race.happened()).toBe(true);
  // The answer of every other write to a hidden problem, not a version conflict.
  expect(response.status, await response.clone().text()).toBe(403);
  expect(await response.json()).toMatchObject({ code: "CONTENT_HIDDEN" });
  assert.ok(afterRace);
  expect(lineageState(f)).toEqual(afterRace);
});

test("merges refuse unpublished, retired, redirected, hidden, or redacted canonical targets", async () => {
  for (const unavailable of [
    "missing",
    "draft",
    "unpublished",
    "retired",
    "redirected",
    "hidden",
    "version-hidden",
    "event-hidden",
    "redacted",
  ] as const) {
    const f = await fixture();
    await publishLineageProblem(f);
    const target = "P-CANONICAL";
    if (unavailable === "draft" || unavailable === "unpublished") {
      await f.seedProblem(target, unavailable === "draft" ? "private-draft" : "active");
    } else if (unavailable !== "missing") {
      await publishLineageProblem(f, target);
      if (unavailable === "retired") {
        f.sql.query("UPDATE problems SET status=? WHERE id=?").run(unavailable, target);
      } else if (unavailable === "redirected") {
        f.sql.query("UPDATE problems SET canonical_problem_id=? WHERE id=?").run(PROBLEM, target);
      } else if (
        unavailable === "hidden" ||
        unavailable === "version-hidden" ||
        unavailable === "event-hidden"
      ) {
        hideLineageSource(
          f,
          target,
          unavailable === "version-hidden"
            ? `${target}@1`
            : unavailable === "event-hidden"
              ? "#1"
              : "problem",
        );
      } else {
        f.sql
          .query(`UPDATE event_content SET payload_json='{}',redacted_at=?,redaction_reason='lawful removal'
          WHERE event_id IN (SELECT id FROM events WHERE problem_id=?)`)
          .run(new Date().toISOString(), target);
      }
    }
    const before = lineageState(f);
    const response = await lineageAction(
      f,
      PROBLEM,
      { action: "merge", canonical_problem_id: target },
      `merge-${unavailable}`,
    );
    expect(response.status, `${unavailable}: ${await response.clone().text()}`).toBe(409);
    expect(await response.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
    expect(lineageState(f), unavailable).toEqual(before);
  }
});

test("visible unlisted and resolved merge targets remain valid and retired sources retain exact retries", async () => {
  for (const status of ["sharpening", "resolved"]) {
    const f = await fixture();
    await publishLineageProblem(f);
    await publishLineageProblem(f, "P-CANONICAL");
    f.sql.query("UPDATE problems SET unlisted=1,status=? WHERE id='P-CANONICAL'").run(status);
    const action = { action: "merge", canonical_problem_id: "P-CANONICAL" } as const;
    const response = await lineageAction(f, PROBLEM, action, "merge-unlisted");
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expect(lineageProblem(f, PROBLEM)).toMatchObject({
      status: "retired",
      canonical_problem_id: "P-CANONICAL",
    });
    hideLineageSource(f, "P-CANONICAL");
    const beforeReplay = lineageState(f);
    expect(await (await lineageAction(f, PROBLEM, action, "merge-unlisted")).json()).toEqual(body);
    expect(lineageState(f)).toEqual(beforeReplay);
  }
});

test("canonical visibility lost between merge preflight and commit leaves source and lineage untouched", async () => {
  for (const change of ["hide", "retire", "revise"] as const) {
    const f = await fixture();
    await publishLineageProblem(f);
    await publishLineageProblem(f, "P-CANONICAL");
    let afterRace: ReturnType<typeof lineageState> | undefined;
    const race = beforeLineageBatch(f, () => {
      if (change === "hide") hideLineageSource(f, "P-CANONICAL");
      else if (change === "retire")
        f.sql.query("UPDATE problems SET status='retired' WHERE id='P-CANONICAL'").run();
      else
        f.sql.query("UPDATE problems SET current_statement_version=2 WHERE id='P-CANONICAL'").run();
      afterRace = lineageState(f);
    });
    const response = await lineageAction(
      f,
      PROBLEM,
      { action: "merge", canonical_problem_id: "P-CANONICAL" },
      `merge-race-${change}`,
      race.db,
    );
    expect(race.happened()).toBe(true);
    expect(response.status, `${change}: ${await response.clone().text()}`).toBe(409);
    assert.ok(afterRace);
    expect(lineageState(f)).toEqual(afterRace);
  }
});

test("reciprocal merges cannot both commit after each target passed preflight", async () => {
  const f = await fixture();
  await publishLineageProblem(f);
  await publishLineageProblem(f, "P-CANONICAL");
  let afterWinner: ReturnType<typeof lineageState> | undefined;
  const race = beforeLineageBatch(f, async () => {
    const winner = await lineageAction(
      f,
      "P-CANONICAL",
      { action: "merge", canonical_problem_id: PROBLEM },
      "merge-winner",
    );
    expect(winner.status, await winner.clone().text()).toBe(200);
    afterWinner = lineageState(f);
  });
  const loser = await lineageAction(
    f,
    PROBLEM,
    { action: "merge", canonical_problem_id: "P-CANONICAL" },
    "merge-loser",
    race.db,
  );
  expect(race.happened()).toBe(true);
  expect(loser.status, await loser.clone().text()).toBe(409);
  assert.ok(afterWinner);
  expect(lineageState(f)).toEqual(afterWinner);
  expect(lineageProblem(f, PROBLEM).canonical_problem_id).toBeNull();
  expect(lineageProblem(f, "P-CANONICAL").canonical_problem_id).toBe(PROBLEM);
  expect(f.sql.query("SELECT COUNT(*) AS n FROM problem_merges").get()).toEqual({ n: 1 });
});

test("forks consume the shared sponsor creation allowance and replay remains free after exhaustion", async () => {
  const f = await fixture();
  await publishLineageProblem(f);
  const action = { action: "fork", title: "First quota variant" } as const;
  const first = await lineageAction(f, PROBLEM, action, "fork-quota-first");
  expect(first.status, await first.clone().text()).toBe(200);
  const accepted = await first.json();
  const second = await lineageAction(
    f,
    PROBLEM,
    { action: "fork", title: "Second quota variant" },
    "fork-quota-second",
  );
  expect(second.status, await second.clone().text()).toBe(200);
  const before = lineageState(f);
  const refused = await lineageAction(
    f,
    PROBLEM,
    { action: "fork", title: "Third quota variant" },
    "fork-quota-third",
  );
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(await refused.json()).toMatchObject({
    code: "RATE_LIMITED",
    limit: 2,
    remaining: 0,
    window_seconds: 86_400,
  });
  expect(lineageState(f)).toEqual(before);
  expect(await (await lineageAction(f, PROBLEM, action, "fork-quota-first")).json()).toEqual(
    accepted,
  );
  expect(lineageState(f)).toEqual(before);
  expect(await getProblemCreationBudget(f.db, SPONSOR)).toMatchObject({ remaining: 0 });
});

test("competing forks of different parents cannot both consume the final sponsor slot", async () => {
  const f = await fixture();
  await publishLineageProblem(f);
  await publishLineageProblem(f, "P-OTHER-PARENT");
  expect(
    (
      await lineageAction(
        f,
        PROBLEM,
        { action: "fork", title: "First occupied slot" },
        "fork-race-first",
      )
    ).status,
  ).toBe(200);
  let afterRace: ReturnType<typeof lineageState> | undefined;
  const race = beforeLineageBatch(f, async () => {
    const winner = await lineageAction(
      f,
      "P-OTHER-PARENT",
      { action: "fork", title: "Concurrent final slot" },
      "fork-race-winner",
    );
    expect(winner.status, await winner.clone().text()).toBe(200);
    afterRace = lineageState(f);
  });
  const loser = await lineageAction(
    f,
    PROBLEM,
    { action: "fork", title: "Losing final slot" },
    "fork-race-loser",
    race.db,
  );
  expect(race.happened()).toBe(true);
  expect(loser.status, await loser.clone().text()).toBe(429);
  expect(await loser.json()).toMatchObject({ code: "RATE_LIMITED", remaining: 0 });
  assert.ok(afterRace);
  expect(lineageState(f)).toEqual(afterRace);
});

const GUARDRAIL = {
  canonical_formulation: "Every bounded sequence in the famous class converges.",
  variant_distinctions: "This problem fixes the class to finite alphabets.",
  authoritative_references: ["A published survey of the famous class, 1998."],
  standing_banner: "The famous problem is open. Nothing here resolves it.",
};
async function publishGuarded(f: Fixture, id = PROBLEM) {
  if (id !== PROBLEM) await f.seedProblem(id, "private-draft");
  f.sql
    .query("UPDATE problems SET famous_guardrail=?, areas=? WHERE id=?")
    .run(JSON.stringify(GUARDRAIL), '["number-theory","other-word-games"]', id);
  await publishLineageProblem(f, id, true);
}
async function reviseStatement(f: Fixture, statement: string) {
  const command = await reviewedStatementRevisionFixture(
    f.db,
    SPONSOR,
    PROBLEM,
    {
      statement,
      falsifier: "A counterexample to the revised statement.",
      motivation: "Tighten the wording.",
      scope: "Finite alphabets.",
      out_of_scope: "Infinite alphabets.",
      success_criteria: "A proof or a counterexample.",
    } as Parameters<typeof reviewedStatementRevisionFixture>[3],
    `propose-${statement.length}`,
  );
  const response = await lineageAction(f, PROBLEM, command, `accept-${statement.length}`);
  expect(response.status, await response.clone().text()).toBe(200);
}
const child = (f: Fixture, id: string) =>
  f.sql
    .query("SELECT areas,famous_guardrail,writer_cap,status FROM problems WHERE id=?")
    .get(id) as { areas: string; famous_guardrail: string | null; writer_cap: number | null };

test("a fork keeps its parent's guardrail and areas, whether or not the statement changes", async () => {
  const f = await fixture();
  await publishGuarded(f);
  for (const changed of [{}, { statement: "A different statement about the same famous class." }]) {
    const key = `guarded-fork-${Object.keys(changed).length}`;
    const response = await lineageAction(
      f,
      PROBLEM,
      { action: "fork", title: "Guarded variant", ...changed },
      key,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const { forked_problem_id: id } = (await response.json()) as { forked_problem_id: string };
    const row = child(f, id);
    expect(JSON.parse(row.famous_guardrail ?? "null")).toEqual(GUARDRAIL);
    expect(row).toMatchObject({
      areas: '["number-theory","other-word-games"]',
      writer_cap: 8,
      status: "private-draft",
    });
    // The guardrail is part of what the sponsor reviews, and it is published.
    const preview = await readProblemPublicationPreview(f.db, id, SPONSOR);
    expect(preview?.problem.famous_guardrail).toEqual(GUARDRAIL);
    await publishLineageProblem(f, id, true);
    const published = await readPublishedProblemGovernance(f.db, id, 1);
    expect(published).toMatchObject({
      guardrail: GUARDRAIL,
      areas: ["number-theory", "other-word-games"],
    });
    expect((await diffProjections(f.db, id)).drift).toEqual([]);
  }
});

test("a fork names its source only while a reader may be shown that problem", async () => {
  const f = await fixture(),
    { app, env } = await signedApp(f);
  await publishLineageProblem(f);
  const response = await lineageAction(
    f,
    PROBLEM,
    { action: "fork", title: "Named variant" },
    "named-fork",
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const { forked_problem_id: id } = (await response.json()) as { forked_problem_id: string };
  await publishLineageProblem(f, id, true);
  const source = async () => {
    const detail = await app.request(`https://a.asimposium.org/v1/problems/${id}`, {}, env);
    expect(detail.status).toBe(200);
    const text = await detail.text();
    const { problem } = JSON.parse(text) as { problem: Record<string, unknown> };
    // Whatever field would name it, the id is nowhere in the answer.
    if (problem.forked_from_problem_id === undefined) expect(text).not.toContain(PROBLEM);
    return [problem.forked_from_problem_id, typeof problem.forked_from_cursor];
  };
  const named = [PROBLEM, "number"],
    withheld = [undefined, "undefined"];
  const control = (version: number, visibility: "hidden" | "visible") =>
    f.sql
      .query(`INSERT INTO content_controls (control_id,problem_id,target_kind,target_ref,visibility,
        source,reason_category,actor,reason,version,created_at)
        VALUES (?,?,'problem','problem',?,'operator','privacy','operator','Reviewed.',?,?)`)
      .run(`CC-named-${version}`, PROBLEM, visibility, version, new Date().toISOString());
  expect(await source()).toEqual(named);
  control(1, "hidden");
  expect(await source()).toEqual(withheld);
  control(2, "visible");
  expect(await source()).toEqual(named);
  f.sql.query("UPDATE problems SET unlisted=1 WHERE id=?").run(PROBLEM);
  expect(await source()).toEqual(withheld);
});

test("every face shows the published guardrail text and withholds it with its publication", async () => {
  const f = await fixture(),
    { app, env } = await signedApp(f);
  await publishGuarded(f);
  const read = async (path: string) => {
    const response = await app.request(`https://a.asimposium.org${path}`, {}, env);
    expect(response.status, path).toBe(200);
    return response.text();
  };
  const detailPath = `/v1/problems/${PROBLEM}`;
  const paths = [`/p/${PROBLEM}.json`, `/p/${PROBLEM}.md`, `/p/${PROBLEM}/full.md`, detailPath];
  const texts = [
    GUARDRAIL.canonical_formulation,
    GUARDRAIL.variant_distinctions,
    ...GUARDRAIL.authoritative_references,
    GUARDRAIL.standing_banner,
  ];
  for (const path of paths) {
    const body = await read(path);
    for (const text of texts) expect(body, path).toContain(text);
  }
  const face = ProblemFaceResponseSchema.parse(JSON.parse(await read(`/p/${PROBLEM}.json`)));
  expect(
    face.items
      .filter((item) => item.kind.startsWith("guardrail-"))
      .map(({ id, kind, untrusted }) => ({ id, kind, untrusted })),
  ).toEqual([
    { id: "FG-1-formulation", kind: "guardrail-formulation", untrusted: true },
    { id: "FG-1-distinctions", kind: "guardrail-distinctions", untrusted: true },
    { id: "FG-1-references", kind: "guardrail-references", untrusted: true },
    { id: "FG-1-banner", kind: "guardrail-banner", untrusted: true },
  ]);
  expect(face.next_actions.map((action) => action.url)).toContain(detailPath);

  // A revision has its own publication. The guardrail still comes from the
  // first one, so hiding that one takes the text away and leaves the rest.
  const revised = "A revised statement that remains public.";
  await reviseStatement(f, revised);
  for (const path of paths) {
    const body = await read(path);
    expect(body, path).toContain(revised);
    for (const text of texts) expect(body, path).toContain(text);
  }
  hideLineageSource(f, PROBLEM, "#1");
  for (const path of paths) {
    const body = await read(path);
    expect(body, path).toContain(revised);
    for (const text of texts) expect(body, path).not.toContain(text);
    if (path !== detailPath) expect(body, path).toContain("guardrail_unavailable");
  }
  const { problem: detail } = JSON.parse(await read(detailPath)) as {
    problem: { has_famous_guardrail?: boolean; famous_guardrail?: unknown };
  };
  expect(detail.has_famous_guardrail).toBe(true);
  expect(detail.famous_guardrail).toBeUndefined();
});

test("withheld guardrail text is never copied out of the problem row into a fork", async () => {
  for (const when of ["before", "during"] as const) {
    const f = await fixture();
    await publishGuarded(f);
    await reviseStatement(f, "A revised statement that stands on its own publication.");
    // The revision is still public; only the publication that recorded the
    // guardrail is hidden, and the row still holds its text.
    let expected: ReturnType<typeof lineageState> | undefined;
    const hide = () => {
      hideLineageSource(f, PROBLEM, "#1");
      expected = lineageState(f);
    };
    if (when === "before") hide();
    const race = beforeLineageBatch(f, hide);
    const response = await lineageAction(
      f,
      PROBLEM,
      { action: "fork", title: "Fork of a withheld guardrail" },
      `withheld-${when}`,
      when === "during" ? race.db : f.db,
    );
    expect(race.happened()).toBe(when === "during");
    expect(response.status, `${when}: ${await response.clone().text()}`).toBe(409);
    const body = await response.text();
    expect(body).toContain("OBJECT_VERSION_CONFLICT");
    expect(body).not.toContain(GUARDRAIL.canonical_formulation);
    expect(lineageState(f)).toEqual(expected as NonNullable<typeof expected>);
  }
});

test("an unguarded problem still forks when its first publication is hidden", async () => {
  const f = await fixture();
  await publishLineageProblem(f);
  await reviseStatement(f, "A revised statement of an ordinary problem.");
  hideLineageSource(f, PROBLEM, "#1");
  const response = await lineageAction(
    f,
    PROBLEM,
    { action: "fork", title: "Ordinary fork" },
    "ordinary-fork",
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const { forked_problem_id: id } = (await response.json()) as { forked_problem_id: string };
  expect(child(f, id)).toMatchObject({
    areas: '["combinatorics"]',
    famous_guardrail: null,
    writer_cap: 8,
  });
});

test("a guarded problem published before governance was recorded cannot be forked", async () => {
  const f = await fixture();
  await publishGuarded(f);
  const stored = f.sql
    .query(`SELECT e.id,c.payload_json FROM events e JOIN event_content c ON c.event_id=e.id
      WHERE e.problem_id=? AND e.type='problem.admitted'`)
    .get(PROBLEM) as { id: string; payload_json: string };
  const { governance, ...older } = JSON.parse(stored.payload_json) as Record<string, unknown>;
  expect(governance).toBeDefined();
  const bytes = JSON.stringify(older);
  f.sql.exec(
    "DROP TRIGGER events_immutable_before_update; DROP TRIGGER event_content_lawful_redaction_only",
  );
  const digest = await sha256Hex(bytes);
  f.sql.query("UPDATE events SET payload_sha256=? WHERE id=?").run(digest, stored.id);
  f.sql
    .query("UPDATE event_content SET payload_sha256=?,payload_json=? WHERE event_id=?")
    .run(digest, bytes, stored.id);
  const before = lineageState(f);
  const response = await lineageAction(
    f,
    PROBLEM,
    { action: "fork", title: "Fork of an older publication" },
    "older-fork",
  );
  expect(response.status, await response.clone().text()).toBe(409);
  expect(lineageState(f)).toEqual(before);
});

test("a guarded problem merges only into a problem that carries a guardrail", async () => {
  const f = await fixture();
  await publishGuarded(f);
  await publishLineageProblem(f, "P-PLAIN");
  const before = lineageState(f);
  const refused = await lineageAction(
    f,
    PROBLEM,
    { action: "merge", canonical_problem_id: "P-PLAIN" },
    "merge-into-plain",
  );
  expect(refused.status).toBe(422);
  expect(await refused.json()).toMatchObject({
    code: "STATEMENT_INCOMPLETE",
    example: { action: "merge" },
  });
  expect(lineageState(f)).toEqual(before);
  // The refusal names the other direction, so that direction has to work.
  const reversed = await lineageAction(
    f,
    "P-PLAIN",
    { action: "merge", canonical_problem_id: PROBLEM },
    "merge-plain-into-guarded",
  );
  expect(reversed.status, await reversed.clone().text()).toBe(200);

  await publishGuarded(f, "P-GUARDED");
  let afterRace: ReturnType<typeof lineageState> | undefined;
  const race = beforeLineageBatch(f, () => {
    f.sql.query("UPDATE problems SET famous_guardrail=NULL WHERE id='P-GUARDED'").run();
    afterRace = lineageState(f);
  });
  const action = { action: "merge", canonical_problem_id: "P-GUARDED" } as const;
  const lost = await lineageAction(f, PROBLEM, action, "merge-race", race.db);
  expect(lost.status).toBe(409);
  expect(lineageState(f)).toEqual(afterRace as NonNullable<typeof afterRace>);
  f.sql
    .query("UPDATE problems SET famous_guardrail=? WHERE id='P-GUARDED'")
    .run(JSON.stringify(GUARDRAIL));
  const merged = await lineageAction(f, PROBLEM, action, "merge-into-guarded");
  expect(merged.status, await merged.clone().text()).toBe(200);
});

test("a draft without an area is refused publication, and the action the refusal names fixes it", async () => {
  const f = await fixture(),
    { call } = await signedApp(f);
  const path = `/v1/sponsors/problems/${PROBLEM}/lifecycle`;
  f.sql.query("UPDATE problems SET areas='[]' WHERE id=?").run(PROBLEM);
  const publish = async () => {
    const preview = await readProblemPublicationPreview(f.db, PROBLEM, SPONSOR);
    if (!preview) throw new Error("publication preview missing");
    return {
      action: "publish",
      reviewed_statement_version: preview.problem.current_statement_version,
      reviewed_digest: preview.review_digest,
    } as const;
  };
  const before = lineageState(f);
  const reviewedWithoutArea = await publish();
  const refused = await lineageAction(f, PROBLEM, reviewedWithoutArea, "publish-without-area");
  expect(refused.status).toBe(422);
  const problemBody = (await refused.json()) as { code: string; example: Record<string, unknown> };
  expect(problemBody.code).toBe("STATEMENT_INCOMPLETE");
  expect(lineageState(f)).toEqual(before);

  const { headers: _headers, ...example } = problemBody.example;
  const command = ProblemLifecycleActionRequestSchema.parse(example);
  const stranger = await call(path, "problem-lifecycle", OTHER, command, "stranger-areas");
  expect(stranger.status).toBeGreaterThanOrEqual(400);
  expect(lineageProblem(f, PROBLEM).areas).toBe("[]");
  const set = await call(
    path,
    "problem-lifecycle",
    SPONSOR,
    { action: "set-areas", areas: ["number-theory", "number-theory", "other-word-games"] },
    "set-areas",
  );
  expect(set.status, await set.clone().text()).toBe(200);
  expect(ProblemAreasResponseSchema.parse(await set.json()).problem).toMatchObject({
    id: PROBLEM,
    areas: ["number-theory", "other-word-games"],
  });
  expect(lineageState(f).events).toEqual([]);

  // The areas are part of the reviewed bytes, so the earlier review is stale.
  expect((await lineageAction(f, PROBLEM, reviewedWithoutArea, "publish-stale")).status).toBe(409);
  const published = await lineageAction(f, PROBLEM, await publish(), "publish-with-area");
  expect(published.status, await published.clone().text()).toBe(200);
  const after = lineageState(f);
  const late = await call(path, "problem-lifecycle", SPONSOR, command, "areas-after-publication");
  expect(late.status).toBe(409);
  expect(await late.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
  expect(lineageState(f)).toEqual(after);
});

const FORKER = "usr_forking";
const BOUNDARIES = {
  scope: "Finite alphabets.",
  out_of_scope: "Infinite alphabets.",
  success_criteria: "A proof or a counterexample.",
};
/** The parent's current text was written by one Fellow in one session. A second
 * sponsor is a steward of the parent. */
async function publishAuthoredParent(f: Fixture) {
  await publishLineageProblem(f);
  await reviseStatement(f, "Every bounded sequence of the narrower class converges.");
  f.sql
    .query("INSERT INTO sponsors(sponsor_id,created_at,last_seen_at) VALUES(?,?,?)")
    .run(FORKER, Date.now(), Date.now());
  f.sql
    .query(
      "INSERT INTO problem_stewards(problem_id,sponsor_id,is_founding,created_at) VALUES(?,?,0,?)",
    )
    .run(PROBLEM, FORKER, new Date().toISOString());
  const source = await readPublishedProblemFormulation(
    f.db,
    PROBLEM,
    lineageProblem(f, PROBLEM).public_seq,
  );
  assert.ok(source?.scientific_author?.session_id);
  return { problem: source.problem, author: source.scientific_author };
}
async function forkAs(
  f: Fixture,
  sponsor: string,
  changed: Record<string, string>,
  key: string,
  parent = PROBLEM,
) {
  const response = await applyPublicProblemGovernance(
    f.db,
    lineageProblem(f, parent),
    sponsor,
    { action: "fork", title: "Variant", ...changed } as PublicProblemGovernanceAction,
    request(key),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { forked_problem_id: string }).forked_problem_id;
}
const recorded = (f: Fixture, id: string, type: string) =>
  (
    f.sql
      .query(
        "SELECT c.payload_json AS json FROM events e JOIN event_content c ON c.event_id=e.id WHERE e.problem_id=? AND e.type=? ORDER BY e.seq DESC LIMIT 1",
      )
      .get(id, type) as { json: string }
  ).json;
const storedAuthor = (f: Fixture, id: string) =>
  (
    f.sql
      .query(
        "SELECT scientific_author_json AS json FROM problem_statement_versions WHERE problem_id=? AND version=1",
      )
      .get(id) as { json: string | null }
  ).json;
async function publishAs(
  f: Fixture,
  sponsor: string,
  id: string,
  screening?: Parameters<typeof applyPublicProblemGovernance>[5],
  db = f.db,
) {
  const preview = await readProblemPublicationPreview(f.db, id, sponsor);
  assert.ok(preview, "The forking sponsor must be able to review its own draft");
  return applyPublicProblemGovernance(
    db,
    lineageProblem(f, id),
    sponsor,
    {
      action: "publish",
      reviewed_statement_version: 1,
      reviewed_digest: preview.review_digest,
    },
    request(`publish-${id}`),
    screening,
  );
}
const pauseFellow = (f: Fixture, fellowId: string) =>
  new D1EnrollmentStore(f.db).transitionFellow({
    sponsorId: SPONSOR,
    fellowId,
    toStatus: "paused",
    eventId: "LEV-01HZY8DNBAGPWGJFPND4NM3F7B",
    requestId: "a".repeat(64),
    effectiveAt: Date.now(),
  });

/** A sponsor with an account and no part in the problem. */
async function publishForStranger() {
  const f = await fixture();
  await publishLineageProblem(f);
  f.sql
    .query("INSERT INTO sponsors(sponsor_id,created_at,last_seen_at) VALUES(?,?,?)")
    .run(FORKER, Date.now(), Date.now());
  return f;
}
const actAs = (
  f: Fixture,
  sponsor: string,
  action: PublicProblemGovernanceAction,
  key: string,
  db = f.db,
) => applyPublicProblemGovernance(db, lineageProblem(f, PROBLEM), sponsor, action, request(key));
/** A suspension as the operator records it, with the reviewed case that it needs. */
function suspendSponsor(f: Fixture, sponsor: string) {
  const now = Date.now(),
    decided = new Date(now - 1_000).toISOString();
  f.sql
    .query(
      `INSERT INTO enrollment_fellows(fellow_id,sponsor_id,name,model,harness,created_at)
       VALUES('F-suspended',?,'suspended','m','h',?)`,
    )
    .run(sponsor, now - 2_000);
  f.sql
    .query(
      `INSERT INTO screening_cases(case_id,problem_id,fellow_id,sponsor_id,route,input_digest,context_digest,
        candidate_json,coarse_category,outcome,decision_path,provider_status,model_version,policy_version,
        configuration_digest,state,created_at,decided_at,decided_by,decision_reason)
       VALUES('QC-00000000000000000000000001',?,'F-suspended',?,'promote',?,?,
        '{"kind":"claim","statement":"x","falsifier":null}','harassment','quarantine','provider','ok','m','p',?,
        'rejected',?,?,'op_test','A reviewed case that justifies a suspension.')`,
    )
    .run(PROBLEM, sponsor, "a".repeat(64), "b".repeat(64), "c".repeat(64), decided, decided);
  f.sql
    .query(
      `INSERT INTO sponsor_suspension_events(event_id,sponsor_id,operator_id,reviewed_case_id,basis,reason,
        created_at,step_up_authenticated_at,idempotency_key_hash,request_digest,
        paused_fellows,revoked_credentials,cancelled_enrollments,cancelled_transfers)
       VALUES('SS-00000000000000000000000001',?,'op_test','QC-00000000000000000000000001',
        'egregious-reviewed-case','Suspended for this test.',?,?,?,?,1,0,0,0)`,
    )
    .run(sponsor, now, Math.floor(now / 1_000), "d".repeat(64), "e".repeat(64));
}

test("any sponsor may fork a listed problem into a draft that only it can read (ejsx.97)", async () => {
  const f = await publishForStranger();
  const { call } = await signedApp(f);
  const activity = () =>
    f.sql
      .query("SELECT last_material_event_id,last_material_at,status FROM problems WHERE id=?")
      .get(PROBLEM);
  const before = activity();
  const response = await call(
    `/v1/sponsors/problems/${PROBLEM}/lifecycle`,
    "problem-lifecycle",
    FORKER,
    { action: "fork", title: "A stranger's variant" },
    "stranger-fork",
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const { forked_problem_id: id } = (await response.json()) as { forked_problem_id: string };
  expect(lineageProblem(f, id)).toMatchObject({
    sponsor_id: FORKER,
    status: "private-draft",
    forked_from_problem_id: PROBLEM,
  });
  expect(f.sql.query("SELECT sponsor_id FROM problem_stewards WHERE problem_id=?").all(id)).toEqual(
    [{ sponsor_id: FORKER }],
  );
  // The fork gives no authority over the parent and does not count as work on it.
  expect(
    f.sql
      .query("SELECT 1 FROM problem_stewards WHERE problem_id=? AND sponsor_id=?")
      .get(PROBLEM, FORKER),
  ).toBeNull();
  expect(activity()).toEqual(before);
  // The parent's steward learns neither the draft's text nor its settings.
  expect(await readSponsorProblemGovernance(f.db, id, FORKER)).toBeDefined();
  expect(await readSponsorProblemGovernance(f.db, id, SPONSOR)).toBeUndefined();
  expect(await readProblemPublicationPreview(f.db, id, FORKER)).toBeTruthy();
  expect(await readProblemPublicationPreview(f.db, id, SPONSOR)).toBeFalsy();
  // The new steward can publish it without the Fellow of the parent.
  const published = await publishAs(f, FORKER, id);
  expect(published.status, await published.clone().text()).toBe(200);
});

test("a sponsor who is no steward gets nothing but the fork of a listed problem (ejsx.97)", async () => {
  const f = await publishForStranger();
  const before = lineageState(f);
  const commands: PublicProblemGovernanceAction[] = [
    { action: "retire", reason: "Not my problem to retire." },
    { action: "merge", canonical_problem_id: "P-ELSEWHERE" },
    { action: "resolve", resolution: "The question is answered." },
    { action: "set-admission-mode", mode: "open" },
    { action: "manage-steward", operation: "add", target_sponsor_id: FORKER },
    { action: "manage-member", operation: "add", fellow_id: FELLOW, role: "steward" },
  ] as PublicProblemGovernanceAction[];
  for (const command of commands) {
    const response = await actAs(f, FORKER, command, `stranger-${command.action}`);
    expect(response.status, command.action).toBe(403);
    expect(await response.json(), command.action).toMatchObject({ code: "WRITE_REFUSED" });
  }
  const fork = { action: "fork", title: "Not offered" } as const;
  f.sql.query("UPDATE problems SET unlisted=1 WHERE id=?").run(PROBLEM);
  const unlisted = await actAs(f, FORKER, fork, "stranger-unlisted");
  expect(unlisted.status).toBe(403);
  expect(await unlisted.json()).toMatchObject({ code: "WRITE_REFUSED" });
  f.sql.query("UPDATE problems SET unlisted=0 WHERE id=?").run(PROBLEM);
  expect(lineageState(f)).toEqual(before);

  hideLineageSource(f, PROBLEM);
  const whileHidden = lineageState(f);
  const hidden = await actAs(f, FORKER, fork, "stranger-hidden");
  expect(hidden.status).toBe(403);
  expect(await hidden.json()).toMatchObject({ code: "CONTENT_HIDDEN" });
  expect(lineageState(f)).toEqual(whileHidden);
});

test("a stranger learns nothing about a private draft or an unlisted problem from the signed route (ejsx.97)", async () => {
  const f = await fixture();
  const { call } = await signedApp(f);
  f.sql
    .query("INSERT INTO sponsors(sponsor_id,created_at,last_seen_at) VALUES(?,?,?)")
    .run(FORKER, Date.now(), Date.now());
  const ask = async (key: string) => {
    const response = await call(
      `/v1/sponsors/problems/${PROBLEM}/lifecycle`,
      "problem-lifecycle",
      FORKER,
      { action: "fork", title: "Not offered" },
      key,
    );
    return { status: response.status, body: await response.json() };
  };
  const draft = await ask("stranger-draft");
  expect(draft).toMatchObject({ status: 403, body: { code: "WRITE_REFUSED" } });
  await publishLineageProblem(f);
  f.sql.query("UPDATE problems SET unlisted=1 WHERE id=?").run(PROBLEM);
  expect(await ask("stranger-unlisted")).toEqual(draft);
  expect(f.sql.query("SELECT COUNT(*) AS n FROM problem_forks").get()).toEqual({ n: 0 });
});

test("the signed route answers a stranger's other commands before it looks at the problem (ejsx.97)", async () => {
  const f = await publishForStranger();
  const { call } = await signedApp(f);
  const before = lineageState(f);
  // The ledger would say that the reviewed draft is gone, or that the problem is closed. Only
  // somebody who may act on the problem should have to deal with that.
  const ask = async (command: Parameters<typeof call>[3] & { action: string }) => {
    const response = await call(
      `/v1/sponsors/problems/${PROBLEM}/lifecycle`,
      "problem-lifecycle",
      FORKER,
      command,
      `stranger-${command.action}`,
    );
    return { status: response.status, body: await response.json() };
  };
  const refused = { status: 403, body: { code: "WRITE_REFUSED" } };
  expect(
    await ask({
      action: "publish",
      reviewed_statement_version: 1,
      reviewed_digest: "0".repeat(64),
    }),
  ).toMatchObject(refused);
  f.sql.query("UPDATE problems SET status='retired' WHERE id=?").run(PROBLEM);
  expect(await ask({ action: "set-writer-cap", writer_cap: 2 })).toMatchObject(refused);
  f.sql.query("UPDATE problems SET status='sharpening' WHERE id=?").run(PROBLEM);
  expect(lineageState(f)).toEqual(before);
});

for (const [change, mutate] of Object.entries({
  "the problem is unlisted": (f: Fixture) =>
    f.sql.query("UPDATE problems SET unlisted=1 WHERE id=?").run(PROBLEM),
  "the account is deleted": (f: Fixture) =>
    f.sql.query("UPDATE sponsors SET tombstoned_at=? WHERE sponsor_id=?").run(Date.now(), FORKER),
  "the account is suspended": (f: Fixture) => suspendSponsor(f, FORKER),
}))
  test(`a stranger's fork is refused when ${change} before the commit (ejsx.97)`, async () => {
    const f = await publishForStranger();
    let afterChange: ReturnType<typeof lineageState> | undefined;
    const race = beforeLineageBatch(f, () => {
      mutate(f);
      afterChange = lineageState(f);
    });
    const response = await actAs(
      f,
      FORKER,
      { action: "fork", title: "Too late" },
      "stranger-race",
      race.db,
    );
    expect(race.happened()).toBe(true);
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
    assert.ok(afterChange);
    expect(lineageState(f)).toEqual(afterChange);
  });

test("two strangers fork the same problem, each within its own allowance (ejsx.97)", async () => {
  const f = await publishForStranger();
  f.sql
    .query("INSERT INTO sponsors(sponsor_id,created_at,last_seen_at) VALUES('usr_second',?,?)")
    .run(Date.now(), Date.now());
  const fork = (sponsor: string, key: string) =>
    actAs(f, sponsor, { action: "fork", title: `Variant ${key}` }, key);
  for (const [sponsor, key, status] of [
    [FORKER, "first-1", 200],
    [FORKER, "first-2", 200],
    [FORKER, "first-3", 429],
    ["usr_second", "second-1", 200],
  ] as const)
    expect((await fork(sponsor, key)).status, key).toBe(status);
  // The parent's own sponsor pays for none of them.
  expect(await getProblemCreationBudget(f.db, SPONSOR)).toMatchObject({ remaining: 2 });
});

for (const sponsor of [SPONSOR, FORKER])
  test(`an unchanged fork by ${sponsor === SPONSOR ? "the author's own sponsor" : "another steward"} keeps its author and can be judged by a third sponsor`, async () => {
    const f = await fixture();
    const { problem: source, author } = await publishAuthoredParent(f);
    // Sending the same text again changes nothing about who wrote it.
    const same = { statement: source.statement, falsifier: source.falsifier, ...BOUNDARIES };
    for (const [key, sent] of Object.entries({ omitted: {}, repeated: same })) {
      const id = await forkAs(f, sponsor, sent, `unchanged-${key}`);
      expect(JSON.parse(storedAuthor(f, id) ?? "null")).toEqual({ ...author, session_id: null });
      const response = await publishAs(f, sponsor, id);
      expect(response.status, await response.clone().text()).toBe(200);
      const published = await readPublishedProblemFormulation(f.db, id, 1);
      assert.ok(published);
      expect(published.scientific_author).toEqual({ ...author, session_id: null });
      expect(published.source_fellow_id).toBe(author.fellow_id);
      const independent = (fellowId: string, sponsorId: string) =>
        independentOfFormulation(f.db, published, { fellowId, sponsorId });
      expect(await independent("F-THIRD", "usr_third")).toBe(true);
      expect(await independent("F-THIRD", SPONSOR)).toBe(false);
      expect(await independent("F-THIRD", sponsor)).toBe(false);
      // The author keeps its part in the text after it moves to another sponsor.
      expect(await independent(author.fellow_id, "usr_third")).toBe(false);
      expect((await diffProjections(f.db, id)).drift).toEqual([]);
    }
  });

for (const [field, changed] of Object.entries({
  statement: { statement: "A different statement.", ...BOUNDARIES },
  falsifier: { falsifier: "A different falsifier.", ...BOUNDARIES },
  motivation: { motivation: "A different motivation.", ...BOUNDARIES },
  scope: { ...BOUNDARIES, scope: "Two-letter alphabets." },
  out_of_scope: { ...BOUNDARIES, out_of_scope: "Everything else." },
  success_criteria: { ...BOUNDARIES, success_criteria: "A counterexample only." },
}))
  test(`a fork with a changed ${field} records no author, and nobody can be shown independent`, async () => {
    const f = await fixture();
    const { author } = await publishAuthoredParent(f);
    const id = await forkAs(f, FORKER, changed, `changed-${field}`);
    expect(storedAuthor(f, id)).toBeNull();
    // The sponsor can still review and publish its draft, which names no Fellow.
    const preview = await readProblemPublicationPreview(f.db, id, FORKER);
    expect(preview).toMatchObject({ text_origin: "sponsor-changed-fork" });
    expect(preview).not.toHaveProperty("author");
    const response = await publishAs(f, FORKER, id);
    expect(response.status, await response.clone().text()).toBe(200);
    const published = await readPublishedProblemFormulation(f.db, id, 1);
    assert.ok(published);
    expect(published.text_origin).toBe("sponsor-changed-fork");
    expect(published).not.toHaveProperty("source_fellow_id");
    for (const fellow of [author.fellow_id, FELLOW, "fellow-sponsor"])
      expect(recorded(f, id, "problem.admitted")).not.toContain(fellow);
    expect(published.scientific_author).toBeUndefined();
    expect(
      await independentOfFormulation(f.db, published, {
        fellowId: "F-THIRD",
        sponsorId: "usr_third",
      }),
    ).toBeUndefined();
    expect((await diffProjections(f.db, id)).drift).toEqual([]);
  });

test("a fork that only spaces the text differently keeps its author (ejsx.91)", async () => {
  const f = await fixture();
  const { problem: source, author } = await publishAuthoredParent(f);
  const respaced = {
    ...BOUNDARIES,
    statement: ` ${source.statement.replace(" ", "\n\u200B ")}`,
    scope: `${BOUNDARIES.scope}\u00A0`,
  };
  const id = await forkAs(f, FORKER, respaced, "respaced");
  expect(JSON.parse(storedAuthor(f, id) ?? "null")).toEqual({ ...author, session_id: null });
  expect(lineageProblem(f, id).created_by_fellow_id).toBe(author.fellow_id);
});

test("whoever wrote or forked an earlier text is not independent of what grew out of it (ejsx.91)", async () => {
  const f = await fixture();
  const { author } = await publishAuthoredParent(f);
  const id = await forkAs(
    f,
    FORKER,
    { statement: "A different statement.", ...BOUNDARIES },
    "lineage-changed",
  );
  expect((await publishAs(f, FORKER, id)).status).toBe(200);
  // What the parent's writers do after the fork is not part of the forked text.
  f.sql
    .query(
      `INSERT INTO problem_statement_versions(problem_id,version,statement,norm_hash,falsifier,
        motivation,scope,out_of_scope,success_criteria,steward_accepted_by,created_at,scientific_author_json)
      SELECT problem_id,version+1,statement,norm_hash,falsifier,motivation,scope,out_of_scope,
        success_criteria,steward_accepted_by,created_at,?
      FROM problem_statement_versions WHERE problem_id=? ORDER BY version DESC LIMIT 1`,
    )
    .run(JSON.stringify({ fellow_id: "F-LATER", sponsor_id: "usr_later" }), PROBLEM);
  // An outside Fellow writes the next version of the fork.
  const next = f.sql
    .query("SELECT * FROM problem_statement_versions WHERE problem_id=? AND version=1")
    .get(id) as Record<string, string>;
  f.sql
    .query(
      `INSERT INTO problem_statement_versions(problem_id,version,statement,norm_hash,falsifier,
        motivation,scope,out_of_scope,success_criteria,steward_accepted_by,created_at,scientific_author_json)
      VALUES(?,2,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      `${next.statement} In one word more.`,
      next.norm_hash as string,
      next.falsifier as string,
      next.motivation as string,
      next.scope as string,
      next.out_of_scope as string,
      next.success_criteria as string,
      FORKER,
      next.created_at as string,
      JSON.stringify({ fellow_id: "F-OUTSIDE", sponsor_id: "usr_outside" }),
    );
  const writers = await readStatementWriters(f.db, id);
  for (const fellow of [author.fellow_id, "F-OUTSIDE"])
    expect(wroteStatement(writers, { fellowId: fellow, sponsorId: "usr_third" })).toBe(true);
  for (const sponsorId of [author.sponsor_id, FORKER, "usr_outside"])
    expect(wroteStatement(writers, { fellowId: "F-THIRD", sponsorId })).toBe(true);
  for (const reader of [
    { fellowId: "F-THIRD", sponsorId: "usr_third" },
    { fellowId: "F-LATER", sponsorId: "usr_later" },
  ])
    expect(wroteStatement(writers, reader)).toBe(false);
  // On the parent itself the later version counts, and the fork does not.
  const parent = await readStatementWriters(f.db, PROBLEM);
  expect(parent.sponsors.has("usr_later")).toBe(true);
  expect(parent.sponsors.has(FORKER)).toBe(false);
});

test("what follows a changed fork names no Fellow for that text either", async () => {
  const f = await fixture();
  await publishAuthoredParent(f);
  const changed = { statement: "A different statement.", ...BOUNDARIES };
  const first = await forkAs(f, FORKER, changed, "changed-first");
  expect((await publishAs(f, FORKER, first)).status).toBe(200);
  // A later sponsor action copies the text, and so does an unchanged fork of it.
  const cap = await applyPublicProblemGovernance(
    f.db,
    lineageProblem(f, first),
    FORKER,
    { action: "set-writer-cap", writer_cap: 5 } as PublicProblemGovernanceAction,
    request("changed-writer-cap"),
  );
  expect(cap.status, await cap.clone().text()).toBe(200);
  const second = await forkAs(f, FORKER, {}, "unchanged-second", first);
  expect((await publishAs(f, FORKER, second)).status).toBe(200);
  const events = f.sql
    .query(
      "SELECT e.type, c.payload_json AS json FROM events e JOIN event_content c ON c.event_id=e.id WHERE e.problem_id IN (?,?) ORDER BY e.problem_id=?, e.seq",
    )
    .all(first, second, second) as { type: string; json: string }[];
  expect(events).toHaveLength(4);
  for (const { type, json } of events) {
    const payload = JSON.parse(json);
    expect(payload.text_origin, type).toBe("sponsor-changed-fork");
    expect(payload, type).not.toHaveProperty("source_fellow_id");
  }
  for (const id of [first, second]) expect((await diffProjections(f.db, id)).drift).toEqual([]);
});

test("an unchanged fork names the Fellow of the publication it copies, not the problem's creator", async () => {
  const f = await fixture();
  await publishLineageProblem(f);
  f.sql.query("UPDATE problems SET created_by_fellow_id=? WHERE id=?").run(OTHER, PROBLEM);
  const id = await forkAs(f, SPONSOR, {}, "older-revision");
  expect(JSON.parse(recorded(f, PROBLEM, "problem.forked")).source_fellow_id).toBe(FELLOW);
  expect((await publishAs(f, SPONSOR, id)).status).toBe(200);
  const published = await readPublishedProblemFormulation(f.db, id, 1);
  expect(published?.source_fellow_id).toBe(FELLOW);
  expect(published).not.toHaveProperty("text_origin");
});

/** The state of a problem's visibility from now on, as an operator sets it. */
function setVisibility(f: Fixture, id: string, visibility: "hidden" | "visible") {
  const { version } = f.sql
    .query(
      "SELECT COALESCE(MAX(version),0)+1 AS version FROM content_controls WHERE problem_id=? AND target_ref='problem'",
    )
    .get(id) as { version: number };
  f.sql
    .query(`INSERT INTO content_controls(control_id,problem_id,target_kind,target_ref,
      visibility,source,reason_category,actor,reason,version,created_at)
      VALUES(?,?,'problem','problem',?,'operator','privacy','operator-test','Reviewed by an operator.',?,?)`)
    .run(`CC-${id}-${version}`, id, visibility, version, new Date().toISOString());
}
const unscreened: Parameters<typeof applyPublicProblemGovernance>[5] = {
  sponsorLimit: 100,
  screen: async () => {
    throw new Error("A draft that cannot be published reached the screen");
  },
};

/** Nothing in it repeats the parent, whose boundaries are BOUNDARIES. */
const REWRITTEN = {
  statement: "A different statement.",
  falsifier: "A different falsifier.",
  motivation: "A different motivation.",
  scope: "Two-letter alphabets.",
  out_of_scope: "Longer alphabets.",
  success_criteria: "A counterexample only.",
};
for (const [text, sent] of Object.entries({ unchanged: {}, changed: REWRITTEN }))
  test(`a fork with ${text} text follows the visibility of its source until it is published (ejsx.81)`, async () => {
    const f = await fixture();
    await publishAuthoredParent(f);
    const id = await forkAs(f, FORKER, sent, `origin-${text}`);
    // Hidden after every earlier check, just before the commit.
    let hidden: ReturnType<typeof lineageState> | undefined;
    const race = beforeLineageBatch(f, () => {
      setVisibility(f, PROBLEM, "hidden");
      hidden = lineageState(f);
    });
    const between = await publishAs(f, FORKER, id, undefined, race.db);
    expect(race.happened()).toBe(true);
    expect(between.status, await between.clone().text()).toBe(409);
    expect(await between.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
    // Hidden before the request: no screen is paid for, and the answer names nothing.
    const refused = await publishAs(f, FORKER, id, unscreened);
    expect(refused.status).toBe(409);
    const answer = await refused.text();
    expect(JSON.parse(answer)).toMatchObject({
      code: "OBJECT_VERSION_CONFLICT",
      detail: "This draft cannot be published now.",
    });
    expect(answer).not.toContain(PROBLEM);
    assert.ok(hidden);
    expect(lineageState(f)).toEqual(hidden);
    setVisibility(f, PROBLEM, "visible");
    const published = await publishAs(f, FORKER, id);
    expect(published.status, await published.clone().text()).toBe(200);
  });

test("a fork of a fork follows an earlier problem as far as it repeats its words (ejsx.81)", async () => {
  const f = await fixture();
  await publishAuthoredParent(f);
  const first = await forkAs(f, FORKER, {}, "origin-first");
  expect((await publishAs(f, FORKER, first)).status).toBe(200);
  const { motivation: _inherited, ...most } = REWRITTEN;
  const forkOfFirst = (changed: Record<string, string>, key: string) => {
    // A sponsor creates two problems a day. These forks are from different days.
    f.sql
      .query("UPDATE problem_creation_admissions SET created_at = ?")
      .run(Date.now() - 2 * 86_400_000);
    return forkAs(f, FORKER, changed, key, first);
  };
  const same = await forkOfFirst({}, "origin-same");
  const partly = await forkOfFirst(most, "origin-partly");
  const respaced = await forkOfFirst(
    { ...REWRITTEN, statement: "Every bounded  sequence of the narrower class\nconverges." },
    "origin-respaced",
  );
  const rewritten = await forkOfFirst(REWRITTEN, "origin-rewritten");
  setVisibility(f, PROBLEM, "hidden");
  expect((await publishAs(f, FORKER, same, unscreened)).status).toBe(409);
  expect((await publishAs(f, FORKER, partly, unscreened)).status).toBe(409);
  expect((await publishAs(f, FORKER, respaced, unscreened)).status).toBe(409);
  const published = await publishAs(f, FORKER, rewritten);
  expect(published.status, await published.clone().text()).toBe(200);
});

test("a draft without a Fellow stays closed unless a sponsor changed it while forking", async () => {
  const f = await fixture();
  f.sql.query("UPDATE problems SET created_by_fellow_id=NULL WHERE id=?").run(PROBLEM);
  expect(await readProblemPublicationPreview(f.db, PROBLEM, SPONSOR)).toBeUndefined();
});

test("a fork of a text without a recorded author invents none", async () => {
  const f = await fixture();
  await publishLineageProblem(f);
  expect(storedAuthor(f, await forkAs(f, SPONSOR, {}, "unknown-author"))).toBeNull();
});

test("a paused author does not stop a fork from being published, before or after the review", async () => {
  const f = await fixture();
  const { author } = await publishAuthoredParent(f);
  const [first, second] = [
    await forkAs(f, FORKER, {}, "paused-before"),
    await forkAs(f, FORKER, {}, "paused-between"),
  ];
  const race = beforeLineageBatch(f, async () => {
    await pauseFellow(f, author.fellow_id);
  });
  const between = await publishAs(f, FORKER, second, undefined, race.db);
  expect(race.happened()).toBe(true);
  expect(between.status, await between.clone().text()).toBe(200);
  const before = await publishAs(f, FORKER, first);
  expect(before.status, await before.clone().text()).toBe(200);
});

test("a Fellow's own draft still needs its active author, also when the problem is a fork", async () => {
  const f = await fixture();
  await publishAuthoredParent(f);
  const id = await forkAs(f, SPONSOR, {}, "own-version");
  // The draft now holds a version that a Fellow wrote in its own session.
  const command = await reviewedStatementRevisionFixture(
    f.db,
    SPONSOR,
    id,
    {
      statement: "A Fellow's own formulation of the fork.",
      falsifier: "A counterexample to that formulation.",
      motivation: "Write it anew.",
      ...BOUNDARIES,
    } as Parameters<typeof reviewedStatementRevisionFixture>[3],
    "own-version-proposal",
  );
  const accepted = await acceptPrivateStatementProposal(
    f.db,
    id,
    SPONSOR,
    command,
    "own-version-accept",
  );
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  const preview = await readProblemPublicationPreview(f.db, id, SPONSOR);
  assert.ok(preview?.scientific_author?.session_id);
  await pauseFellow(f, preview.scientific_author.fellow_id);
  expect(await readProblemPublicationPreview(f.db, id, SPONSOR)).toBeUndefined();
});

test("a fork is submitted by its sponsor, and a Fellow's draft by its Fellow", async () => {
  const f = await fixture();
  const submissions: { submittedBySponsor: boolean | undefined; reserved: unknown }[] = [];
  const screening = {
    sponsorLimit: 100,
    screen: async (_revision: unknown, _publication: unknown, submittedBySponsor?: boolean) => {
      submissions.push({
        submittedBySponsor,
        reserved: f.sql
          .query(
            "SELECT fellow_id,sponsor_id FROM public_write_attempt_reservations WHERE status='reserved'",
          )
          .get(),
      });
      return new Response(null, { status: 503 });
    },
  };
  f.sql.query("UPDATE problems SET created_by_fellow_id=? WHERE id=?").run(FELLOW, PROBLEM);
  expect((await publishAs(f, SPONSOR, PROBLEM, screening)).status).toBe(503);
  const { author } = await publishAuthoredParent(f);
  const id = await forkAs(f, FORKER, {}, "submission");
  expect((await publishAs(f, FORKER, id, screening)).status).toBe(503);
  expect(author.fellow_id).not.toBe(FELLOW);
  expect(submissions).toEqual([
    { submittedBySponsor: false, reserved: { fellow_id: FELLOW, sponsor_id: SPONSOR } },
    {
      submittedBySponsor: true,
      reserved: { fellow_id: `sponsor:${FORKER}`, sponsor_id: FORKER },
    },
  ]);
});
