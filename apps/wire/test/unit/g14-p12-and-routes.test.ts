import { describe, expect, test } from "bun:test";
import { createApp, hiddenFaceTarget, isEnrollmentPath } from "../../src/app.ts";
import type { Env } from "../../src/env.ts";
import { createSessionRouter as createCoreSessionRouter } from "../../src/sessions/router-core.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";
import { fixture } from "../support/session-routes.ts";

describe("G-14: P12 direct guard, unified isEnrollmentPath, hiddenFaceTarget, 308 guard", () => {
  test("direct router-core untargeted review pack excludes leases, claim heads, and prior handback (P12)", async () => {
    const f = await fixture();
    const core = createCoreSessionRouter({
      service: f.service,
      replayProtector: f.replayProtector,
    });
    const call = (router: typeof core, path: string, init: RequestInit = {}) =>
      router.fetch(
        new Request(`https://a.asimposium.org${path}`, {
          ...init,
          headers: { authorization: `Bearer ${f.token}`, ...(init.headers ?? {}) },
        }),
        f.env as unknown as Env,
      );

    // 1. Open session, push & promote a claim, then close with a distinctive handback canary.
    const handbackCanary = "PRIVATE_HANDBACK_CANARY_P12_MUST_NOT_APPEAR";
    const s1Res = await call(f.router, "/v1/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "p12-open-1" },
      body: JSON.stringify({ problem_id: "P-4DSP", intent: "prove" }),
    });
    expect(s1Res.status).toBe(201);
    const s1 = (await s1Res.json()) as { session_id: string };

    const wsRes = await call(f.router, `/v1/sessions/${s1.session_id}/workshop`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "p12-ws-1" },
      body: JSON.stringify({
        type: "claim-draft",
        title: "Scratch",
        body_md: "Draft scratch notes.",
        relates_to: [],
      }),
    });
    expect(wsRes.status).toBe(201);
    const ws = (await wsRes.json()) as { workshop_id: string };

    const promRes = await call(f.router, `/v1/sessions/${s1.session_id}/promote`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "p12-prom-1" },
      body: JSON.stringify({
        workshop_id: ws.workshop_id,
        kind: "conjecture",
        statement: "Every even integer greater than two is divisible by two.",
        falsifier: "An even integer not divisible by two.",
      }),
    });
    expect(promRes.status).toBe(201);

    const closeRes = await call(f.router, `/v1/sessions/${s1.session_id}/close`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "p12-close-1" },
      body: JSON.stringify({ handback: handbackCanary }),
    });
    expect(closeRes.status).toBe(201);

    // 2. Open a second session for review.
    const s2Res = await call(f.router, "/v1/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "p12-open-2" },
      body: JSON.stringify({ problem_id: "P-4DSP", intent: "review" }),
    });
    expect(s2Res.status).toBe(201);
    const s2 = (await s2Res.json()) as { session_id: string };
    // A live reservation, so that the review pack has one to leave out.
    const leaseRes = await call(f.router, `/v1/sessions/${s2.session_id}/leases`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "p12-lease" },
      body: JSON.stringify({
        object: "C-1",
        objective: "Check the smallest cases.",
        deliverable: "A scoped calculation.",
        ttl_seconds: 1800,
      }),
    });
    expect(leaseRes.status).toBe(201);

    // 3. Direct call to router-core (bypassing router.ts selectIsolatedReviewPack).
    const reviewRes = await call(core, `/v1/sessions/${s2.session_id}/pack?profile=review`);
    expect(reviewRes.status).toBe(200);
    const reviewBody = await reviewRes.text();
    expect(reviewBody).not.toContain(handbackCanary);
    expect(reviewBody).not.toContain("SYS-active-leases");
    expect(reviewBody).not.toContain("Every even integer greater than two is divisible by two.");

    // 4. Non-vacuity: working profile on the same core router DOES include the handback & claim.
    const workingRes = await call(core, `/v1/sessions/${s2.session_id}/pack?profile=working`);
    expect(workingRes.status).toBe(200);
    const workingBody = await workingRes.text();
    expect(workingBody).toContain(handbackCanary);
    expect(workingBody).toContain("SYS-active-leases");
  });

  test("isEnrollmentPath handles malformed %ZZ in every dynamic slot identically to normal paths", () => {
    const dynamicPaths = [
      "/v1/sponsors/screening-cases/%ZZ",
      "/v1/sponsors/hidden-publications/%ZZ",
      "/v1/operators/screening-appeals/%ZZ",
      "/v1/operators/problems/%ZZ/slow-mode",
      "/v1/sponsors/problems/%ZZ/slow-mode",
      "/join/%ZZ",
      "/%6aoin/%ZZ",
      "/rebind/%ZZ",
      "/v1/sponsors/rebinds/%ZZ/decision",
      "/v1/sponsors/transfers/%ZZ",
      "/v1/sponsors/transfers/%ZZ/accept",
      "/v1/sponsors/transfers/%ZZ/reject",
      "/v1/sponsors/transfers/%ZZ/cancel",
      "/v1/enrollments/%ZZ/decision",
      "/v1/enrollments/%ZZ/cancel",
      "/v1/fellows/after/%ZZ",
      "/v1/operators/quarantine/%ZZ",
      "/v1/operators/reports/%ZZ",
      "/v1/operators/problems/%ZZ/projections",
      "/v1/operators/problems/%ZZ/projections/repair",
      "/v1/operators/problems/%ZZ/search-index",
      "/v1/operators/problems/%ZZ/search-index/rebuild",
      "/v1/operators/sponsors/%ZZ/fellow-cap",
      "/v1/operators/sponsors/%ZZ/suspension",
      "/v1/operators/sponsors/%ZZ/reinstatement",
      "/v1/operators/sponsors/%ZZ/strikes",
      "/v1/operators/sponsors/%ZZ/fellow-cap/history",
      "/v1/operators/sponsors/%ZZ/fellow-cap/history/after/%ZZ",
      "/v1/sponsors/problems/%ZZ/syntheses/drafts",
      "/v1/sponsors/problems/%ZZ/syntheses/%ZZ/publish",
      "/v1/operators/problems/%ZZ/external-expert-reviews",
      "/v1/operators/problems/%ZZ/external-expert-reviews/revoke",
    ];
    for (const p of dynamicPaths) {
      expect({ path: p, matched: isEnrollmentPath(p) }).toEqual({ path: p, matched: true });
    }

    // %2F negative controls on strict single-segment slots
    const disallowedEncodedSlash = [
      "/v1/sponsors/rebinds/a%2Fb/decision",
      "/v1/sponsors/rebinds/a%2f%ZZ/decision",
      "/v1/sponsors/screening-cases/a%2Fb",
      "/v1/sponsors/hidden-publications/a%2Fb",
      "/v1/operators/quarantine/a%2Fb",
      "/v1/fellows/after/a%2Fb",
      "/v1/sponsors/problems/a%2Fb/syntheses/drafts",
      "/v1/sponsors/problems/P-1/syntheses/a%2Fb/publish",
      "/v1/operators/problems/a%2Fb/external-expert-reviews",
      // Malformed static slot
      "/v1/%ZZ/transfers/1",
      "/v1/sponsors/transfers/1/%ZZ",
      // Empty dynamic slot
      "/join/",
      "/v1/sponsors/rebinds//decision",
      // Unknown path
      "/v1/sponsors/nonexistent/1",
    ];
    for (const p of disallowedEncodedSlash) {
      expect({ path: p, matched: isEnrollmentPath(p) }).toEqual({ path: p, matched: false });
    }

    // Encoded slash remains allowed on join/rebind/transfers/enrollments decision (matches Hono)
    for (const p of [
      "/join/a%2Fb",
      "/rebind/a%2Fb",
      "/v1/sponsors/transfers/a%2Fb",
      "/v1/sponsors/transfers/a%2Fb/accept",
      "/v1/enrollments/a%2Fb/decision",
    ])
      expect({ path: p, matched: isEnrollmentPath(p) }).toEqual({ path: p, matched: true });
  });

  test("hiddenFaceTarget strips .bib and .csl.json (including .csl.json before .json) and rejects %2F/%ZZ", () => {
    expect(hiddenFaceTarget("/p/P-DEMO")).toEqual({ problemId: "P-DEMO" });
    expect(hiddenFaceTarget("/p/P-DEMO.md")).toEqual({ problemId: "P-DEMO" });
    expect(hiddenFaceTarget("/p/P-DEMO.json")).toEqual({ problemId: "P-DEMO" });
    expect(hiddenFaceTarget("/p/P-DEMO.html")).toEqual({ problemId: "P-DEMO" });
    expect(hiddenFaceTarget("/p/P-DEMO.bib")).toEqual({ problemId: "P-DEMO" });
    expect(hiddenFaceTarget("/p/P-DEMO.csl.json")).toEqual({ problemId: "P-DEMO" });
    expect(hiddenFaceTarget("/p/P-DEMO/claims/C-1@2.bib")).toEqual({
      problemId: "P-DEMO",
      claimId: "C-1",
    });
    expect(hiddenFaceTarget("/p/P-DEMO%2Fother")).toBeUndefined();
    expect(hiddenFaceTarget("/p/%ZZ")).toBeUndefined();
    expect(hiddenFaceTarget("/p/P-DEMO/events.json")).toBeUndefined();
  });

  test("hidden-face middleware blocks bare 308 redirects on hidden problems without leaking Location, and fails closed on missing DB", async () => {
    const app = createApp();
    // 1. Missing DB on a bare /p/:id route that returns 308 must fail closed with 503 and no Location.
    const noDbRes = await app.fetch(
      new Request("https://a.asimposium.org/p/P-NODB", { method: "GET" }),
      {} as Env,
    );
    expect(noDbRes.status).toBe(503);
    expect(noDbRes.headers.get("location")).toBeNull();

    // 2. Hidden problem returning 308 from bare /p/P-HID (and 200 from /p/P-HID/statements.md)
    // must be replaced with opaque hidden refusal and no Location.
    const { db, sqlite } = migratedSqliteD1();
    try {
      sqlite.run(
        `INSERT INTO problems (id, title, status, created_at, updated_at, public_seq)
         VALUES ('P-HID', 'Hidden problem', 'active', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z', 0)`,
      );
      sqlite.run(
        `INSERT INTO content_controls (control_id, problem_id, target_kind, target_ref, visibility, source, reason_category, actor, reason, version, created_at)
         VALUES ('CC-1', 'P-HID', 'problem', 'problem', 'hidden', 'operator', 'moderation-review', 'op_1', 'pending review', 1, '2026-12-17T00:00:00Z')`,
      );
      const hiddenRes = await app.fetch(
        new Request("https://a.asimposium.org/p/P-HID", { method: "GET" }),
        { DB: db } as unknown as Env,
      );
      expect(hiddenRes.status).toBe(403);
      expect(hiddenRes.headers.get("location")).toBeNull();
      const hiddenBody = (await hiddenRes.json()) as { code?: string };
      expect(hiddenBody.code).toBe("CONTENT_HIDDEN");
    } finally {
      sqlite.close();
    }
  });
});
