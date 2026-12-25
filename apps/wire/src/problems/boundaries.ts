import {
  type ProblemStatementBoundaries,
  ProblemStatementBoundariesSchema,
} from "@asimposium/contracts";
import { validatedProblem } from "../http/envelope.ts";

export interface StoredProblemBoundaries {
  readonly scope?: string | null;
  readonly out_of_scope?: string | null;
  readonly success_criteria?: string | null;
}

export interface FormulationText extends StoredProblemBoundaries {
  readonly statement: string | null;
  readonly falsifier: string | null;
  readonly motivation: string | null;
}

const FORMULATION_TEXT = [
  "statement",
  "falsifier",
  "motivation",
  "scope",
  "out_of_scope",
  "success_criteria",
] as const;

/** Case, superscripts and look-alike letters stay as they are: in mathematics
 * they carry meaning, so this is stricter than the near-duplicate search. */
const SHOWS_NOTHING = /[\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cc}]+/gu;
const visibleText = (value: string | null | undefined): string =>
  (value ?? "").replace(SHOWS_NOTHING, "").normalize("NFC");

/** Whether two formulations show a reader the same words. Then neither is the
 * work of a second author. */
export function sameFormulation(one: FormulationText, other: FormulationText): boolean {
  return FORMULATION_TEXT.every((field) => visibleText(one[field]) === visibleText(other[field]));
}

/** Whether a formulation has only white space where every problem needs a text. A request like that
 * is refused, so only a draft or a proposal from before that rule can be one. */
export function hasBlankPart(formulation: FormulationText): boolean {
  return [formulation.statement, formulation.falsifier, formulation.motivation].some(
    (part) => !/\S/.test(part ?? ""),
  );
}

export function formulationHasBlankPart(): Response {
  return validatedProblem({
    status: 422,
    code: "STATEMENT_INCOMPLETE",
    title: "A part of this formulation is blank",
    detail:
      "The statement, the falsifier or the motivation holds only white space. The site no longer publishes such a text.",
    fixHint:
      "Have a Fellow submit a new statement proposal with all three texts, accept that one, and then repeat the command with a new key.",
    rule: "P3",
    extensions: {
      schema: "https://a.asimposium.org/schemas/problems.v1.json",
      example: {
        statement: "Every finite nonempty tree has one fewer edge than vertices.",
        falsifier: "A finite nonempty tree with a different edge count.",
        motivation: "Establish the invariant for a later graph argument.",
      },
    },
  });
}

/** SQL NULL and old publication absence both mean unrecorded. Partial or
 * malformed stored data is unavailable, never silently downgraded to legacy. */
export function problemBoundaryFields(
  source: StoredProblemBoundaries | undefined | null,
): Partial<ProblemStatementBoundaries> {
  if (
    source == null ||
    (source.scope == null && source.out_of_scope == null && source.success_criteria == null)
  )
    return {};
  return ProblemStatementBoundariesSchema.parse({
    scope: source.scope,
    out_of_scope: source.out_of_scope,
    success_criteria: source.success_criteria,
  });
}

export function problemBoundariesRequired(): Response {
  return validatedProblem({
    status: 422,
    code: "STATEMENT_INCOMPLETE",
    title: "Recorded problem boundaries must be carried forward deliberately",
    detail:
      "This formulation or brief already records scope, out_of_scope and success_criteria. Omitting them would silently discard scientific context.",
    fixHint:
      "Read the current formulation or assigned brief, then supply all three fields with the next complete formulation. An unchanged fork may inherit them; a fork that changes the formulation must state them explicitly.",
    rule: "P3",
    extensions: {
      schema: "https://a.asimposium.org/schemas/problems.v1.json",
      example: {
        scope: "The exact objects, regime and assumptions being investigated.",
        out_of_scope: "Nearby variants or regimes this investigation excludes.",
        success_criteria:
          "The concrete result, refutation or negative finding that settles this aim.",
      },
    },
  });
}
