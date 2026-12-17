import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { ProblemCode } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import type { Env } from "../../src/env.ts";
import { validatedProblem } from "../../src/http/envelope.ts";
import { createEventTailRoutes } from "../../src/ledger/event-tail-router.ts";

const WIRE_SRC = resolve(import.meta.dir, "../../src");
const ENVELOPE_PATH = resolve(WIRE_SRC, "http/envelope.ts");

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.isFile() && /\.(?:ts|tsx|mts)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Returns every offending `import { ... problem ... } from "...http/envelope"`
 * specifier where `problem` is the imported name (including `problem as alias`),
 * while permitting `validatedProblem as problem` and `type ProblemInput`.
 */
function findUnvalidatedProblemImports(source: string): string[] {
  const findings: string[] = [];
  const importRe = /import\s*\{([^}]*)\}\s*from\s*["'][^"']*http\/envelope(?:\.ts)?["']/g;
  for (const match of source.matchAll(importRe)) {
    const body = match[1] ?? "";
    for (const rawSpec of body.split(",")) {
      const spec = rawSpec
        .replace(/\/\/[^\n]*/g, "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .trim();
      if (!spec || spec.startsWith("type ")) continue;
      if (/^problem(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?$/.test(spec)) {
        findings.push(spec);
      }
    }
  }
  return findings;
}

describe("validatedProblem boundary & redacted event-tail export log (G-06 / f6hi)", () => {
  const spies: Array<{ mockRestore(): void }> = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  test("no production module under apps/wire/src imports unvalidated `problem`", () => {
    const offenders: string[] = [];
    for (const file of walkTsFiles(WIRE_SRC)) {
      if (file === ENVELOPE_PATH) continue;
      const source = readFileSync(file, "utf8");
      const found = findUnvalidatedProblemImports(source);
      if (found.length > 0) {
        offenders.push(`${relative(WIRE_SRC, file)}: ${found.join("; ")}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("SHOULD-FAIL CONTROL: static guard catches aliased `problem` while allowing `validatedProblem as problem`", () => {
    expect(
      findUnvalidatedProblemImports('import { problem as p } from "../http/envelope";'),
    ).toEqual(["problem as p"]);
    expect(
      findUnvalidatedProblemImports('import { HINT_A, problem } from "../http/envelope.ts";'),
    ).toEqual(["problem"]);
    expect(
      findUnvalidatedProblemImports(
        'import { type ProblemInput, validatedProblem as problem } from "../http/envelope.ts";',
      ),
    ).toEqual([]);
  });

  test("SHOULD-FAIL CONTROL: malformed problem envelopes fail validatedProblem", () => {
    expect(() =>
      validatedProblem({
        status: 422,
        code: "DIRECTIVE_BODY_INVALID",
        title: "Missing teaching fields",
        detail: "Should reject because rule, schema, and example are omitted.",
        fixHint: "Supply the A5 teaching tuple.",
      }),
    ).toThrow();
    expect(() =>
      validatedProblem({
        status: 404,
        code: "UNREGISTERED_FAKE_CODE" as ProblemCode,
        title: "Unknown",
        detail: "Should reject because code is not in the closed catalog.",
        fixHint: "Use a catalog code.",
      }),
    ).toThrow();
    expect(() =>
      validatedProblem({
        status: 401,
        code: "SCREENING_UNAUTHORIZED",
        title: "Opaque refusal with forbidden teaching field",
        detail: "Opaque refusals must never carry rule/schema/example.",
        fixHint: "Drop teaching fields.",
        rule: "A5",
      }),
    ).toThrow();
  });

  test("eventTailExportResponse failure returns 500 without logging raw exception or bearer canary", async () => {
    const canary = "asimp_ag_EXPORT_CANARY_99999";
    let callCount = 0;
    const db = {
      prepare() {
        callCount += 1;
        if (callCount === 1) {
          return {
            bind() {
              return {
                async first() {
                  return { id: "P-TEST", title: "Test problem", unlisted: 0 };
                },
              };
            },
          };
        }
        throw new Error(`D1 export boom ${canary}\nstack_canary_trace`);
      },
    } as unknown as D1Database;

    const logged: unknown[][] = [];
    spies.push(
      spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        logged.push(args);
      }),
    );

    const app = createEventTailRoutes();
    const res = await app.request(
      "https://a.asimposium.org/p/P-TEST/export.jsonl.gz",
      { method: "GET" },
      { DB: db } as unknown as Env,
    );
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).not.toContain(canary);
    expect(body).not.toContain("stack_canary_trace");
    expect(logged).toEqual([
      ["[wire] event tail export error", { path: "/p/:id/export.jsonl.gz", error: "unavailable" }],
    ]);
    const serializedLog = JSON.stringify(logged);
    expect(serializedLog).not.toContain(canary);
    expect(serializedLog).not.toContain("stack_canary_trace");
  });
});
