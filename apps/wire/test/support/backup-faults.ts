import type { D1Database, D1PreparedStatement, R2Bucket } from "@cloudflare/workers-types";

/** What the storage service says in the tests. No record and no log line may repeat it. */
export const STORAGE_WORDS = "D1_ERROR: Network connection lost at shard 7f3e-canary";

export interface StorageFault {
  /** The number of the call within the archive step, from 1, or every one of them. */
  readonly call: number | "every";
  /** Before it ran; after it ran, when only its answer is lost; or an answer without rows. */
  readonly when: "before" | "after" | "no-result";
}

/** The real D1 and R2 of one backup tick, of which one call within the archive step fails.
 * The scheduler's own calls (its state, its receipts, the choice of the next problem) pass. */
export function archiveStorage(
  env: { readonly DB: D1Database; readonly ARTIFACTS: R2Bucket },
  fault?: StorageFault,
) {
  const calls: string[] = [];
  const attempt = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    calls.push(name);
    if (!fault || (fault.call !== "every" && fault.call !== calls.length)) return run();
    if (fault.when === "no-result") return { success: false } as T;
    if (fault.when === "after") await run();
    throw new Error(STORAGE_WORDS);
  };
  const statement = (sql: string, real: D1PreparedStatement): D1PreparedStatement =>
    ({
      bind: (...values: unknown[]) => statement(sql, real.bind(...values)),
      first: () => attempt(`first ${sql.replace(/\s+/g, " ").slice(0, 60)}`, () => real.first()),
      all: () => attempt(`all ${sql.replace(/\s+/g, " ").slice(0, 60)}`, () => real.all()),
    }) as unknown as D1PreparedStatement;
  const own = /MAX\(id\)|id <= \? ORDER BY id LIMIT 1/;
  const kept = /^backups\/(?:control|receipts|runs)\//;
  const bucket = env.ARTIFACTS;
  return {
    calls,
    DB: {
      prepare: (sql: string) =>
        own.test(sql) ? env.DB.prepare(sql) : statement(sql, env.DB.prepare(sql)),
    } as unknown as D1Database,
    ARTIFACTS: {
      get: (key: string) => bucket.get(key),
      put: (key: string, ...rest: [string, object]) =>
        kept.test(key)
          ? bucket.put(key, ...rest)
          : attempt(`put ${key.split("/").at(-1)}`, () => bucket.put(key, ...rest)),
    } as unknown as R2Bucket,
  };
}
