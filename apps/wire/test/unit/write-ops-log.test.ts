import { describe, expect, test } from "bun:test";
import {
  CLIENT_OCCURRED_AT_HEADER,
  fellowWriteRecord,
  parseClientOccurredAt,
} from "../../src/sessions/write-ops-log";

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

describe("fellow-write OPS.2a record (asimposiumorg-rvi)", () => {
  test("a commit carries the event id and seq, never the body or the key", async () => {
    const record = await fellowWriteRecord(
      {
        route: "/v1/p/:id/claims",
        method: "POST",
        status: 201,
        scopeId: "P-ABC123",
        idempotencyKey: "secret-retry-key-1",
        response: json(
          { event_id: "E-ABCDEFGHJKMN", seq: 7, statement: "Private-looking canary text" },
          201,
        ),
        startedAt: 1_000,
      },
      1_250,
    );
    expect(record).toMatchObject({
      facility: "OPS.2a",
      stage: "fellow-write",
      route: "/v1/p/:id/claims",
      outcome: "committed-or-replayed",
      code: null,
      scope_id: "P-ABC123",
      event_id: "E-ABCDEFGHJKMN",
      seq: 7,
      latency_ms: 250,
    });
    expect(record.idempotency_key_digest).toMatch(/^[0-9a-f]{64}$/);
    const text = JSON.stringify(record);
    expect(text).not.toContain("canary");
    expect(text).not.toContain("secret-retry-key-1");
  });

  test("a refusal carries only a well-formed code", async () => {
    const refused = await fellowWriteRecord({
      route: "/v1/p/:id/claims",
      method: "POST",
      status: 403,
      scopeId: "P-ABC123",
      idempotencyKey: null,
      response: json({ code: "POLICY_DENIED", detail: "coarse" }, 403),
      startedAt: Date.now(),
    });
    expect(refused).toMatchObject({ outcome: "refused", code: "POLICY_DENIED", event_id: null });
    expect(refused.idempotency_key_digest).toBeNull();
    const odd = await fellowWriteRecord({
      route: "/v1/p/:id/claims",
      method: "POST",
      status: 422,
      scopeId: "not an id",
      idempotencyKey: null,
      response: json({ code: "free text with spaces", event_id: "<script>" }, 422),
      startedAt: Date.now(),
    });
    expect(odd).toMatchObject({ code: null, event_id: null, scope_id: null });
  });

  test("a non-JSON or oversized response is not parsed", async () => {
    const big = await fellowWriteRecord({
      route: "/v1/sessions/:id/workshop",
      method: "POST",
      status: 201,
      scopeId: "S-ABC",
      idempotencyKey: null,
      response: json({ event_id: "E-ABC", pad: "x".repeat(70_000) }, 201),
      startedAt: Date.now(),
    });
    expect(big).toMatchObject({ response_parsed: false, event_id: null });
  });

  test("ingests canonical UTC asimp-client-occurred-at provenance without echoing untrusted values", async () => {
    expect(CLIENT_OCCURRED_AT_HEADER).toBe("asimp-client-occurred-at");
    expect(parseClientOccurredAt(null)).toEqual({ value: null, status: "absent" });
    expect(parseClientOccurredAt("   ")).toEqual({ value: null, status: "absent" });
    expect(parseClientOccurredAt("2026-12-18T06:45:12Z")).toEqual({
      value: "2026-12-18T06:45:12Z",
      status: "valid",
    });
    expect(parseClientOccurredAt("2026-12-18T06:45:12.345Z")).toEqual({
      value: "2026-12-18T06:45:12.345Z",
      status: "valid",
    });
    // Non-UTC offsets, impossible calendar dates (Feb 31 rollover), and attacker strings must fail closed.
    expect(parseClientOccurredAt("2026-02-31T00:00:00Z")).toEqual({
      value: null,
      status: "invalid",
    });
    expect(parseClientOccurredAt("2026-12-18T06:45:12+02:00")).toEqual({
      value: null,
      status: "invalid",
    });
    expect(parseClientOccurredAt("CANARY_SECRET_HEADER_999")).toEqual({
      value: null,
      status: "invalid",
    });

    const validRec = await fellowWriteRecord({
      route: "/v1/sessions/:id/promote",
      method: "POST",
      status: 201,
      scopeId: "S-ABC",
      idempotencyKey: "k-spool-1",
      clientOccurredAt: "2026-12-18T06:45:12Z",
      response: json({ event_id: "E-SPOOL1", seq: 3 }, 201),
      startedAt: Date.now(),
    });
    expect(validRec).toMatchObject({
      client_occurred_at: "2026-12-18T06:45:12Z",
      client_occurred_at_status: "valid",
    });

    const invalidRec = await fellowWriteRecord({
      route: "/v1/sessions/:id/promote",
      method: "POST",
      status: 201,
      scopeId: "S-ABC",
      idempotencyKey: "k-spool-2",
      clientOccurredAt: "asimp_ag_LEAK_CANARY_DO_NOT_LOG",
      response: json({ event_id: "E-SPOOL2", seq: 4 }, 201),
      startedAt: Date.now(),
    });
    expect(invalidRec).toMatchObject({
      client_occurred_at: null,
      client_occurred_at_status: "invalid",
    });
    expect(JSON.stringify(invalidRec)).not.toContain("LEAK_CANARY");
  });
});
