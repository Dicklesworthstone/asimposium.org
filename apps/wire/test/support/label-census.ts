import ts from "typescript";

/** Where the lattice stands, and the module that binds it to the Worker. */
export const LATTICE_FILES: readonly string[] = [
  "packages/render/src/ifc.ts",
  "packages/render/src/index.ts",
  "apps/wire/src/ifc/lattice.ts",
];

/** These make any label, lower one or raise one. No other file may name them. */
const RESERVED = new Set([
  "declassify",
  "endorse",
  "labelAs",
  "labelValue",
  "relabel",
  "setTag",
  "stampIfcTag",
]);

/** These give one fixed kind of label. Every file that calls one is counted. */
const GIVERS = new Set([
  "copyLabeled",
  "labelActions",
  "labelCandidates",
  "labelCoarseAnswer",
  "labelOutboxRow",
  "labelPrivate",
  "labelPublished",
]);

export interface LabelUse {
  /** How often the file calls each giver. */
  readonly calls: Readonly<Record<string, number>>;
  readonly problems: readonly string[];
}

/**
 * How one source file uses labels, read from its syntax tree. A function that is not called where
 * it is named could be called anywhere, under another name, so only a direct call by its own name
 * passes. `as any` talks the compiler out of every label, so it is refused altogether.
 */
export function labelUse(file: string, text: string): LabelUse {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const calls: Record<string, number> = {};
  const problems: string[] = [];
  const isLattice = LATTICE_FILES.includes(file);
  const problem = (node: ts.Node, what: string): void => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart());
    problems.push(`${file}: ${what}: ${text.split("\n")[line]?.trim()}`);
  };
  const visit = (node: ts.Node): void => {
    if (
      (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
      node.type.kind === ts.SyntaxKind.AnyKeyword
    )
      problem(node, "`as any`");
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && !isLattice) {
      const { parent } = node;
      if (RESERVED.has(node.text)) problem(node, `names ${node.text}`);
      else if (GIVERS.has(node.text)) {
        if (ts.isCallExpression(parent) && parent.expression === node)
          calls[node.text] = (calls[node.text] ?? 0) + 1;
        else if (
          !(ts.isFunctionDeclaration(parent) && parent.name === node) &&
          !(ts.isImportSpecifier(parent) && parent.propertyName === undefined)
        )
          problem(node, `names ${node.text} without a call`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { calls, problems };
}
