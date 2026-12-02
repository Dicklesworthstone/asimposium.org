/** Public references for the registered refusal vocabulary (ADR-18).
 *
 * The vocabulary and specimens come from existing contracts. This reference
 * does not infer a cause, status, or retry promise from an error's name. The
 * original response remains authoritative for a particular failed operation.
 */
import problemSchema from "../generated/problem.schema.json" with { type: "json" };
import {
  CONTRACT_PROBLEM_CODES,
  type ContractProblem,
  ContractProblemSchema,
  OPAQUE_PROBLEM_CODES,
  PROBLEM_TYPE_PREFIX,
  type ProblemCode,
  ProblemDocumentSchema,
} from "./problem.ts";
import { ScreeningPromotionDeniedResponseSchema } from "./screening.ts";

export const ERROR_REFERENCE_SCOPE =
  "Registered refusal contracts and the public policy-denial class. This is a reference, not a diagnosis of an individual request. Codes outside this registry are not documented here.";
export const ERROR_RECOVERY_GUIDANCE =
  "Use the original response's status, detail, fix_hint, and safe next actions when present. Recoverability depends on that request and current authority; this reference does not promise that retrying will succeed. After an uncertain write, replay the unchanged request with its original Idempotency-Key. When the response confirms the write was refused, use a new key for a corrected payload.";
export const ERROR_SPECIMEN_NOTICE =
  "This is a validated published example, not the response to your request. Its status, rule, schema, and example payload illustrate that specimen only.";

const CONTRACT_HELP = Object.freeze({
  title: "Request contract refusal",
  meaning:
    "This registered code identifies a request-contract refusal. The original response describes the condition that prevented this particular operation.",
  fix_hint:
    "Read the original detail and fix_hint, follow its schema or example when provided, and resolve the stated condition before retrying. A code alone does not establish a safe repair or permission to retry.",
  recovery: "response-dependent" as const,
});
const OPAQUE_HELP = Object.freeze({
  title: "Request unavailable",
  meaning: "The request cannot be completed. This public reference does not disclose its cause.",
  fix_hint:
    "Follow only the safe next steps in the original response. The accountable sponsor can use a stated appeal path when one is provided. This reference supplies no additional authorization or policy details.",
  recovery: "undisclosed" as const,
});

export type ErrorDocumentationCode =
  | ProblemCode
  | typeof ScreeningPromotionDeniedResponseSchema.shape.code.value;
export interface ErrorDocumentation {
  readonly version: "1";
  readonly code: ErrorDocumentationCode;
  readonly type: string;
  readonly transparency: "contract" | "opaque";
  readonly title: string;
  readonly meaning: string;
  readonly fix_hint: string;
  readonly recovery: "response-dependent" | "undisclosed";
  readonly recovery_guidance: string;
  readonly specimen?: ContractProblem;
  readonly specimen_notice?: string;
}

const contractCodes: ReadonlySet<string> = new Set(CONTRACT_PROBLEM_CODES);
const opaqueCodes: ReadonlySet<string> = new Set([
  ...OPAQUE_PROBLEM_CODES,
  ScreeningPromotionDeniedResponseSchema.shape.code.value,
]);
const codes = Object.freeze([...contractCodes, ...opaqueCodes].sort());
const specimens = new Map<string, ContractProblem>();
for (const candidate of problemSchema.examples) {
  const validated = ProblemDocumentSchema.parse(candidate);
  // Opaque specimens are deliberately never projected, even when the public
  // schema contains one. All opaque references expose the same class guidance.
  if (contractCodes.has(validated.code)) {
    specimens.set(validated.code, ContractProblemSchema.parse(validated));
  }
}

export function errorDocumentation(code: string): ErrorDocumentation | undefined {
  const transparency = contractCodes.has(code)
    ? "contract"
    : opaqueCodes.has(code)
      ? "opaque"
      : undefined;
  if (transparency === undefined) return undefined;
  const help = transparency === "contract" ? CONTRACT_HELP : OPAQUE_HELP;
  const specimen = transparency === "contract" ? specimens.get(code) : undefined;
  return {
    version: "1",
    code: code as ErrorDocumentationCode,
    type: `${PROBLEM_TYPE_PREFIX}${code}`,
    transparency,
    ...help,
    recovery_guidance:
      transparency === "contract" ? ERROR_RECOVERY_GUIDANCE : OPAQUE_HELP.fix_hint,
    ...(specimen === undefined
      ? {}
      : {
          title: specimen.title,
          meaning: specimen.detail,
          fix_hint: specimen.fix_hint,
          specimen: structuredClone(specimen),
          specimen_notice: ERROR_SPECIMEN_NOTICE,
        }),
  };
}

/** Compact index: class guidance is stated once, full references are linked. */
export function errorDictionary() {
  return {
    version: "1" as const,
    scope: ERROR_REFERENCE_SCOPE,
    recovery_guidance: ERROR_RECOVERY_GUIDANCE,
    guidance: { contract: { ...CONTRACT_HELP }, opaque: { ...OPAQUE_HELP } },
    errors: codes.map((code) => {
      const document = errorDocumentation(code)!;
      return {
        code: document.code,
        type: document.type,
        transparency: document.transparency,
        title: document.title,
        specimen_available: document.specimen !== undefined,
      };
    }),
  };
}
export type ErrorDictionary = ReturnType<typeof errorDictionary>;
