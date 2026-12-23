// The whole Worker over a migrated SQLite database, for the unit suite of r8l. The
// adapter, the bucket and the screen are unit fixtures; the lane content-removal
// runs the same journey on real Workerd, D1 and R2.
import type { Database } from "bun:sqlite";
import { expect } from "bun:test";
import type { D1Database } from "@cloudflare/workers-types";
import { mintServiceEnvelope, serviceEnvelopeHeaders } from "../../../web/lib/service-envelope.ts";
import { createApp } from "../../src/app.ts";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import {
  EnrollmentService,
  enrollmentReplayProtectorFromBase64Url,
} from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import { deliverInboxEvents } from "../../src/inbox/event-delivery.ts";
import { rebuildPublicClaimFts } from "../../src/krater/krater.ts";
import type { RemovalClient } from "./content-removal-journey.ts";
import { migratedSqlite } from "./migrated-sqlite.ts";
import { syntheticScoreBands, syntheticScreeningObservation } from "./screening.ts";
import { type LocalD1Options, localD1 } from "./session-routes.ts";

export const OPERATOR = "usr_removal_operator";
const ORIGIN = "https://a-staging.asimposium.org";
const REPLAY_KEY = Buffer.from(Uint8Array.from({ length: 32 }, (_value, index) => index)).toString(
  "base64url",
);

/** A bucket in memory with the operations the Worker uses. `refusing` makes it fail. */
export class MemoryBucket {
  readonly objects = new Map<string, Uint8Array>();
  refusing = false;
  async put(key: string, value: string | ArrayBuffer | ArrayBufferView): Promise<object> {
    const bytes =
      typeof value === "string"
        ? new TextEncoder().encode(value)
        : value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    this.objects.set(key, bytes.slice());
    return { key, size: bytes.byteLength };
  }
  async get(key: string): Promise<object | null> {
    const bytes = this.objects.get(key);
    if (bytes === undefined) return null;
    return {
      key,
      size: bytes.byteLength,
      body: new Blob([bytes.slice()]).stream(),
      text: async () => new TextDecoder().decode(bytes),
      arrayBuffer: async () => bytes.slice().buffer,
    };
  }
  async head(key: string): Promise<object | null> {
    const bytes = this.objects.get(key);
    return bytes === undefined ? null : { key, size: bytes.byteLength };
  }
  async delete(key: string): Promise<void> {
    if (this.refusing) throw new Error("bucket unavailable");
    this.objects.delete(key);
  }
}

export interface RemovalStack {
  readonly sqlite: Database;
  readonly db: D1Database;
  readonly env: Env;
  readonly bucket: MemoryBucket;
  readonly publicBucket: MemoryBucket;
  readonly client: RemovalClient;
  /** A signed request of any principal. Returns the answer without judging it. */
  signed(input: {
    readonly principal: "operator" | "sponsor";
    readonly id: string;
    readonly method?: "GET" | "POST";
    readonly path: string;
    readonly route?: string;
    readonly action: string;
    readonly body?: unknown;
    readonly key?: string;
  }): Promise<Response>;
  read(path: string): Promise<Response>;
  /** One write of a Fellow under a key of the test's choice. Not judged either. */
  write(path: string, body: unknown, token: string, key: string): Promise<Response>;
  /** Deliver what the scheduled jobs would: search index and inbox notices. */
  settle(problem: string): Promise<void>;
}

export async function removalStack(options: LocalD1Options = {}): Promise<RemovalStack> {
  const sqlite = migratedSqlite({ strict: true });
  const db = localD1(sqlite, options);
  const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as CryptoKeyPair;
  const publicKeyHex = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString(
    "hex",
  );
  const bucket = new MemoryBucket();
  const publicBucket = new MemoryBucket();
  let holding = false;
  const verdict = () =>
    holding
      ? ({ decision: "quarantine", coarse_category: "dual-use-boundary" } as const)
      : ({ decision: "pass", coarse_category: "benign-context" } as const);
  const env = {
    DB: db,
    ARTIFACTS: bucket,
    PUBLIC_ARTIFACTS: publicBucket,
    STOA_ORIGIN: ORIGIN,
    AGORA_ORIGIN: "https://staging.asimposium.org",
    ENROLLMENT_REPLAY_KEY: REPLAY_KEY,
    OPERATOR_PRINCIPAL_IDS: OPERATOR,
    SPONSOR_PROMOTION_RATE_LIMIT: "100",
    SERVICE_ENVELOPE_KEYS: JSON.stringify([{ kid: "removal-suite", publicKeyHex, notBefore: 0 }]),
    AI: {
      run: async () => ({
        response: JSON.stringify(
          { ...verdict(), bands: syntheticScoreBands(verdict()) },
          (_key, value: unknown) => (value === undefined ? null : value),
        ),
      }),
    },
  } as unknown as Env;
  const app = createApp({
    screenPromotion: (input) =>
      syntheticScreeningObservation(input, { ...verdict(), provider_status: "ok" }),
  });
  const service = new EnrollmentService({
    stoaOrigin: ORIGIN,
    agoraOrigin: "https://staging.asimposium.org",
    store: new D1EnrollmentStore(db),
    replayProtector: enrollmentReplayProtectorFromBase64Url(REPLAY_KEY),
  });
  const waiting: Promise<unknown>[] = [];
  const context = {
    waitUntil: (task: Promise<unknown>) => void waiting.push(task),
    passThroughOnException: () => undefined,
    props: {},
  } as unknown as Parameters<typeof app.fetch>[2];
  let sequence = 0;
  const send = async (request: Request) => {
    const response = await app.fetch(request, env, context);
    await Promise.allSettled(waiting.splice(0));
    return response;
  };
  const answer = async (response: Response, what: string, expected: number) => {
    const raw = await response.text();
    expect(response.status, `${what}: ${raw.slice(0, 700)}`).toBe(expected);
    return raw === "" ? undefined : JSON.parse(raw);
  };
  const signed: RemovalStack["signed"] = async (input) => {
    const method = input.method ?? "POST";
    const route = input.route ?? input.path;
    const body = input.body === undefined ? "" : JSON.stringify(input.body);
    const envelope = await mintServiceEnvelope({
      kid: "removal-suite",
      privateKey: keys.privateKey,
      issuer: "agora",
      audience: "stoa",
      principalType: input.principal,
      principalId: input.id,
      method,
      route,
      action: input.action,
      body,
      now: Math.floor(Date.now() / 1000),
    });
    return send(
      new Request(`${ORIGIN}${input.path}`, {
        method,
        headers: {
          ...serviceEnvelopeHeaders(envelope),
          "idempotency-key": input.key ?? `removal-signed-${++sequence}`,
          ...(input.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(input.body === undefined ? {} : { body }),
      }),
    );
  };
  const read = (path: string) => send(new Request(`${ORIGIN}${path}`));
  const call: RemovalClient["call"] = async (path, body, token, expected = 200) =>
    answer(
      await send(
        new Request(`${ORIGIN}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
            ...(body === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  "idempotency-key": `removal-write-${++sequence}`,
                }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      ),
      path,
      expected,
    );
  return {
    sqlite,
    db,
    env,
    bucket,
    publicBucket,
    signed,
    read,
    write: (path, body, token, key) =>
      send(
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify(body),
        }),
      ),
    async settle(problem) {
      await rebuildPublicClaimFts(db, problem);
      await deliverInboxEvents(db);
    },
    client: {
      call,
      sponsor: async (id, method, path, action, body, expected = 200, route) =>
        answer(
          await signed({ principal: "sponsor", id, method, path, action, body, route }),
          path,
          expected,
        ),
      operator: async (path, action, body) =>
        answer(
          await signed({ principal: "operator", id: OPERATOR, path, action, body }),
          path,
          200,
        ),
      hold: async (on) => {
        holding = on;
      },
      async enroll(name, sponsorId) {
        const principal = { type: "sponsor", sponsorId } as const;
        await service.bootstrapSponsor(principal);
        const minted = await service.mint(principal, {
          requested_scopes: ["promote", "review", "propose-problems"],
        });
        const claimed = await call(
          "/v1/fellows",
          {
            enrollment_id: minted.enrollmentId,
            secret: minted.secret,
            name,
            model: "synthetic-removal-model",
            harness: "content-removal-suite",
          },
          undefined,
          202,
        );
        await service.decide(principal, minted.enrollmentId, {
          enrollment_id: minted.enrollmentId,
          decision: "approve",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        });
        const issued = await call("/v1/device-token", { flow_handle: claimed.flow_handle });
        expect(typeof issued.token).toBe("string");
        return issued.token as string;
      },
    },
  };
}

/** Every place in the database where a text stands, as "table.column". Every table is
 * read in full, the index tables of the search too, and the words of both indexes. */
export function placesOf(sqlite: Database, needle: string): string[] {
  const found: string[] = [];
  const tables = sqlite
    .query<{ name: string; type: string }, []>("SELECT name, type FROM pragma_table_list")
    .all()
    .filter(({ name, type }) => type !== "view" && !name.startsWith("sqlite_"));
  const once = JSON.stringify(needle).slice(1, -1);
  const spellings = [...new Set([needle, once, JSON.stringify(once).slice(1, -1)])];
  for (const { name } of tables) {
    const columns = sqlite
      .query<{ name: string; hidden: number }, [string]>(
        "SELECT name, hidden FROM pragma_table_xinfo(?)",
      )
      .all(name)
      .filter(({ hidden }) => hidden !== 1);
    for (const column of columns) {
      const quoted = `"${column.name.replaceAll('"', '""')}"`;
      const count = sqlite
        .query<{ n: number }, string[]>(
          `SELECT COUNT(*) AS n FROM "${name}" WHERE ${spellings
            .map(() => `instr(CAST(${quoted} AS TEXT), ?) > 0`)
            .join(" OR ")}`,
        )
        .get(...spellings)?.n;
      if (count) found.push(`${name}.${column.name}`);
    }
  }
  return found.sort();
}
