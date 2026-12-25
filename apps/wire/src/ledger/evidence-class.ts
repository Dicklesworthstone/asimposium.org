/**
 * W5.6 evidence classes are COMPUTED — authors never grade their own homework.
 * The class is derived from the evidence's shape, never asserted (Rule A4/A9).
 *
 *   assertion < heuristic < citation < computation < certified
 *
 * The coercions (Fable §6.3 P5/P8):
 *  - P5: a check that cannot fail is not computation. A computation-class claim
 *    with no stated domain or detection floor is coerced DOWN to heuristic,
 *    recorded.
 *  - P8: an external fact needs a locator + a short copyright-compliant excerpt,
 *    or `source: model_memory`, which caps the class at assertion.
 *  - A written argument or construction starts at assertion, however well it is
 *    sourced (§6.5). Reviews give it standing. One with a locator and an excerpt
 *    is marked as such, because a check may still rest on it.
 *  - `certified` requires an artifact shape check (e.g. Lean with a pasted axiom
 *    report, no `sorry` on scan) PLUS an independent review confirming the scan
 *    matches; the scan alone rates computation. The server runs no Lean in v1.
 *  - Selection disclosure: evidence that selected or tuned a hypothesis is
 *    flagged and can never serve as its independent confirmation.
 *  - Exploratory mode is accepted, labeled, and cannot drive promotion.
 */

import {
  type EvidenceClassReason,
  type EvidenceRequest,
  type FormalArtifact,
  FormalArtifactSchema,
} from "@asimposium/contracts";

export type EvidenceClass = "assertion" | "heuristic" | "citation" | "computation" | "certified";

/** Set on a written argument or construction that names its source in full. */
export const SOURCED_WRITTEN_WORK_FLAG = "written_argument_starts_at_assertion";

export interface EvidenceInput {
  readonly kind: EvidenceRequest["kind"];
  /** `locator` + `excerpt` for a retrieved source; `model_memory` caps at assertion. */
  readonly source: {
    readonly kind: "locator" | "model_memory";
    readonly locator?: string;
    readonly excerpt?: string;
  };
  /** A computation names its domain or detection floor, else it is not one. */
  readonly computation?: { readonly domainOrFloor?: string };
  /** A certified artifact carries the shape-check evidence (the axiom report). */
  readonly certifiedArtifact?: {
    readonly shapeCheckDigest?: string;
    readonly independentReviewConfirmed?: boolean;
  };
  /** Evidence that selected/tuned the hypothesis is disclosed, never a confirmation. */
  readonly selectedHypothesis?: boolean;
  /** Exploratory observations are accepted, labeled, and cannot drive promotion. */
  readonly mode: "exploratory" | "confirmatory";
}

export interface EvidenceAssessment {
  readonly class: EvidenceClass;
  /** The coercion/flag applied, for the record (never silent). Contracts hold the
   * sentence that readers see for each of them. */
  readonly flags: readonly EvidenceClassReason[];
}

/** Expose command heads only. Text in comments, string literals, attributes,
 * binders and syntax quotations cannot declare the artifact's constant. */
function leanCommandText(source: string): string | null {
  const tokens =
    /--[^\r\n]*|\/-|r(#*)"|"(?:\\[\s\S]|[^"\\])*"|«[^»]*»|'(?:\\.|[^'\\\r\n])'|[\p{L}_][\p{L}\p{N}\p{M}_'!?]*|[ \t]+|[\s\S]/gu;
  const comments = /\/-|-\//g;
  const blocks: string[] = [];
  const output: string[] = [];
  while (tokens.lastIndex < source.length) {
    const token = tokens.exec(source);
    if (!token) return null;
    const part = token[0];
    if (part === "/-") {
      comments.lastIndex = tokens.lastIndex;
      let depth = 1;
      while (depth > 0) {
        const delimiter = comments.exec(source);
        if (!delimiter) return null;
        depth += delimiter[0] === "/-" ? 1 : -1;
      }
      tokens.lastIndex = comments.lastIndex;
      if (!blocks.length)
        output.push(source.slice(token.index, tokens.lastIndex).includes("\n") ? "\n" : " ");
    } else if (part.startsWith("--")) {
    } else if (token[1] !== undefined) {
      const end = source.indexOf(`"${token[1]}`, tokens.lastIndex);
      if (end < 0) return null;
      tokens.lastIndex = end + 1 + token[1].length;
      if (!blocks.length) output.push("?");
    } else if (part === '"' || part === "«") {
      return null;
    } else if (part.startsWith("«")) {
      // Keep the delimiters so an escaped keyword can only be read as a name.
      if (!blocks.length) output.push(/^«[A-Za-z_][A-Za-z0-9_']*»$/.test(part) ? part : "?");
    } else if (part.startsWith('"') || part.startsWith("'")) {
      if (!blocks.length) output.push("?");
    } else if (part === "(" || part === "[" || part === "{") {
      if (!blocks.length) output.push(part);
      blocks.push(part === "(" ? ")" : part === "[" ? "]" : "}");
    } else if (part === ")" || part === "]" || part === "}") {
      if (blocks.pop() !== part) return null;
      if (!blocks.length) output.push(part);
    } else if (!blocks.length) {
      output.push(part);
    }
  }
  return blocks.length ? null : output.join("");
}

function leanNameComponents(name: string): string {
  // A dot inside guillemets belongs to one name component. Only unescape a
  // spelling that the artifact contract can represent without ambiguity.
  return name.replace(/«([A-Za-z_][A-Za-z0-9_']*)»/g, "$1");
}

/** Resolve explicit declaration heads and namespace/section scopes in the
 * submitted snippet. A macro-generated declaration has no such witness. */
function declaresLeanConstant(source: string, declaration: string, singleTheorem = false): boolean {
  const commands = leanCommandText(source);
  if (commands === null) return false;
  const headers =
    /^[ \t]*((?:@\[\]\s*|(?:public|protected|private|noncomputable|unsafe|partial|nonrec|meta)\s+)*)(?:(module|section|mutual|end)\b|(namespace|theorem|lemma|def|abbrev|opaque|instance|inductive|structure|class)\s+([^\s:([{]+))/gmu;
  if (singleTheorem) {
    const [first, second] = commands.matchAll(headers);
    return (
      !!first &&
      !second &&
      !first[1] &&
      (first[3] === "theorem" || first[3] === "lemma") &&
      first[4] === declaration
    );
  }
  const scopes: { name: string; isPrivate: boolean }[] = [];
  // Private constants have a generated module-specific name. Their local
  // spelling does not establish a public declaration with the same label.
  let modulePrivate = false;
  for (const [, modifiers, block, command, name] of commands.matchAll(headers)) {
    const visibility = modifiers?.trim().split(/\s+/);
    const inherited = scopes.at(-1)?.isPrivate ?? modulePrivate;
    const isPrivate =
      visibility?.includes("private") || (inherited && !visibility?.includes("public"));
    if (block === "module") modulePrivate = true;
    else if (block === "end") scopes.pop();
    else if (block === "section" || block === "mutual") scopes.push({ name: "", isPrivate });
    else if (command === "namespace" && name)
      scopes.push({ name: leanNameComponents(name), isPrivate });
    else if (name && !isPrivate) {
      // The dot before an explicit .{u} universe binder is not part of the name.
      const local = name.replace(/\.$/, "");
      const qualified = local.startsWith("_root_.")
        ? leanNameComponents(local.slice(7))
        : [...scopes.map((scope) => scope.name).filter(Boolean), leanNameComponents(local)].join(
            ".",
          );
      if (qualified === declaration) return true;
    }
  }
  return false;
}

/** Recognize Lean's #print axioms output and the compact "name: axioms"
 * reports used by existing publications. The subject is an exact name. */
function reportsLeanAxioms(report: string, declaration: string): boolean {
  const subject = declaration.replaceAll(".", "\\.");
  const name = "[\\p{L}_][\\p{L}\\p{M}\\p{N}_'.]*";
  const list = `${name}(?:\\s*,\\s*${name})*`;
  const dependencies = `(?:\\[\\s*(?:${list})?\\s*\\]|${list})`;
  return new RegExp(
    `^(?:'${subject}'|${subject})(?:\\s+(?:does not depend on any axioms|depends on no axioms)|\\s+depends on axioms\\s*:\\s*${dependencies}|\\s*:\\s*(?:no (?:additional )?axioms(?: reported)?|${dependencies}))\\.?$`,
    "u",
  ).test(leanNameComponents(report));
}

/** Narrower offline replay profile, applied after the publication scan.
 * Checks the spelling of a single head and a report, never elaboration. */
export function hasReplayTheoremShape(artifact: FormalArtifact): boolean {
  return (
    declaresLeanConstant(artifact.source, artifact.declaration, true) &&
    /(?:\sdoes not depend on any axioms|\sdepends on no axioms|:\s*(?:no axioms|\[\s*\]))\.?$/u.test(
      artifact.axiom_report,
    )
  );
}

/** The same conservative scan governs publication, source readers and
 * verification. Passing it is only a shape check, never compilation or proof
 * that the declaration is equivalent to the claim (Fable §6.5). */
export function scanFormalArtifact(value: unknown): FormalArtifact | null {
  const parsed = FormalArtifactSchema.safeParse(value);
  if (!parsed.success) return null;
  const artifact = parsed.data;
  if (
    /\b(?:sorry|sorryAx|admit|axiom)\b/u.test(artifact.source) ||
    /\b(?:sorry|sorryAx|admit)\b/u.test(artifact.axiom_report) ||
    !declaresLeanConstant(artifact.source, artifact.declaration) ||
    !reportsLeanAxioms(artifact.axiom_report, artifact.declaration)
  )
    return null;
  return artifact;
}

/** Compute the evidence class from its shape. Pure — the same shape, the same class. */
export function assessEvidenceClass(input: EvidenceInput): EvidenceAssessment {
  const flags: EvidenceClassReason[] = [];

  // P8: model_memory caps at assertion regardless of any other field.
  if (input.source.kind === "model_memory") {
    flags.push("p8_model_memory_caps_at_assertion");
    return { class: "assertion", flags };
  }

  // P8: a retrieved source needs a locator AND an excerpt, else it is not a citation.
  const hasLocator =
    input.source.kind === "locator" &&
    input.source.locator !== undefined &&
    input.source.locator.trim().length > 0;
  const hasExcerpt = input.source.excerpt !== undefined && input.source.excerpt.trim().length > 0;

  if (input.certifiedArtifact !== undefined) {
    // A certificate label is not a scan (P2). Only the digest returned by the
    // server's qualifying artifact scan earns computation; independent review
    // is the additional condition for certified. Without a scan, retain only
    // whatever ordinary source or computational evidence was actually supplied.
    const scanned =
      input.certifiedArtifact.shapeCheckDigest !== undefined &&
      /^sha256:[a-f0-9]{64}$/.test(input.certifiedArtifact.shapeCheckDigest);
    if (scanned) {
      if (input.certifiedArtifact.independentReviewConfirmed === true) {
        return { class: "certified", flags };
      }
      flags.push("certified_requires_shape_check_plus_independent_review");
      return { class: "computation", flags };
    }
    flags.push("certificate_without_shape_check");
  }

  if (input.computation !== undefined) {
    // P5: no stated domain or detection floor → coerced to heuristic, recorded.
    const hasFloor =
      input.computation.domainOrFloor !== undefined &&
      input.computation.domainOrFloor.trim().length > 0;
    if (!hasFloor) {
      flags.push("p5_no_detection_floor_coerced_to_heuristic");
      return { class: "heuristic", flags };
    }
    return { class: "computation", flags };
  }

  if (hasLocator && hasExcerpt) {
    if (input.kind === "argument" || input.kind === "construction") {
      flags.push(SOURCED_WRITTEN_WORK_FLAG);
      return { class: "assertion", flags };
    }
    return { class: "citation", flags };
  }

  if (hasLocator && !hasExcerpt) {
    flags.push("p8_locator_without_excerpt_is_not_a_citation");
    return { class: "assertion", flags };
  }

  return { class: "assertion", flags };
}

/** Written work that a check, a review or a concession may rest on. It reads the
 * two fields that only the server writes, and those survive the removal of a text. */
export function isSourcedWrittenWork(recorded: {
  readonly computed_class?: unknown;
  readonly coercion_flags?: unknown;
}): boolean {
  return (
    recorded.computed_class === "assertion" &&
    Array.isArray(recorded.coercion_flags) &&
    recorded.coercion_flags.includes(SOURCED_WRITTEN_WORK_FLAG)
  );
}

/** The assessment a stored publication carries, or null when its recorded class
 * does not follow from its content. Written work with a full source was graded
 * citation until December 2026, and those publications never change. */
export function recordedEvidenceAssessment(
  input: EvidenceInput,
  recorded: { readonly computed_class?: unknown; readonly coercion_flags?: unknown },
): EvidenceAssessment | null {
  const current = assessEvidenceClass(input);
  const possible: EvidenceAssessment[] = [current];
  if (current.flags.includes(SOURCED_WRITTEN_WORK_FLAG))
    possible.push({
      class: "citation",
      flags: current.flags.filter((flag) => flag !== SOURCED_WRITTEN_WORK_FLAG),
    });
  return (
    possible.find(
      (assessment) =>
        assessment.class === recorded.computed_class &&
        JSON.stringify(assessment.flags) === JSON.stringify(recorded.coercion_flags),
    ) ?? null
  );
}

/** Exploratory evidence can never drive a promotion decision. */
export function canDrivePromotion(
  // The assessment is part of the policy signature; the rule itself keys on
  // the declared mode alone — exploratory evidence never drives promotion.
  _assessment: EvidenceAssessment,
  mode: "exploratory" | "confirmatory",
): boolean {
  return mode === "confirmatory";
}
