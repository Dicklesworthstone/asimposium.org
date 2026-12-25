/**
 * Boundary-scoped hybrid Information Flow Control (IFC) product lattice
 * (M-05 / asimposiumorg-rc1217-boundary-ifc-lattice-zar1).
 *
 * Open literature: Denning (1976, CACM); Myers (1999, POPL);
 * Stefan, Russo, Mitchell & Mazieres (2011, Haskell Symp.); Flanagan (2006, POPL).
 *
 * Product lattice (C, I):
 *  - Confidentiality C (flows UP: Public <= ReviewBlinded <= WorkshopPrivate <= ScreeningOracle):
 *      Public          (0) - World-readable public ledger/discovery data.
 *      ReviewBlinded   (1) - What a session may read also while it reviews (P12): never the
 *                            author's workshop. With a scope, only the review of that claim
 *                            version.
 *      WorkshopPrivate (2) - Rule A2 Fellow+sponsor private workshop/draft/directive data.
 *                            Its scope is the Fellow, who has exactly one sponsor.
 *      ScreeningOracle (3) - ADR-18 private detector scores, prompts, e-process telemetry.
 *  - Integrity I (flows DOWN: TrustedServer >= VerifiedProjection >= SanitizedFloor >= UntrustedFloor):
 *      UntrustedFloor      (0) - Raw author-supplied statements/bodies.
 *      SanitizedFloor      (1) - Passed through neutralizeUntrustedBody().
 *      VerifiedProjection  (2) - Digest-verified ledger projection.
 *      TrustedServer       (3) - Server-authored routing, next_actions, policy.
 *
 * Single audited declassify() / endorse() boundary:
 *  - No other module may lower confidentiality or raise integrity, and this one
 *    knows every way down and up by name (DECLASSIFY_WAYS, ENDORSE_WAYS).
 *  - Runtime Symbol tag (private Symbol, non-enumerable) enforces O(1) checks at
 *    the 4 isolation seams so even `as unknown as` type-system escapes fail closed
 *    with IfcViolationError (HTTP 500 IFC_LABEL_MISSING, 0 body bytes).
 */

export type IfcConfidentiality = "Public" | "ReviewBlinded" | "WorkshopPrivate" | "ScreeningOracle";

export type IfcIntegrity =
  | "UntrustedFloor"
  | "SanitizedFloor"
  | "VerifiedProjection"
  | "TrustedServer";

export const IFC_CONFIDENTIALITY_RANK: Readonly<Record<IfcConfidentiality, number>> = Object.freeze(
  {
    Public: 0,
    ReviewBlinded: 1,
    WorkshopPrivate: 2,
    ScreeningOracle: 3,
  },
);

export const IFC_INTEGRITY_RANK: Readonly<Record<IfcIntegrity, number>> = Object.freeze({
  UntrustedFloor: 0,
  SanitizedFloor: 1,
  VerifiedProjection: 2,
  TrustedServer: 3,
});

export type ConfidentialityFlowsTo<
  From extends IfcConfidentiality,
  To extends IfcConfidentiality,
> = From extends "Public"
  ? true
  : From extends "ReviewBlinded"
    ? To extends "ReviewBlinded" | "WorkshopPrivate" | "ScreeningOracle"
      ? true
      : false
    : From extends "WorkshopPrivate"
      ? To extends "WorkshopPrivate" | "ScreeningOracle"
        ? true
        : false
      : To extends "ScreeningOracle"
        ? true
        : false;

export type IntegrityFlowsTo<
  From extends IfcIntegrity,
  To extends IfcIntegrity,
> = From extends "TrustedServer"
  ? true
  : From extends "VerifiedProjection"
    ? To extends "VerifiedProjection" | "SanitizedFloor" | "UntrustedFloor"
      ? true
      : false
    : From extends "SanitizedFloor"
      ? To extends "SanitizedFloor" | "UntrustedFloor"
        ? true
        : false
      : To extends "UntrustedFloor"
        ? true
        : false;

export type FlowsTo<
  FromC extends IfcConfidentiality,
  FromI extends IfcIntegrity,
  ToC extends IfcConfidentiality,
  ToI extends IfcIntegrity,
> = ConfidentialityFlowsTo<FromC, ToC> extends true ? IntegrityFlowsTo<FromI, ToI> : false;

export interface IfcRuntimeTag<
  C extends IfcConfidentiality = IfcConfidentiality,
  I extends IfcIntegrity = IfcIntegrity,
> {
  readonly c: C;
  readonly i: I;
  /** Whose private work this is, or which claim version a blinded entry belongs to. */
  readonly scope?: string;
  /** The way that lowered or raised the label, for whoever looks at it. */
  readonly via?: string;
}

/** Private unforgeable runtime symbol (never Symbol.for). */
const IFC_LABEL_SYMBOL: unique symbol = Symbol("asimposium.ifc.label.v1");

declare const IFC_BRAND_C: unique symbol;
declare const IFC_BRAND_I: unique symbol;

export interface Labeled<C extends IfcConfidentiality, I extends IfcIntegrity, T> {
  readonly [IFC_BRAND_C]: C;
  readonly [IFC_BRAND_I]: I;
  readonly [IFC_LABEL_SYMBOL]: IfcRuntimeTag<C, I>;
  readonly value: T;
}

/** Every way down to more readers: [from, to]. */
export const DECLASSIFY_WAYS = Object.freeze({
  /** A Fellow published it: the stored event says so. */
  promote: ["WorkshopPrivate", "Public"],
  /** What the screen said, as the coarse category that its strict contract allows. */
  translateBand: ["ScreeningOracle", "Public"],
} as const satisfies Record<string, readonly [IfcConfidentiality, IfcConfidentiality]>);
export type DeclassifyJustification = keyof typeof DECLASSIFY_WAYS;

/** Every way up to more trust: [from, to]. */
export const ENDORSE_WAYS = Object.freeze({
  neutralizeUntrustedBody: ["UntrustedFloor", "SanitizedFloor"],
  /** The stored bytes are the ones that the event log names by digest. */
  verifiedProjection: ["UntrustedFloor", "VerifiedProjection"],
} as const satisfies Record<string, readonly [IfcIntegrity, IfcIntegrity]>);
export type EndorseJustification = keyof typeof ENDORSE_WAYS;

export class IfcViolationError extends Error {
  readonly code = "IFC_LABEL_MISSING" as const;
  readonly status = 500 as const;
  readonly itemId: string;
  readonly sink: string;

  constructor(itemId: string, sink: string, detail = "IFC boundary violation") {
    super(detail);
    this.name = "IfcViolationError";
    this.itemId = itemId;
    this.sink = sink;
  }
}

export function isValidIfcTag(raw: unknown): raw is IfcRuntimeTag {
  if (raw === null || typeof raw !== "object") return false;
  const candidate = raw as { c?: unknown; i?: unknown; scope?: unknown; via?: unknown };
  if (typeof candidate.c !== "string" || !Object.hasOwn(IFC_CONFIDENTIALITY_RANK, candidate.c))
    return false;
  if (typeof candidate.i !== "string" || !Object.hasOwn(IFC_INTEGRITY_RANK, candidate.i))
    return false;
  if (candidate.scope !== undefined && typeof candidate.scope !== "string") return false;
  if (candidate.via !== undefined && typeof candidate.via !== "string") return false;
  return true;
}

/** The readers of a sink: the Fellow whose pack it is, and the claim version it reviews. */
export interface IfcReader {
  readonly fellow?: string | undefined;
  readonly target?: string | undefined;
}

/** Private work flows only to the Fellow that it names, blinded material only into the review of
 * its claim version. Private work that names nobody flows to nobody. */
export function runtimeFlowsTo(
  from: IfcRuntimeTag,
  toC: IfcConfidentiality,
  toI: IfcIntegrity,
  reader: IfcReader = {},
): boolean {
  if (from.c === "WorkshopPrivate" && toC !== "ScreeningOracle")
    if (from.scope === undefined || from.scope !== reader.fellow) return false;
  if (from.c === "ReviewBlinded" && from.scope !== undefined && from.scope !== reader.target)
    return false;
  return (
    IFC_CONFIDENTIALITY_RANK[from.c] <= IFC_CONFIDENTIALITY_RANK[toC] &&
    IFC_INTEGRITY_RANK[from.i] >= IFC_INTEGRITY_RANK[toI]
  );
}

/** Construct a branded + runtime-tagged Labeled<C, I, T> container. */
export function labelValue<C extends IfcConfidentiality, I extends IfcIntegrity, T>(
  value: T,
  c: C,
  i: I,
  scope?: string,
): Labeled<C, I, T> {
  const tag: IfcRuntimeTag<C, I> = Object.freeze(scope === undefined ? { c, i } : { c, i, scope });
  return Object.freeze({
    [IFC_LABEL_SYMBOL]: tag,
    value,
  }) as Labeled<C, I, T>;
}

function setTag<T extends object>(target: T, tag: IfcRuntimeTag): T {
  Object.defineProperty(target, IFC_LABEL_SYMBOL, {
    value: Object.freeze({ ...tag }),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return target;
}

/**
 * Attach a non-enumerable O(1) runtime Symbol IFC tag to an existing object
 * (PackCandidate, OutboxJob, PrivateEvidenceLedgerRecord, PackAction) without
 * altering JSON serialization, Object.keys(), or wire bytes. The package does not
 * export it: product code labels by `labelCandidates`, `labelActions`, `labelPrivate`
 * or `labelAs`.
 */
export function stampIfcTag<C extends IfcConfidentiality, I extends IfcIntegrity, T extends object>(
  target: T,
  c: C,
  i: I,
  scope?: string,
): T {
  return setTag(target, scope === undefined ? { c, i } : { c, i, scope });
}

/** Keep an object from everybody else. This can hide too much, but never show anything. */
export function labelPrivate<T extends object>(
  target: T,
  c: "WorkshopPrivate" | "ScreeningOracle",
  scope?: string,
): T {
  return stampIfcTag(target, c, "UntrustedFloor", scope);
}

/** Give an object the label that a value got from labelValue(), declassify() or endorse(). */
export function labelAs<T extends object>(
  target: T,
  labeled: Labeled<IfcConfidentiality, IfcIntegrity, unknown>,
): T {
  const tag = readIfcTag(labeled);
  if (tag === undefined) throw new IfcViolationError("unlabeled", "ifc:label-as");
  return setTag(target, tag);
}

/**
 * Label one section of a pack where it is read: its reader returns nothing more
 * confidential than `c`, and `scope` says whose work it is or which claim version it
 * belongs to. An entry that already has a label keeps it. One that says itself that it
 * is workshop material is private whatever its section is, so it needs its owner here.
 */
export function labelCandidates<T extends { readonly untrusted: boolean; readonly scope: string }>(
  candidates: readonly T[],
  c: IfcConfidentiality,
  scope?: string,
): readonly T[] {
  for (const candidate of candidates)
    if (readIfcTag(candidate) === undefined) {
      const isPrivate = candidate.scope === "workshop" && c !== "ScreeningOracle";
      stampIfcTag(
        candidate,
        isPrivate ? "WorkshopPrivate" : c,
        candidate.untrusted ? "UntrustedFloor" : "TrustedServer",
        isPrivate && c !== "WorkshopPrivate" ? undefined : scope,
      );
    }
  return candidates;
}

/**
 * Label the suggested actions that one place in the server wrote: fixed words around ids
 * and paths, never a text of a Fellow or a sponsor. A label cannot see where a string came
 * from, so `suggested-actions-text.test.ts` compares the words with everything stored.
 */
export function labelActions<A extends readonly { readonly public_read: boolean }[]>(
  actions: A,
): A {
  for (const action of actions)
    if (readIfcTag(action) === undefined)
      stampIfcTag(action, action.public_read ? "Public" : "ReviewBlinded", "TrustedServer");
  return actions;
}

/** A spread drops the label. This copy keeps it, and a source without one stays without. */
export function copyLabeled<T extends object>(source: T, patch: Partial<T>): T {
  const copy = { ...source, ...patch };
  const tag = readIfcTag(source);
  return tag === undefined ? copy : setTag(copy, tag);
}

/** O(1) runtime tag read; returns undefined if untagged. */
export function readIfcTag(value: unknown): IfcRuntimeTag | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = (value as Record<PropertyKey, unknown>)[IFC_LABEL_SYMBOL];
  if (raw === undefined) return undefined;
  if (!isValidIfcTag(raw)) {
    throw new IfcViolationError("unknown", "ifc:read-tag", "Malformed runtime IFC tag");
  }
  return raw;
}

function relabel<C extends IfcConfidentiality, I extends IfcIntegrity, T>(
  value: T,
  tag: IfcRuntimeTag,
): Labeled<C, I, T> {
  return Object.freeze({
    [IFC_LABEL_SYMBOL]: Object.freeze({ ...tag }),
    value,
  }) as unknown as Labeled<C, I, T>;
}

/**
 * Single audited confidentiality declassification boundary (M-05 AC 1).
 * The justification names one way of DECLASSIFY_WAYS, and a value that does not
 * stand at its beginning is refused, also when the types were talked out of it.
 */
export function declassify<J extends DeclassifyJustification, I extends IfcIntegrity, T>(
  input: Labeled<(typeof DECLASSIFY_WAYS)[J][0], I, T>,
  justification: J,
): Labeled<(typeof DECLASSIFY_WAYS)[J][1], I, T> {
  const sink = `ifc:declassify:${justification}`;
  const tag = readIfcTag(input);
  const way = Object.hasOwn(DECLASSIFY_WAYS, justification)
    ? DECLASSIFY_WAYS[justification]
    : undefined;
  if (!tag || way === undefined || tag.c !== way[0]) throw new IfcViolationError("value", sink);
  // The owner of private work, or of a review, has no say over what is public.
  return relabel(input.value, { c: way[1], i: tag.i, via: justification });
}

/**
 * Single audited integrity endorsement boundary (M-05 AC 1), with the ways of
 * ENDORSE_WAYS and the same rule. Who may read the value stays as it was.
 */
export function endorse<J extends EndorseJustification, C extends IfcConfidentiality, T>(
  input: Labeled<C, (typeof ENDORSE_WAYS)[J][0], T>,
  justification: J,
): Labeled<C, (typeof ENDORSE_WAYS)[J][1], T> {
  const sink = `ifc:endorse:${justification}`;
  const tag = readIfcTag(input);
  const way = Object.hasOwn(ENDORSE_WAYS, justification) ? ENDORSE_WAYS[justification] : undefined;
  if (!tag || way === undefined || tag.i !== way[0]) throw new IfcViolationError("value", sink);
  const via = tag.via === undefined ? justification : `${tag.via} ${justification}`;
  return relabel(input.value, { ...tag, i: way[1], via });
}

/**
 * Dual static + runtime sink enforcement.
 * Compile-time FlowsTo rejects invalid flows via tsc; runtime Symbol check catches
 * forged `as unknown as` escapes fail-closed with IfcViolationError (500 IFC_LABEL_MISSING).
 */
export function flowToSink<
  ToC extends IfcConfidentiality,
  ToI extends IfcIntegrity,
  FromC extends IfcConfidentiality,
  FromI extends IfcIntegrity,
  T,
>(
  input: FlowsTo<FromC, FromI, ToC, ToI> extends true ? Labeled<FromC, FromI, T> : never,
  requiredC: ToC,
  requiredI: ToI,
  sink: string,
  itemId: string,
): T {
  const labeled = input as unknown as Labeled<IfcConfidentiality, IfcIntegrity, T>;
  if (labeled === null || typeof labeled !== "object") {
    throw new IfcViolationError(itemId, sink, "Missing IFC labeled container");
  }
  let tag: IfcRuntimeTag | undefined;
  try {
    tag = readIfcTag(labeled);
  } catch {
    throw new IfcViolationError(itemId, sink, "Malformed IFC label tag");
  }
  if (!tag || !runtimeFlowsTo(tag, requiredC, requiredI)) {
    throw new IfcViolationError(itemId, sink, "Disallowed IFC flow at sink");
  }
  return labeled.value;
}

function assertFlow(
  value: unknown,
  toC: IfcConfidentiality,
  toI: IfcIntegrity,
  reader: IfcReader,
  itemId: string,
  sink: string,
): void {
  let tag: IfcRuntimeTag | undefined;
  try {
    tag = readIfcTag(value);
  } catch {
    throw new IfcViolationError(itemId, sink);
  }
  if (tag === undefined || !runtimeFlowsTo(tag, toC, toI, reader))
    throw new IfcViolationError(itemId, sink);
}

/**
 * Seam (a): what may stand in a pack (O(1) per candidate). A public page takes public
 * entries, a review pack also blinded ones of its claim version, and any other session pack
 * the private work of its own Fellow. Everything else fails closed with IfcViolationError
 * (500 IFC_LABEL_MISSING), also an entry that nobody labelled.
 */
export function assertPackCandidateIfc(
  candidate: unknown,
  profile: string,
  audience: "public" | "session",
  itemId: string,
  reader: IfcReader = {},
): void {
  const [ceiling, sink] =
    audience === "public"
      ? (["Public", "pack-composer:public-egress"] as const)
      : profile === "review"
        ? (["ReviewBlinded", "pack-composer:review-egress"] as const)
        : (["WorkshopPrivate", "pack-composer:session-egress"] as const);
  assertFlow(candidate, ceiling, "UntrustedFloor", reader, itemId, sink);
}

/**
 * Seam (d): Server-authored next_actions integrity guard (O(1) per action). Only what
 * labelActions() labelled may enter next_actions, never an object of the floor.
 */
export function assertPackActionIntegrityIfc(
  action: unknown,
  actionId: string,
  audience: "public" | "session" = "session",
): void {
  const ceiling = audience === "public" ? "Public" : "ReviewBlinded";
  assertFlow(action, ceiling, "TrustedServer", {}, actionId, "pack-composer:next-actions");
}
