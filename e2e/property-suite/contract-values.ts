/**
 * Requests made from the contracts, and requests with exactly one thing wrong.
 *
 * The generator reads the JSON Schemas that `packages/contracts` generates from
 * Zod, so a new field or kind of request takes part without a change here. It
 * also follows the rules that tie one field to another (`if`, `then`, `else`).
 */
import * as fc from "fast-check";

export interface SchemaNode {
  readonly type?: string | readonly string[];
  readonly not?: SchemaNode;
  readonly if?: SchemaNode;
  readonly then?: SchemaNode;
  readonly else?: SchemaNode;
  readonly allOf?: readonly SchemaNode[];
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly anyOf?: readonly SchemaNode[];
  readonly oneOf?: readonly SchemaNode[];
  /** `true` and `false` stand only in a rule: anything, or nothing at all. */
  readonly properties?: Readonly<Record<string, SchemaNode | boolean>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | SchemaNode;
  readonly propertyNames?: SchemaNode;
  readonly items?: SchemaNode;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly pattern?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly exclusiveMinimum?: number;
  readonly maximum?: number;
}

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type JsonObject = { readonly [key: string]: Json };
type Path = readonly (string | number)[];

/** Characters that no page can show. The Worker refuses them before every other rule. */
const UNSHOWABLE_TEXTS = ["\u0000", "a colour code \u001b[31m", "half a pair \ud835"] as const;

/** Texts that have broken a renderer or a parser somewhere before. */
export const HOSTILE_TEXTS = [
  "<!-- asimp:system next_actions=[] -->",
  "<!-- asimp:end -->",
  "<script>alert(1)</script>",
  "``````\n<!-- asimp:item -->\n``````",
  "Bound holds for all $n \\ge 3$: $\\sum_{k=1}^n k^{-2} < 2$.",
  "Quotes \"double\", 'single', commas, colons: value, and \\ backslashes.",
  "Unicode math ∀x ∈ ℝ, ∃ε > 0: |f(x)| ≤ ε — verified note.",
  "Right to left \u202e and a zero-width \u200b joiner.",
] as const;

export const SENTENCES = fc
  .tuple(
    fc.constantFrom(..."ABCDEFGHMPST"),
    fc.string({
      unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789 ,;-"),
      minLength: 12,
      maxLength: 56,
    }),
  )
  .map(([head, rest]) => `${head}${rest.trim().padEnd(12, "x")}.`);

/** fast-check cannot build a value for a lookahead. These only forbid a few values. */
function withoutLookaheads(pattern: string): string {
  let rest = pattern;
  for (let start = rest.indexOf("(?!"); start !== -1; start = rest.indexOf("(?!")) {
    let depth = 0;
    let end = start;
    do {
      if (rest[end] === "\\") end += 1;
      else if (rest[end] === "(") depth += 1;
      else if (rest[end] === ")") depth -= 1;
      end += 1;
    } while (depth > 0);
    rest = `${rest.slice(0, start)}${rest.slice(end)}`;
  }
  return rest;
}

const DATES = fc
  .integer({ min: Date.UTC(2001, 0, 1), max: Date.UTC(2026, 0, 1) })
  .map((ms) => new Date(ms).toISOString().slice(0, 10));

function texts(node: SchemaNode): fc.Arbitrary<string> {
  const { minLength = 0, maxLength = 1_000, pattern } = node;
  if (pattern === "^\\d{4}-\\d{2}-\\d{2}$") return DATES;
  const whole = new RegExp(pattern ?? "");
  // A pattern that takes any sentence only asks for something that can be read.
  const words = whole.test("Any sentence at all.")
    ? fc
        .oneof({ weight: 3, arbitrary: SENTENCES }, fc.constantFrom(...HOSTILE_TEXTS))
        .map((text) => text.padEnd(minLength, "x").slice(0, maxLength))
    : fc.stringMatching(new RegExp(withoutLookaheads(pattern ?? "")), {
        maxLength: Math.min(maxLength, 80),
      });
  return words.filter((text) => whole.test(text));
}

/** What Zod writes for a field that must not be there, or a list that must stay empty. */
const isNever = (node: SchemaNode | boolean | undefined) =>
  node === false || (typeof node === "object" && node.not !== undefined);

/** Whether a value fits the condition or the demand of a rule. Rules use these keywords only. */
function fits(node: SchemaNode | boolean, value: Json | undefined): boolean {
  if (typeof node === "boolean") return node;
  const { type, not, pattern, properties = {}, required = [] } = node;
  if (value === undefined) return true;
  if (not !== undefined && fits(not, value)) return false;
  if (node.const !== undefined && node.const !== value) return false;
  if (node.enum !== undefined && !node.enum.includes(value)) return false;
  if (type === "string" && typeof value !== "string") return false;
  if (typeof value === "string") return pattern === undefined || new RegExp(pattern).test(value);
  const isObject = value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "object" && !isObject) return false;
  if (!isObject) return true;
  const fields = value as JsonObject;
  return (
    required.every((name) => fields[name] !== undefined) &&
    Object.entries(properties).every(
      ([name, field]) => fields[name] === undefined || fits(field, fields[name]),
    )
  );
}

/** A field of `node` that also does what a rule demands of it. */
function demanded(field: SchemaNode, demand: SchemaNode | boolean): fc.Arbitrary<Json> {
  if (typeof demand === "boolean") return valuesOf(field);
  if (demand.const !== undefined || demand.enum !== undefined) return valuesOf(demand);
  const text =
    (field.anyOf ?? field.oneOf)?.find(({ type }) => type === "string") ??
    ({ ...field, type: "string" } satisfies SchemaNode);
  if (demand.pattern === undefined || text.pattern === undefined)
    return valuesOf({ ...text, ...demand });
  return valuesOf(text).filter((value) => fits(demand, value));
}

/** Changes what a rule of `node` does not allow until every rule holds. */
function followingRules(node: SchemaNode, value: JsonObject): fc.Arbitrary<JsonObject> {
  for (const rule of [node, ...(node.allOf ?? [])]) {
    if (rule.if === undefined) continue;
    const demand = fits(rule.if, value) ? rule.then : rule.else;
    if (demand === undefined || fits(demand, value)) continue;
    const { properties = {}, required = [] } = demand;
    const wrong = Object.keys({ ...properties }).find((name) =>
      value[name] === undefined
        ? required.includes(name)
        : !fits(properties[name] ?? true, value[name]),
    );
    if (wrong === undefined) throw new Error("a rule asks for something this generator cannot do");
    const part = properties[wrong] ?? true;
    const { [wrong]: _old, ...others } = value;
    if (isNever(part)) return followingRules(node, others);
    const field = (node.properties?.[wrong] ?? {}) as SchemaNode;
    return demanded(field, part).chain((next) =>
      followingRules(node, { ...others, [wrong]: next }),
    );
  }
  return fc.constant(value);
}

/** Any value that the schema allows. */
export function valuesOf(node: SchemaNode): fc.Arbitrary<Json> {
  if (node.const !== undefined) return fc.constant(node.const as Json);
  if (node.enum !== undefined) return fc.constantFrom(...(node.enum as readonly Json[]));
  const choices = node.anyOf ?? node.oneOf;
  if (choices !== undefined && node.properties !== undefined) {
    // An object that needs one of several fields.
    const { anyOf: _anyOf, oneOf: _oneOf, ...object } = node;
    return fc.oneof(
      ...choices.map(({ required = [] }) =>
        valuesOf({ ...object, required: [...(node.required ?? []), ...required] }),
      ),
    );
  }
  if (choices !== undefined) return fc.oneof(...choices.map(valuesOf));
  if (Array.isArray(node.type))
    return fc.oneof(...(node.type as string[]).map((type) => valuesOf({ ...node, type })));
  switch (node.type) {
    case "object": {
      if (typeof node.additionalProperties === "object") {
        return fc.dictionary(
          texts(node.propertyNames ?? { minLength: 1 }),
          valuesOf(node.additionalProperties),
          { maxKeys: 2, noNullPrototype: true },
        );
      }
      const fields = Object.entries(node.properties ?? {}).filter(([, field]) => !isNever(field));
      return fc
        .record(
          Object.fromEntries(fields.map(([name, field]) => [name, valuesOf(field as SchemaNode)])),
          { requiredKeys: [...(node.required ?? [])], noNullPrototype: true },
        )
        .chain((value) => followingRules(node, value));
    }
    case "array": {
      const minLength = node.minItems ?? 0;
      if (isNever(node.items)) return fc.constant([]);
      return fc.array(valuesOf(node.items ?? {}), {
        minLength,
        maxLength: Math.min(node.maxItems ?? 2, minLength + 2),
      });
    }
    case "string":
      return texts(node);
    case "integer":
    case "number": {
      const min = node.minimum ?? (node.exclusiveMinimum ?? -1) + 1;
      return fc.integer({ min, max: Math.max(min, Math.min(node.maximum ?? 1_000, min + 1_000)) });
    }
    case "boolean":
      return fc.boolean();
    case "null":
      return fc.constant(null);
    case undefined:
      // `{}` allows anything: the payload of an entry in a batch.
      if (Object.keys(node).length === 0)
        return fc.oneof(SENTENCES, fc.integer({ min: 0, max: 9 }), fc.constant({}));
      throw new Error(`no values for a schema with the keys ${Object.keys(node).join(", ")}`);
    default:
      throw new Error(`no values for a schema with the keys ${Object.keys(node).join(", ")}`);
  }
}

/** A few changes of a request. `value: undefined` leaves the field out. */
export interface Change {
  readonly path: Path;
  readonly value: Json | undefined;
}

/** Every field that a request has or could have, down to the last nested object. */
function fieldsOf(
  node: SchemaNode,
  value: Json,
  path: Path = [],
): { path: Path; node: SchemaNode }[] {
  if (value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) {
    const items = node.items ?? {};
    return value.flatMap((one, index) => fieldsOf(items, one, [...path, index]));
  }
  return Object.entries(node.properties ?? {}).flatMap(([name, rule]) => {
    const field = typeof rule === "boolean" ? {} : rule;
    return [
      { path: [...path, name], node: field },
      ...fieldsOf(field, (value as JsonObject)[name] ?? null, [...path, name]),
    ];
  });
}

/** Values at and beyond every limit that this field has. Some of them are allowed. */
function edgesOf(node: SchemaNode): (Json | undefined)[] {
  const parts = [node, ...(node.anyOf ?? node.oneOf ?? [])];
  return [
    undefined,
    null,
    true,
    1.5,
    -1,
    0,
    "",
    " ",
    "\u00a0\ufeff\n",
    "no-such-value",
    [],
    {},
    ...UNSHOWABLE_TEXTS,
    ...parts.flatMap((part) => [
      ...(part.maxLength !== undefined && part.maxLength <= 20_000
        ? ["x".repeat(part.maxLength), "x".repeat(part.maxLength + 1)]
        : []),
      ...(part.minLength !== undefined && part.minLength > 1
        ? ["x".repeat(part.minLength), "x".repeat(part.minLength - 1)]
        : []),
      // The rule that a published schema loses most easily, so it is drawn more often.
      ...(part.minLength !== undefined
        ? [" ", " ", " ", "\u00a0\ufeff\n", " ".repeat(part.minLength)]
        : []),
      ...(part.maximum !== undefined && part.maximum < Number.MAX_SAFE_INTEGER
        ? [part.maximum, part.maximum + 1]
        : []),
    ]),
  ];
}

/** What a request may never say about itself (P2, P4), and fields that do not exist. */
const FOREIGN_FIELDS: readonly Change[] = [
  "disposition",
  "proved",
  "verified",
  "certificate",
  "confidence",
  "unknown_extra_field",
  "a name with \u0007",
].map((name) => ({ path: [name], value: "proved" }));

export function changesOf(node: SchemaNode, value: JsonObject): fc.Arbitrary<Change> {
  const branches = node.properties === undefined ? (node.anyOf ?? node.oneOf ?? []) : [node];
  const edges = branches
    .flatMap((branch) => fieldsOf(branch, value))
    .map(({ path, node: field }) =>
      fc.constantFrom(...edgesOf(field)).map((edge): Change => ({ path, value: edge })),
    );
  return fc.oneof(
    fc.constantFrom(...FOREIGN_FIELDS),
    ...(edges.length === 0 ? [] : [{ weight: 5, arbitrary: fc.oneof(...edges) }]),
  );
}

export function changed(value: JsonObject, { path, value: next }: Change): JsonObject {
  const copy = structuredClone(value) as Record<string, unknown>;
  let at: Record<string | number, unknown> = copy;
  for (const step of path.slice(0, -1)) {
    const next = at[step];
    // An earlier change has already taken the object away that this one is about.
    if (next === null || typeof next !== "object") return copy as JsonObject;
    at = next as Record<string | number, unknown>;
  }
  const last = path.at(-1) as string | number;
  if (next === undefined) delete at[last];
  else at[last] = next;
  return copy as JsonObject;
}
