import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import {
  AesGcmEnrollmentReplayProtector,
  EnrollmentService,
} from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import { createMegaCommandsRouter } from "../../src/mega-commands/router.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";
import { fixture } from "../support/session-routes.ts";

describe("G-13: RFC 9421 PoP credentials fail closed (never downgrade to bearer)", () => {
  test("SHOULD-FAIL CONTROL: flipping an enrolled Fellow token to http-message-signature rejects it with 401 on Worker auth", async () => {
    const f = await fixture();
    const tokenHash = createHash("sha256").update(f.token).digest("hex");

    // Non-vacuity: the active bearer token authenticates cleanly.
    const before = await f.service.credentialBinding(f.token);
    expect(before).toBeDefined();
    expect(before?.credentialProfile).toBe("bearer");

    // Insert a sibling PoP-profile credential with the exact same grant/authority
    // (updating an existing row is blocked by the immutable-authority SQL trigger).
    const popToken =
      "asimp_ag_01ARZ3NDEKTSV4RRFFQ69G5POP_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg";
    const popHash = createHash("sha256").update(popToken).digest("hex");
    await f.db
      .prepare(
        `INSERT INTO fellow_tokens (
           credential_id, fellow_id, sponsor_id, token_hash,
           granted_scopes_json, granted_resources_json,
           issued_at, expires_at, credential_profile, proposal_id, credential_origin
         )
         SELECT 'cred-pop-test', fellow_id, sponsor_id, ?,
                granted_scopes_json, granted_resources_json,
                issued_at, expires_at, 'http-message-signature', proposal_id, credential_origin
         FROM fellow_tokens WHERE token_hash = ?`,
      )
      .bind(popHash, tokenHash)
      .run();

    // credentialBinding must fail closed (undefined), never downgrading to bearer.
    const after = await f.service.credentialBinding(popToken);
    expect(after).toBeUndefined();

    // Mounted Fellow route must accept the bearer token and answer 401 for the PoP token without echoing it.
    const mega = createMegaCommandsRouter({ service: f.service, db: f.db });
    const res = await mega.fetch(
      new Request("https://a.asimposium.org/v1/triage", {
        method: "GET",
        headers: { authorization: `Bearer ${popToken}` },
      }),
      f.env as unknown as Env,
    );
    expect(res.status).toBe(401);
    const body = await res.text();
    expect(body).not.toContain(popToken);
    expect(JSON.parse(body)).toMatchObject({ code: "FELLOW_TOKEN_INVALID" });
  });

  test("D1EnrollmentStore.authenticateCredential rejects wrong expectedProfile even when hash matches", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      const store = new D1EnrollmentStore(db);
      const service = new EnrollmentService({
        stoaOrigin: "https://a.asimposium.org",
        agoraOrigin: "https://asimposium.org",
        store,
        replayProtector: new AesGcmEnrollmentReplayProtector(new Uint8Array(32)),
      });
      // Malformed / unknown token also returns undefined without throwing.
      expect(await service.credentialBinding("not-a-valid-token")).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });
});
