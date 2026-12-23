import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  EnrollmentHelloResponseSchema,
  encodeSponsorFellowCursor,
  ProblemDocumentSchema,
  SponsorAccountDeletePreviewResponseSchema,
  SponsorAccountDeleteResponseSchema,
  SponsorAccountExportResponseSchema,
  SponsorFellowListResponseSchema,
  SponsorFellowTransferAcceptResponseSchema,
  SponsorFellowTransferInitiateResponseSchema,
  SponsorFellowTransferListResponseSchema,
  SponsorFellowTransferSummarySchema,
} from "@asimposium/contracts";
import {
  type SponsorDataExportCursor,
  SponsorDataExportResponseSchema,
} from "@asimposium/contracts/account-export";
import { mintServiceEnvelope, serviceEnvelopeHeaders } from "../../../web/lib/service-envelope.ts";
import { toHex } from "../../src/auth/canonical";
import { authenticateServiceEnvelopeRequest } from "../../src/auth/http";
import { VerificationKeyring } from "../../src/auth/keyring";
import { MemoryNonceStore } from "../../src/auth/nonce";
import { loadFellowCard } from "../../src/discovery/fellow-service.ts";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import { createEnrollmentRouter } from "../../src/enrollment/router.ts";
import {
  EnrollmentService,
  type EnrollmentStore,
  enrollmentReplayProtectorFromBase64Url,
  type IdempotencyAttempt,
  InMemoryEnrollmentStore,
} from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";

const MIGRATIONS = resolve(import.meta.dir, "../../../../db/migrations");
const NOW = 1_786_000_000;
const TEST_STOA_ORIGIN = "https://a.asimposium.org";
const SPONSOR_A = "usr_01JXYZSPONSORA00000000";
const SPONSOR_B = "usr_01JXYZSPONSORB00000000";
const SPONSOR_FOREIGN = "usr_01JXYZSPONSORC00000000";

type LocalBinding = string | number | null;

function localD1(sqlite: Database) {
  const prepare = (query: string) => {
    const methods = (...values: LocalBinding[]) => ({
      async run() {
        const statement = sqlite.prepare<unknown, LocalBinding[]>(query);
        if (statement.columnNames.length > 0) {
          const rows = statement.all(...values);
          return { success: true, results: rows, meta: { changes: 0 } };
        }
        const result = statement.run(...values);
        return { success: true, results: [], meta: { changes: result.changes } };
      },
      async first<T>(): Promise<T | null> {
        const row = sqlite.prepare<T, LocalBinding[]>(query).get(...values);
        return (row ?? null) as T | null;
      },
      async all<T>(): Promise<{ success: true; results: T[] }> {
        const rows = sqlite.prepare<T, LocalBinding[]>(query).all(...values) as T[];
        return { success: true, results: rows };
      },
    });
    return {
      bind(...values: LocalBinding[]) {
        return methods(...values);
      },
      ...methods(),
    };
  };

  return {
    prepare,
    async batch(statements: readonly { run(): Promise<unknown> }[]) {
      sqlite.run("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.run("COMMIT");
        return results;
      } catch (error) {
        sqlite.run("ROLLBACK");
        throw error;
      }
    },
  } as unknown as Env["DB"];
}

function createMigratedDb(): { db: Env["DB"]; raw: Database } {
  const sqlite = new Database(":memory:", { strict: true });
  const files = readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const file of files) {
    sqlite.run(readFileSync(join(MIGRATIONS, file), "utf8"));
  }
  return { db: localD1(sqlite), raw: sqlite };
}

class MutableClock {
  value: number;
  constructor(initial = NOW * 1_000) {
    this.value = initial;
  }
  now(): number {
    return this.value;
  }
}

interface TestHarness {
  app: ReturnType<typeof createEnrollmentRouter>;
  service: EnrollmentService;
  store: EnrollmentStore;
  clock: MutableClock;
  sign(
    body: string | Uint8Array,
    route: string,
    action: string,
    method?: string,
    principalId?: string,
  ): Promise<Headers>;
}

async function createTestHarness(customStore?: EnrollmentStore): Promise<TestHarness> {
  const clock = new MutableClock();
  const store = customStore ?? new InMemoryEnrollmentStore();
  const keypair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as CryptoKeyPair;
  const keyring = new VerificationKeyring([
    {
      kid: "agora-sponsor-test",
      publicKeyHex: toHex(new Uint8Array(await crypto.subtle.exportKey("raw", keypair.publicKey))),
      notBefore: 0,
    },
  ]);
  const nonces = new MemoryNonceStore();
  const service = new EnrollmentService({
    stoaOrigin: TEST_STOA_ORIGIN,
    agoraOrigin: "https://asimposium.org",
    store,
    replayProtector: enrollmentReplayProtectorFromBase64Url(
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    ),
    clock,
  });

  let seq = 0;
  const sign = async (
    body: string | Uint8Array,
    route: string,
    action: string,
    method = "POST",
    principalId = SPONSOR_A,
  ): Promise<Headers> => {
    const envelope = await mintServiceEnvelope({
      privateKey: keypair.privateKey,
      kid: "agora-sponsor-test",
      now: Math.floor(clock.now() / 1_000),
      method,
      route,
      action,
      principalId,
      body,
    });
    const headers = new Headers(serviceEnvelopeHeaders(envelope));
    if (method === "POST") {
      seq += 1;
      headers.set("idempotency-key", `test-key-${seq}`);
    }
    return headers;
  };

  const app = createEnrollmentRouter({
    service,
    verifiedSponsor: async (request, route, action) => {
      const result = await authenticateServiceEnvelopeRequest(request, {
        keyring,
        nonces,
        now: Math.floor(clock.now() / 1_000),
        issuer: "agora",
        audience: "stoa",
        route,
        permittedActions: [action],
      });
      if (!result.ok) return result.response;
      return {
        principal: {
          type: "sponsor",
          sponsorId: result.verification.principal.id,
        } as const,
        rawBody: result.rawBody,
      };
    },
  });

  return { app, service, store, clock, sign };
}

describe("W3.8 Sponsor/Fellow Lifecycle: Transfer, Export, Deletion", () => {
  describe("EnrollmentService & InMemoryEnrollmentStore", () => {
    test("complete bilateral transfer flow with pause, credential revocation, and step-up enforcement", async () => {
      const { service, clock } = await createTestHarness();
      const sponsorAPrincipal = { type: "sponsor" as const, sponsorId: SPONSOR_A };
      const sponsorBPrincipal = { type: "sponsor" as const, sponsorId: SPONSOR_B };
      const foreignPrincipal = { type: "sponsor" as const, sponsorId: SPONSOR_FOREIGN };

      await service.bootstrapSponsor(sponsorAPrincipal);
      await service.bootstrapSponsor(sponsorBPrincipal);

      // Mint and approve a Fellow for sponsor A
      const firstDirective = "PRIVATE_TRANSFER_DIRECTIVE: check the finite boundary cases.";
      const mint = await service.mint(sponsorAPrincipal, {
        requested_scopes: ["review"],
        first_directive: firstDirective,
        event_budget: 75,
      });
      const claim = await service.claim({
        enrollment_id: mint.enrollmentId,
        secret: mint.secret,
        name: "test-fellow-orchid",
        model: "openai/gpt-5",
        harness: "codex",
      });
      await service.decide(sponsorAPrincipal, mint.enrollmentId, {
        enrollment_id: mint.enrollmentId,
        decision: "approve",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });

      const poll = await service.poll({ flow_handle: claim.flowHandle });
      expect(poll.status).toBe("approved");
      const approved = poll as { status: "approved"; token: string };
      const initialBinding = await service.credentialBinding(approved.token);
      expect(initialBinding).toBeDefined();
      expect(initialBinding?.sponsorId).toBe(SPONSOR_A);
      expect((await service.fellows(sponsorAPrincipal))[0]?.grantedResources).toEqual({
        eventBudget: 75,
      });
      // The summary is a copy: reading it cannot erase the Fellow's private grant.
      expect(
        (await service.credentialBinding(approved.token))?.grantedResources.firstDirective,
      ).toBe(firstDirective);
      const fellowId = initialBinding!.fellowId;
      const initialToken = approved.token;

      // Step-up verification failure
      expect(
        service.initiateSponsorFellowTransfer(sponsorAPrincipal, {
          fellow_id: fellowId,
          target_sponsor_id: SPONSOR_B,
          confirm: "initiate-fellow-transfer",
          step_up_authenticated_at: 0,
        }),
      ).rejects.toThrow("STEP_UP_REQUIRED");

      // Transfer to self forbidden
      expect(
        service.initiateSponsorFellowTransfer(sponsorAPrincipal, {
          fellow_id: fellowId,
          target_sponsor_id: SPONSOR_A,
          confirm: "initiate-fellow-transfer",
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        }),
      ).rejects.toThrow("TRANSFER_SELF_FORBIDDEN");

      // Non-owner cannot initiate transfer
      expect(
        service.initiateSponsorFellowTransfer(sponsorBPrincipal, {
          fellow_id: fellowId,
          target_sponsor_id: SPONSOR_A,
          confirm: "initiate-fellow-transfer",
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        }),
      ).rejects.toThrow("TRANSFER_FELLOW_NOT_OWNED");

      // Initiate valid transfer
      const initiateRes = await service.initiateSponsorFellowTransfer(sponsorAPrincipal, {
        fellow_id: fellowId,
        target_sponsor_id: SPONSOR_B,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const parsedInitiate = SponsorFellowTransferInitiateResponseSchema.parse(initiateRes);
      expect(parsedInitiate.transfer_id.startsWith("TRF-")).toBe(true);
      expect(parsedInitiate.status).toBe("pending");
      expect(parsedInitiate.manifest.fellow_id).toBe(fellowId);
      expect(parsedInitiate.manifest.private_workshop_access_moves).toBe(true);
      expect(parsedInitiate.manifest.credential_rotation_required).toBe(true);
      expect(parsedInitiate.manifest.public_attribution_immutable).toBe(true);

      const transferId = parsedInitiate.transfer_id;

      // Cannot initiate second transfer while one is pending
      expect(
        service.initiateSponsorFellowTransfer(sponsorAPrincipal, {
          fellow_id: fellowId,
          target_sponsor_id: SPONSOR_B,
          confirm: "initiate-fellow-transfer",
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        }),
      ).rejects.toThrow("TRANSFER_PENDING_EXISTS");

      // List transfers
      const listA = await service.listSponsorFellowTransfers(sponsorAPrincipal);
      expect(listA.outgoing.length).toBe(1);
      expect(listA.outgoing[0]?.transfer_id).toBe(transferId);
      expect(listA.incoming.length).toBe(0);

      const listB = await service.listSponsorFellowTransfers(sponsorBPrincipal);
      expect(listB.incoming.length).toBe(1);
      expect(listB.incoming[0]?.transfer_id).toBe(transferId);
      expect(listB.outgoing.length).toBe(0);

      // Get transfer
      const getRes = await service.getSponsorFellowTransfer(sponsorBPrincipal, transferId);
      expect(getRes.transfer_id).toBe(transferId);
      expect(getRes.status).toBe("pending");

      // Foreign sponsor cannot get transfer
      expect(service.getSponsorFellowTransfer(foreignPrincipal, transferId)).rejects.toThrow(
        "TRANSFER_UNAUTHORIZED",
      );

      // Target sponsor cannot cancel
      expect(
        service.cancelSponsorFellowTransfer(sponsorBPrincipal, {
          transfer_id: transferId,
          confirm: "cancel-fellow-transfer",
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        }),
      ).rejects.toThrow("TRANSFER_UNAUTHORIZED");

      // Source sponsor cannot accept or reject
      expect(
        service.acceptSponsorFellowTransfer(sponsorAPrincipal, {
          transfer_id: transferId,
          confirm: "accept-fellow-transfer",
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        }),
      ).rejects.toThrow("TRANSFER_UNAUTHORIZED");
      expect(
        service.rejectSponsorFellowTransfer(sponsorAPrincipal, {
          transfer_id: transferId,
          confirm: "reject-fellow-transfer",
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        }),
      ).rejects.toThrow("TRANSFER_UNAUTHORIZED");

      // Target sponsor accepts transfer
      const acceptRes = await service.acceptSponsorFellowTransfer(sponsorBPrincipal, {
        transfer_id: transferId,
        confirm: "accept-fellow-transfer",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const parsedAccept = SponsorFellowTransferAcceptResponseSchema.parse(acceptRes);
      expect(parsedAccept.acknowledged).toBe(true);
      expect(parsedAccept.fellow_status).toBe("paused");
      expect(parsedAccept.rebind_required).toBe(true);
      expect(parsedAccept.revoked_credentials_count).toBeGreaterThanOrEqual(1);

      // Old credential is now revoked!
      const revokedBinding = await service.credentialBinding(initialToken);
      expect(revokedBinding).toBeUndefined();

      // Resolved transfer cannot be accepted again
      expect(
        service.acceptSponsorFellowTransfer(sponsorBPrincipal, {
          transfer_id: transferId,
          confirm: "accept-fellow-transfer",
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        }),
      ).rejects.toThrow("TRANSFER_NOT_PENDING");

      // Fellow is now owned by Sponsor B
      const fellowsB = await service.fellowPage(sponsorBPrincipal);
      expect(fellowsB.fellows.some((f) => f.fellowId === fellowId)).toBe(true);
      expect(fellowsB.fellows[0]?.grantedResources).toEqual({ eventBudget: 75 });
      expect(
        JSON.stringify(
          await service.fellowPage(sponsorBPrincipal, {
            granted_at: clock.now() + 1,
            fellow_id: fellowId,
          }),
        ),
      ).not.toContain(firstDirective);
      const fellowsA = await service.fellowPage(sponsorAPrincipal);
      expect(fellowsA.fellows.some((f) => f.fellowId === fellowId)).toBe(false);
    });

    test("transfer cancellation and rejection lifecycle", async () => {
      const { service, clock } = await createTestHarness();
      const sponsorAPrincipal = { type: "sponsor" as const, sponsorId: SPONSOR_A };
      const sponsorBPrincipal = { type: "sponsor" as const, sponsorId: SPONSOR_B };

      await service.bootstrapSponsor(sponsorAPrincipal);
      await service.bootstrapSponsor(sponsorBPrincipal);

      // Create Fellow
      const mint1 = await service.mint(sponsorAPrincipal, {
        requested_scopes: ["review"],
      });
      const claim1 = await service.claim({
        enrollment_id: mint1.enrollmentId,
        secret: mint1.secret,
        name: "test-fellow-reject",
        model: "openai/gpt-5",
        harness: "codex",
      });
      await service.decide(sponsorAPrincipal, mint1.enrollmentId, {
        enrollment_id: mint1.enrollmentId,
        decision: "approve",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const poll1 = await service.poll({ flow_handle: claim1.flowHandle });
      expect(poll1.status).toBe("approved");
      const approved1 = poll1 as { status: "approved"; token: string };
      const binding1 = await service.credentialBinding(approved1.token);
      expect(binding1).toBeDefined();
      const fellowId = binding1!.fellowId;

      // 1. Test Cancellation
      const init1 = await service.initiateSponsorFellowTransfer(sponsorAPrincipal, {
        fellow_id: fellowId,
        target_sponsor_id: SPONSOR_B,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const cancelRes = await service.cancelSponsorFellowTransfer(sponsorAPrincipal, {
        transfer_id: init1.transfer_id,
        confirm: "cancel-fellow-transfer",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      expect(cancelRes.status).toBe("cancelled");
      expect(
        service.acceptSponsorFellowTransfer(sponsorBPrincipal, {
          transfer_id: init1.transfer_id,
          confirm: "accept-fellow-transfer",
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        }),
      ).rejects.toThrow("TRANSFER_NOT_PENDING");

      // 2. Test Rejection
      const init2 = await service.initiateSponsorFellowTransfer(sponsorAPrincipal, {
        fellow_id: fellowId,
        target_sponsor_id: SPONSOR_B,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const rejectRes = await service.rejectSponsorFellowTransfer(sponsorBPrincipal, {
        transfer_id: init2.transfer_id,
        confirm: "reject-fellow-transfer",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      expect(rejectRes.status).toBe("rejected");
      expect(
        service.cancelSponsorFellowTransfer(sponsorAPrincipal, {
          transfer_id: init2.transfer_id,
          confirm: "cancel-fellow-transfer",
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        }),
      ).rejects.toThrow("TRANSFER_NOT_PENDING");

      // 3. Test 24-hour expiration
      const init3 = await service.initiateSponsorFellowTransfer(sponsorAPrincipal, {
        fellow_id: fellowId,
        target_sponsor_id: SPONSOR_B,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      // Advance clock by 25 hours
      clock.value += 25 * 60 * 60 * 1000;
      expect(
        service.acceptSponsorFellowTransfer(sponsorBPrincipal, {
          transfer_id: init3.transfer_id,
          confirm: "accept-fellow-transfer",
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        }),
      ).rejects.toThrow("TRANSFER_EXPIRED");
    });

    test("sponsor account export, delete preview, and irreversible deletion", async () => {
      const { service, clock } = await createTestHarness();
      const sponsorPrincipal = { type: "sponsor" as const, sponsorId: SPONSOR_A };
      await service.bootstrapSponsor(sponsorPrincipal);

      // Create a fellow and token
      const mint = await service.mint(sponsorPrincipal, {
        requested_scopes: ["review"],
      });
      const claim = await service.claim({
        enrollment_id: mint.enrollmentId,
        secret: mint.secret,
        name: "test-fellow-export",
        model: "openai/gpt-5",
        harness: "codex",
      });
      await service.decide(sponsorPrincipal, mint.enrollmentId, {
        enrollment_id: mint.enrollmentId,
        decision: "approve",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const poll = await service.poll({ flow_handle: claim.flowHandle });
      const fellowToken = (poll as { token: string }).token;
      expect(await service.credentialBinding(fellowToken)).toBeDefined();

      // Export account
      const exportRes = await service.exportSponsorAccount(sponsorPrincipal);
      const parsedExport = SponsorAccountExportResponseSchema.parse(exportRes);
      expect(parsedExport.version).toBe("asimposium.sponsor-export.v1");
      expect(parsedExport.sponsor_id).toBe(SPONSOR_A);
      expect(parsedExport.fellows.length).toBe(1);
      expect(parsedExport.fellows[0]?.name).toBe("test-fellow-export");

      // Delete preview
      const previewRes = await service.previewDeleteSponsorAccount(sponsorPrincipal);
      const parsedPreview = SponsorAccountDeletePreviewResponseSchema.parse(previewRes);
      expect(parsedPreview.active_fellows_count).toBe(1);
      expect(parsedPreview.active_credentials_count).toBe(1);
      expect(parsedPreview.backup_residual_window_days).toBeNull();
      expect(parsedPreview.physical_erasure_deadline).toBeNull();

      // Delete confirm without step-up fails
      expect(
        service.deleteSponsorAccount(sponsorPrincipal, {
          confirm: "delete-sponsor-account-and-revoke-all-fellows",
          expected_preview: parsedPreview.review,
          step_up_authenticated_at: 0,
        }),
      ).rejects.toThrow("STEP_UP_REQUIRED");

      // Delete confirm with bad string fails
      expect(
        service.deleteSponsorAccount(sponsorPrincipal, {
          confirm: "bad-confirm-string",
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        }),
      ).rejects.toThrow("SPONSOR_DELETE_BODY_INVALID");

      // Successful deletion
      const deleteRes = await service.deleteSponsorAccount(sponsorPrincipal, {
        confirm: "delete-sponsor-account-and-revoke-all-fellows",
        expected_preview: parsedPreview.review,
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const parsedDelete = SponsorAccountDeleteResponseSchema.parse(deleteRes);
      expect(parsedDelete.acknowledged).toBe(true);
      expect(parsedDelete.revoked_fellows_count).toBe(1);
      expect(parsedDelete.revoked_credentials_count).toBe(1);
      expect(parsedDelete.retention_control_record.action).toBe("delete-account-private-data");
      expect(parsedDelete.deletion_receipt.backupRetentionWindowDays).toBeNull();
      expect(parsedDelete.deletion_receipt.expectedPhysicalErasureDeadline).toBeNull();

      // Credential is now revoked
      expect(await service.credentialBinding(fellowToken)).toBeUndefined();

      // Deleted sponsor cannot mint, bootstrap, or perform actions
      expect(
        service.mint(sponsorPrincipal, {
          requested_scopes: ["review"],
        }),
      ).rejects.toThrow("SPONSOR_ACCOUNT_DELETED");
    });
  });

  describe("D1EnrollmentStore Integration (Migration 0077 Triggers & Constraints)", () => {
    test("atomic transfer acceptance and account deletion triggers on SQLite", async () => {
      const { db, raw } = createMigratedDb();
      const store = new D1EnrollmentStore(db);
      const { service, clock } = await createTestHarness(store);

      const sponsorAPrincipal = { type: "sponsor" as const, sponsorId: SPONSOR_A };
      const sponsorBPrincipal = { type: "sponsor" as const, sponsorId: SPONSOR_B };

      await service.bootstrapSponsor(sponsorAPrincipal);
      await service.bootstrapSponsor(sponsorBPrincipal);

      // Mint and approve Fellow
      const mint = await service.mint(sponsorAPrincipal, {
        requested_scopes: ["review"],
      });
      const claim = await service.claim({
        enrollment_id: mint.enrollmentId,
        secret: mint.secret,
        name: "d1-test-fellow",
        model: "openai/gpt-5",
        harness: "codex",
      });
      await service.decide(sponsorAPrincipal, mint.enrollmentId, {
        enrollment_id: mint.enrollmentId,
        decision: "approve",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const poll = await service.poll({ flow_handle: claim.flowHandle });
      expect(poll.status).toBe("approved");
      const approved = poll as { status: "approved"; token: string };
      const fellowToken = approved.token;
      const binding = await service.credentialBinding(fellowToken);
      expect(binding).toBeDefined();
      const fellowId = binding!.fellowId;

      // Initiate transfer
      const init = await service.initiateSponsorFellowTransfer(sponsorAPrincipal, {
        fellow_id: fellowId,
        target_sponsor_id: SPONSOR_B,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });

      // An offer whose time is over reads as expired, without a write that could fail.
      const late = init.expires_at + 1;
      for (const seen of [
        (await store.listTransfers(SPONSOR_A, late)).outgoing[0],
        (await store.listTransfers(SPONSOR_B, late)).incoming[0],
        await store.getTransfer(init.transfer_id, SPONSOR_B, late),
      ])
        expect(seen).toMatchObject({ status: "expired", resolved_at: init.expires_at });
      expect(await store.getTransfer(init.transfer_id, SPONSOR_B, clock.now())).toMatchObject({
        status: "pending",
        resolved_at: null,
      });

      // Accept transfer on D1
      const accept = await service.acceptSponsorFellowTransfer(sponsorBPrincipal, {
        transfer_id: init.transfer_id,
        confirm: "accept-fellow-transfer",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      expect(accept.acknowledged).toBe(true);
      expect(accept.fellow_status).toBe("paused");
      expect(accept.revoked_credentials_count).toBeGreaterThanOrEqual(1);

      // Verify fellow token revoked in D1
      expect(await service.credentialBinding(fellowToken)).toBeUndefined();

      // Verify fellow owner updated in D1
      const fellowRow = raw
        .prepare("SELECT sponsor_id, status FROM enrollment_fellows WHERE fellow_id = ?")
        .get(fellowId) as { sponsor_id: string; status: string };
      expect(fellowRow.sponsor_id).toBe(SPONSOR_B);
      expect(fellowRow.status).toBe("paused");

      // Verify transfer row marked accepted
      const transferRow = raw
        .prepare("SELECT status, resolved_at FROM sponsor_fellow_transfers WHERE transfer_id = ?")
        .get(init.transfer_id) as { status: string; resolved_at: number };
      expect(transferRow.status).toBe("accepted");
      expect(transferRow.resolved_at).toBeGreaterThan(0);

      const rebind = await service.createSponsorFellowRebind(sponsorBPrincipal, {
        fellow_id: fellowId,
        confirm: "rebind-transferred-fellow",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const deletionPreview = await service.previewDeleteSponsorAccount(sponsorBPrincipal);
      expect(deletionPreview.active_fellows_count).toBe(0);
      expect(deletionPreview.fellows_to_revoke_count).toBe(1);
      expect(deletionPreview.pending_rebinds_count).toBe(1);

      // Delete Sponsor B account on D1
      const deleteRes = await service.deleteSponsorAccount(sponsorBPrincipal, {
        confirm: "delete-sponsor-account-and-revoke-all-fellows",
        expected_preview: deletionPreview.review,
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      expect(deleteRes.acknowledged).toBe(true);
      expect(deleteRes.superseded_rebinds_count).toBe(1);
      expect(
        raw.query("SELECT status FROM fellow_rebinds WHERE rebind_id = ?").get(rebind.rebind_id),
      ).toEqual({ status: "superseded" });
      await expect(service.rebindCapsule(rebind.rebind_id)).rejects.toThrow("REBIND_CLAIM_INVALID");

      // Verify sponsor B tombstoned
      const sponsorRow = raw
        .prepare("SELECT tombstoned_at FROM sponsors WHERE sponsor_id = ?")
        .get(SPONSOR_B) as { tombstoned_at: number | null };
      expect(sponsorRow.tombstoned_at).not.toBeNull();

      // Verify fellow revoked
      const revokedFellowRow = raw
        .prepare("SELECT status FROM enrollment_fellows WHERE fellow_id = ?")
        .get(fellowId) as { status: string };
      expect(revokedFellowRow.status).toBe("revoked");
    });
  });

  describe("HTTP Router Endpoints & Problem Documents", () => {
    test("POST /v1/sponsors/transfers, GET /v1/sponsors/transfers, and decisions via HTTP", async () => {
      const { app, service, clock, sign } = await createTestHarness();
      const sponsorAPrincipal = { type: "sponsor" as const, sponsorId: SPONSOR_A };
      const sponsorBPrincipal = { type: "sponsor" as const, sponsorId: SPONSOR_B };

      await service.bootstrapSponsor(sponsorAPrincipal);
      await service.bootstrapSponsor(sponsorBPrincipal);

      // Create Fellow
      const mint = await service.mint(sponsorAPrincipal, {
        requested_scopes: ["review"],
      });
      const claim = await service.claim({
        enrollment_id: mint.enrollmentId,
        secret: mint.secret,
        name: "http-transfer-fellow",
        model: "openai/gpt-5",
        harness: "codex",
      });
      await service.decide(sponsorAPrincipal, mint.enrollmentId, {
        enrollment_id: mint.enrollmentId,
        decision: "approve",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const poll = await service.poll({ flow_handle: claim.flowHandle });
      expect(poll.status).toBe("approved");
      const approved = poll as { status: "approved"; token: string };
      const binding = await service.credentialBinding(approved.token);
      expect(binding).toBeDefined();
      const fellowId = binding!.fellowId;

      // 1. POST /v1/sponsors/transfers (Initiate)
      const initiateBody = JSON.stringify({
        fellow_id: fellowId,
        target_sponsor_id: SPONSOR_B,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const initHeaders = await sign(
        initiateBody,
        "/v1/sponsors/transfers",
        "sponsor.transfer.initiate",
        "POST",
        SPONSOR_A,
      );
      const initReq = new Request("https://a.asimposium.org/v1/sponsors/transfers", {
        method: "POST",
        headers: initHeaders,
        body: initiateBody,
      });
      const initRes = await app.fetch(initReq);
      expect(initRes.status).toBe(201);
      const initJson = await initRes.json();
      const parsedInit = SponsorFellowTransferInitiateResponseSchema.parse(initJson);
      const transferId = parsedInit.transfer_id;

      // 2. GET /v1/sponsors/transfers (List)
      const listHeaders = await sign(
        "",
        "/v1/sponsors/transfers",
        "sponsor.transfer.list",
        "GET",
        SPONSOR_A,
      );
      const listReq = new Request("https://a.asimposium.org/v1/sponsors/transfers", {
        method: "GET",
        headers: listHeaders,
      });
      const listRes = await app.fetch(listReq);
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json();
      const parsedList = SponsorFellowTransferListResponseSchema.parse(listJson);
      expect(parsedList.outgoing.some((t) => t.transfer_id === transferId)).toBe(true);

      // 3. GET /v1/sponsors/transfers/:transferId (Get Detail)
      const getHeaders = await sign(
        "",
        `/v1/sponsors/transfers/${transferId}`,
        "sponsor.transfer.get",
        "GET",
        SPONSOR_B,
      );
      const getReq = new Request(`https://a.asimposium.org/v1/sponsors/transfers/${transferId}`, {
        method: "GET",
        headers: getHeaders,
      });
      const getRes = await app.fetch(getReq);
      expect(getRes.status).toBe(200);
      const getJson = await getRes.json();
      const parsedSummary = SponsorFellowTransferSummarySchema.parse(getJson);
      expect(parsedSummary.transfer_id).toBe(transferId);

      // 4. POST /v1/sponsors/transfers/:transferId/accept (Accept)
      const acceptBody = JSON.stringify({
        transfer_id: transferId,
        confirm: "accept-fellow-transfer",
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const acceptHeaders = await sign(
        acceptBody,
        `/v1/sponsors/transfers/${transferId}/accept`,
        "sponsor.transfer.accept",
        "POST",
        SPONSOR_B,
      );
      const acceptReq = new Request(
        `https://a.asimposium.org/v1/sponsors/transfers/${transferId}/accept`,
        {
          method: "POST",
          headers: acceptHeaders,
          body: acceptBody,
        },
      );
      const acceptRes = await app.fetch(acceptReq);
      expect(acceptRes.status).toBe(200);
      const acceptJson = await acceptRes.json();
      const parsedAccept = SponsorFellowTransferAcceptResponseSchema.parse(acceptJson);
      expect(parsedAccept.acknowledged).toBe(true);
      expect(parsedAccept.fellow_status).toBe("paused");
    });

    test("GET /v1/sponsors/account/export, /delete-preview, and POST /delete via HTTP", async () => {
      const { app, service, clock, sign } = await createTestHarness();
      const sponsorPrincipal = { type: "sponsor" as const, sponsorId: SPONSOR_A };
      await service.bootstrapSponsor(sponsorPrincipal);

      // 1. GET /v1/sponsors/account/export
      const exportHeaders = await sign(
        "",
        "/v1/sponsors/account/export",
        "sponsor.account.export",
        "GET",
        SPONSOR_A,
      );
      const exportRes = await app.fetch(
        new Request("https://a.asimposium.org/v1/sponsors/account/export", {
          method: "GET",
          headers: exportHeaders,
        }),
      );
      expect(exportRes.status).toBe(200);
      const exportJson = await exportRes.json();
      expect(SponsorAccountExportResponseSchema.safeParse(exportJson).success).toBe(true);

      // 2. GET /v1/sponsors/account/delete-preview
      const previewHeaders = await sign(
        "",
        "/v1/sponsors/account/delete-preview",
        "sponsor.account.delete-preview",
        "GET",
        SPONSOR_A,
      );
      const previewRes = await app.fetch(
        new Request("https://a.asimposium.org/v1/sponsors/account/delete-preview", {
          method: "GET",
          headers: previewHeaders,
        }),
      );
      expect(previewRes.status).toBe(200);
      const previewJson = await previewRes.json();
      expect(SponsorAccountDeletePreviewResponseSchema.safeParse(previewJson).success).toBe(true);

      // 3. POST /v1/sponsors/account/delete
      const deleteBody = JSON.stringify({
        confirm: "delete-sponsor-account-and-revoke-all-fellows",
        expected_preview: SponsorAccountDeletePreviewResponseSchema.parse(previewJson).review,
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      const deleteHeaders = await sign(
        deleteBody,
        "/v1/sponsors/account/delete",
        "sponsor.account.delete",
        "POST",
        SPONSOR_A,
      );
      const deleteRes = await app.fetch(
        new Request("https://a.asimposium.org/v1/sponsors/account/delete", {
          method: "POST",
          headers: deleteHeaders,
          body: deleteBody,
        }),
      );
      expect(deleteRes.status).toBe(200);
      const deleteJson = await deleteRes.json();
      expect(SponsorAccountDeleteResponseSchema.safeParse(deleteJson).success).toBe(true);
    });
  });

  describe("Discovery loadFellowCard Integration", () => {
    test("populates transfer_effective_at and updates omitted notes when transfer exists", async () => {
      const { db, raw } = createMigratedDb();

      // Insert sponsor and fellow
      raw.run(
        "INSERT INTO sponsors (sponsor_id, created_at, last_seen_at) VALUES ('spn_1', 1700000000000, 1700000000000)",
      );
      raw.run(
        "INSERT INTO sponsors (sponsor_id, created_at, last_seen_at) VALUES ('spn_2', 1700000000000, 1700000000000)",
      );
      raw.run(
        "INSERT INTO enrollment_fellows (fellow_id, sponsor_id, name, model, harness, status, created_at, status_changed_at) VALUES ('fel_1', 'spn_2', 'test-card-fellow', 'model-1', 'harness-1', 'active', 1700000000000, 1700000000000)",
      );

      // Initial card: without transfer
      const initialCard = await loadFellowCard(db, "fel_1");
      expect(initialCard?.transfer_effective_at).toBeNull();
      expect(
        initialCard?.omitted.some((o) => o.includes("sponsor transfer history is unavailable")),
      ).toBe(true);

      // Record accepted transfer
      const transferTime = 1705000000000;
      raw.run(`
        INSERT INTO sponsor_fellow_transfers (
          transfer_id, fellow_id, source_sponsor_id, target_sponsor_id,
          status, directive_attestation, transfer_manifest_json, request_digest, created_at, expires_at, resolved_at
        ) VALUES (
          'TRF-01JXYZ4K6Q0000000000000000', 'fel_1', 'spn_1', 'spn_2',
          'accepted', 'no_directives', '{}', 'digest', 1704900000000, 1705100000000, ${transferTime}
        )
      `);

      // Card after transfer
      const updatedCard = await loadFellowCard(db, "fel_1");
      expect(updatedCard?.transfer_effective_at).toBe(new Date(transferTime).toISOString());
      expect(
        updatedCard?.omitted.some((o) => o.includes("sponsor transfer history is unavailable")),
      ).toBe(false);
    });
  });
});

// dwml: the post-transfer rebind, driven through the service against both
// stores. The real-bindings lane (fellow-rebind) proves it over HTTP on
// Workerd; this pins the in-memory store to the D1 store's semantics.
describe("post-transfer rebind parity (dwml)", () => {
  const stores: readonly [string, () => EnrollmentStore][] = [
    ["memory", () => new InMemoryEnrollmentStore()],
    ["d1", () => new D1EnrollmentStore(createMigratedDb().db)],
  ];
  test.each(stores)("%s store: mint, refuse, claim, decide and redeem", async (_, makeStore) => {
    const { service, clock } = await createTestHarness(makeStore());
    const a = { type: "sponsor" as const, sponsorId: SPONSOR_A };
    const b = { type: "sponsor" as const, sponsorId: SPONSOR_B };
    const stepUp = () => Math.floor(clock.now() / 1_000);
    await service.bootstrapSponsor(a);
    await service.bootstrapSponsor(b);
    const mint = await service.mint(a, { requested_scopes: ["review"] });
    const identity = { name: "rebind-orchid", model: "openai/gpt-5", harness: "codex" };
    const enrolled = await service.claim({
      enrollment_id: mint.enrollmentId,
      secret: mint.secret,
      ...identity,
    });
    await service.decide(a, mint.enrollmentId, {
      enrollment_id: mint.enrollmentId,
      decision: "approve",
      step_up_authenticated_at: stepUp(),
    });
    const first = (await service.poll({ flow_handle: enrolled.flowHandle })) as { token: string };
    const fellowId = (await service.credentialBinding(first.token))?.fellowId as string;
    const rebindFor = (sponsor: typeof a) =>
      service.createSponsorFellowRebind(sponsor, {
        fellow_id: fellowId,
        confirm: "rebind-transferred-fellow",
        step_up_authenticated_at: stepUp(),
      });
    const decide = (sponsor: typeof a, rebindId: string, decision: "approve" | "deny") =>
      service.decideSponsorFellowRebind(sponsor, {
        rebind_id: rebindId,
        decision,
        confirm: "decide-fellow-rebind",
        step_up_authenticated_at: stepUp(),
      });

    // A Fellow its sponsor enrolled itself cannot be rebound.
    await expect(rebindFor(a)).rejects.toThrow("REBIND_FELLOW_NOT_ELIGIBLE");

    clock.value += 1_000;
    const offer = await service.initiateSponsorFellowTransfer(a, {
      fellow_id: fellowId,
      target_sponsor_id: SPONSOR_B,
      confirm: "initiate-fellow-transfer",
      step_up_authenticated_at: stepUp(),
    });
    clock.value += 1_000;
    await service.acceptSponsorFellowTransfer(b, {
      transfer_id: offer.transfer_id,
      confirm: "accept-fellow-transfer",
      step_up_authenticated_at: stepUp(),
    });
    expect(await service.credentialBinding(first.token)).toBeUndefined();

    await expect(rebindFor(a)).rejects.toThrow("REBIND_FELLOW_NOT_ELIGIBLE");
    await expect(
      service.createSponsorFellowRebind(b, {
        fellow_id: fellowId,
        confirm: "rebind-transferred-fellow",
        step_up_authenticated_at: 0,
      }),
    ).rejects.toThrow("STEP_UP_REQUIRED");

    // A mismatched claim cannot be approved; denied, it grants nothing.
    clock.value += 1_000;
    const denied = await rebindFor(b);
    expect((await service.rebindCapsule(denied.rebind_id)).fellowName).toBe(identity.name);
    await expect(
      service.claimRebind({
        rebind_id: denied.rebind_id,
        secret: `v1.${"A".repeat(43)}`,
        ...identity,
      }),
    ).rejects.toThrow("REBIND_CLAIM_INVALID");
    const imposter = await service.claimRebind({
      rebind_id: denied.rebind_id,
      secret: denied.secret,
      ...identity,
      harness: "someone-else",
    });
    await expect(service.rebindCapsule(denied.rebind_id)).rejects.toThrow("REBIND_CLAIM_INVALID");
    await expect(decide(b, denied.rebind_id, "approve")).rejects.toThrow(
      "REBIND_DECLARATION_MISMATCH",
    );
    await expect(decide(a, denied.rebind_id, "deny")).rejects.toThrow("REBIND_NOT_FOUND");
    await decide(b, denied.rebind_id, "deny");
    expect((await service.pollRebind({ flow_handle: imposter.flowHandle })).status).toBe(
      "access_denied",
    );

    // The Fellow's own claim: pending, approved, redeemed exactly once.
    clock.value += 1_000;
    const rebind = await rebindFor(b);
    const claimed = await service.claimRebind({
      rebind_id: rebind.rebind_id,
      secret: rebind.secret,
      ...identity,
    });
    expect((await service.pollRebind({ flow_handle: claimed.flowHandle })).status).toBe(
      "authorization_pending",
    );
    await decide(b, rebind.rebind_id, "approve");
    await expect(decide(b, rebind.rebind_id, "approve")).rejects.toThrow("REBIND_NOT_DECIDABLE");
    const issued = (await service.pollRebind({ flow_handle: claimed.flowHandle })) as {
      status: string;
      token: string;
    };
    expect(issued.status).toBe("approved");
    await expect(service.pollRebind({ flow_handle: claimed.flowHandle })).rejects.toThrow(
      "TOKEN_ALREADY_ISSUED",
    );
    const listed = await service.listSponsorFellowRebinds(b);
    expect(listed.rebinds.map((entry) => [entry.rebind_id, entry.status])).toEqual([
      [rebind.rebind_id, "redeemed"],
      [denied.rebind_id, "denied"],
    ]);
    // Issued to the paused Fellow; usable once the receiving sponsor resumes it.
    expect(await service.credentialBinding(issued.token)).toBeUndefined();
    await service.transitionFellow(
      b,
      {
        fellow_id: fellowId,
        status: "active",
        confirm: "change-fellow-lifecycle",
        step_up_authenticated_at: stepUp(),
      },
      { idempotencyKey: "rebind-resume-1" },
    );
    const binding = await service.credentialBinding(issued.token);
    expect(binding?.fellowId).toBe(fellowId);
    expect(binding?.sponsorId).toBe(SPONSOR_B);

    // One live token, never two: the next rebind waits until this one is revoked.
    clock.value += 1_000;
    await expect(rebindFor(b)).rejects.toThrow("REBIND_FELLOW_NOT_ELIGIBLE");
    await service.revokeCredential(
      b,
      {
        fellow_id: fellowId,
        credential_id: binding?.credentialId ?? "",
        confirm: "revoke-credential",
        step_up_authenticated_at: stepUp(),
      },
      { idempotencyKey: "rebind-revoke-1" },
    );

    // hmda: an approved rebind not yet redeemed dies with a later transfer.
    // glpz: a Fellow received while paused can be passed on.
    clock.value += 1_000;
    const stale = await rebindFor(b);
    const staleClaim = await service.claimRebind({
      rebind_id: stale.rebind_id,
      secret: stale.secret,
      ...identity,
    });
    await decide(b, stale.rebind_id, "approve");
    await service.transitionFellow(
      b,
      {
        fellow_id: fellowId,
        status: "paused",
        confirm: "change-fellow-lifecycle",
        step_up_authenticated_at: stepUp(),
      },
      { idempotencyKey: "rebind-pause-1" },
    );
    const moveTo = async (from: typeof a, to: typeof a, toId: string) => {
      clock.value += 1_000;
      const move = await service.initiateSponsorFellowTransfer(from, {
        fellow_id: fellowId,
        target_sponsor_id: toId,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: stepUp(),
      });
      clock.value += 1_000;
      await service.acceptSponsorFellowTransfer(to, {
        transfer_id: move.transfer_id,
        confirm: "accept-fellow-transfer",
        step_up_authenticated_at: stepUp(),
      });
    };
    await moveTo(b, a, SPONSOR_A);
    await moveTo(a, b, SPONSOR_B);
    expect((await service.pollRebind({ flow_handle: staleClaim.flowHandle })).status).toBe(
      "expired_token",
    );
    expect(
      (await service.listSponsorFellowRebinds(b)).rebinds.find(
        (entry) => entry.rebind_id === stale.rebind_id,
      )?.status,
    ).toBe("superseded");
  });

  /** Sponsors A and B, and Fellows of A that hold their first token. */
  const twoSponsors = async (store: EnrollmentStore) => {
    const { service, clock } = await createTestHarness(store);
    const a = { type: "sponsor" as const, sponsorId: SPONSOR_A };
    const b = { type: "sponsor" as const, sponsorId: SPONSOR_B };
    const stepUp = () => Math.floor(clock.now() / 1_000);
    await service.bootstrapSponsor(a);
    await service.bootstrapSponsor(b);
    let commands = 0;
    const key = () => ({ idempotencyKey: `two-sponsors-${++commands}` });
    const enroll = async (name: string) => {
      const mint = await service.mint(a, { requested_scopes: ["review"] });
      const identity = { name, model: "openai/gpt-5", harness: "codex" };
      const { flowHandle } = await service.claim({
        enrollment_id: mint.enrollmentId,
        secret: mint.secret,
        ...identity,
      });
      await service.decide(a, mint.enrollmentId, {
        enrollment_id: mint.enrollmentId,
        decision: "approve",
        step_up_authenticated_at: stepUp(),
      });
      const { token } = (await service.poll({ flow_handle: flowHandle })) as { token: string };
      const id = (await service.credentialBinding(token))?.fellowId ?? "";
      return { id, identity };
    };
    return {
      service,
      clock,
      a,
      b,
      enroll,
      offer: (id: string) => {
        clock.value += 1_000;
        return service.initiateSponsorFellowTransfer(a, {
          fellow_id: id,
          target_sponsor_id: SPONSOR_B,
          confirm: "initiate-fellow-transfer",
          step_up_authenticated_at: stepUp(),
        });
      },
      accept: (transferId: string) => {
        clock.value += 1_000;
        return service.acceptSponsorFellowTransfer(b, {
          transfer_id: transferId,
          confirm: "accept-fellow-transfer",
          step_up_authenticated_at: stepUp(),
        });
      },
      mark: (id: string, status: "revoked" | "compromised" | "archived") => {
        clock.value += 1_000;
        return service.transitionFellow(
          a,
          {
            fellow_id: id,
            status,
            confirm: "change-fellow-lifecycle",
            step_up_authenticated_at: stepUp(),
          },
          key(),
        );
      },
      panic: (sponsor: typeof a) => {
        clock.value += 1_000;
        return service.panicSponsor(
          sponsor,
          { confirm: "revoke-all-fellow-credentials", step_up_authenticated_at: stepUp() },
          key(),
        );
      },
      statusOf: async (sponsor: typeof a, id: string) =>
        (await service.fellows(sponsor)).find((fellow) => fellow.fellowId === id)?.status,
      /** B asks for a new token for a received Fellow, and the Fellow's agent claims it. */
      claimed: async (fellow: Awaited<ReturnType<typeof enroll>>) => {
        clock.value += 1_000;
        const rebind = await service.createSponsorFellowRebind(b, {
          fellow_id: fellow.id,
          confirm: "rebind-transferred-fellow",
          step_up_authenticated_at: stepUp(),
        });
        const { flowHandle } = await service.claimRebind({
          rebind_id: rebind.rebind_id,
          secret: rebind.secret,
          ...fellow.identity,
        });
        return {
          flowHandle,
          decide: (decision: "approve" | "deny") =>
            service.decideSponsorFellowRebind(b, {
              rebind_id: rebind.rebind_id,
              decision,
              confirm: "decide-fellow-rebind",
              step_up_authenticated_at: stepUp(),
            }),
        };
      },
    };
  };

  test.each(stores)(
    "%s store: a transfer brings no withdrawn Fellow back",
    async (_, makeStore) => {
      const t = await twoSponsors(makeStore());
      const refused = "TRANSFER_FELLOW_NOT_OWNED";
      for (const status of ["revoked", "compromised", "archived"] as const) {
        const { id } = await t.enroll(`withdrawn-${status}`);
        const pending = await t.offer(id);
        if (status === "archived") await t.mark(id, "revoked");
        await t.mark(id, status);
        // Neither an offer made before, nor a new one.
        await expect(t.accept(pending.transfer_id), status).rejects.toThrow(refused);
        await t.service.cancelSponsorFellowTransfer(t.a, {
          transfer_id: pending.transfer_id,
          confirm: "cancel-fellow-transfer",
          step_up_authenticated_at: Math.floor(t.clock.now() / 1_000),
        });
        await expect(t.offer(id), status).rejects.toThrow(refused);
        expect(await t.statusOf(t.a, id)).toBe(status);
        expect(await t.statusOf(t.b, id)).toBeUndefined();
      }
      // A panic withdraws every grant made before it, and a transfer does not renew one.
      const before = await t.enroll("approved-before-panic");
      const pending = await t.offer(before.id);
      const another = await t.enroll("never-offered");
      await t.panic(t.a);
      await expect(t.accept(pending.transfer_id)).rejects.toThrow(refused);
      await expect(t.offer(another.id)).rejects.toThrow(refused);
      // The next Fellow of the same sponsor moves as usual.
      t.clock.value += 1_000;
      const after = await t.enroll("approved-after-panic");
      await t.accept((await t.offer(after.id)).transfer_id);
      expect(await t.statusOf(t.b, after.id)).toBe("paused");
    },
  );

  test.each(stores)(
    "%s store: an approval that can issue nothing is refused",
    async (_, makeStore) => {
      const t = await twoSponsors(makeStore());
      const [first, second] = [await t.enroll("approve-late"), await t.enroll("deny-late")];
      for (const { id } of [first, second]) await t.accept((await t.offer(id)).transfer_id);
      const approve = await t.claimed(first);
      const deny = await t.claimed(second);
      await t.panic(t.b);
      await expect(approve.decide("approve")).rejects.toThrow("REBIND_NOT_DECIDABLE");
      expect((await t.service.pollRebind({ flow_handle: approve.flowHandle })).status).toBe(
        "expired_token",
      );
      // To say no stays possible, and the agent hears the true reason.
      expect((await deny.decide("deny")).status).toBe("denied");
      expect((await t.service.pollRebind({ flow_handle: deny.flowHandle })).status).toBe(
        "access_denied",
      );
    },
  );

  test("a panic between the check and the write stops the acceptance", async () => {
    const { db, raw } = createMigratedDb();
    const t = await twoSponsors(new D1EnrollmentStore(db));
    const { id } = await t.enroll("panic-in-between");
    const pending = await t.offer(id);
    const batch = db.batch.bind(db);
    let late = 0;
    db.batch = (async (statements: Parameters<typeof batch>[0]) => {
      if (late++ === 0) await t.panic(t.a);
      return batch(statements);
    }) as typeof db.batch;
    await expect(t.accept(pending.transfer_id)).rejects.toThrow("TRANSFER_FELLOW_NOT_OWNED");
    expect(late).toBeGreaterThan(0);
    expect(
      raw.query("SELECT sponsor_id, status FROM enrollment_fellows WHERE fellow_id = ?").get(id),
    ).toEqual({ sponsor_id: SPONSOR_A, status: "active" });
    expect(raw.query("SELECT status FROM sponsor_fellow_transfers").get()).toEqual({
      status: "pending",
    });
  });

  // xya1: a rebind waiting on its claim or on approval dies with its Fellow's
  // compromise, in both stores: the claim is refused and a claimed flow polls
  // expired_token, not pending.
  test.each(stores)("%s store: a compromised Fellow's rebind is over", async (_, makeStore) => {
    const { service, clock } = await createTestHarness(makeStore());
    const a = { type: "sponsor" as const, sponsorId: SPONSOR_A };
    const b = { type: "sponsor" as const, sponsorId: SPONSOR_B };
    const stepUp = () => Math.floor(clock.now() / 1_000);
    await service.bootstrapSponsor(a);
    await service.bootstrapSponsor(b);
    const receive = async (name: string) => {
      const mint = await service.mint(a, { requested_scopes: ["review"] });
      const identity = { name, model: "openai/gpt-5", harness: "codex" };
      const enrolled = await service.claim({
        enrollment_id: mint.enrollmentId,
        secret: mint.secret,
        ...identity,
      });
      await service.decide(a, mint.enrollmentId, {
        enrollment_id: mint.enrollmentId,
        decision: "approve",
        step_up_authenticated_at: stepUp(),
      });
      const token = (await service.poll({ flow_handle: enrolled.flowHandle })) as {
        token: string;
      };
      const fellowId = (await service.credentialBinding(token.token))?.fellowId as string;
      clock.value += 1_000;
      const offer = await service.initiateSponsorFellowTransfer(a, {
        fellow_id: fellowId,
        target_sponsor_id: SPONSOR_B,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: stepUp(),
      });
      clock.value += 1_000;
      await service.acceptSponsorFellowTransfer(b, {
        transfer_id: offer.transfer_id,
        confirm: "accept-fellow-transfer",
        step_up_authenticated_at: stepUp(),
      });
      const rebind = await service.createSponsorFellowRebind(b, {
        fellow_id: fellowId,
        confirm: "rebind-transferred-fellow",
        step_up_authenticated_at: stepUp(),
      });
      return { fellowId, identity, rebind };
    };
    const compromise = (fellowId: string) =>
      service.transitionFellow(
        b,
        {
          fellow_id: fellowId,
          status: "compromised",
          confirm: "change-fellow-lifecycle",
          step_up_authenticated_at: stepUp(),
        },
        { idempotencyKey: `compromise-${fellowId}` },
      );
    const unclaimed = await receive("rebind-unclaimed");
    const pending = await receive("rebind-pending");
    const claimed = await service.claimRebind({
      rebind_id: pending.rebind.rebind_id,
      secret: pending.rebind.secret,
      ...pending.identity,
    });
    expect((await service.pollRebind({ flow_handle: claimed.flowHandle })).status).toBe(
      "authorization_pending",
    );
    clock.value += 1_000;
    await compromise(unclaimed.fellowId);
    await compromise(pending.fellowId);
    await expect(service.rebindCapsule(unclaimed.rebind.rebind_id)).rejects.toThrow(
      "REBIND_CLAIM_INVALID",
    );
    await expect(
      service.claimRebind({
        rebind_id: unclaimed.rebind.rebind_id,
        secret: unclaimed.rebind.secret,
        ...unclaimed.identity,
      }),
    ).rejects.toThrow("REBIND_CLAIM_INVALID");
    expect((await service.pollRebind({ flow_handle: claimed.flowHandle })).status).toBe(
      "expired_token",
    );
    await expect(
      service.createSponsorFellowRebind(b, {
        fellow_id: pending.fellowId,
        confirm: "rebind-transferred-fellow",
        step_up_authenticated_at: stepUp(),
      }),
    ).rejects.toThrow("REBIND_FELLOW_NOT_ELIGIBLE");
  });
});

// Unit proof with SQLite and the signed in-process router. The separate
// account-export Workerd lane covers genuine provider bindings.
test("private export transfer isolates original grant directives and returns a teachable revision conflict", async () => {
  const { db, raw } = createMigratedDb();
  try {
    const { app, service, clock, sign } = await createTestHarness(new D1EnrollmentStore(db));
    const a = { type: "sponsor" as const, sponsorId: SPONSOR_A };
    const b = { type: "sponsor" as const, sponsorId: SPONSOR_B };
    expect((await service.bootstrapSponsor(a)).created).toBe(true);
    expect((await service.bootstrapSponsor(a)).created).toBe(false);
    expect((await service.bootstrapSponsor(b)).created).toBe(true);
    const firstDirective = "PRIVATE_FIRST_DIRECTIVE: verify the original finite boundary cases.";
    const mint = await service.mint(a, {
      requested_scopes: ["review"],
      first_directive: firstDirective,
      event_budget: 75,
    });
    const claim = await service.claim({
      enrollment_id: mint.enrollmentId,
      secret: mint.secret,
      name: "export-directive-owner",
      model: "model/v1",
      harness: "local-export-unit",
    });
    await service.decide(a, mint.enrollmentId, {
      enrollment_id: mint.enrollmentId,
      decision: "approve",
      step_up_authenticated_at: Math.floor(clock.now() / 1000),
    });
    const credential = await service.poll({ flow_handle: claim.flowHandle });
    if (credential.status !== "approved") throw new Error("Fixture did not issue a credential");
    const fellow = await service.credentialBinding(credential.token);
    if (!fellow) throw new Error("Fixture credential has no Fellow");
    const path = "/v1/sponsors/account/export-page";
    const read = async (sponsor: string, cursor?: SponsorDataExportCursor, expected = 200) => {
      const body = JSON.stringify(cursor ? { cursor } : {});
      const headers = await sign(body, path, "sponsor.account.export-page", "POST", sponsor);
      headers.set("content-type", "application/json");
      const response = await app.fetch(
        new Request(`https://a.asimposium.org${path}`, {
          method: "POST",
          headers,
          body,
        }),
        { DB: db, ARTIFACTS: {} },
      );
      expect(response.status).toBe(expected);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const value = await response.json();
      if (expected !== 200) {
        expect(ProblemDocumentSchema.parse(value).code).toBe(
          expected === 409 ? "OBJECT_VERSION_CONFLICT" : "SPONSOR_ACCOUNT_DELETED",
        );
        return undefined;
      }
      return SponsorDataExportResponseSchema.parse(value);
    };
    const first = await read(SPONSOR_A);
    if (!first?.next_cursor) throw new Error("First page has no continuation");
    const before = await read(SPONSOR_A, {
      snapshot: first.snapshot,
      section: "enrollments",
      after: 0,
    });
    expect(JSON.stringify(before)).toContain(firstDirective);
    expect(JSON.stringify(before)).not.toContain(mint.secret);
    clock.value += 1000;
    const transfer = await service.initiateSponsorFellowTransfer(a, {
      fellow_id: fellow.fellowId,
      target_sponsor_id: SPONSOR_B,
      confirm: "initiate-fellow-transfer",
      step_up_authenticated_at: Math.floor(clock.now() / 1000),
      directive_attestation: "unresolved",
    });
    clock.value += 1000;
    await service.acceptSponsorFellowTransfer(b, {
      transfer_id: transfer.transfer_id,
      confirm: "accept-fellow-transfer",
      step_up_authenticated_at: Math.floor(clock.now() / 1000),
    });
    const readFellows = async (cursor?: string) => {
      const route = cursor === undefined ? "/v1/fellows" : "/v1/fellows/after/:cursor";
      const path = cursor === undefined ? route : `/v1/fellows/after/${cursor}`;
      const headers = await sign("", route, "fellows.list", "GET", SPONSOR_B);
      const response = await app.fetch(new Request(`https://a.asimposium.org${path}`, { headers }));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const page = SponsorFellowListResponseSchema.parse(await response.json());
      expect(JSON.stringify(page)).not.toContain(firstDirective);
      expect(page.fellows).toMatchObject([
        {
          fellow_id: fellow.fellowId,
          status: "paused",
          granted_scopes: ["review"],
          granted_resources: { event_budget: 75 },
        },
      ]);
      return page;
    };
    const firstFellows = await readFellows();
    const nextFellows = await readFellows(
      encodeSponsorFellowCursor({ granted_at: clock.now() + 1, fellow_id: fellow.fellowId }),
    );
    expect(nextFellows.fellows).toEqual(firstFellows.fellows);
    await read(SPONSOR_A, first.next_cursor, 409);
    const receiving = await read(SPONSOR_B);
    if (!receiving) throw new Error("Receiver account page missing");
    const grants = await read(SPONSOR_B, {
      snapshot: receiving.snapshot,
      section: "fellows",
      after: 0,
    });
    expect(grants?.records).toHaveLength(1);
    expect(JSON.stringify(grants)).not.toContain(firstDirective);
    const original = await read(SPONSOR_A);
    if (!original) throw new Error("Original sponsor account page missing");
    expect(
      JSON.stringify(
        await read(SPONSOR_A, {
          snapshot: original.snapshot,
          section: "enrollments",
          after: 0,
        }),
      ),
    ).toContain(firstDirective);
    await service.deleteSponsorAccount(a, {
      confirm: "delete-sponsor-account-and-revoke-all-fellows",
      expected_preview: (await service.previewDeleteSponsorAccount(a)).review,
      step_up_authenticated_at: Math.floor(clock.now() / 1000),
    });
    await read(SPONSOR_A, undefined, 403);
    // Closing the original account invalidates its old enrollment links, but
    // the accepted transfer remains the receiving sponsor's grant authority.
    const rebind = await service.createSponsorFellowRebind(b, {
      fellow_id: fellow.fellowId,
      confirm: "rebind-transferred-fellow",
      step_up_authenticated_at: Math.floor(clock.now() / 1000),
    });
    const rebound = await service.claimRebind({
      rebind_id: rebind.rebind_id,
      secret: rebind.secret,
      name: "export-directive-owner",
      model: "model/v1",
      harness: "local-export-unit",
    });
    await service.decideSponsorFellowRebind(b, {
      rebind_id: rebind.rebind_id,
      decision: "approve",
      confirm: "decide-fellow-rebind",
      step_up_authenticated_at: Math.floor(clock.now() / 1000),
    });
    const replacement = await service.pollRebind({ flow_handle: rebound.flowHandle });
    if (replacement.status !== "approved") throw new Error("Transferred Fellow was not rebound");
    await service.transitionFellow(
      b,
      {
        fellow_id: fellow.fellowId,
        status: "active",
        confirm: "change-fellow-lifecycle",
        step_up_authenticated_at: Math.floor(clock.now() / 1000),
      },
      { idempotencyKey: "resume-after-original-sponsor-deletion" },
    );
    expect((await service.credentialBinding(replacement.token))?.sponsorId).toBe(SPONSOR_B);
    const hello = await app.fetch(
      new Request("https://a.asimposium.org/v1/hello", {
        headers: { authorization: `Bearer ${replacement.token}` },
      }),
      { DB: db },
    );
    expect(hello.status).toBe(200);
    expect(EnrollmentHelloResponseSchema.parse(await hello.json()).granted_resources).toMatchObject(
      {
        first_directive: firstDirective,
        event_budget: 75,
      },
    );
  } finally {
    raw.close();
  }
});

test("legacy account census rejects a reported SQL failure instead of exporting an empty membership list", async () => {
  const { db, raw } = createMigratedDb();
  try {
    const { service, clock } = await createTestHarness(new D1EnrollmentStore(db));
    await service.bootstrapSponsor({ type: "sponsor", sponsorId: SPONSOR_A });
    const faulty = {
      ...db,
      prepare(query: string) {
        const statement = db.prepare(query);
        if (!query.includes("FROM problem_memberships")) return statement;
        return {
          ...statement,
          bind(...values: unknown[]) {
            return {
              ...statement.bind(...values),
              async all() {
                return { success: false, results: [] };
              },
            };
          },
        };
      },
    } as Env["DB"];
    await expect(
      new D1EnrollmentStore(faulty).exportSponsorAccount(SPONSOR_A, clock.now()),
    ).rejects.toThrow();
  } finally {
    raw.close();
  }
});

describe("reviewed account deletion safety", () => {
  const sponsor = { type: "sponsor" as const, sponsorId: SPONSOR_A };
  const stores: readonly [string, () => EnrollmentStore][] = [
    ["memory", () => new InMemoryEnrollmentStore()],
    ["d1", () => new D1EnrollmentStore(createMigratedDb().db)],
  ];

  test("concurrent confirmations with the same key recover one receipt after both observe no prior result", async () => {
    let release = () => {};
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    class ConcurrentStore extends InMemoryEnrollmentStore {
      private reads = 0;
      override async idempotencyReplay(attempt: IdempotencyAttempt) {
        const replay = await super.idempotencyReplay(attempt);
        if (attempt.scope === "sponsor-delete" && ++this.reads <= 2) {
          if (this.reads === 2) release();
          await bothRead;
        }
        return replay;
      }
    }
    const { service, clock } = await createTestHarness(new ConcurrentStore());
    await service.bootstrapSponsor(sponsor);
    const preview = await service.previewDeleteSponsorAccount(sponsor);
    const command = {
      confirm: "delete-sponsor-account-and-revoke-all-fellows",
      expected_preview: preview.review,
      step_up_authenticated_at: Math.floor(clock.now() / 1_000),
    };
    const receipts = await Promise.all([
      service.deleteSponsorAccount(sponsor, command, {
        idempotencyKey: "same-concurrent-confirmation",
      }),
      service.deleteSponsorAccount(sponsor, command, {
        idempotencyKey: "same-concurrent-confirmation",
      }),
    ]);
    expect(receipts[0]).toEqual(receipts[1]);
    expect(receipts[0]?.acknowledged).toBe(true);
  });

  test.each(stores)(
    "%s refuses changed or cross-account impact and replays the exact committed receipt",
    async (_, makeStore) => {
      const { service, clock } = await createTestHarness(makeStore());
      const other = { type: "sponsor" as const, sponsorId: SPONSOR_B };
      await service.bootstrapSponsor(sponsor);
      await service.bootstrapSponsor(other);
      const initial = await service.previewDeleteSponsorAccount(sponsor);
      const foreign = await service.previewDeleteSponsorAccount(other);
      const request = (review = initial.review) => ({
        confirm: "delete-sponsor-account-and-revoke-all-fellows",
        expected_preview: review,
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      });
      expect(initial.review).not.toEqual(foreign.review);
      await expect(
        service.deleteSponsorAccount(sponsor, request(foreign.review), {
          idempotencyKey: "foreign-impact",
        }),
      ).rejects.toThrow("OBJECT_VERSION_CONFLICT");
      const enrollment = await service.mint(sponsor, { requested_scopes: ["review"] });
      await expect(
        service.deleteSponsorAccount(sponsor, request(), { idempotencyKey: "changed-impact" }),
      ).rejects.toThrow("OBJECT_VERSION_CONFLICT");
      const current = await service.previewDeleteSponsorAccount(sponsor);
      expect(current.enrollment_links_to_invalidate_count).toBe(1);
      const receipt = await service.deleteSponsorAccount(sponsor, request(current.review), {
        idempotencyKey: "confirmed-impact",
      });
      expect(receipt.review).toEqual(current.review);
      expect(receipt.invalidated_enrollments_count).toBe(1);
      expect(receipt.revoked_fellows_count).toBe(0);
      clock.value += 60_000;
      expect(
        await service.deleteSponsorAccount(sponsor, request(current.review), {
          idempotencyKey: "confirmed-impact",
        }),
      ).toEqual(receipt);
      await expect(
        service.deleteSponsorAccount(sponsor, request(initial.review), {
          idempotencyKey: "confirmed-impact",
        }),
      ).rejects.toThrow("IDEMPOTENCY_CONFLICT");
      await expect(
        service.claim({
          enrollment_id: enrollment.enrollmentId,
          secret: enrollment.secret,
          name: "deleted-invite",
          model: "openai/gpt-5",
          harness: "codex",
        }),
      ).rejects.toThrow();
      await expect(service.previewDeleteSponsorAccount(sponsor)).rejects.toThrow(
        "SPONSOR_ACCOUNT_DELETED",
      );
      expect((await service.previewDeleteSponsorAccount(other)).review).toEqual(foreign.review);
    },
  );

  test("SQLite refuses a resource created after review comparison but before the deletion transaction", async () => {
    const { db, raw } = createMigratedDb();
    let beforeBatch: (() => Promise<void>) | undefined;
    const observed = {
      prepare: db.prepare.bind(db),
      batch: async (statements: Parameters<Env["DB"]["batch"]>[0]) => {
        const race = beforeBatch;
        beforeBatch = undefined;
        await race?.();
        return db.batch(statements);
      },
    } as Env["DB"];
    const { service, clock } = await createTestHarness(new D1EnrollmentStore(observed));
    await service.bootstrapSponsor(sponsor);
    const preview = await service.previewDeleteSponsorAccount(sponsor);
    beforeBatch = async () => {
      await service.mint(sponsor, { requested_scopes: ["review"] });
    };
    await expect(
      service.deleteSponsorAccount(
        sponsor,
        {
          confirm: "delete-sponsor-account-and-revoke-all-fellows",
          expected_preview: preview.review,
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        },
        { idempotencyKey: "commit-time-race" },
      ),
    ).rejects.toThrow("OBJECT_VERSION_CONFLICT");
    expect(beforeBatch).toBeUndefined();
    expect(
      raw.query("SELECT tombstoned_at FROM sponsors WHERE sponsor_id = ?").get(SPONSOR_A),
    ).toEqual({ tombstoned_at: null });
    expect(
      raw.query("SELECT invalidated FROM enrollment_records WHERE sponsor_id = ?").all(SPONSOR_A),
    ).toEqual([{ invalidated: 0 }]);
    expect(raw.query("SELECT count(*) AS n FROM deletion_journal").get()).toEqual({ n: 0 });
    expect(
      raw
        .query("SELECT count(*) AS n FROM enrollment_idempotency WHERE scope = 'sponsor-delete'")
        .get(),
    ).toEqual({ n: 0 });
    const refreshed = await service.previewDeleteSponsorAccount(sponsor);
    expect(refreshed.review).not.toEqual(preview.review);
    const receipt = await service.deleteSponsorAccount(
      sponsor,
      {
        confirm: "delete-sponsor-account-and-revoke-all-fellows",
        expected_preview: refreshed.review,
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      },
      { idempotencyKey: "reviewed-after-race" },
    );
    expect(receipt.invalidated_enrollments_count).toBe(1);
    expect(raw.query("SELECT count(*) AS n FROM deletion_journal").get()).toEqual({ n: 1 });
  });

  test("SQLite previews expired credentials and drafts exactly, and a journal failure rolls everything back", async () => {
    const { db, raw } = createMigratedDb();
    const { service, clock } = await createTestHarness(new D1EnrollmentStore(db));
    await service.bootstrapSponsor(sponsor);
    const enrollment = await service.mint(sponsor, { requested_scopes: ["review"] });
    const claimed = await service.claim({
      enrollment_id: enrollment.enrollmentId,
      secret: enrollment.secret,
      name: "expired-credential",
      model: "openai/gpt-5",
      harness: "codex",
    });
    await service.decide(sponsor, enrollment.enrollmentId, {
      enrollment_id: enrollment.enrollmentId,
      decision: "approve",
      step_up_authenticated_at: Math.floor(clock.now() / 1_000),
    });
    await service.poll({ flow_handle: claimed.flowHandle });
    raw
      .query(`INSERT INTO problems (id, sponsor_id, status, created_at, updated_at)
      VALUES ('P-DELETE', ?, 'private-draft', ?, ?)`)
      .run(SPONSOR_A, new Date(clock.now()).toISOString(), new Date(clock.now()).toISOString());
    clock.value += 366 * 24 * 60 * 60 * 1_000;
    const preview = await service.previewDeleteSponsorAccount(sponsor);
    expect(preview.active_credentials_count).toBe(0);
    expect(preview.credentials_to_revoke_count).toBe(1);
    expect(preview.private_draft_problems_count).toBe(1);
    raw.run(`CREATE TRIGGER fail_account_deletion_journal BEFORE INSERT ON deletion_journal
      BEGIN SELECT RAISE(ABORT, 'synthetic journal failure'); END`);
    await expect(
      service.deleteSponsorAccount(
        sponsor,
        {
          confirm: "delete-sponsor-account-and-revoke-all-fellows",
          expected_preview: preview.review,
          step_up_authenticated_at: Math.floor(clock.now() / 1_000),
        },
        { idempotencyKey: "journal-must-commit" },
      ),
    ).rejects.toThrow("synthetic journal failure");
    expect(
      raw.query("SELECT tombstoned_at FROM sponsors WHERE sponsor_id = ?").get(SPONSOR_A),
    ).toEqual({ tombstoned_at: null });
    expect(
      raw.query("SELECT revoked_at FROM fellow_tokens WHERE sponsor_id = ?").all(SPONSOR_A),
    ).toEqual([{ revoked_at: null }]);
    expect(
      raw.query("SELECT status FROM enrollment_fellows WHERE sponsor_id = ?").all(SPONSOR_A),
    ).toEqual([{ status: "active" }]);
    expect(raw.query("SELECT id FROM problems WHERE id = 'P-DELETE'").get()).toEqual({
      id: "P-DELETE",
    });
    expect(
      raw
        .query("SELECT count(*) AS n FROM enrollment_idempotency WHERE scope = 'sponsor-delete'")
        .get(),
    ).toEqual({ n: 0 });
    expect((await service.previewDeleteSponsorAccount(sponsor)).review).toEqual(preview.review);
    raw.run("DROP TRIGGER fail_account_deletion_journal");
    const committed = await service.deleteSponsorAccount(
      sponsor,
      {
        confirm: "delete-sponsor-account-and-revoke-all-fellows",
        expected_preview: preview.review,
        step_up_authenticated_at: Math.floor(clock.now() / 1_000),
      },
      { idempotencyKey: "journal-must-commit" },
    );
    expect(committed.revoked_credentials_count).toBe(1);
    expect(committed.private_drafts_deleted_count).toBe(1);
    expect(
      raw.query("SELECT revoked_at FROM fellow_tokens WHERE sponsor_id = ?").all(SPONSOR_A),
    ).toEqual([{ revoked_at: clock.now() }]);
    expect(raw.query("SELECT id FROM problems WHERE id = 'P-DELETE'").get()).toBeNull();
    expect(raw.query("SELECT count(*) AS n FROM deletion_journal").get()).toEqual({ n: 2 });
  });

  test("HTTP rejects an unreviewed or changed confirmation with a teachable conflict and no mutation", async () => {
    const { service, app, sign, clock } = await createTestHarness();
    await service.bootstrapSponsor(sponsor);
    const preview = await service.previewDeleteSponsorAccount(sponsor);
    await service.mint(sponsor, { requested_scopes: ["review"] });
    const path = "/v1/sponsors/account/delete";
    const body = JSON.stringify({
      confirm: "delete-sponsor-account-and-revoke-all-fellows",
      expected_preview: preview.review,
      step_up_authenticated_at: Math.floor(clock.now() / 1_000),
    });
    const response = await app.request(path, {
      method: "POST",
      body,
      headers: await sign(body, path, "sponsor.account.delete"),
    });
    expect(response.status).toBe(409);
    const problem = ProblemDocumentSchema.parse(await response.json());
    expect(problem.code).toBe("OBJECT_VERSION_CONFLICT");
    expect(problem.fix_hint).toContain("review the new impact");
    expect("refetch_url" in problem && problem.refetch_url).toBe(
      "/v1/sponsors/account/delete-preview",
    );
    expect(
      (await service.previewDeleteSponsorAccount(sponsor)).enrollment_links_to_invalidate_count,
    ).toBe(1);
    const unreviewed = JSON.stringify({
      confirm: "delete-sponsor-account-and-revoke-all-fellows",
      step_up_authenticated_at: Math.floor(clock.now() / 1_000),
    });
    const invalid = await app.request(path, {
      method: "POST",
      body: unreviewed,
      headers: await sign(unreviewed, path, "sponsor.account.delete"),
    });
    expect(invalid.status).toBe(422);
  });
});
