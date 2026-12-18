import { describe, expect, test } from "bun:test";
import { MOVE_TEMPLATES, type MoveKind, type PackProfile } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { OUTBOX_PRODUCERS, type OutboxJobKind } from "../../src/krater/outbox-consumers.ts";
import {
  decodeQuotaReservationStatus,
  InvalidQuotaStateTransitionError,
  openQuotaReservationHandle,
  type QuotaReservation,
  withQuotaReservation,
} from "../../src/sessions/quota.ts";

function fakeDb(calls: Array<{ status: string; id: string }>): D1Database {
  return {
    prepare() {
      return {
        bind(status: string, _now: number, id: string) {
          return {
            async run() {
              calls.push({ status, id });
              return { success: true, meta: { changes: 1 } };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

function sampleReservation(status: QuotaReservation["status"] = "reserved"): QuotaReservation {
  return {
    reservationId: "RES-1",
    fellowId: "F-1",
    problemId: "P-1",
    sponsorId: "S-1",
    sessionId: "SES-1",
    route: "/v1/sessions/SES-1/promote",
    idempotencyKey: "k-1",
    requestDigest: "a".repeat(64),
    reservedAt: 1_700_000_000_000,
    expiresAt: 1_700_000_060_000,
    status,
  };
}

// Compile-time exhaustive registries (M-03 / 7mm6).
const PACK_PROFILE_BIJECTION = {
  hello: true,
  orient: true,
  working: true,
  claim: true,
  review: true,
  digest: true,
  graveyard: true,
  literature: true,
  formal: true,
  "review-queue": true,
  "claim-graph": true,
  full: true,
} as const satisfies Record<PackProfile, true>;

// Compile-fail controls proved by `tsc --noEmit`:
// @ts-expect-error missing OutboxJobKind member must fail exhaustiveness check
const _incompleteOutbox: Record<OutboxJobKind, true> = { "search.index": true };
// @ts-expect-error missing PackProfile member must fail exhaustiveness check
const _incompleteProfile: Record<PackProfile, true> = { working: true };
// @ts-expect-error missing MoveKind member must fail exhaustiveness check
const _incompleteMove: Record<MoveKind, true> = { "add-refuter": true };
void [_incompleteOutbox, _incompleteProfile, _incompleteMove];

describe("typestate QuotaReservationHandle & exhaustive registries (M-03 / 7mm6)", () => {
  test("registries cover all OutboxJobKind (6), PackProfile (12), and MoveKind (18)", () => {
    const moveRecord: Readonly<Record<MoveKind, unknown>> = MOVE_TEMPLATES;
    expect(Object.keys(OUTBOX_PRODUCERS)).toHaveLength(6);
    expect(Object.keys(PACK_PROFILE_BIJECTION)).toHaveLength(12);
    expect(Object.keys(moveRecord).length).toBeGreaterThanOrEqual(18);
  });

  test("decodeQuotaReservationStatus accepts valid statuses and rejects unknown strings with 409", () => {
    expect(decodeQuotaReservationStatus("reserved")).toBe("reserved");
    expect(decodeQuotaReservationStatus("settled_published")).toBe("settled_published");
    expect(() => decodeQuotaReservationStatus("bogus")).toThrow(InvalidQuotaStateTransitionError);
    expect(() => decodeQuotaReservationStatus(null)).toThrow(InvalidQuotaStateTransitionError);
  });

  test("openQuotaReservationHandle refuses non-reserved records", () => {
    expect(() => openQuotaReservationHandle(sampleReservation("settled_failed"))).toThrow(
      InvalidQuotaStateTransitionError,
    );
  });

  test("withQuotaReservation settles once on success and prevents double-settle at compile time and runtime", async () => {
    const calls: Array<{ status: string; id: string }> = [];
    const result = await withQuotaReservation(
      fakeDb(calls),
      sampleReservation(),
      async (h, settle) => {
        const done = await settle(h, "settled_published");
        // @ts-expect-error cannot pass QuotaReservationHandle<"settled"> back into settle()
        void (() => settle(done, "settled_failed"));
        await expect(settle(h, "settled_failed")).rejects.toThrow(InvalidQuotaStateTransitionError);
        return done.reservation.status;
      },
    );
    expect(result).toBe("settled_published");
    expect(calls).toEqual([{ status: "settled_published", id: "RES-1" }]);
  });

  test("withQuotaReservation releases to settled_failed on throw or unsettled return", async () => {
    const callsThrow: Array<{ status: string; id: string }> = [];
    await expect(
      withQuotaReservation(fakeDb(callsThrow), sampleReservation(), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(callsThrow).toEqual([{ status: "settled_failed", id: "RES-1" }]);

    const callsForget: Array<{ status: string; id: string }> = [];
    await withQuotaReservation(fakeDb(callsForget), sampleReservation(), async () => "forgot");
    expect(callsForget).toEqual([{ status: "settled_failed", id: "RES-1" }]);
  });

  test("withQuotaReservation markSettledInBatch skips duplicate SQL settle and blocks double-settle", async () => {
    const calls: Array<{ status: string; id: string }> = [];
    const status = await withQuotaReservation(
      fakeDb(calls),
      sampleReservation(),
      async (h, settle, markSettledInBatch) => {
        const done = markSettledInBatch(h);
        expect(() => markSettledInBatch(h)).toThrow(InvalidQuotaStateTransitionError);
        await expect(settle(h, "settled_failed")).rejects.toThrow(InvalidQuotaStateTransitionError);
        return done.reservation.status;
      },
    );
    expect(status).toBe("settled_published");
    expect(calls).toEqual([]);
  });
});
