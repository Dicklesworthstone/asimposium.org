import type { D1Database, D1PreparedStatement, R2Bucket } from "@cloudflare/workers-types";

/** What the storage services say when a connection breaks. Both are documented as passing. */
const D1_BROKEN = "D1_ERROR: Network connection lost.";
const R2_BROKEN = "We encountered an internal error. Please try again. (10001)";
/** A held call waits this long for the lane, then fails loudly instead of hanging. */
const HOLD_LIMIT_MS = 30_000;

/** One storage call of one request that does not go as usual. */
export interface Disturbance {
  /** Its number within the request, from 1, or its label and which one of that label. */
  readonly at: number | { readonly label: string; readonly turn: number };
  /** Fail before it runs; run and lose its answer; or wait before it until the lane goes on. */
  readonly how: "fail" | "lose-answer" | "wait";
}

export interface StorageCall {
  /** The kind of call and the start of its statement, or what a batch writes. Never a value. */
  readonly label: string;
  /** Made after the response was returned, by work that the request left behind. */
  readonly late: boolean;
}

const brief = (sql: string) => sql.replace(/\s+/g, " ").trim().slice(0, 110);

/**
 * The real D1 and R2 of one request, with every call numbered in the order in which it starts.
 * At most one of them is disturbed. Only test Workers use this; production has no such switch.
 */
export class CountedStorage {
  readonly calls: StorageCall[] = [];
  /** The label of the disturbed call, once it was reached. */
  disturbed: string | null = null;
  waiting = false;
  #late = false;
  #turns = new Map<string, number>();
  #native = new WeakMap<object, D1PreparedStatement>();
  #sql = new WeakMap<object, string>();

  constructor(readonly disturbance: Disturbance | null) {}

  /** The response is on its way. What still runs is work the request left behind. */
  answered(): void {
    this.#late = true;
  }

  release(): void {
    this.waiting = false;
  }

  async #call<T>(label: string, broken: string, run: () => Promise<T>): Promise<T> {
    this.calls.push({ label, late: this.#late });
    const turn = (this.#turns.get(label) ?? 0) + 1;
    this.#turns.set(label, turn);
    const at = this.disturbance?.at;
    const meant =
      typeof at === "number" ? at === this.calls.length : at?.label === label && at.turn === turn;
    if (!meant || this.disturbed !== null) return run();
    this.disturbed = label;
    if (this.disturbance?.how === "fail") throw new Error(broken);
    if (this.disturbance?.how === "lose-answer") {
      await run();
      throw new Error(broken);
    }
    // Workerd lets no request resolve a promise of another one, so this one looks again.
    this.waiting = true;
    const deadline = Date.now() + HOLD_LIMIT_MS;
    while (this.waiting) {
      if (Date.now() >= deadline) throw new Error("A held storage call was not released");
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    return run();
  }

  #statement(real: D1PreparedStatement, sql: string): D1PreparedStatement {
    const wrapped = new Proxy(real, {
      get: (target, key) => {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        if (key === "bind")
          return (...values: unknown[]) => this.#statement(target.bind(...values), sql);
        if (key === "first" || key === "all" || key === "run" || key === "raw")
          return (...args: unknown[]) =>
            this.#call(`${key} ${brief(sql)}`, D1_BROKEN, async () =>
              Reflect.apply(value, target, args),
            );
        return value.bind(target);
      },
    });
    this.#native.set(wrapped, real);
    this.#sql.set(wrapped, sql);
    return wrapped;
  }

  /** A batch is one call. Its label names the tables that it writes, each once. */
  #batchLabel(statements: readonly D1PreparedStatement[]): string {
    const sql = statements.map((statement) => this.#sql.get(statement) ?? "");
    const written = sql.flatMap((text) => {
      const table = /^\s*(?:INSERT(?: OR \w+)? INTO|UPDATE|DELETE FROM)\s+"?(\w+)/i.exec(text)?.[1];
      return table === undefined ? [] : [table];
    });
    return written.length === 0
      ? `batch(${sql.length}) reads: ${brief(sql[0] ?? "")}`
      : `batch(${sql.length}) writes: ${[...new Set(written)].join(",")}`;
  }

  database(real: D1Database): D1Database {
    return new Proxy(real, {
      get: (target, key) => {
        if (key === "prepare") return (sql: string) => this.#statement(target.prepare(sql), sql);
        if (key === "batch")
          return (statements: D1PreparedStatement[]) =>
            this.#call(this.#batchLabel(statements), D1_BROKEN, () =>
              target.batch(statements.map((statement) => this.#native.get(statement) ?? statement)),
            );
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  /** The object's key is part of no label: it can hold a digest or an id of the request. */
  bucket(real: R2Bucket, name: "private" | "public"): R2Bucket {
    return new Proxy(real, {
      get: (target, key) => {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        if (key === "get" || key === "put" || key === "head" || key === "delete" || key === "list")
          return (...args: unknown[]) =>
            this.#call(`r2 ${name} ${key}`, `${key}: ${R2_BROKEN}`, async () =>
              Reflect.apply(value, target, args),
            );
        return value.bind(target);
      },
    });
  }
}
