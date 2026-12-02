/** Public references for the registered refusal vocabulary (ADR-18).
 *
 * The vocabulary and specimens come from existing contracts. This reference
 * does not infer a cause, status, or retry promise from an error's name. The
 * original response remains authoritative for a particular failed operation.
 */
import problemSchema from "../generated/problem.schema.json" with { type: "json" };
import {
  CONTRACT_ERROR_HELP,
  ERROR_DEFINITIONS,
  ERROR_DICTIONARY_SCHEMA_ID,
  ERROR_RECOVERY_GUIDANCE,
  ERROR_REFERENCE_SCOPE,
  ERROR_SPECIMEN_NOTICE,
  type ErrorDictionaryResponse,
  ErrorDictionaryResponseSchema,
  type ErrorDocumentationResponse,
  ErrorDocumentationResponseSchema,
  OPAQUE_ERROR_HELP,
} from "./error-dictionary.ts";
import {
  CONTRACT_PROBLEM_CODES,
  type ContractProblem,
  ContractProblemSchema,
  PROBLEM_TYPE_PREFIX,
  ProblemDocumentSchema,
} from "./problem.ts";
export type ErrorDocumentation = ErrorDocumentationResponse;
export type ErrorDocumentationCode = ErrorDocumentation["code"];
export type ErrorDictionary = ErrorDictionaryResponse;

const contractCodes: ReadonlySet<string> = new Set(CONTRACT_PROBLEM_CODES);
const metadata = new Map<string, (typeof ERROR_DEFINITIONS.errors)[number]>(
  ERROR_DEFINITIONS.errors.map((entry) => [entry.code, entry]),
);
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
  const entry = metadata.get(code);
  if (entry === undefined) return undefined;
  const help = entry.transparency === "contract" ? CONTRACT_ERROR_HELP : OPAQUE_ERROR_HELP;
  const specimen = entry.transparency === "contract" ? specimens.get(code) : undefined;
  return ErrorDocumentationResponseSchema.parse({
    schema: ERROR_DICTIONARY_SCHEMA_ID + "#/properties/error",
    version: "1",
    ...entry,
    type: `${PROBLEM_TYPE_PREFIX}${code}`,
    title: specimen?.title ?? help.title,
    fix_hint: specimen?.fix_hint ?? help.fix_hint,
    recovery: help.recovery,
    recovery_guidance:
      entry.transparency === "contract" ? ERROR_RECOVERY_GUIDANCE : OPAQUE_ERROR_HELP.fix_hint,
    ...(specimen === undefined
      ? {}
      : {
          specimen: structuredClone(specimen),
          specimen_notice: ERROR_SPECIMEN_NOTICE,
        }),
  });
}

/** Compact index: class guidance is stated once, full references are linked. */
export function errorDictionary(): ErrorDictionary {
  return ErrorDictionaryResponseSchema.parse({
    schema: ERROR_DICTIONARY_SCHEMA_ID + "#/properties/dictionary",
    version: "1",
    scope: ERROR_REFERENCE_SCOPE,
    recovery_guidance: ERROR_RECOVERY_GUIDANCE,
    guidance: { contract: { ...CONTRACT_ERROR_HELP }, opaque: { ...OPAQUE_ERROR_HELP } },
    errors: ERROR_DEFINITIONS.errors.map((entry) => {
      const document = errorDocumentation(entry.code);
      if (document === undefined) throw new Error("Declared error has no documentation");
      return {
        ...entry,
        type: document.type,
        transparency: document.transparency,
        title: document.title,
        specimen_available: document.specimen !== undefined,
      };
    }),
    omitted: [],
  });
}
export const ERROR_DICTIONARY = errorDictionary();
