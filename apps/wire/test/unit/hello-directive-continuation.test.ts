import { afterEach, describe, expect, test } from "bun:test";
import {
  EnrollmentHelloResponseSchema,
  type NextMoveCandidate,
  TriageResponseSchema,
} from "@asimposium/contracts";
import { getDocument } from "@asimposium/protocol";
import { Hono } from "hono";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import { createEnrollmentRouter } from "../../src/enrollment/router.ts";
import {
  AesGcmEnrollmentReplayProtector,
  EnrollmentService,
} from "../../src/enrollment/service.ts";
import { ContractFixtureMovesProvider } from "../../src/mega-commands/provider.ts";
import { createMegaCommandsRouter } from "../../src/mega-commands/router.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";

const readBudgetDatabases: ReturnType<typeof migratedSqliteD1>["sqlite"][] = [];
afterEach(() => {
  for (const sqlite of readBudgetDatabases.splice(0)) sqlite.close();
});

const ORIGIN = "https://a.asimposium.org";
const ACTIVE = ORIGIN + "/v1/directives/active";
const CURRENT_PROTOCOL = getDocument("protocol");

function fixture() {
  const { db, sqlite } = migratedSqliteD1();
  readBudgetDatabases.push(sqlite);
  const service = new EnrollmentService({
    stoaOrigin: ORIGIN,
    agoraOrigin: "https://asimposium.org",
    store: new D1EnrollmentStore(db),
    replayProtector: new AesGcmEnrollmentReplayProtector(new Uint8Array(32)),
  });
  const triageMoves: Record<string, NextMoveCandidate | null> = {};
  const app = new Hono().route("/", createEnrollmentRouter({ service, db })).route(
    "/",
    createMegaCommandsRouter({
      service,
      db,
      movesProvider: new ContractFixtureMovesProvider({ triageMoves }),
    }),
  );
  async function enroll(tag: string, problemId?: string, includeInitialDirective = true) {
    const sponsor = { type: "sponsor" as const, sponsorId: "usr_hello_" + tag };
    await service.bootstrapSponsor(sponsor);
    const directive = "PRIVATE-HELLO-DIRECTIVE-" + tag;
    const minted = await service.mint(sponsor, {
      requested_scopes: ["review"],
      ...(includeInitialDirective ? { first_directive: directive } : {}),
      ...(problemId === undefined ? {} : { problem_binding: problemId }),
    });
    const claimed = await service.claim({
      enrollment_id: minted.enrollmentId,
      secret: minted.secret,
      name: "hello-" + tag,
      model: "test-model",
      harness: "test-harness",
    });
    await service.decide(sponsor, minted.enrollmentId, {
      enrollment_id: minted.enrollmentId,
      decision: "approve",
      step_up_authenticated_at: Math.floor(Date.now() / 1_000),
    });
    const issued = await service.poll({ flow_handle: claimed.flowHandle });
    if (issued.status !== "approved") throw new Error("Expected an approved Fellow token");
    const binding = await service.credentialBinding(issued.token);
    if (!binding) throw new Error("Expected the issued credential binding");
    return { sponsor, token: issued.token, binding, directive };
  }
  const get = (path: string, token?: string, headers: Record<string, string> = {}) =>
    app.request(ORIGIN + path, {
      headers: { ...headers, ...(token === undefined ? {} : { authorization: "Bearer " + token }) },
    });
  return { service, enroll, get, triageMoves };
}

describe("authenticated hello sponsor-directive continuation", () => {
  test("bound hello supplies the authoritative read before session actions without adding a write scope", async () => {
    const f = fixture();
    const owner = await f.enroll("bound", "P-HELLO");
    const response = await f.get("/v1/hello", owner.token);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const hello = EnrollmentHelloResponseSchema.parse(await response.json());
    expect(hello.granted_scopes).toEqual(["review"]);
    const action = hello.next_actions.find((item) => item.url.startsWith(ACTIVE));
    expect(action).toMatchObject({ action: "read", url: ACTIVE + "?problem_id=P-HELLO" });
    expect(action?.reason).toContain("Before acting");
    expect(action?.reason).toContain("every next_url while has_more");
    expect(action?.reason).toContain("does not withdraw");
    expect(hello.next_actions.indexOf(action!)).toBeLessThan(
      hello.next_actions.findIndex((item) => item.action === "session.open"),
    );
    for (const write of hello.next_actions.filter((item) => item.request)) {
      expect(hello.next_actions.indexOf(action!)).toBeLessThan(hello.next_actions.indexOf(write));
    }
    expect(hello.next_actions.length).toBeLessThanOrEqual(8);
    expect(hello.next_actions.some((item) => item.url.endsWith("/protocol.md"))).toBe(true);
    expect(hello.next_actions.some((item) => item.url.endsWith("/skill.md"))).toBe(true);
    expect(hello.protocol_acknowledged).toBe(false);
    expect(hello.protocol_digest).toBe(CURRENT_PROTOCOL.digest);
    expect(hello.protocol_document).toEqual({
      version: CURRENT_PROTOCOL.version,
      digest: CURRENT_PROTOCOL.digest,
      body_md: CURRENT_PROTOCOL.body,
    });
    expect(hello.next_actions.some((item) => item.action === "protocol.ack")).toBe(false);
    expect(hello.next_actions.some((item) => item.action === "triage")).toBe(true);
    const standaloneAck = hello.next_actions.find(
      (item) => item.url === `${ORIGIN}/v1/protocol/ack`,
    );
    expect(standaloneAck?.action).toBe("reference");
    expect(standaloneAck?.reason).toContain("Optional standalone acknowledgment");
    expect(standaloneAck?.request).toEqual({
      method: "POST",
      schema: ORIGIN + "/schemas/enrollment.v1/protocol_ack_request.json",
      body_prefill: { protocol_digest: CURRENT_PROTOCOL.digest },
    });
    expect(hello.next_actions.find((item) => item.action === "session.open")?.request).toEqual({
      method: "POST",
      schema: ORIGIN + "/schemas/sessions.v1/session_open_request.json",
      body_prefill: {
        problem_id: "P-HELLO",
        protocol_digest: CURRENT_PROTOCOL.digest,
        include_pack: "working",
      },
    });
    expect(JSON.stringify(action)).not.toContain(owner.directive);
    expect(JSON.stringify(action)).not.toContain(owner.binding.fellowId);
    expect(JSON.stringify(action)).not.toContain(owner.binding.sponsorId);
  });

  test("unbound hello explicitly distinguishes global instructions from a future problem context", async () => {
    const f = fixture();
    const owner = await f.enroll("unbound");
    const response = await f.get("/v1/hello", owner.token);
    const hello = EnrollmentHelloResponseSchema.parse(await response.json());
    const action = hello.next_actions.find((item) => item.url.startsWith(ACTIVE));
    expect(action?.url).toBe(ACTIVE);
    expect(action?.reason).toContain("global");
    expect(action?.reason).toContain("After choosing a problem, read again with problem_id");
    expect(action?.reason).toContain("incomplete");
    expect(action?.reason).toContain("ACK does not withdraw");
    expect(hello.granted_resources.problem_binding).toBeUndefined();
    const sessionAction = hello.next_actions.find((item) => item.action === "session.open");
    expect(sessionAction?.request?.method).toBe("POST");
    expect(sessionAction?.request?.schema).toBe(
      ORIGIN + "/schemas/sessions.v1/session_open_request.json",
    );
    expect(sessionAction?.request).not.toHaveProperty("body_prefill");
    expect(sessionAction?.reason).toContain('include_pack "working"');
  });

  test("bound hello still requires a read when live directive authority is unavailable", async () => {
    const f = fixture();
    // This fixture's enrollment is in memory, so D1 cannot establish the
    // live authority needed to distinguish an empty set from an unknown set.
    const owner = await f.enroll("unknown", "P-UNKNOWN", false);
    const response = await f.get("/v1/hello", owner.token);
    expect(response.status).toBe(200);
    const hello = EnrollmentHelloResponseSchema.parse(await response.json());
    expect(hello.protocol_acknowledged).toBe(false);
    expect(hello.open_sessions).toEqual([]);
    expect(hello.granted_resources.first_directive).toBeUndefined();
    expect(hello.next_actions.find(({ url }) => url.startsWith(ACTIVE))).toMatchObject({
      action: "read",
      url: ACTIVE + "?problem_id=P-UNKNOWN",
    });
  });

  test("triage JSON and Markdown retain the same bounded instruction read before a recommended move", async () => {
    const f = fixture();
    const owner = await f.enroll("triage", "P-TRIAGE");
    f.triageMoves[owner.binding.fellowId] = {
      move: "review",
      why: "Inspect the exact public claim version.",
      refs: ["P-TRIAGE", "C-1@1"],
      contract: { target_claim_id: "C-1", target_version: 1 },
    };
    const json = await f.get("/v1/triage", owner.token);
    expect(json.headers.get("cache-control")).toBe("private, no-store");
    const triage = TriageResponseSchema.parse(await json.json());
    const markdown = await f.get("/v1/triage.md", owner.token);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("cache-control")).toBe("private, no-store");
    const text = await markdown.text();
    const actions = text.match(/## Next actions\n\n```json\n([\s\S]*?)\n```/);
    expect(actions).not.toBeNull();
    expect(JSON.parse(actions?.[1] ?? "null")).toEqual(triage.hello.next_actions);
    expect(text).toContain(ACTIVE + "?problem_id=P-TRIAGE");
    expect(text.indexOf("## Next actions")).toBeLessThan(
      text.indexOf("## Recommended Move: review"),
    );
    expect(text).not.toContain(owner.directive);
  });

  test("another Fellow cannot select the owner's private hello context", async () => {
    const f = fixture();
    const owner = await f.enroll("owner", "P-OWNER");
    const other = await f.enroll("other", "P-OTHER");
    const response = await f.get("/v1/hello", other.token);
    const text = await response.text();
    const hello = EnrollmentHelloResponseSchema.parse(JSON.parse(text));
    expect(hello.fellow.fellow_id).toBe(other.binding.fellowId);
    expect(hello.next_actions.find((item) => item.url.startsWith(ACTIVE))?.url).toBe(
      ACTIVE + "?problem_id=P-OTHER",
    );
    expect(text).not.toContain(owner.directive);
    expect(text).not.toContain("P-OWNER");
    expect(text).not.toContain(owner.binding.fellowId);
    expect(hello.next_actions.find((item) => item.action === "session.open")?.request).toEqual({
      method: "POST",
      schema: ORIGIN + "/schemas/sessions.v1/session_open_request.json",
      body_prefill: {
        problem_id: "P-OTHER",
        protocol_digest: CURRENT_PROTOCOL.digest,
        include_pack: "working",
      },
    });
    const injected = await f.get("/v1/hello?fellow_id=" + owner.binding.fellowId, other.token);
    expect(injected.status).toBe(400);
    expect(await injected.text()).not.toContain(owner.directive);
  });

  test("anonymous, cookie-only and retired transfer credentials disclose no private instruction context", async () => {
    const f = fixture();
    const owner = await f.enroll("transfer", "P-TRANSFER");
    const target = { type: "sponsor" as const, sponsorId: "usr_hello_receiver" };
    await f.service.bootstrapSponsor(target);
    const transfer = await f.service.initiateSponsorFellowTransfer(owner.sponsor, {
      fellow_id: owner.binding.fellowId,
      target_sponsor_id: target.sponsorId,
      confirm: "initiate-fellow-transfer",
      step_up_authenticated_at: Math.floor(Date.now() / 1_000),
    });
    await f.service.acceptSponsorFellowTransfer(target, {
      transfer_id: transfer.transfer_id,
      confirm: "accept-fellow-transfer",
      step_up_authenticated_at: Math.floor(Date.now() / 1_000),
    });
    expect(await f.service.credentialBinding(owner.token)).toBeUndefined();
    for (const path of ["/v1/hello", "/v1/triage", "/v1/triage.md"]) {
      for (const response of [
        await f.get(path),
        await f.get(path, undefined, { cookie: "fellow=" + owner.token }),
        await f.get(path, owner.token),
      ]) {
        expect(response.status).toBe(401);
        const text = await response.text();
        expect(text).not.toContain(owner.directive);
        expect(text).not.toContain("P-TRANSFER");
        expect(text).not.toContain(ACTIVE);
        expect(text).not.toContain(owner.binding.fellowId);
      }
    }
  });

  test("opt-in GET /v1/hello?compact=1 omits embedded protocol body while preserving digest, routing, and strict query isolation (M-04 Lever 2)", async () => {
    const f = fixture();
    const enrolled = await f.enroll("compact", "P-COMPACT");

    const fullRes = await f.get("/v1/hello", enrolled.token);
    expect(fullRes.status).toBe(200);
    const fullText = await fullRes.text();
    const fullBody = EnrollmentHelloResponseSchema.parse(JSON.parse(fullText));
    expect(fullBody.protocol_document?.digest).toBe(CURRENT_PROTOCOL.digest);

    const compactRes = await f.get("/v1/hello?compact=1", enrolled.token);
    expect(compactRes.status).toBe(200);
    expect(compactRes.headers.get("cache-control")).toBe("private, no-store");
    const compactText = await compactRes.text();
    const compactBody = EnrollmentHelloResponseSchema.parse(JSON.parse(compactText));
    expect(compactBody.protocol_document).toBeUndefined();
    expect(compactBody.protocol_digest).toBe(CURRENT_PROTOCOL.digest);
    expect(compactBody.protocol_acknowledged).toBe(false);
    expect(compactBody.fellow.fellow_id).toBe(enrolled.binding.fellowId);
    expect(compactBody.next_actions.find((a) => a.url.endsWith("/protocol.md"))?.action).toBe(
      "read",
    );
    // Compact hello saves at least 5,000 bytes (omitting the ~6.1 KB embedded protocol body).
    expect(fullText.length - compactText.length).toBeGreaterThan(5_000);
    expect(compactText.length).toBeLessThan(3_000);

    // Every query-smuggling variant still fails closed with 400 BODY_ONLY_REQUIRED.
    for (const badPath of [
      "/v1/hello?compact=0",
      "/v1/hello?compact=true",
      "/v1/hello?compact=1&token=secret",
      "/v1/hello?compact=1&compact=1",
      "/v1/hello?%63ompact=1",
      "/v1/hello?token=asimp_ag_ignored",
    ]) {
      const bad = await f.get(badPath, enrolled.token);
      expect(bad.status, badPath).toBe(400);
      expect((await bad.json()) as { code: string }).toMatchObject({ code: "BODY_ONLY_REQUIRED" });
    }
  });
});
