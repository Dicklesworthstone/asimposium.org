import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ProblemDocumentSchema } from "@asimposium/contracts";
import {
  HERALD_ROOM_PROTOCOL,
  HERALD_ROOM_SCHEMA_ID,
  HERALD_WORKSHOP_ROOM_SCHEMA_ID,
} from "../../../../packages/contracts/src/herald-room-model.ts";
import { createApp } from "../../src/app.ts";
import {
  HeraldRoomController,
  type HeraldRoomDependencies,
  type RoomRefusal,
} from "../../src/herald/room-controller.ts";
import { roomRefusal } from "../../src/herald/room-http.ts";
import {
  HERALD_ROOM_SCHEMA_OBJECTS,
  type HeraldRuntimeEnv,
  heraldRoomFetch,
} from "../../src/herald/runtime.ts";

// The controller tests inject a recording `refuse`; this builds every real
// refusal so an envelope that violates the contract cannot hide behind the stub.
const kinds: RoomRefusal[] = [
  "missing",
  "query",
  "auth",
  "upgrade",
  "capacity",
  "unavailable",
  "unconfigured",
];

describe("Herald room refusals are valid canonical problem documents", () => {
  for (const kind of kinds) {
    test(`${kind} builds a contract-valid refusal for GET and HEAD`, async () => {
      const response = roomRefusal(kind, "GET");
      expect(response.headers.get("content-type")).toContain("application/problem+json");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const body = (await response.json()) as Record<string, unknown>;
      expect(ProblemDocumentSchema.safeParse(body).success).toBe(true);
      expect(body.status).toBe(response.status);
      const teaches = kind === "missing" || kind === "query";
      expect("rule" in body).toBe(teaches);
      expect("schema" in body).toBe(teaches);
      const head = roomRefusal(kind, "HEAD");
      expect(head.status).toBe(response.status);
      expect(await head.text()).toBe("");
    });
  }
  test("each opaque refusal names its own code, never INTERNAL_ERROR", async () => {
    const codes = await Promise.all(
      (["upgrade", "capacity", "unavailable"] as const).map(
        async (kind) => ((await roomRefusal(kind, "GET").json()) as { code: string }).code,
      ),
    );
    expect(codes).toEqual(["ROOM_UPGRADE_REQUIRED", "ROOM_CAPACITY_REACHED", "ROOM_UNAVAILABLE"]);
  });
  test("a room that is not set up is 503 without a waiting time, unlike one that failed", async () => {
    for (const room of ["public", "sse", "workshop"] as const) {
      for (const [error, status, wait] of [
        [new Error("D1_ERROR: Network connection lost."), 503, "5"],
        [Object.assign(new Error("The room moved."), { retryable: true }), 503, "5"],
        [Object.assign(new Error("Too many requests."), { overloaded: true }), 503, "30"],
        [new Error("D1_ERROR: no such column: public_seq: SQLITE_ERROR"), 500, null],
      ] as const) {
        const failed = roomRefusal("unavailable", "GET", room, error);
        expect([room, failed.status, failed.headers.get("retry-after")]).toEqual([
          room,
          status,
          wait,
        ]);
        expect(await failed.text()).not.toContain(error.message);
      }
      const absent = roomRefusal("unconfigured", "GET", room);
      expect([absent.status, absent.headers.get("retry-after")]).toEqual([503, null]);
      expect(ProblemDocumentSchema.parse(await absent.json())).toMatchObject({
        code: "ROOM_UNAVAILABLE",
        detail: expect.stringContaining("not set up on this deployment"),
      });
    }
  });
  test("a room whose read fails says whether waiting helps", async () => {
    const lost = async () => Promise.reject(new Error("D1_ERROR: Network connection lost."));
    const crowded = async () =>
      Promise.reject(Object.assign(new Error("Too many requests."), { overloaded: true }));
    const broken = async () => Promise.reject(new Error("D1_ERROR: no such table: problems"));
    const silent = () => new Promise<never>(() => {});
    for (const [read, status, wait] of [
      [lost, 503, "5"],
      [crowded, 503, "30"],
      [silent, 503, "5"],
      [broken, 500, null],
    ] as const) {
      const room = new HeraldRoomController({
        db: { prepare: () => ({ bind: () => ({ all: read }) }) },
        port: {
          owns: () => true,
          ownsWorkshop: () => true,
          sockets: () => [],
          consumeTicketNonce: async () => true,
        },
        authenticate: async () => undefined,
        validToken: () => false,
        verifyWorkshopTicket: async () => ({
          sponsorId: "usr_a",
          fellowId: "F-DEMO",
          problemId: "P-DEMO",
          nonce: "n",
          expMs: Date.now() + 1_000,
        }),
        workshopHead: read,
        refuse: roomRefusal,
        operationTimeoutMs: 200,
      } as unknown as HeraldRoomDependencies);
      const viewer = await room.fetch(
        new Request("https://a.asimposium.org/p/P-DEMO/room?since=0", {
          headers: { upgrade: "websocket", "sec-websocket-protocol": HERALD_ROOM_PROTOCOL },
        }),
      );
      const stream = await room.fetch(
        new Request("https://a.asimposium.org/v1/workshop-room?fellow=F-DEMO&problem=P-DEMO", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ auth: `${"t".repeat(32)}.${"s".repeat(86)}` }),
        }),
      );
      for (const answer of [viewer, stream]) {
        expect([answer.status, answer.headers.get("retry-after")]).toEqual([status, wait]);
        expect(await answer.json()).toMatchObject({ code: "ROOM_UNAVAILABLE" });
      }
    }
  });
  test("the Worker keeps the reason when it cannot reach a room", async () => {
    const room = Object.assign(new Error("Too many requests."), { overloaded: true });
    const lasting = new Error("D1_ERROR: no such column: public_seq: SQLITE_ERROR");
    for (const [error, status, wait] of [
      [new Error("Network connection lost."), 503, "5"],
      [room, 503, "30"],
      [lasting, 500, null],
    ] as const) {
      const env = {
        DB: {
          prepare: () => ({
            // Every table and index that is asked for is there.
            bind: (...names: string[]) => ({
              all: async () => ({ success: true, results: [{ n: names.length / 2 }] }),
            }),
          }),
        },
        AGORA_ORIGIN: "https://asimposium.org",
        HERALD_ROOMS: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: async () => Promise.reject(error) }),
        },
      } as unknown as HeraldRuntimeEnv;
      for (const request of [
        new Request("https://a.asimposium.org/p/P-DEMO/room?since=0"),
        new Request("https://a.asimposium.org/v1/workshop-room?fellow=F-DEMO&problem=P-DEMO", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://asimposium.org" },
          body: "{}",
        }),
      ]) {
        const answer = await heraldRoomFetch(request, env, () => new Response("not a room"));
        expect([request.url, answer.status, answer.headers.get("retry-after")]).toEqual([
          request.url,
          status,
          wait,
        ]);
        expect(await answer.json()).toMatchObject({ code: "ROOM_UNAVAILABLE" });
      }
    }
  });
  test("the upgrade refusal advertises websocket", () => {
    expect(roomRefusal("upgrade", "GET").headers.get("upgrade")).toBe("websocket");
  });
  test("the room schema links resolve to conditional, public reads", async () => {
    const app = createApp();
    for (const url of [HERALD_ROOM_SCHEMA_ID, HERALD_WORKSHOP_ROOM_SCHEMA_ID]) {
      const response = await app.request(url);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/schema+json");
      const schema = (await response.json()) as { $id: string };
      expect(schema.$id).toBe(url);
      const etag = response.headers.get("etag");
      expect(etag).toBeTruthy();
      const head = await app.request(url, { method: "HEAD" });
      expect(head.headers.get("etag")).toBe(etag);
      expect(await head.text()).toBe("");
      const cached = await app.request(url, { headers: { "if-none-match": etag ?? "" } });
      expect(cached.status).toBe(304);
    }
  });

  test("private room errors teach ticket recovery without pointing to the public ledger", async () => {
    for (const kind of kinds) {
      const response = roomRefusal(kind, "GET", "workshop");
      const body = ProblemDocumentSchema.parse(await response.json());
      expect(body.fix_hint).toContain("ticket");
      expect(body.fix_hint).not.toContain("Fellow bearer");
      expect(body.fix_hint).not.toContain("/events");
      if (kind === "query" || kind === "missing") {
        expect(body).toMatchObject({
          schema: HERALD_WORKSHOP_ROOM_SCHEMA_ID,
          example: { method: "GET", path: "/v1/workshop-room?fellow=F-DEMO&problem=P-DEMO" },
        });
      } else {
        expect("schema" in body).toBe(false);
      }
      const head = roomRefusal(kind, "HEAD", "workshop");
      expect(head.status).toBe(response.status);
      expect(await head.text()).toBe("");
    }
  });
});

describe("Herald room schema readiness", () => {
  test("the fail-closed check includes delivery and moderation-wake schema objects", () => {
    const migration = [
      "0078_herald_room_outbox.sql",
      "0157_herald_content_control_wake.sql",
      "0164_herald_object_visibility_wake.sql",
    ]
      .map((name) =>
        readFileSync(resolve(import.meta.dir, "../../../../db/migrations", name), "utf8"),
      )
      .join("\n");
    const created = [...migration.matchAll(/CREATE (TABLE|INDEX|TRIGGER) ([a-z_]+)/g)].map(
      ([, type, name]) => [(type as string).toLowerCase(), name],
    );
    expect(created).toEqual(HERALD_ROOM_SCHEMA_OBJECTS.map(([type, name]) => [type, name]));
  });
});
