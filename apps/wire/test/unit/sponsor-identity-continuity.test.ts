import { describe, expect, test } from "bun:test";
import { SponsorIdentityContinuityResponseSchema } from "@asimposium/contracts";
import { mintServiceEnvelope, serviceEnvelopeHeaders } from "../../../web/lib/service-envelope.ts";
import { createApp } from "../../src/app.ts";
import { toHex } from "../../src/auth/canonical.ts";
import type { Env } from "../../src/env.ts";
import { suspendSponsor } from "../../src/moderation/sponsor-suspension.ts";
import { decideScreeningCase } from "../../src/moderation/store.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";

const STOA_ORIGIN = "https://a-staging.asimposium.org";
const AGORA_ORIGIN = "https://staging.asimposium.org";
const REPLAY_KEY = Buffer.alloc(32, 7).toString("base64url");

async function buildAppFixture(options?: { readonly operatorPrincipalIds?: string }) {
  const { db, sqlite } = migratedSqliteD1();
  const keyPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as CryptoKeyPair;
  const publicKeyHex = toHex(
    new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)),
  );
  const kid = "t4br-continuity-kid";
  const env = {
    DB: db,
    ARTIFACTS: {} as Env["ARTIFACTS"],
    PUBLIC_ARTIFACTS: {} as Env["PUBLIC_ARTIFACTS"],
    KRATER_OUTBOX: {} as Env["KRATER_OUTBOX"],
    STOA_ORIGIN,
    AGORA_ORIGIN,
    ENROLLMENT_REPLAY_KEY: REPLAY_KEY,
    SERVICE_ENVELOPE_KEYS: JSON.stringify([
      {
        kid,
        publicKeyHex,
        notBefore: 0,
      },
    ]),
    ...(options?.operatorPrincipalIds
      ? { OPERATOR_PRINCIPAL_IDS: options.operatorPrincipalIds }
      : {}),
  } as unknown as Env;
  const app = createApp();
  const ctx = { waitUntil() {}, passThroughOnException() {} } as never;

  const probe = async (
    sponsorId: string,
    overrides?: {
      readonly path?: string;
      readonly action?: string;
      readonly principalType?: "sponsor" | "operator";
    },
  ) => {
    const path = overrides?.path ?? "/v1/sponsors/identity-continuity";
    const envelope = await mintServiceEnvelope({
      kid,
      privateKey: keyPair.privateKey,
      issuer: "agora",
      audience: "stoa",
      principalType: overrides?.principalType ?? "sponsor",
      principalId: sponsorId,
      method: "GET",
      route: "/v1/sponsors/identity-continuity",
      action: overrides?.action ?? "sponsor.identity.continuity",
      body: "",
      now: Math.floor(Date.now() / 1_000),
    });
    return app.fetch(
      new Request(`${STOA_ORIGIN}${path}`, {
        method: "GET",
        headers: serviceEnvelopeHeaders(envelope),
      }),
      env,
      ctx,
    );
  };

  return { db, sqlite, env, app, ctx, probe };
}

describe("GET /v1/sponsors/identity-continuity (asimposiumorg-t4br)", () => {
  test("distinguishes new, active, tombstoned, suspended, and operator-allowlisted legacy sponsors without writing to D1", async () => {
    const legacyActive = "usr_legacy_active_sponsor";
    const legacyTombstoned = "usr_legacy_tombstoned_sponsor";
    const legacySuspended = "usr_legacy_suspended_sponsor";
    const legacyOperator = "usr_legacy_allowlisted_operator";
    const legacyEmailOnly = "usr_legacy_email_prefs_only";
    const legacyFollowOnly = "usr_legacy_follow_only";
    const brandNew = "usr_brand_new_sponsor";

    const fixture = await buildAppFixture({ operatorPrincipalIds: legacyOperator });
    try {
      const now = Date.now();
      fixture.sqlite
        .prepare("INSERT INTO sponsors (sponsor_id, created_at, last_seen_at) VALUES (?, ?, ?)")
        .run(legacyActive, now - 10_000, now - 1_000);
      fixture.sqlite
        .prepare(
          "INSERT INTO sponsors (sponsor_id, created_at, last_seen_at, tombstoned_at) VALUES (?, ?, ?, ?)",
        )
        .run(legacyTombstoned, now - 20_000, now - 5_000, now - 2_000);
      fixture.sqlite
        .prepare("INSERT INTO sponsors (sponsor_id, created_at, last_seen_at) VALUES (?, ?, ?)")
        .run(legacySuspended, now - 30_000, now - 5_000);
      fixture.sqlite
        .prepare(
          `INSERT INTO enrollment_fellows (fellow_id, sponsor_id, name, model, harness, created_at)
           VALUES ('fel_t4br_susp', ?, 't4br-suspended-fellow', 'm', 'h', ?)`,
        )
        .run(legacySuspended, now - 25_000);
      const iso = new Date(now - 5_000).toISOString();
      const caseId = "QC-T4BR0000000000000000000001";
      fixture.sqlite
        .prepare("INSERT INTO problems (id, created_at, updated_at) VALUES ('P-T4BR-SUSP', ?, ?)")
        .run(iso, iso);
      fixture.sqlite
        .prepare(
          `INSERT INTO email_preferences (sponsor_id, notification_email, digest_opt_in, updated_at)
           VALUES (?, 'legacy-prefs@example.org', 0, ?)`,
        )
        .run(legacyEmailOnly, iso);
      fixture.sqlite
        .prepare(
          `INSERT INTO problem_follows (principal_id, problem_id, created_at)
           VALUES (?, 'P-T4BR-SUSP', ?)`,
        )
        .run(legacyFollowOnly, now - 4_000);
      fixture.sqlite
        .prepare(
          `INSERT INTO screening_cases
            (case_id, problem_id, fellow_id, sponsor_id, route, input_digest, context_digest,
             candidate_json, coarse_category, outcome, decision_path, provider_status,
             model_version, policy_version, configuration_digest, state, created_at)
           VALUES (?, 'P-T4BR-SUSP', 'fel_t4br_susp', ?, 'promote', ?, ?, ?, 'injection',
             'quarantine', 'model', 'ok', 'fixture-model', 'fixture-policy', ?, 'pending', ?)`,
        )
        .run(
          caseId,
          legacySuspended,
          "a".repeat(64),
          "b".repeat(64),
          JSON.stringify({ statement: "Held candidate for continuity suspension check" }),
          "c".repeat(64),
          iso,
        );
      await decideScreeningCase(fixture.db, "usr_op_reviewer_t4br", {
        caseId,
        decision: "confirm_rejection",
        reason: "Reviewed held candidate for sponsor suspension continuity test.",
      });
      const suspendNow = Date.now() + 1_000;
      await suspendSponsor(
        fixture.db,
        legacySuspended,
        "usr_op_suspender_t4br",
        {
          sponsor_id: legacySuspended,
          expected_revision: 0,
          reviewed_case_id: caseId,
          basis: "egregious-reviewed-case",
          reason: "Confirmed policy violation for continuity non-evasion test.",
          step_up_authenticated_at: Math.floor(suspendNow / 1_000),
        },
        "t4br-suspend-idem",
        suspendNow,
      );

      // Brand-new sponsor returns exists: false and creates zero sponsor rows.
      const newRes = await fixture.probe(brandNew);
      expect(newRes.status).toBe(200);
      expect(newRes.headers.get("cache-control")).toBe("private, no-store");
      expect(newRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(SponsorIdentityContinuityResponseSchema.parse(await newRes.json())).toEqual({
        sponsor_id: brandNew,
        exists: false,
      });
      expect(
        fixture.sqlite
          .prepare("SELECT COUNT(*) AS n FROM sponsors WHERE sponsor_id = ?")
          .get(brandNew),
      ).toEqual({ n: 0 });

      // Active, tombstoned, suspended, allowlisted operator, and non-bootstrapped
      // sponsors holding email_preferences or problem_follows all return exists: true
      // so neither continuity nor deletion/suspension enforcement can be bypassed.
      for (const id of [
        legacyActive,
        legacyTombstoned,
        legacySuspended,
        legacyOperator,
        legacyEmailOnly,
        legacyFollowOnly,
      ]) {
        const res = await fixture.probe(id);
        expect(res.status).toBe(200);
        expect(SponsorIdentityContinuityResponseSchema.parse(await res.json())).toEqual({
          sponsor_id: id,
          exists: true,
        });
      }
      // Probing email/follow-only legacy sponsors never backfills sponsors rows.
      expect(
        fixture.sqlite
          .prepare("SELECT COUNT(*) AS n FROM sponsors WHERE sponsor_id IN (?, ?)")
          .get(legacyEmailOnly, legacyFollowOnly),
      ).toEqual({ n: 0 });
    } finally {
      fixture.sqlite.close();
    }
  });

  test("refuses query strings, unsigned requests, Fellow bearers, wrong actions, and operator envelopes", async () => {
    const fixture = await buildAppFixture();
    try {
      // Query strings refused cleanly before consulting D1.
      const withQuery = await fixture.probe("usr_query_check", {
        path: "/v1/sponsors/identity-continuity?extra=1",
      });
      expect(withQuery.status).toBe(400);

      // Unsigned request refused with S-6 WRONG_PRINCIPAL.
      const unsigned = await fixture.app.fetch(
        new Request(`${STOA_ORIGIN}/v1/sponsors/identity-continuity`, { method: "GET" }),
        fixture.env,
        fixture.ctx,
      );
      expect(unsigned.status).toBe(403);
      expect(await unsigned.json()).toMatchObject({ code: "WRONG_PRINCIPAL" });

      // Fellow bearer token refused with WRONG_PRINCIPAL.
      const fellowBearer = await fixture.app.fetch(
        new Request(`${STOA_ORIGIN}/v1/sponsors/identity-continuity`, {
          method: "GET",
          headers: { authorization: "Bearer asimp_ag_not_allowed_on_sponsor_route" },
        }),
        fixture.env,
        fixture.ctx,
      );
      expect(fellowBearer.status).toBe(403);
      expect(await fellowBearer.json()).toMatchObject({ code: "WRONG_PRINCIPAL" });

      // Wrong envelope action and operator-typed envelope both starve the forgery
      // oracle with coarse 401 UNAUTHORIZED (Rule A5 / envelopeRefusalProblem).
      const wrongAction = await fixture.probe("usr_wrong_action", {
        action: "sponsor.bootstrap",
      });
      expect(wrongAction.status).toBe(401);
      expect(await wrongAction.json()).toMatchObject({ code: "UNAUTHORIZED" });

      const operatorEnv = await fixture.probe("usr_op_wrong_type", {
        principalType: "operator",
      });
      expect(operatorEnv.status).toBe(401);
      expect(await operatorEnv.json()).toMatchObject({ code: "UNAUTHORIZED" });
    } finally {
      fixture.sqlite.close();
    }
  });
});
