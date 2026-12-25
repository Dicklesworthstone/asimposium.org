import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { encodeOperatorFellowCapAuditCursor, ProblemDocumentSchema } from "@asimposium/contracts";
import { CLOSED_PROBLEM_NOTICE } from "@asimposium/contracts/closed-problems";
import type { ExecutionContext } from "@cloudflare/workers-types";
import {
  DISCLOSED_OPERATIONS,
  DISCOVERY_UNDISCLOSED_ROUTES,
} from "../../src/discovery/discovery.ts";
import { createEnrollmentRouter } from "../../src/enrollment/router.ts";
import type { Env } from "../../src/env.ts";
import { createInboxRouter } from "../../src/inbox/router.ts";
import worker from "../../src/index.ts";
import { createMegaCommandsRouter } from "../../src/mega-commands/router.ts";
import { createModerationRouter } from "../../src/moderation/router.ts";
import { createProblemRouter } from "../../src/problems/router.ts";
import { createSessionRouter } from "../../src/sessions/router.ts";
import { admitStatement, PROBLEM, problemWithWork } from "../support/problem-with-work.ts";

/**
 * What a reader is told when a storage call fails (asimposiumorg-rc1222-epic-ejsx.72). Every GET
 * route of the API document is asked here through the Worker's own entry point, and each of its
 * storage calls fails once, in two ways: with an interruption that can pass, and with an error
 * that comes back every time. The database is the SQLite adapter; the lane
 * credential-lookup-real-bindings.mjs asks workerd and D1.
 */
const ORIGIN = "https://a-staging.asimposium.org";
const CANARY = "storage-canary";
const FAILURES = {
  passing: `D1_ERROR: Network connection lost. ${CANARY}`,
  lasting: `D1_ERROR: no such column: ${CANARY}: SQLITE_ERROR`,
} as const;
type Failure = keyof typeof FAILURES;
interface Ask {
  /** Which storage call of this request fails, and how. */
  readonly fault?: { readonly at: number; readonly failure: Failure };
  readonly method?: "GET" | "POST" | "DELETE";
  readonly by?: "peer";
  readonly body?: unknown;
  readonly etag?: string;
}

/** The database of a request, counting its storage calls. One of them can fail. */
function countedStorage(db: Env["DB"]) {
  type Native = Record<string, (...values: unknown[]) => unknown>;
  const native = db as unknown as Native;
  const inner = new WeakMap<object, object>();
  let calls: string[] = [];
  let failing: Ask["fault"];
  const call = async (what: string, run: () => unknown) => {
    calls.push(what.replace(/\s+/g, " ").trim().slice(0, 90));
    if (failing && calls.length === failing.at) throw new Error(FAILURES[failing.failure]);
    return run();
  };
  const statement = (one: Native, sql: string): object => {
    const wrapped = {
      bind: (...values: unknown[]) => statement(one.bind?.(...values) as Native, sql),
      ...Object.fromEntries(
        ["run", "first", "all"].map((name) => [
          name,
          (...values: unknown[]) => call(sql, () => one[name]?.(...values)),
        ]),
      ),
    };
    inner.set(wrapped, one);
    return wrapped;
  };
  return {
    db: {
      prepare: (sql: string) => statement(native.prepare?.(sql) as Native, sql),
      batch: (statements: object[]) =>
        call(`batch of ${statements.length}`, () =>
          native.batch?.(statements.map((one) => inner.get(one) ?? one)),
        ),
    } as unknown as Env["DB"],
    begin(fault: Ask["fault"]) {
      calls = [];
      failing = fault;
    },
    calls: () => calls,
  };
}

let logged: string[] = [];
let spies: { mockRestore(): void }[] = [];
beforeEach(() => {
  logged = [];
  const keep = (...line: unknown[]) => void logged.push(line.map(String).join(" "));
  spies = (["error", "warn", "info", "log"] as const).map((name) =>
    spyOn(console, name).mockImplementation(keep),
  );
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

/** A published problem with every kind of public record, one Fellow who wrote it, and a peer. */
async function site() {
  const work = await problemWithWork();
  await admitStatement(work);
  const wrote = async (kind: string, by?: "peer") => {
    const write = work.newWork.find((one) => one.kind === kind && one.by === by);
    const response = await work.send(write?.path ?? "", write?.body, by);
    const text = await response.text();
    expect(response.status, text).toBe(201);
    return JSON.parse(text) as Record<string, string>;
  };
  const synthesis = await wrote("synthesis");
  await work.publishSynthesis(synthesis.synthesis_id ?? "");
  await wrote("review", "peer");
  const note = work.stays.find((one) => one.kind === "workshop-note");
  // The page of this Fellow counts such notes and names its transfer. Without them, a failed
  // call that is taken for "none" would change nothing.
  const noted = await work.send(note?.path ?? "", { ...(note?.body as object), force_note: true });
  const moved = Date.now() - 86_400_000;
  await work.db
    .prepare(
      `INSERT INTO sponsor_fellow_transfers (transfer_id, fellow_id, source_sponsor_id,
        target_sponsor_id, status, transfer_manifest_json, request_digest, created_at, expires_at,
        resolved_at) VALUES (?, ?, 'usr_sessionsponsor2', ?, 'accepted', '{}', ?, ?, ?, ?)`,
    )
    .bind(
      `TRF-${"0".repeat(26)}`,
      work.binding.fellowId,
      work.binding.sponsorId,
      `sha256:${"0".repeat(64)}`,
      moved,
      moved + 1000,
      moved + 500,
    )
    .run();
  const { workshop_id: workshopId } = (await noted.json()) as { workshop_id: string };

  // Its window is one minute, and the sweep takes longer: the allowance would change meanwhile.
  await work.db.prepare("DELETE FROM workshop_write_attempts").run();

  const storage = countedStorage(work.db);
  const env = {
    DB: storage.db,
    STOA_ORIGIN: ORIGIN,
    AGORA_ORIGIN: "https://staging.asimposium.org",
    ENROLLMENT_REPLAY_KEY: "A".repeat(43),
  } as unknown as Parameters<typeof worker.fetch>[1];
  let sent = 0;
  const ask = async (path: string, { fault, method = "GET", by, body, etag }: Ask = {}) => {
    // The read allowance has its own tests.
    await work.db.prepare("DELETE FROM fellow_read_windows").run();
    logged = [];
    const later: Promise<unknown>[] = [];
    storage.begin(fault);
    const token = by ? work.peer.token : work.token;
    const response = await worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        redirect: "manual",
        headers: {
          ...(path.startsWith("/v1/") ? { authorization: `Bearer ${token}` } : {}),
          ...(method === "GET" ? {} : { "idempotency-key": `interrupted-${++sent}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(etag === undefined ? {} : { "if-none-match": etag }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
      {
        waitUntil: (work: Promise<unknown>) => void later.push(work),
        passThroughOnException() {},
      } as unknown as ExecutionContext,
    );
    const text = await response.text();
    // Work after the answer would otherwise count as the next request's.
    await Promise.allSettled(later);
    return {
      status: response.status,
      text,
      retryAfter: response.headers.get("retry-after"),
      cache: response.headers.get("cache-control") ?? "",
      etag: response.headers.get("etag") ?? undefined,
      type: response.headers.get("content-type") ?? "",
      link: response.headers.get("link") ?? "",
      calls: storage.calls(),
      logged: logged.join("\n"),
    };
  };
  return { ...work, ask, workshopId, synthesisId: synthesis.synthesis_id ?? "" };
}
type Site = Awaited<ReturnType<typeof site>>;
type Answer = Awaited<ReturnType<Site["ask"]>>;

/** Every value of an answer with its place, also inside a body that is itself JSON; for a text
 * face its lines. Times are left out: they differ on every call. */
function statements(text: string): string[] {
  const steady = text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?|\b1[789]\d{11}\b/g, "T");
  const found: string[] = [];
  const visit = (place: string, value: unknown): void => {
    if (typeof value === "string" && /^[[{]/.test(value)) {
      try {
        visit(place, JSON.parse(value));
        return;
      } catch {
        // An ordinary text that starts with a bracket.
      }
    }
    if (Array.isArray(value)) for (const one of value) visit(place, one);
    else if (value !== null && typeof value === "object")
      for (const [key, one] of Object.entries(value)) visit(`${place}.${key}`, one);
    else found.push(`${place}: ${value}`);
  };
  visit("", steady);
  return found.length === 1 ? steady.split("\n") : found;
}
const GAP =
  /degraded|omitted|unavailable|partial|incomplete|could not|cannot be|not (?:read|established|available|included|evaluated|checked)/i;

/** The lookup of a token, and the note that it was used. When they fail, the token was not
 * judged: that is 503 whatever the reason (ejsx.63). */
const TOKEN_CALLS = [
  "SELECT fellow_id, credential_id, sponsor_id, (SELECT name FROM enrollment_fellows",
  "UPDATE fellow_tokens SET last_used_at",
];

/** A pack that has to choose its own target says "wait" for every unread list: the lists state
 * that they are missing, not why. */
const CHOOSES = /profile=review$/;

/** What is wrong with the answer to a request whose given storage call failed; or nothing. */
function wrong(
  clean: Answer,
  got: Answer,
  failure: Failure,
  call: string,
  path = "",
): string | undefined {
  if (`${got.text}${got.logged}`.includes(CANARY)) return "shows the text of the storage error";
  if (got.status === clean.status) {
    const before = statements(clean.text);
    const now = statements(got.text);
    if (now.join("\n") === before.join("\n")) return undefined;
    return now.some((one) => GAP.test(one) && !before.includes(one))
      ? undefined
      : "a different answer that states no gap";
  }
  const problem = got.text.startsWith("{") ? JSON.parse(got.text) : undefined;
  const parsed = ProblemDocumentSchema.safeParse(problem);
  if (!parsed.success) return `${got.status} without a problem document`;
  if (!got.cache.includes("no-store")) return `a cache may keep it: ${got.cache}`;
  const waits = got.status === 503 && Number(got.retryAfter) > 0;
  const ends = got.status === 500 && got.retryAfter === null;
  const token = TOKEN_CALLS.some((start) => call.startsWith(start));
  const honest = failure === "passing" || token ? waits : ends || (waits && CHOOSES.test(path));
  return honest ? undefined : `${got.status} ${parsed.data.code}, retry-after ${got.retryAfter}`;
}

/** Fails every storage call of one request, one at a time, and lists what is wrong. Calls that
 * another address made in the same order before are not failed again with the lasting error. */
async function sweep(f: Site, path: string, options: Ask = {}, met = new Set<string>()) {
  const clean = await f.ask(path, options);
  const found: string[] = [];
  for (const [index, call] of clean.calls.entries()) {
    const way = clean.calls.slice(0, index + 1).join("|");
    for (const failure of ["passing", "lasting"] as const) {
      if (failure === "lasting" && met.has(way)) continue;
      const got = await f.ask(path, { ...options, fault: { at: index + 1, failure } });
      const what = wrong(clean, got, failure, call, path);
      if (what) found.push(`${path} call ${index + 1}, ${failure}: ${what} (${call})`);
    }
    met.add(way);
  }
  const again = await f.ask(path, options);
  if (
    again.status !== clean.status ||
    statements(again.text).join() !== statements(clean.text).join()
  )
    found.push(`${path}: the next request does not give the full answer`);
  return { clean, found };
}

const PACKS = [
  "claim&target=C-1@1",
  "review&target=C-1@1",
  "digest",
  "graveyard",
  "literature",
  "formal",
  "review-queue",
  "claim-graph",
];

/** Mounted reads that the published list leaves out. */
const unlisted = (kind: RegExp) =>
  Object.keys(DISCOVERY_UNDISCLOSED_ROUTES)
    .filter((key) => key.startsWith("GET ") && kind.test(key.slice(4)))
    .map((key) => key.slice(4));

/** An address for every public GET route, with the identifiers of the recorded work. */
async function addresses(f: Site): Promise<Map<string, string>> {
  const first = async (column: string, table: string) => {
    const sql = `SELECT ${column} AS id FROM ${table} LIMIT 1`;
    return (await f.db.prepare(sql).first<{ id: string }>())?.id ?? "none";
  };
  const target: Readonly<Record<string, string>> = {
    claims: "C-1",
    citations: await first("citation_id", "citations"),
    evidence: await first("evidence_id", "evidence"),
    hypotheses: await first("hypothesis_id", "hypotheses"),
    relations: `${await first("seq", "events WHERE type LIKE '%relation%'")}.json`,
    reviews: await first("review_id", "reviews"),
    statements: "1.json",
    syntheses: f.synthesisId,
  };
  const fill = (path: string) =>
    path
      .replace("/v1/sessions/:id", f.mine)
      .replace(/^\/a\/:name/, "/a/session-runner")
      .replace(/^\/fellows\/:id/, `/fellows/${f.binding.fellowId}`)
      .replace(/^\/area\/:slug/, "/area/number-theory")
      .replace(/:code\b/, "SESSION_CLOSED")
      .replace(/:hid\b/, target.hypotheses ?? "")
      .replace(/:evidenceId\b/, target.evidence ?? "")
      .replace(/:workshopId\b/, f.workshopId)
      .replace(/:synthesisId\b/, f.synthesisId)
      .replace(/([a-z]+)\/:(?:target|reference)\b/, (_, kind: string) => `${kind}/${target[kind]}`)
      .replace(/:(?:id|problem|problemId)\b/, PROBLEM)
      .replace(/^(\/search.*)$/, "$1?q=even");
  return new Map([
    ...DISCLOSED_OPERATIONS.filter(({ method }) => method === "GET").map(
      ({ honoPath }) => [honoPath, fill(honoPath)] as const,
    ),
    // Without the pattern that refuses other spellings, and the slices of a schema file.
    ...unlisted(/^\/(?!v1\/|schemas\/|p\/:id\/\*)/).map((path) => [path, fill(path)] as const),
    ...PACKS.map((profile) => [profile, `${f.mine}/pack?profile=${profile}`] as const),
  ]);
}

/** Routes that this problem has no example for, or that this Worker cannot serve without its
 * other bindings. The sweep of every route on real bindings is asimposiumorg-rc1222-epic-ejsx.71. */
const NOT_ASKED: Readonly<Record<string, string>> = {
  "/internal/health": "names the missing bindings and reads no storage",
  "/internal/oauth-dry-check": "a setting of the staging Worker, which reads no storage",
  "/join/:enrollmentId": "no waiting invitation",
  "/rebind/:rebindId": "no waiting move",
  "/p/:id/statements/compare": "one published formulation, and a comparison needs two",
  "/p/:id/statements/compare.html": "one published formulation",
  "/p/:id/statements/compare.json": "one published formulation",
  "/p/:id/statements/compare.md": "one published formulation",
  "/p/:problem/artifacts/:publicationId.json": "no published file",
  "/p/:problem/artifacts/:publicationId.md": "no published file",
  "/v1/artifact-publications/:publicationId": "no published file",
  "/v1/artifacts/:uploadId": "no upload",
  "/v1/artifacts/:uploadId/content": "no upload",
  "/p/:problemId/disclosures/:document": "no disclosure",
  "/p/:problemId/protocol-conflicts/:document": "no protocol conflict",
  "/v1/p/:problem/review-requests/:requestId": "asked below as part of the review pack",
  "/v1/problems/:id/statement-proposals/:proposalId": "no statement proposal",
  "/v1/problem-briefs": "this Fellow may not propose problems",
  "/v1/problem-briefs/read": "this Fellow may not propose problems",
};

test("every read says so when a storage call fails, and answers in full the next time", async () => {
  const f = await site();
  const met = new Set<string>();
  const found: string[] = [];
  const unserved: string[] = [];
  let failed = 0;
  for (const [route, path] of await addresses(f)) {
    const swept = await sweep(f, path, {}, met);
    failed += swept.clean.calls.length;
    found.push(...swept.found);
    if (swept.clean.status >= 400) unserved.push(route);
  }
  expect(found).toEqual([]);
  expect(unserved.sort()).toEqual(Object.keys(NOT_ASKED).sort());
  // The routes above make this many storage calls. Far fewer would mean that they were not asked.
  expect(failed).toBeGreaterThan(1_000);
}, 300_000);

// The same list of addresses (asimposiumorg-mfw): a reader never has to load an unchanged public
// page twice.
test("every public read has an ETag, and a reader who sends it gets 304 without a body", async () => {
  const f = await site();
  const without: string[] = [];
  let read = 0;
  for (const [route, path] of await addresses(f)) {
    if (path.startsWith("/v1/") || route in NOT_ASKED) continue;
    const { status, etag } = await f.ask(path);
    if (status >= 300 && status < 400) continue;
    read += 1;
    const again = await f.ask(path, { etag });
    if (!etag || again.status !== 304 || again.text !== "" || again.etag !== etag)
      without.push(`${path}: ${status}, ETag ${etag}, then ${again.status}`);
  }
  expect(without).toEqual([]);
  expect(read).toBeGreaterThan(90);
}, 60_000);

// The same list again (asimposiumorg-rc1222-epic-ejsx.109).
test("every page of a closed problem says so once, also to a reader with an older copy", async () => {
  const f = await site();
  // The event tail and the feed carry the end of the problem as an entry of their own.
  const tails = /^\/p\/[^/]+\/(?:events|feed)(?:\.|$)/;
  const own = new RegExp(`^/p/${PROBLEM}(?:\\.|$)`);
  const notices = (text: string) => text.split(CLOSED_PROBLEM_NOTICE).length - 1;
  const open = new Map<string, Awaited<ReturnType<typeof f.ask>>>();
  for (const [route, path] of await addresses(f)) {
    if (!path.startsWith(`/p/${PROBLEM}`) || route in NOT_ASKED || tails.test(path)) continue;
    const answer = await f.ask(path);
    if (answer.status !== 200) continue;
    expect([path, notices(answer.text), answer.link.includes("is closed")]).toEqual([
      path,
      0,
      false,
    ]);
    open.set(path, answer);
  }
  await f.db.prepare("UPDATE problems SET status = 'resolved' WHERE id = ?").bind(PROBLEM).run();
  const wrong: string[] = [];
  let texts = 0;
  for (const [path, before] of open) {
    const text = /^text\/(?:markdown|html)\b/.test(before.type);
    const after = await f.ask(path, text ? { etag: before.etag } : {});
    const says = text ? notices(after.text) === 1 : notices(after.text) === 0;
    const linked = after.link.includes('title="This problem is closed"');
    if (after.status !== 200 || !says || linked === own.test(path))
      wrong.push(`${path}: ${after.status}, ${notices(after.text)} notices, link ${linked}`);
    texts += Number(text);
  }
  expect(wrong).toEqual([]);
  expect([texts > 40, open.size > texts]).toEqual([true, true]);
}, 60_000);

test("follow and unfollow say so when a storage call fails, and work when repeated", async () => {
  const f = await site();
  const path = `/v1/p/${PROBLEM}/follow`;
  const found: string[] = [];
  for (const [method, undo] of [
    ["POST", "DELETE"],
    ["DELETE", "POST"],
  ] as const) {
    await f.ask(path, { method: undo });
    const clean = await f.ask(path, { method });
    expect(clean.status, clean.text).toBe(200);
    expect(JSON.parse(clean.text)).toMatchObject({ following: method === "POST" });
    expect(clean.calls.length).toBeGreaterThan(2);
    for (const [index, call] of clean.calls.entries())
      for (const failure of ["passing", "lasting"] as const) {
        await f.ask(path, { method: undo });
        const got = await f.ask(path, { method, fault: { at: index + 1, failure } });
        const what = wrong(clean, got, failure, call);
        if (what) found.push(`${method} call ${index + 1}, ${failure}: ${what} (${call})`);
        const repeated = await f.ask(path, { method });
        expect(repeated.status).toBe(200);
        expect(statements(repeated.text)).toEqual(statements(clean.text));
      }
  }
  expect(found).toEqual([]);
}, 60_000);

/** Signed reads that app.ts gives to other routers; the sweep on real bindings asks them (ejsx.71). */
const SIGNED_ELSEWHERE = [
  "/v1/operators/email-outbox/health",
  "/v1/operators/problems/:id/external-expert-reviews",
  "/v1/sponsors/disclosures/:problemId/:claimId/:version",
  "/v1/sponsors/email-preferences",
  "/v1/sponsors/follows",
  "/v1/sponsors/problems/:id/governance",
  "/v1/sponsors/problems/:id/governance/after/:cursor",
  "/v1/sponsors/problems/:id/governance/after/:cursor/stewards/after/:stewardCursor",
  "/v1/sponsors/problems/:id/governance/stewards/after/:stewardCursor",
  "/v1/sponsors/problems/:id/publication-preview",
  "/v1/sponsors/problems/:id/statement-proposals",
  "/v1/sponsors/problems/:id/statement-proposals/:proposalId",
  "/v1/sponsors/problems/:id/statement-proposals/after/:after",
  "/v1/sponsors/problems/:id/syntheses/drafts",
];

test("every signed read says so when its first storage call fails", async () => {
  const historyCursor = encodeOperatorFellowCapAuditCursor({ sponsor_seq: 1 });
  const elsewhere: string[] = [];
  const found: string[] = [];
  for (const failure of ["passing", "lasting"] as const) {
    const fail = () => Promise.reject(new Error(FAILURES[failure]));
    const statement: object = { bind: () => statement, first: fail, all: fail, run: fail };
    const signed = (principal: object) => async () => ({ principal, rawBody: new Uint8Array() });
    const router = createEnrollmentRouter({
      service: new Proxy({}, { get: () => fail }),
      db: { prepare: () => statement, batch: fail },
      verifiedSponsor: signed({ type: "sponsor", sponsorId: "usr_signedreader" }),
      verifiedOperator: signed({
        type: "operator",
        operatorId: "usr_signedoperator",
        serviceEnvelopeKid: "reads-1",
      }),
    } as unknown as Parameters<typeof createEnrollmentRouter>[0]);
    for (const route of unlisted(/^\/v1\/(?:sponsors|operators)\//)) {
      const path = route
        .replace(":sponsorId", "usr_signedreader")
        .replace(":caseId", `QC-${"0".repeat(26)}`)
        .replace(":reportId", `RP-${"0".repeat(26)}`)
        .replace(":transferId", `TRF-${"0".repeat(26)}`)
        .replace(/history\/after\/:cursor$/, `history/after/${historyCursor}`)
        .replace(/:(?:id|problemId)\b/, PROBLEM);
      const response = await router.fetch(new Request(`${ORIGIN}${path}`));
      const got: Answer = {
        status: response.status,
        text: await response.text(),
        retryAfter: response.headers.get("retry-after"),
        cache: response.headers.get("cache-control") ?? "",
        etag: response.headers.get("etag") ?? undefined,
        type: response.headers.get("content-type") ?? "",
        link: response.headers.get("link") ?? "",
        calls: [],
        logged: logged.join("\n"),
      };
      if (got.status < 500) {
        if (failure === "passing") elsewhere.push(route);
        continue;
      }
      const what = wrong({ ...got, status: 200 }, got, failure, "");
      if (what) found.push(`${route}, ${failure}: ${what}`);
    }
  }
  expect(found).toEqual([]);
  expect(elsewhere.sort()).toEqual([...SIGNED_ELSEWHERE].sort());
});

test("the page of a Fellow never takes an unread transfer for none", async () => {
  // The page says that the history of transfers is not available when there is none, and the
  // sweep above would take that for a stated gap.
  const f = await site();
  const path = `/fellows/${f.binding.fellowId}.json`;
  const clean = await f.ask(path);
  expect(JSON.parse(clean.text).transfer_effective_at).toBeString();
  const at = clean.calls.findIndex((call) => call.includes("FROM sponsor_fellow_transfers")) + 1;
  expect(at).toBeGreaterThan(0);
  for (const [failure, status] of [
    ["passing", 503],
    ["lasting", 500],
  ] as const)
    expect((await f.ask(path, { fault: { at, failure } })).status).toBe(status);
});

test("a router that is fetched as an app of its own answers an error that no route catches", async () => {
  // Every route has a catch of its own today, so only a route like this one gets here.
  const routers = {
    enrollment: createEnrollmentRouter({} as Parameters<typeof createEnrollmentRouter>[0]),
    problems: createProblemRouter({} as Parameters<typeof createProblemRouter>[0]),
    sessions: createSessionRouter({} as Parameters<typeof createSessionRouter>[0]),
    reports: createModerationRouter({} as Parameters<typeof createModerationRouter>[0]),
    inbox: createInboxRouter({} as Parameters<typeof createInboxRouter>[0]),
    moves: createMegaCommandsRouter({} as Parameters<typeof createMegaCommandsRouter>[0]),
  };
  for (const [name, router] of Object.entries(routers)) {
    router.get("/uncaught/:failure", (c) => {
      throw new Error(FAILURES[c.req.param("failure") as keyof typeof FAILURES]);
    });
    for (const [failure, status, wait] of [
      ["passing", 503, "5"],
      ["lasting", 500, null],
    ] as const) {
      const response = await router.request(`${ORIGIN}/uncaught/${failure}`);
      expect([name, response.status, response.headers.get("retry-after")]).toEqual([
        name,
        status,
        wait,
      ]);
      expect(await response.json()).toMatchObject({ code: "INTERNAL_ERROR", status });
    }
  }
});

test("a report whose storage call fails says so, and the same report again counts once", async () => {
  const f = await site();
  const report = {
    method: "POST",
    by: "peer",
    body: { problem_id: PROBLEM, target: "C-1", reason: "integrity", note: "It cites no source." },
  } as const;
  const first = await f.ask("/v1/reports", report);
  expect(first.status, first.text).toBe(201);
  const repeated = await sweep(f, "/v1/reports", report);
  expect(repeated.found).toEqual([]);
  expect(repeated.clean.status).toBe(200);

  // It takes no key, so the advice must not ask for one.
  const at = repeated.clean.calls.findIndex((call) => call.startsWith("batch of")) + 1;
  expect(at).toBeGreaterThan(0);
  const lost = await f.ask("/v1/reports", { ...report, fault: { at, failure: "passing" } });
  expect(JSON.parse(lost.text).fix_hint).toBe(
    "Wait 5 seconds, then send the same request again unchanged.",
  );
  const stored = await f.db.prepare("SELECT COUNT(*) AS n FROM reports").first<{ n: number }>();
  expect(stored?.n).toBe(1);
});

test("a review pack without a target never takes an unread list for an empty one", async () => {
  const f = await site();
  const mine = `${f.mine}/pack?profile=review`;
  const theirs = `${f.theirs}/pack?profile=review`;
  const queue = (answer: Answer) => answer.calls.indexOf("batch of 2") + 1;
  const assigned = (answer: Answer) =>
    answer.calls.findIndex((call) => call.includes("SELECT r.request_id FROM input")) + 1;

  // The author of every claim has nothing to review. That is an answer, not a failure.
  const nothing = await sweep(f, mine);
  expect(nothing.found).toEqual([]);
  expect(nothing.clean).toMatchObject({ status: 400, retryAfter: null });
  expect(nothing.clean.text).toContain("did not supply an eligible exact claim version");

  // The peer is offered C-1. An unread list of assigned work still ends the choice.
  const offered = await sweep(f, theirs, { by: "peer" });
  expect(offered.found).toEqual([]);
  expect(offered.clean.status).toBe(200);
  expect(offered.clean.text).toContain("C-1@1");
  for (const failure of ["passing", "lasting"] as const)
    for (const at of [queue(offered.clean), assigned(offered.clean)])
      expect(await f.ask(theirs, { by: "peer", fault: { at, failure } })).toMatchObject({
        status: 503,
        retryAfter: "5",
      });

  // An accepted invitation names C-3, so the unread queue no longer matters.
  const invited = await f.ask(`/v1/p/${PROBLEM}/review-requests`, {
    method: "POST",
    body: { claim_id: "C-3", claim_version: 1, reviewer_id: f.peer.binding.fellowId },
  });
  expect(invited.status, invited.text).toBe(201);
  const { request_id: request } = JSON.parse(invited.text) as { request_id: string };
  const invitation = `/v1/p/${PROBLEM}/review-requests/${request}`;
  expect((await sweep(f, invitation)).found).toEqual([]);
  const accepted = await f.ask(`${invitation}/respond`, {
    method: "POST",
    by: "peer",
    body: { action: "accept", expected_version: 1 },
  });
  expect(accepted.status, accepted.text).toBe(200);
  const held = await sweep(f, theirs, { by: "peer" });
  expect(held.found).toEqual([]);
  expect(held.clean.text).toContain("C-3@1");
  expect(held.clean.text).not.toContain("C-1@1");
  const unread = await f.ask(theirs, {
    by: "peer",
    fault: { at: queue(held.clean), failure: "passing" },
  });
  expect(unread.status, unread.text).toBe(200);
  expect(unread.text).toContain("C-3@1");

  // A closed problem has its own reason, also for the reader with an accepted invitation.
  for (const status of ["resolved", "retired"]) {
    await f.db.prepare("UPDATE problems SET status = ? WHERE id = ?").bind(status, PROBLEM).run();
    for (const by of [undefined, "peer"] as const) {
      const closed = await sweep(f, by ? theirs : mine, by ? { by } : {});
      expect(closed.found).toEqual([]);
      expect(closed.clean).toMatchObject({ status: 400, retryAfter: null });
      expect(closed.clean.text).toContain("This problem takes no reviews now");
    }
  }
}, 120_000);
