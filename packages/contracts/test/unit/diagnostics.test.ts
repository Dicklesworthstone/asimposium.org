import { expect, test } from "bun:test";

import { REPRODUCE, safeDiagnostic } from "../../src/diagnostics.ts";
import { checkIdentifiers, expectNoFailures } from "../_support/golden-vectors.ts";

/** What a failing check says. */
function complaint(check: () => void): string[] {
  try {
    check();
  } catch (error) {
    return (error as Error).message.split("\n");
  }
  return [];
}

test("a golden vector that fails is named, measured and never printed", () => {
  const input = '{"note":"a private body"}';
  const lines = complaint(() =>
    expectNoFailures(
      Array.from({ length: 12 }, (_, index) => ({
        primitive: "canonical-json",
        vector: `vector-${index}`,
        rule: "packages/contracts/src/canonical-json.ts canonicalJson",
        input,
        expected: input,
        actual: '{"note":"a public body"}',
      })),
    ),
  );
  expect(lines[0]).toBe("12 vectors differ");
  expect(lines).toHaveLength(11);
  expect(JSON.parse(lines[1] ?? "")).toEqual({
    tool: "bun",
    tool_version: Bun.version,
    package: "@asimposium/contracts",
    version: "0.0.0",
    status: "invalid",
    code: "VECTOR_MISMATCH",
    primitive: "canonical-json",
    vector: "vector-0",
    rule: "packages/contracts/src/canonical-json.ts canonicalJson",
    input_digest: `sha256:${new Bun.CryptoHasher("sha256").update(input).digest("hex")}`,
    expected_digest: `sha256:${new Bun.CryptoHasher("sha256").update(input).digest("hex")}`,
    output_digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    first_difference: {
      at: 12,
      expected: "U+0072",
      output: "U+0075",
      expected_length: 25,
      output_length: 24,
    },
    reproduce: REPRODUCE.unit,
  });
  expect(lines.join("\n")).not.toMatch(/private|public body/);
  expect(lines.join("\n")).not.toContain(process.cwd());
});

test("a grammar that takes too much names the vector it should have refused", () => {
  const lines = complaint(() => checkIdentifiers("a wider rule", ["claim"], () => true));
  expect(lines[0]).toBe("9 vectors differ");
  expect(JSON.parse(lines[1] ?? "")).toMatchObject({
    primitive: "identifier/claim",
    vector: "claim/empty",
    rule: "a wider rule",
  });
});

test("structured diagnostics carry required fields without the current location", () => {
  const serialized = safeDiagnostic({
    suite: "diagnostics.safe-output",
    status: "invalid",
    startedAt: performance.now(),
    code: "STALE_FIXTURE_ACCEPTED",
    reproduce: REPRODUCE.unit,
  });
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(serialized) as Record<string, unknown>;
  } catch {
    throw new Error(
      safeDiagnostic({
        suite: "diagnostics.safe-output",
        status: "invalid",
        startedAt: performance.now(),
        code: "DIAGNOSTIC_JSON_INVALID",
        reproduce: REPRODUCE.unit,
      }),
    );
  }

  expect(record.tool).toBe("bun");
  expect(record.package).toBe("@asimposium/contracts");
  expect(record.suite).toBe("diagnostics.safe-output");
  expect(record.version).toBe("0.0.0");
  expect(record.status).toBe("invalid");
  expect(record.reproduce).toBe(REPRODUCE.unit);
  expect(record.duration_ms).toEqual(expect.any(Number));
  expect(serialized).not.toContain(process.cwd());
});
