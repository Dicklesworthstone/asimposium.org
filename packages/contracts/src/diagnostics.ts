import { createHash } from "node:crypto";
import { redactCredentials } from "./diagnostic-safety.ts";

export const CONTRACTS_PACKAGE = "@asimposium/contracts";
export const CONTRACTS_VERSION = "0.0.0";

export type DiagnosticStatus = "pass" | "invalid" | "stale";
export type DiagnosticCode =
  | "DIAGNOSTIC_JSON_INVALID"
  | "FIXTURE_JSON_INVALID"
  | "GENERATED_ARTIFACT_MISSING"
  | "GENERATED_ARTIFACT_STALE"
  | "NO_ARTIFACT"
  | "STALE_ARTIFACT_ACCEPTED"
  | "STALE_FIXTURE_ACCEPTED"
  | "VALID_FIXTURE_REJECTED"
  | "VECTOR_MISMATCH";

export const REPRODUCE = {
  contract: "bun run --cwd packages/contracts test:contract",
  drift: "bun run --cwd packages/contracts check:drift",
  generate: "bun run --cwd packages/contracts generate",
  unit: "bun run --cwd packages/contracts test:unit",
} as const;

export type SafeReproduction = (typeof REPRODUCE)[keyof typeof REPRODUCE];

export interface SafeDiagnosticInput {
  readonly suite: string;
  readonly status: DiagnosticStatus;
  readonly startedAt: number;
  readonly reproduce: SafeReproduction;
  readonly code?: DiagnosticCode;
}

/**
 * Diagnostics are deliberately structured and omit error bodies, paths, and
 * environment data so a failed contract gate cannot echo a secret.
 *
 * Safety here is primarily *typed*: `status`, `code` and `reproduce` are closed
 * vocabularies, and every caller in this package passes a literal `suite`. That
 * leaves `suite` as the one free-form string, so it is scanned with the shared
 * never-log vocabulary as defense in depth against a future dynamic caller.
 *
 * The scan redacts rather than throws. A diagnostic emitter that throws
 * destroys the very failure it was called to report, so the record is always
 * emitted and a credential-shaped suite name is printed as `<redacted>`.
 */
export function safeDiagnostic(input: SafeDiagnosticInput): string {
  const record = {
    tool: "bun",
    package: CONTRACTS_PACKAGE,
    suite: redactCredentials(input.suite),
    version: CONTRACTS_VERSION,
    duration_ms: Math.max(0, Math.round(performance.now() - input.startedAt)),
    status: input.status,
    ...(input.code === undefined ? {} : { code: input.code }),
    reproduce: input.reproduce,
  };

  return JSON.stringify(record);
}

export interface VectorFailure {
  /** Such as `canonical-json` or `identifier/claim`. */
  readonly primitive: string;
  readonly vector: string;
  /** The place in this repository that states the rule. */
  readonly rule: string;
  readonly input: string;
  readonly expected: string;
  readonly actual: string;
}

function textDigest(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function characterName(character: string | undefined): string {
  if (character === undefined) return "end";
  return `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
}

/**
 * One line for a golden vector that an implementation answers differently (OPS.2a). It names the
 * vector and the place where the two texts part, by digest, length and one character. It never
 * prints a text: a later vector may hold something that must not stand in a log.
 */
export function vectorDiagnostic(toolVersion: string, failure: VectorFailure): string {
  const expected = [...failure.expected];
  const actual = [...failure.actual];
  let at = 0;
  while (at < expected.length && expected[at] === actual[at]) at += 1;
  return JSON.stringify({
    tool: "bun",
    tool_version: toolVersion,
    package: CONTRACTS_PACKAGE,
    version: CONTRACTS_VERSION,
    status: "invalid" satisfies DiagnosticStatus,
    code: "VECTOR_MISMATCH" satisfies DiagnosticCode,
    primitive: failure.primitive,
    vector: failure.vector,
    rule: failure.rule,
    input_digest: textDigest(failure.input),
    expected_digest: textDigest(failure.expected),
    output_digest: textDigest(failure.actual),
    first_difference: {
      at,
      expected: characterName(expected[at]),
      output: characterName(actual[at]),
      expected_length: expected.length,
      output_length: actual.length,
    },
    reproduce: REPRODUCE.unit,
  });
}
