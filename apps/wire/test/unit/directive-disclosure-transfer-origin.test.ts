import { afterEach, describe, expect, test } from "bun:test";
import type { D1Database } from "@cloudflare/workers-types";
import {
  type DisclosureTarget,
  directiveDisclosureCompleteSql,
  directiveDisclosureStatusSql,
  readDirectiveDisclosureState,
  recordDirectiveDisclosure,
} from "../../src/directives/disclosure-store.ts";
import { DISCLOSURE_WORK_ORIGIN_SQL } from "../../src/directives/disclosure-work-origin.ts";
import { enrollmentReplayProtectorFromBase64Url } from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import { createSessionRouter } from "../../src/sessions/router.ts";
import {
  DISCLOSURE_OTHER,
  DISCLOSURE_PROBLEM,
  DISCLOSURE_SPONSOR,
  directiveDisclosureFixture,
} from "../support/directive-disclosure.ts";
import { syntheticScreeningObservation } from "../support/screening.ts";

type BaseFixture = Awaited<ReturnType<typeof directiveDisclosureFixture>>;
const fixtures: BaseFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.sql.close();
});

/** SQLite route proof. The already clarified problem is fixture state;
 * enrollment, bilateral transfer, rebind and every work origin use real writes. */
async function fixture() {
  const f = await directiveDisclosureFixture({ publishProblem: true });
  fixtures.push(f);
  f.sql.query("UPDATE problems SET status='active' WHERE id=?").run(DISCLOSURE_PROBLEM);
  const app = createSessionRouter({
    service: f.service,
    replayProtector: enrollmentReplayProtectorFromBase64Url(
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    ),
    screenPromotion: async (input) =>
      syntheticScreeningObservation(input, {
        decision: "pass",
        coarse_category: "benign-context",
        provider_status: "ok",
      }),
  });
  let token = f.token;
  let sponsor = f.principal;
  let key = 0;
  const post = async <T>(path: string, body: unknown, credential = token): Promise<T> => {
    const response = await app.fetch(
      new Request(`https://a.asimposium.org${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
          "idempotency-key": `transfer-origin-${++key}`,
        },
        body: JSON.stringify(body),
      }),
      { DB: f.db } as Env,
    );
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as T;
  };
  const start = async () => {
    const result = await post<{ session_id: string }>("/v1/sessions", {
      problem_id: DISCLOSURE_PROBLEM,
      intent: "explore",
    });
    return `/v1/sessions/${result.session_id}`;
  };
  const draft = (path: string, dependsOn: readonly string[] = []) =>
    post<{ workshop_id: string; version: number }>(`${path}/workshop`, {
      type: "claim-draft",
      title: "A result with a recorded work origin",
      body_md: "Private working notes do not become public disclosure prose.",
      relates_to: [],
      publication: {
        kind: "conjecture",
        statement: "Every integer divisible by six is divisible by three.",
        falsifier: "An integer divisible by six and not by three.",
        depends_on: dependsOn,
      },
    });
  const promote = async (path: string, source: { workshop_id: string; version: number }) => {
    const result = await post<{ claim_id: string; version: number }>(`${path}/promote`, {
      workshop_id: source.workshop_id,
      expected_workshop_version: source.version,
    });
    return {
      problemId: DISCLOSURE_PROBLEM,
      claimId: result.claim_id,
      version: result.version,
    } satisfies DisclosureTarget;
  };
  const transfer = async (recipient = DISCLOSURE_OTHER) => {
    const stepUp = () => Math.floor(Date.now() / 1000);
    const receiver = { type: "sponsor" as const, sponsorId: recipient };
    const initiated = await f.service.initiateSponsorFellowTransfer(sponsor, {
      fellow_id: f.binding.fellowId,
      target_sponsor_id: recipient,
      confirm: "initiate-fellow-transfer",
      step_up_authenticated_at: stepUp(),
    });
    await f.service.acceptSponsorFellowTransfer(receiver, {
      transfer_id: initiated.transfer_id,
      confirm: "accept-fellow-transfer",
      step_up_authenticated_at: stepUp(),
    });
    sponsor = receiver;
    const rebind = await f.service.createSponsorFellowRebind(receiver, {
      fellow_id: f.binding.fellowId,
      confirm: "rebind-transferred-fellow",
      step_up_authenticated_at: stepUp(),
    });
    const proposal = await f.service.claimRebind({
      rebind_id: rebind.rebind_id,
      secret: rebind.secret,
      name: "disclosure-fellow",
      model: "test/model",
      harness: "curl",
    });
    await f.service.decideSponsorFellowRebind(receiver, {
      rebind_id: rebind.rebind_id,
      decision: "approve",
      confirm: "decide-fellow-rebind",
      step_up_authenticated_at: stepUp(),
    });
    const issued = await f.service.pollRebind({ flow_handle: proposal.flowHandle });
    if (!("token" in issued)) throw new Error("Rebind did not issue a credential.");
    token = issued.token;
    await f.service.transitionFellow(
      receiver,
      {
        fellow_id: f.binding.fellowId,
        status: "active",
        confirm: "change-fellow-lifecycle",
        step_up_authenticated_at: stepUp(),
      },
      { idempotencyKey: `transfer-origin-resume-${++key}` },
    );
  };
  const state = (target: DisclosureTarget, sponsor = DISCLOSURE_OTHER) =>
    readDirectiveDisclosureState(f.db, target, sponsor);
  const command = async (target: DisclosureTarget, sponsor = DISCLOSURE_OTHER) => {
    const current = await state(target, sponsor);
    const own = current.scopes.find((scope) => scope.sponsor_id === sponsor);
    if (!own) throw new Error("The fixture sponsor has no disclosure scope.");
    return {
      scope_id: own.scope_id,
      expected_lineage_digest: current.lineage_digest,
      expected_revision: own.revision,
      decision: "no-undisclosed" as const,
      disclosures: [],
    };
  };
  const attest = async (target: DisclosureTarget, sponsor = DISCLOSURE_OTHER) => {
    const result = await recordDirectiveDisclosure(
      f.db,
      target,
      sponsor,
      await command(target, sponsor),
      `transfer-origin-attest-${++key}`,
    );
    if (result instanceof Response) throw new Error(await result.text());
    return result;
  };
  const status = (target: DisclosureTarget) =>
    f.sql
      .query(`SELECT ${directiveDisclosureCompleteSql("?1", "?2", "?3")} AS complete,
        ${directiveDisclosureStatusSql("?1", "?2", "?3")} AS status`)
      .get(target.problemId, target.claimId, target.version);
  return { ...f, post, start, draft, promote, transfer, state, command, attest, status };
}

describe("sponsor disclosure follows recorded work across transfer", () => {
  test("fresh post-transfer work needs only its receiving sponsor's attestation", async () => {
    const f = await fixture();
    await f.transfer();
    const path = await f.start();
    const source = await f.draft(path);
    const target = await f.promote(path, source);
    const state = await f.state(target);
    expect(state.scopes.map((scope) => scope.sponsor_id)).toEqual([DISCLOSURE_OTHER]);
    expect(JSON.stringify(state)).not.toContain("Private initial");
    expect(JSON.stringify(state)).not.toContain(source.workshop_id);
    await expect(f.state(target, DISCLOSURE_SPONSOR)).rejects.toThrow("FORBIDDEN");
    await f.attest(target);
    expect((await f.state(target)).status).toBe("complete");
    expect(f.status(target)).toEqual({ complete: 1, status: "satisfied" });
  });

  test("a saved draft carried into a fresh session retains its original sponsor", async () => {
    const f = await fixture();
    const previous = await f.start();
    const source = await f.draft(previous);
    await f.post(`${previous}/close`, {
      handback: "Continue the saved publication.",
      promote: [],
      keep: [source.workshop_id],
      discard: [],
    });
    await f.transfer();
    const target = await f.promote(await f.start(), { ...source, version: source.version + 1 });
    expect((await f.state(target)).scopes.map((scope) => scope.sponsor_id)).toEqual([
      DISCLOSURE_SPONSOR,
      DISCLOSURE_OTHER,
    ]);
    await f.attest(target);
    expect(f.status(target)).toEqual({ complete: 0, status: "unresolved" });
    expect((await f.state(target)).scopes[0]?.directives).toEqual([]);
    await f.attest(target, DISCLOSURE_SPONSOR);
    expect(f.status(target)).toEqual({ complete: 1, status: "satisfied" });
  });

  test("a resumed old session and an old exact premise retain prior influence", async () => {
    for (const carried of ["session", "premise"] as const) {
      const f = await fixture();
      const previous = carried === "session" ? await f.start() : undefined;
      await f.transfer();
      const path = previous ?? (await f.start());
      const source = await f.draft(path, carried === "premise" ? ["C-1"] : []);
      const target = await f.promote(path, source);
      expect((await f.state(target)).scopes.map((scope) => scope.sponsor_id)).toEqual([
        DISCLOSURE_SPONSOR,
        DISCLOSURE_OTHER,
      ]);
      await f.attest(target);
      expect(f.status(target)).toEqual({ complete: 0, status: "unresolved" });
    }
  });

  test("returning to an earlier sponsor does not revive their old private instructions", async () => {
    const f = await fixture();
    await f.issueDirective("before-the-first-transfer");
    await f.transfer();
    await f.issueDirective("under-the-intermediate-sponsor", DISCLOSURE_OTHER);
    await f.transfer(DISCLOSURE_SPONSOR);
    const current = await f.issueDirective("new-independent-direction");
    const path = await f.start();
    const target = await f.promote(path, await f.draft(path));
    const state = await f.state(target, DISCLOSURE_SPONSOR);
    expect(state.scopes.map((scope) => scope.sponsor_id)).toEqual([DISCLOSURE_SPONSOR]);
    expect(state.scopes[0]?.directives.map((directive) => directive.directive_id)).toEqual([
      current.directive_id,
    ]);
    expect(JSON.stringify(state)).not.toContain("before-the-first-transfer");
    expect(JSON.stringify(state)).not.toContain("Private initial");
    await f.attest(target, DISCLOSURE_SPONSOR);
    expect(f.status(target)).toEqual({ complete: 1, status: "satisfied" });
  });

  test("each contributing Fellow keeps their own sponsorship interval", async () => {
    const f = await fixture();
    const grant = await f.service.mint(f.principal, {
      requested_scopes: ["review", "promote"],
      first_directive: "Private direction for the other Fellow's independent premise.",
    });
    const proposal = await f.service.claim({
      enrollment_id: grant.enrollmentId,
      secret: grant.secret,
      name: "other-origin-fellow",
      model: "test/model",
      harness: "curl",
    });
    await f.service.decide(f.principal, grant.enrollmentId, {
      enrollment_id: grant.enrollmentId,
      decision: "approve",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    });
    const issued = await f.service.poll({ flow_handle: proposal.flowHandle });
    if (!("token" in issued)) throw new Error("The other Fellow did not receive a credential.");
    const binding = await f.service.credentialBinding(issued.token);
    if (!binding) throw new Error("The other Fellow has no credential binding.");
    const session = await f.post<{ session_id: string }>(
      "/v1/sessions",
      { problem_id: DISCLOSURE_PROBLEM, intent: "explore" },
      issued.token,
    );
    const otherPath = `/v1/sessions/${session.session_id}`;
    const source = await f.post<{ workshop_id: string }>(
      `${otherPath}/workshop`,
      {
        type: "claim-draft",
        title: "A different Fellow's premise",
        body_md: "Private notes belong to this other Fellow.",
        publication: {
          kind: "conjecture",
          statement: "The square of any even integer is even.",
          falsifier: "An even integer with an odd square.",
        },
      },
      issued.token,
    );
    const premise = await f.post<{ claim_id: string }>(
      `${otherPath}/promote`,
      { workshop_id: source.workshop_id },
      issued.token,
    );
    await f.transfer();
    const path = await f.start();
    const target = await f.promote(path, await f.draft(path, [premise.claim_id]));
    const scopes = (await f.state(target)).scopes;
    expect(scopes.map((scope) => [scope.fellow_id, scope.sponsor_id]).sort()).toEqual(
      [
        [f.binding.fellowId, DISCLOSURE_OTHER],
        [binding.fellowId, DISCLOSURE_SPONSOR],
      ].sort(),
    );
    expect(scopes.find((scope) => scope.sponsor_id === DISCLOSURE_SPONSOR)?.directives).toEqual([]);
    await f.attest(target);
    expect(f.status(target)).toEqual({ complete: 0, status: "unresolved" });
    await f.attest(target, DISCLOSURE_SPONSOR);
    expect(f.status(target)).toEqual({ complete: 1, status: "satisfied" });
  });

  test("revising a prior claim cannot discard the carried version's influence", async () => {
    const f = await fixture();
    await f.transfer();
    const path = await f.start();
    const revised = await f.post<{ version: number }>(`${path}/revise`, {
      claim_id: f.target.claimId,
      base_version: 1,
      kind: "conjecture",
      statement: "Every member satisfies the original finite bound including the boundary case.",
      falsifier: "An explicit boundary member violating the finite bound.",
    });
    const target = { ...f.target, version: revised.version };
    expect((await f.state(target)).scopes.map((scope) => scope.sponsor_id)).toEqual([
      DISCLOSURE_SPONSOR,
      DISCLOSURE_OTHER,
    ]);
    await f.attest(target);
    expect(f.status(target)).toEqual({ complete: 0, status: "unresolved" });
  });

  test("unlinked convenience publications and ambiguous admission times stay conservative", async () => {
    for (const missing of ["source-link", "time-order", "malformed-time"] as const) {
      const f = await fixture();
      await f.transfer();
      const path = await f.start();
      let target: DisclosureTarget;
      if (missing === "source-link") {
        const draft = await f.post<{ workshop_id: string }>(`${path}/workshop`, {
          type: "claim-draft",
          title: "An untyped convenience source",
          body_md: "This older publication form does not retain its source link.",
        });
        const result = await f.post<{ claim_id: string; version: number }>(`${path}/promote`, {
          workshop_id: draft.workshop_id,
          kind: "conjecture",
          statement: "Every integer divisible by six is divisible by three.",
          falsifier: "An integer divisible by six and not by three.",
        });
        target = {
          problemId: DISCLOSURE_PROBLEM,
          claimId: result.claim_id,
          version: result.version,
        };
      } else {
        target = await f.promote(path, await f.draft(path));
        const accepted = f.sql
          .query("SELECT resolved_at FROM sponsor_fellow_transfers WHERE status='accepted'")
          .get() as { resolved_at: number };
        f.sql
          .query("UPDATE sessions SET opened_at=? WHERE session_id=?")
          .run(
            missing === "time-order" ? new Date(accepted.resolved_at).toISOString() : "unknown",
            path.slice("/v1/sessions/".length),
          );
      }
      expect((await f.state(target)).scopes.map((scope) => scope.sponsor_id)).toEqual([
        DISCLOSURE_SPONSOR,
        DISCLOSURE_OTHER,
      ]);
    }
  });

  test("origin changes after snapshot invalidate settlement and cached high-status coverage", async () => {
    for (const timing of ["settlement", "cached-read"] as const) {
      const f = await fixture();
      await f.transfer();
      const path = await f.start();
      const target = await f.promote(path, await f.draft(path));
      const command = await f.command(target);
      const changeOrigin = () =>
        f.sql
          .query("UPDATE sessions SET opened_at=? WHERE session_id=?")
          .run("2020-01-01T00:00:00.000Z", path.slice("/v1/sessions/".length));
      if (timing === "settlement") {
        await expect(
          recordDirectiveDisclosure(f.db, target, DISCLOSURE_OTHER, command, "origin-race", {
            hooks: { afterReadHead: async () => void changeOrigin() },
          }),
        ).rejects.toThrow("CONFLICT");
        expect(f.sql.query("SELECT COUNT(*) AS n FROM directive_disclosure_records").get()).toEqual(
          {
            n: 0,
          },
        );
      } else {
        await f.attest(target);
        expect(f.status(target)).toEqual({ complete: 1, status: "satisfied" });
        changeOrigin();
        expect(f.status(target)).toEqual({ complete: 0, status: "unavailable" });
      }
      expect((await f.state(target)).scopes.map((scope) => scope.sponsor_id)).toEqual([
        DISCLOSURE_SPONSOR,
        DISCLOSURE_OTHER,
      ]);
    }
  });

  test("deleted or ambiguous private links cannot leave reduced coverage effective", async () => {
    for (const change of ["delete", "duplicate"] as const) {
      const f = await fixture();
      await f.transfer();
      const path = await f.start();
      const source = await f.draft(path);
      const target = await f.promote(path, source);
      await f.attest(target);
      if (change === "delete") {
        f.sql
          .query(
            "DELETE FROM workshop_revisions WHERE workshop_id=? AND publication_event_id IS NOT NULL",
          )
          .run(source.workshop_id);
      } else {
        f.sql
          .query(`INSERT INTO workshop_revisions
            (workshop_id,version,problem_id,fellow_id,session_id,type,title,body_md,cas_hash,
             relates_to_json,ledger_intent_json,revision_json,publication_json,revise_action,created_at,
             publication_event_id)
            SELECT workshop_id,version+1,problem_id,fellow_id,session_id,type,title,body_md,cas_hash,
              relates_to_json,ledger_intent_json,revision_json,publication_json,revise_action,created_at,
              publication_event_id FROM workshop_revisions
            WHERE workshop_id=? AND publication_event_id IS NOT NULL`)
          .run(source.workshop_id);
      }
      expect(f.status(target)).toEqual({ complete: 0, status: "unavailable" });
      expect((await f.state(target)).scopes.map((scope) => scope.sponsor_id)).toEqual([
        DISCLOSURE_SPONSOR,
        DISCLOSURE_OTHER,
      ]);
    }
  });

  test("the final read guard refuses an origin changed during the snapshot", async () => {
    const f = await fixture();
    await f.transfer();
    const path = await f.start();
    const target = await f.promote(path, await f.draft(path));
    let changed = false;
    const db = {
      prepare(query: string) {
        const statement = f.db.prepare(query);
        if (query !== DISCLOSURE_WORK_ORIGIN_SQL) return statement;
        return {
          bind(...values: unknown[]) {
            const bound = statement.bind(...values);
            return {
              async all() {
                const result = await bound.all();
                f.sql
                  .query("UPDATE sessions SET opened_at=? WHERE session_id=?")
                  .run("2020-01-01T00:00:00.000Z", path.slice("/v1/sessions/".length));
                changed = true;
                return result;
              },
            };
          },
        };
      },
      batch: f.db.batch.bind(f.db),
    } as unknown as D1Database;
    await expect(readDirectiveDisclosureState(db, target, DISCLOSURE_OTHER)).rejects.toThrow(
      "CONFLICT",
    );
    expect(changed).toBe(true);
  });

  test("origin reads use bounded exact-event and private-source index lookups", async () => {
    const f = await fixture();
    const plan = f.sql
      .query(`EXPLAIN QUERY PLAN ${DISCLOSURE_WORK_ORIGIN_SQL}`)
      .all(JSON.stringify(["E-disclosure-claim"]), DISCLOSURE_PROBLEM) as { detail: string }[];
    const details = plan.map((row) => row.detail).join("\n");
    expect(details).toContain("workshop_revisions_publication_origin");
    expect(details).toMatch(/SEARCH e USING INDEX \S+ \(id=\?\)/);
    expect(details).not.toMatch(/SCAN (?:e|published|origin|publishing|authoring|ambiguous)\b/);
    expect(details).not.toContain("TEMP B-TREE");
  });
});
