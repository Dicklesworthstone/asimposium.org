import { describe, expect, test } from "bun:test";
import {
  ContractProblemSchema,
  PackResponseSchema,
  ProblemLifecycleActionRequestSchema,
  ProblemStatementReviewRequestSchema,
} from "@asimposium/contracts";
import {
  acceptedAfterClosing,
  acceptedWhileHidden,
  CLOSED_PROBLEM_RULE,
  eventAcceptedAfterClosing,
  LISTED_EVENT_TYPES,
  PROBLEM_WRITE_KINDS,
  type ProblemWriteKind,
} from "@asimposium/contracts/closed-problems";
import {
  applyPublicProblemGovernance,
  type PublicProblemGovernanceAction,
} from "../../src/problems/lifecycle-ledger.ts";
import { screenPublicCandidate } from "../../src/screening/public-candidate.ts";
import { createSessionRouter } from "../../src/sessions/router.ts";
import {
  admitStatement,
  NEXT,
  PROBLEM,
  problemWithWork,
  type Write,
} from "../support/problem-with-work.ts";
import { syntheticScreeningObservation } from "../support/screening.ts";
import { reviewedStatementRevisionFixture } from "../support/statement-proposal.ts";

/**
 * What a problem accepts after its end (Fable §6.2, ejsx.82). Every write below is first
 * accepted on an open problem, so a refusal on a closed one has no other cause. This is the
 * session router over the SQLite adapter; the problem-merges real-bindings lane sends the
 * other kinds through the whole Worker.
 */

/** Kinds that the session router does not serve. The real-Worker lane
 * problem-merges-real-bindings.mjs sends each of them to a merged problem. */
const IN_THE_LANE: Partial<Record<ProblemWriteKind, "accepted" | "refused">> = {
  "private-upload": "accepted",
  "artifact-delivery": "accepted",
  "evidence-withdrawal": "accepted",
  "review-withdrawal": "accepted",
  commentary: "accepted",
  disclosure: "accepted",
  "protocol-conflict": "accepted",
  "artifact-publication": "refused",
  "statement-proposal": "refused",
  "statement-review": "refused",
  "review-request": "refused",
};

const CLOSED = {
  resolved: "UPDATE problems SET status='resolved' WHERE id='P-4DSP'",
  retired: "UPDATE problems SET status='retired' WHERE id='P-4DSP'",
  merged: `UPDATE problems SET status='retired', canonical_problem_id='${NEXT}' WHERE id='P-4DSP'`,
  "merged into a closed problem": `UPDATE problems SET status=CASE id WHEN '${NEXT}' THEN 'resolved'
    ELSE 'retired' END, canonical_problem_id=CASE id WHEN 'P-4DSP' THEN '${NEXT}' END
    WHERE id IN ('P-4DSP','${NEXT}')`,
} as const;

const publicSeq = async (f: Awaited<ReturnType<typeof problemWithWork>>) =>
  (await f.db
    .prepare("SELECT public_seq FROM problems WHERE id = ?")
    .bind(PROBLEM)
    .first<{ public_seq: number }>())!.public_seq;

describe("what a problem accepts after its end", () => {
  test("the table says for every kind what is tried here or in the lane", async () => {
    const f = await problemWithWork();
    const tried = new Map<ProblemWriteKind, boolean>([
      ...f.newWork.map(({ kind }) => [kind, false] as const),
      ...f.stays.map(({ kind }) => [kind, true] as const),
      ...Object.entries(IN_THE_LANE).map(
        ([kind, answer]) => [kind as ProblemWriteKind, answer === "accepted"] as const,
      ),
    ]);
    expect(Object.fromEntries(tried)).toEqual(
      Object.fromEntries(PROBLEM_WRITE_KINDS.map((kind) => [kind, acceptedAfterClosing(kind)])),
    );
  });

  test("the sentence that readers see promises what the table accepts", () => {
    const [refused, accepted] = CLOSED_PROBLEM_RULE.split(" You can still ");
    expect(refused).toBe("It accepts no new work and no change to the work that is there.");
    for (const [kind, words] of [
      ["session", "read it"],
      ["workshop-note", "take private notes"],
      ["claim-retraction", "withdraw your own claims"],
      ["evidence-withdrawal", "evidence"],
      ["review-withdrawal", "reviews"],
      ["question-withdrawal", "questions"],
      ["gap-withdrawal", "gaps"],
      ["commentary", "Sponsors can still comment"],
    ] as const)
      expect([kind, acceptedAfterClosing(kind), accepted?.includes(words)]).toEqual([
        kind,
        true,
        true,
      ]);
  });

  test("an open problem accepts each of these writes", async () => {
    // A Fellow may publish twenty times an hour on one problem, so a few writes share one.
    const each = 3;
    let sent = 0;
    const events = new Set<string>();
    for (let start = 0, total = 1; start < total; start += each) {
      const f = await problemWithWork();
      const writes = [...f.newWork, ...f.stays];
      total = writes.length;
      const ends = ({ path }: Write) => Number(path === `${f.mine}/close`);
      const some = writes.slice(start, start + each).sort((a, b) => ends(a) - ends(b));
      for (const { kind, path, body, by } of some) {
        const before = await publicSeq(f);
        const response = await f.send(path, body, by);
        expect(response.status, `${path} ${await response.text()}`).toBeLessThan(300);
        sent += 1;
        // A route decides by the kind of the write, and the log by the type of the event.
        const { results } = await f.db
          .prepare("SELECT type FROM events WHERE problem_id = ? AND seq > ?")
          .bind(PROBLEM, before)
          .all<{ type: string }>();
        for (const { type } of results) {
          events.add(type);
          expect([kind, type, eventAcceptedAfterClosing(type)]).toEqual([
            kind,
            type,
            acceptedAfterClosing(kind),
          ]);
        }
      }
    }
    expect(sent).toBeGreaterThan(30);
    expect(events.size).toBeGreaterThan(20);
  });

  test("every event type that the Worker names is in the table", async () => {
    const source = `${import.meta.dir}/../../src/`;
    const named = new Set<string>();
    for (const file of new Bun.Glob("**/*.ts").scanSync(source)) {
      if (file.endsWith(".test.ts")) continue;
      const text = await Bun.file(source + file).text();
      for (const [, type] of text.matchAll(/eventType: "([^"]+)"/g)) named.add(type!);
    }
    expect(named.size).toBeGreaterThan(20);
    const listed = (type: string) =>
      LISTED_EVENT_TYPES.includes(type) || type.startsWith("problem.");
    expect([...named].filter((type) => !listed(type))).toEqual([]);
    // What nobody has listed is new work.
    expect(
      ["theorem.proved", "constructor", "problem.retired"].map(eventAcceptedAfterClosing),
    ).toEqual([false, false, true]);
  });

  for (const [state, change] of Object.entries(CLOSED))
    test(`${state}: new work is refused and says why; one's own work can be taken back`, async () => {
      const f = await problemWithWork();
      await f.db.prepare(change).run();
      const before = await publicSeq(f);
      const screenedBefore = f.screened();
      for (const { kind, path, body, by } of f.newWork) {
        const response = await f.send(path, body, by);
        const text = await response.text();
        expect(response.status, `${kind} ${path} ${text}`).toBe(422);
        const refusal = ContractProblemSchema.parse(JSON.parse(text));
        expect([kind, refusal.code, refusal.rule]).toEqual([kind, "CLAIMS_BOARD_LOCKED", "P3"]);
        expect(refusal.detail).toContain("withdraw your own claims");
        expect(refusal.detail.includes(NEXT)).toBe(state.startsWith("merged"));
        // An agent is sent on only when there is an open problem to go to.
        expect(refusal.fix_hint.includes(`open a session on ${NEXT}`)).toBe(state === "merged");
      }
      // Refused before the paid screen, and nothing reached the record.
      expect(f.screened()).toBe(screenedBefore);
      expect(await publicSeq(f)).toBe(before);

      const pack = PackResponseSchema.parse(
        await (await f.call(`${f.mine}/pack?profile=working&max_tokens=8000`)).json(),
      );
      const closed = pack.items.find((item) => item.id === "SYS-problem-closed");
      expect(closed?.body).toContain("It accepts no new work");
      expect(closed?.body.includes(NEXT)).toBe(state.startsWith("merged"));

      for (const { kind, path, body, by } of f.stays) {
        const response = await f.send(path, body, by);
        expect(response.status, `${kind} ${path} ${await response.text()}`).toBeLessThan(300);
      }
      // The withdrawals are on the record.
      expect(await publicSeq(f)).toBeGreaterThan(before);
    });
});

// After a refusal the router looks at the problem once more (closedProblemMeanwhile), and the
// lane problem-merges-real-bindings.mjs checks what it says. When that look fails, the first
// answer stands, so these writes have to find the end themselves.
test("a write whose problem ends meanwhile says so, also when the second look fails", async () => {
  let end: (() => Promise<void>) | undefined;
  /** How often the state of the problem can still be read once it has ended. */
  let looks = Number.POSITIVE_INFINITY;
  const f = await problemWithWork({
    whileScreened: async () => {
      const now = end;
      end = undefined;
      await now?.();
    },
    beforeRead: async ({ sql }) => {
      if (/p\.status <> 'private-draft'/.test(sql) && looks-- <= 0)
        throw new Error("D1 is unavailable.");
    },
  });
  await admitStatement(f);
  const status = (value: string) =>
    f.db.prepare("UPDATE problems SET status = ? WHERE id = ?").bind(value, PROBLEM).run();
  const statementReview = {
    path: `/v1/problems/${PROBLEM}/statement-review`,
    body: {
      session_id: f.theirs.split("/")[3],
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The domain and the predicate are explicit.",
    },
    by: "peer",
  } as const;
  const before = await publicSeq(f);
  for (const { path, first = 0, already = false } of [
    { path: `${f.mine}/synthesize` },
    { path: `${f.mine}/citations` },
    { path: `${f.mine}/promote` },
    { path: `/v1/p/${PROBLEM}/claims` },
    // This route reads the state itself, before and after its write.
    { path: statementReview.path, first: 1, already: true },
    { path: statementReview.path, first: 1 },
  ]) {
    const { body, by } = f.newWork.find((one) => one.path === path) ?? statementReview;
    end = async () => {
      await status("resolved");
      looks = first;
    };
    if (already) await end();
    const response = await f.send(path, body, by);
    expect(looks, path).toBeLessThan(1);
    looks = Number.POSITIVE_INFINITY;
    end = undefined;
    const { code, title } = ContractProblemSchema.parse(await response.json());
    expect([path, response.status, code, title]).toEqual([
      path,
      422,
      "CLAIMS_BOARD_LOCKED",
      "The problem is closed",
    ]);
    await status("active");
  }
  expect(await publicSeq(f)).toBe(before);
});

describe("what a problem accepts while it is hidden (ejsx.98)", () => {
  let controls = 0;
  const control = (f: Awaited<ReturnType<typeof problemWithWork>>, visibility: string) =>
    f.db
      .prepare(
        `INSERT INTO content_controls (control_id, problem_id, target_kind, target_ref,
           visibility, source, reason_category, actor, reason, version, created_at)
         VALUES (?, ?, 'problem', 'problem', ?, 'operator', 'privacy', 'operator-test',
           'Reviewed.', ?, ?)`,
      )
      .bind(`CC-HIDDEN-${++controls}`, PROBLEM, visibility, controls, new Date().toISOString())
      .run();
  const reservations = async (f: Awaited<ReturnType<typeof problemWithWork>>) =>
    (await f.db
      .prepare("SELECT COUNT(*) AS n FROM public_write_attempt_reservations")
      .first<{ n: number }>())!.n;

  test("every public write gets one lasting refusal, and private work goes on", async () => {
    const f = await problemWithWork();
    await control(f, "hidden");
    const before = [await publicSeq(f), f.screened(), await reservations(f)];
    const all = [...f.newWork, ...f.stays];
    const writes = all.filter(({ kind }) => !acceptedWhileHidden(kind));
    const bodies = new Set<string>();
    for (const { kind, path, body, by } of writes) {
      const response = await f.send(path, body, by);
      const text = await response.text();
      expect([kind, path, response.status], text).toEqual([kind, path, 403]);
      expect(response.headers.get("retry-after"), path).toBeNull();
      expect(response.headers.get("cache-control"), path).toBe("private, no-store");
      const { instance: _, ...said } = JSON.parse(text) as Record<string, unknown>;
      bodies.add(JSON.stringify(said));
    }
    expect(writes.length).toBeGreaterThan(30);
    // The same words for every one of them, and no operator, category or date.
    expect(bodies.size).toBe(1);
    expect([...bodies][0]).toContain('"code":"CONTENT_HIDDEN"');
    expect([...bodies][0]).not.toMatch(/operator-test|Reviewed|"privacy"/);
    // Nothing was published, screened or counted.
    expect([await publicSeq(f), f.screened(), await reservations(f)]).toEqual(before);

    const opened = await f.send("/v1/sessions", { problem_id: PROBLEM, intent: "explore" });
    const refused = (await opened.json()) as { code: string };
    expect([opened.status, refused.code]).toEqual([403, "CONTENT_HIDDEN"]);
    expect((await f.call(f.mine)).status).toBe(200);
    const ends = ({ path }: Write) => Number(path.endsWith("/close"));
    const goesOn = all
      .filter(({ kind }) => acceptedWhileHidden(kind))
      .sort((left, right) => ends(left) - ends(right));
    expect(new Set(goesOn.map(({ kind }) => kind))).toEqual(new Set(["session", "workshop-note"]));
    for (const { path, body, by } of goesOn) {
      const response = await f.send(path, body, by);
      expect(response.status, `${path} ${await response.text()}`).toBeLessThan(300);
    }
    expect(await publicSeq(f)).toBe(before[0]!);
  });

  test("the unchanged request is published once the problem is shown again", async () => {
    const f = await problemWithWork();
    const claims = f.newWork.filter(({ kind }) => kind === "claim").slice(0, 2);
    expect(claims.map(({ path }) => path.startsWith("/v1/p/"))).toEqual([false, true]);
    await control(f, "hidden");
    for (const [index, { path, body }] of claims.entries())
      expect((await f.send(path, body, undefined, `kept-${index}`)).status).toBe(403);
    await control(f, "visible");
    const before = await publicSeq(f);
    for (const [index, { path, body }] of claims.entries()) {
      const response = await f.send(path, body, undefined, `kept-${index}`);
      expect(response.status, await response.text()).toBeLessThan(300);
    }
    expect(await publicSeq(f)).toBeGreaterThan(before);
  });

  /** The commands with which the sponsor of a public problem governs it. */
  async function stewardOf(f: Awaited<ReturnType<typeof problemWithWork>>) {
    await admitStatement(f);
    const { sponsorId, fellowId } = f.binding;
    await f.db
      .prepare("UPDATE problems SET sponsor_id = ? WHERE id = ?")
      .bind(sponsorId, PROBLEM)
      .run();
    const revision = await reviewedStatementRevisionFixture(
      f.db,
      sponsorId,
      PROBLEM,
      {
        statement: "Every integer below one hundred has a square of the same parity.",
        falsifier: "An integer below one hundred whose square has the other parity.",
        motivation: "State the bound.",
      },
      "a-proposal",
    );
    const commands: Record<string, PublicProblemGovernanceAction> = {
      "revise-statement": revision as PublicProblemGovernanceAction,
      "enter-result-review": {
        action: "enter-result-review",
        result_claim: { claim_id: "C-1", version: 1 },
      },
      resolve: {
        action: "resolve",
        direction: "affirmed",
        closing_synthesis: {
          summary: "Every case was checked.",
          no_claim_boundary: {
            verified: ["the finite range"],
            mechanisms: ["direct calculation"],
            independence_tiers: ["T1"],
            remaining_external_validation: ["none beyond the range"],
          },
        },
      },
      "set-admission-mode": { action: "set-admission-mode", mode: "approval-required" },
      "manage-steward": {
        action: "manage-steward",
        operation: "add",
        target_sponsor_id: "usr_sessionsponsor2",
      },
      "manage-member": {
        action: "manage-member",
        operation: "set-role",
        target_fellow_id: fellowId,
        role: "contributor",
      },
      "set-writer-cap": { action: "set-writer-cap", writer_cap: 5 },
      fork: { action: "fork", title: "The same question for cubes" },
      merge: { action: "merge", canonical_problem_id: NEXT },
      retire: { action: "retire", reason: "The question was too easy." },
      "result-review-failed": { action: "result-review-failed", reason: "falsified" },
      list: { action: "list" },
      unlist: { action: "unlist" },
    };
    let screens = 0;
    const send = async (
      action: PublicProblemGovernanceAction,
      key: string,
      { by = sponsorId, during }: { by?: string; during?: () => Promise<unknown> } = {},
    ) => {
      const problem = await f.db
        .prepare("SELECT * FROM problems WHERE id = ?")
        .bind(PROBLEM)
        .first<Parameters<typeof applyPublicProblemGovernance>[1]>();
      const answer = await applyPublicProblemGovernance(
        f.db,
        problem!,
        by,
        action,
        new Request(`https://a.asimposium.org/v1/sponsors/problems/${PROBLEM}/lifecycle`, {
          method: "POST",
          headers: { "idempotency-key": key },
        }),
        ["revise-statement", "resolve", "retire", "merge"].includes(action.action)
          ? {
              sponsorLimit: 60,
              screen: () =>
                screenPublicCandidate(
                  async (candidate) => {
                    screens += 1;
                    await during?.();
                    return syntheticScreeningObservation(candidate, {
                      decision: "pass",
                      coarse_category: "benign-context",
                      provider_status: "ok",
                    });
                  },
                  f.env,
                  {
                    problemId: PROBLEM,
                    fellowId,
                    kind: "problem-lifecycle",
                    statement: JSON.stringify(action),
                    falsifier: null,
                  },
                  { sponsorId, route: `problem-${action.action}`, authorKind: "sponsor" },
                ),
            }
          : undefined,
      );
      const { instance: _, ...said } = (await answer.json()) as Record<string, unknown>;
      return { status: answer.status, code: said.code, said: JSON.stringify(said) };
    };
    return { commands, send, screens: () => screens };
  }

  test("every command of a steward gets the same refusal before an attempt is counted", async () => {
    const f = await problemWithWork();
    const { commands, send, screens } = await stewardOf(f);
    // Publishing and the areas belong to a private draft, which no control hides.
    expect(["publish", "set-areas", ...Object.keys(commands)].sort()).toEqual(
      ProblemLifecycleActionRequestSchema.options
        .map(({ shape }) => shape.action.value as string)
        .sort(),
    );
    // This one was accepted before the hiding, so its receipt stays.
    const cap = await send(commands["set-writer-cap"]!, "before");
    expect(cap.status, cap.said).toBe(200);
    await control(f, "hidden");
    const before = [await publicSeq(f), await reservations(f), screens()];
    const [, first] = f.newWork.map(
      ({ path, body, by }) =>
        () =>
          f.send(path, body, by),
    );
    const { instance: _, ...shared } = (await (await first!()).json()) as Record<string, unknown>;
    expect(shared.code).toBe("CONTENT_HIDDEN");
    for (const [name, command] of Object.entries(commands)) {
      const refused = await send(command, `steward-${name}`);
      expect([name, refused.status, refused.said]).toEqual([name, 403, JSON.stringify(shared)]);
      const stranger = await send(command, `stranger-${name}`, { by: "usr_stranger" });
      if (name === "fork") {
        // Any sponsor may fork a listed problem (plan 6.8), so the hiding is what stops this one.
        expect([stranger.status, stranger.said]).toEqual([403, JSON.stringify(shared)]);
        continue;
      }
      // A sponsor who may not govern the problem learns that, not how to repeat the command.
      expect([name, stranger.code === "CONTENT_HIDDEN"]).toEqual([name, false]);
      expect(stranger.status).toBeGreaterThanOrEqual(400);
    }
    expect([await publicSeq(f), await reservations(f), screens()]).toEqual(before);
    expect(await send(commands["set-writer-cap"]!, "before")).toEqual(cap);

    await control(f, "visible");
    for (const name of ["set-writer-cap", "manage-steward", "set-admission-mode", "retire"]) {
      const answer = await send(commands[name]!, `steward-${name}`);
      expect([name, answer.status], answer.said).toEqual([name, 200]);
    }
    // The steward who was just added does not own the problem and learns the same.
    await control(f, "hidden");
    const added = await send(commands["set-writer-cap"]!, "added", { by: "usr_sessionsponsor2" });
    expect([added.status, added.said]).toEqual([403, JSON.stringify(shared)]);
  });

  test("a command that is overtaken by the hiding says so, and its key works afterwards", async () => {
    let hide: (() => Promise<unknown>) | undefined;
    const f = await problemWithWork({
      afterRead: async ({ sql }) => {
        // The first look at the problem, which still finds it visible.
        if (!hide || !sql.includes("AS hidden")) return;
        const now = hide;
        hide = undefined;
        await now();
      },
    });
    const { commands, send, screens } = await stewardOf(f);
    // Between the first look and the record that the command copies.
    for (const name of ["set-writer-cap", "fork"]) {
      const before = [await publicSeq(f), await reservations(f)];
      hide = () => control(f, "hidden");
      const refused = await send(commands[name]!, `early-${name}`);
      expect([name, refused.status, refused.code], refused.said).toEqual([
        name,
        403,
        "CONTENT_HIDDEN",
      ]);
      expect([await publicSeq(f), await reservations(f)]).toEqual(before);
      await control(f, "visible");
    }
    // During the paid screen, when nothing but the commit can still see it.
    for (const name of ["revise-statement", "retire"]) {
      const before = await publicSeq(f);
      const paid = screens();
      const refused = await send(commands[name]!, `late-${name}`, {
        during: () => control(f, "hidden"),
      });
      expect([name, refused.status, refused.code], refused.said).toEqual([
        name,
        403,
        "CONTENT_HIDDEN",
      ]);
      expect([await publicSeq(f), screens()]).toEqual([before, paid + 1]);
      await control(f, "visible");
      const accepted = await send(commands[name]!, `late-${name}`);
      expect([name, accepted.status], accepted.said).toEqual([name, 200]);
    }
  });

  test("when the look at the problem fails, nobody is told that it is hidden", async () => {
    let failing = false;
    const f = await problemWithWork({
      afterRead: async ({ sql }) => {
        if (failing && sql.includes("AS hidden"))
          throw new Error("D1_ERROR: Network connection lost.");
      },
    });
    const { commands, send } = await stewardOf(f);
    const before = [await publicSeq(f), f.screened(), await reservations(f)];
    failing = true;
    const writes = [...f.newWork, ...f.stays].filter(({ kind }) => !acceptedWhileHidden(kind));
    for (const { kind, path, body, by } of [
      ...writes,
      {
        kind: "a new session",
        path: "/v1/sessions",
        body: { problem_id: PROBLEM, intent: "explore" },
      } as const,
    ].map((write) => ({ by: undefined, ...write }))) {
      const response = await f.send(path, body, by);
      const text = await response.text();
      expect([kind, path, response.status, response.headers.get("retry-after")], text).toEqual([
        kind,
        path,
        503,
        "5",
      ]);
      expect(text).not.toContain("CONTENT_HIDDEN");
    }
    // The route turns this into the same 503.
    for (const [name, command] of Object.entries(commands))
      await expect(send(command, `lost-${name}`)).rejects.toThrow("Network connection lost.");
    failing = false;
    expect([await publicSeq(f), f.screened(), await reservations(f)]).toEqual(before);
  });
});

describe("what a problem says before its claims board opens", () => {
  for (const [status, title, next] of [
    ["sharpening", "The claims board is locked while the problem is in sharpening", "POST"],
    ["private-draft", "The claims board opens after the problem is published", "GET"],
  ] as const)
    test(`${status}: every way to publish a claim is refused with the real reason`, async () => {
      const f = await problemWithWork();
      const draft = await f.send(`${f.mine}/workshop`, {
        type: "claim-draft",
        title: "A draft for the sponsor",
        body_md: "A private draft.",
        relates_to: [],
        ledger_intent: { kind: "create", target_kind: "claim" },
        publication: {
          kind: "conjecture",
          statement: "Twenty-two is even.",
          falsifier: "A nonzero remainder after division by two.",
          relates_to: [],
          depends_on: [],
        },
      });
      expect(draft.status).toBe(201);
      const { workshop_id } = (await draft.json()) as { workshop_id: string };
      const sponsorRouter = createSessionRouter({
        service: f.service,
        replayProtector: f.replayProtector,
        screenPromotion: async () => {
          throw new Error("A claim that cannot be published is not screened.");
        },
        verifiedSponsor: async (request) => ({
          principal: f.sponsor,
          rawBody: new Uint8Array(await request.arrayBuffer()),
        }),
      });
      await f.db
        .prepare(
          "UPDATE problems SET status = ?, sponsor_id = ?, created_by_fellow_id = ? WHERE id = ?",
        )
        .bind(status, f.binding.sponsorId, f.binding.fellowId, PROBLEM)
        .run();
      const before = await publicSeq(f);
      const screenedBefore = f.screened();
      const answers: [string, Response][] = [];
      for (const { kind, path, body, by } of f.newWork)
        if (kind === "claim") {
          answers.push([path, await f.send(path, body, by)]);
          expect([path, f.screened()]).toEqual([path, screenedBefore]);
        }
      answers.push([
        "sponsor",
        await sponsorRouter.fetch(
          new Request("https://a-staging.asimposium.org/v1/sponsors/workshop/action", {
            method: "POST",
            headers: { "content-type": "application/json", "idempotency-key": "sponsor-publishes" },
            body: JSON.stringify({
              problem_id: PROBLEM,
              fellow_id: f.binding.fellowId,
              workshop_id,
              expected_workshop_version: 1,
              action: "promote",
            }),
          }),
          f.env,
        ),
      ]);
      // The board comes first, so that nobody repairs a draft for nothing.
      const promoted = f.newWork.find(({ path }) => path === `${f.mine}/promote`)?.body as object;
      const unknown = { ...promoted, workshop_id: workshop_id.replace(/.$/, "0") };
      answers.push(["unknown draft", await f.send(`${f.mine}/promote`, unknown)]);
      // Two direct ways, two batches (one runs as a single write), the end of the session, the
      // sponsor, and the unknown draft.
      expect(answers).toHaveLength(7);
      for (const [path, response] of answers) {
        const text = await response.text();
        expect(response.status, `${path} ${text}`).toBe(422);
        const refusal = ContractProblemSchema.parse(JSON.parse(text));
        expect([path, refusal.code, refusal.rule, refusal.title]).toEqual([
          path,
          "CLAIMS_BOARD_LOCKED",
          "P3",
          title,
        ]);
        const example = refusal.example as { method: string; path: string; body?: unknown };
        expect(example.method).toBe(next);
        if (next === "POST") {
          // Exactly what the route for statement reviews takes.
          expect(example.path).toBe(`/v1/problems/${PROBLEM}/statement-review`);
          expect(ProblemStatementReviewRequestSchema.parse(example.body)).toMatchObject({
            session_id: f.mine.split("/")[3],
            statement_version: 1,
          });
          expect(refusal.fix_hint).toContain("'statement-unclear'");
        } else {
          expect(example.path).toBe(`${f.mine}/pack?profile=working`);
        }
      }
      expect(f.screened()).toBe(screenedBefore);
      expect(await publicSeq(f)).toBe(before);
    });

  // Two direct ways, two batches (one runs as a single write), and the end of the session.
  for (const way of [0, 1, 2, 3, 4])
    test(`a claim that was screened hears the same reason when its board is not open any more (way ${way + 1})`, async () => {
      const board: { close?: () => Promise<unknown> } = {};
      const f = await problemWithWork({
        whileScreened: async () => {
          await board.close?.();
        },
      });
      board.close = () =>
        f.db.prepare("UPDATE problems SET status = 'sharpening' WHERE id = ?").bind(PROBLEM).run();
      const before = await publicSeq(f);
      const screenedBefore = f.screened();
      const ways = f.newWork.filter(({ kind }) => kind === "claim");
      expect(ways).toHaveLength(5);
      const { path, body, by } = ways[way]!;
      const response = await f.send(path, body, by);
      const text = await response.text();
      expect(f.screened(), text).toBeGreaterThan(screenedBefore);
      expect(response.status, text).toBe(422);
      expect(ContractProblemSchema.parse(JSON.parse(text))).toMatchObject({
        code: "CLAIMS_BOARD_LOCKED",
        title: "The claims board is locked while the problem is in sharpening",
      });
      expect(await publicSeq(f)).toBe(before);
    });
});
