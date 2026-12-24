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
 *      ReviewBlinded   (1) - P12 review-pack material (never includes author's workshop).
 *      WorkshopPrivate (2) - Rule A2 Fellow+sponsor private workshop/draft/directive data.
 *      ScreeningOracle (3) - ADR-18 private detector scores, prompts, e-process telemetry.
 *  - Integrity I (flows DOWN: TrustedServer >= VerifiedProjection >= SanitizedFloor >= UntrustedFloor):
 *      UntrustedFloor      (0) - Raw author-supplied statements/bodies.
 *      SanitizedFloor      (1) - Passed through neutralizeUntrustedBody().
 *      VerifiedProjection  (2) - Digest-verified ledger projection.
 *      TrustedServer       (3) - Server-authored routing, next_actions, policy.
 *
 * Single audited declassify() / endorse() boundary:
 *  - No other module may lower confidentiality or raise integrity.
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
  readonly scope?: string;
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

export type DeclassifyJustification = "promote" | "translateBand" | "operator-release";
export type EndorseJustification = "neutralizeUntrustedBody" | "verifiedProjection";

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
  const candidate = raw as { c?: unknown; i?: unknown; scope?: unknown };
  if (typeof candidate.c !== "string" || !(candidate.c in IFC_CONFIDENTIALITY_RANK)) return false;
  if (typeof candidate.i !== "string" || !(candidate.i in IFC_INTEGRITY_RANK)) return false;
  if (candidate.scope !== undefined && typeof candidate.scope !== "string") return false;
  return true;
}

export function runtimeFlowsTo(
  from: IfcRuntimeTag,
  toC: IfcConfidentiality,
  toI: IfcIntegrity,
): boolean {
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

/**
 * Attach a non-enumerable O(1) runtime Symbol IFC tag to an existing object
 * (PackCandidate, OutboxJob, PrivateEvidenceLedgerRecord, PackAction) without
 * altering JSON serialization, Object.keys(), or wire bytes.
 */
export function stampIfcTag<C extends IfcConfidentiality, I extends IfcIntegrity, T extends object>(
  target: T,
  c: C,
  i: I,
  scope?: string,
): T {
  const tag: IfcRuntimeTag<C, I> = Object.freeze(scope === undefined ? { c, i } : { c, i, scope });
  Object.defineProperty(target, IFC_LABEL_SYMBOL, {
    value: tag,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return target;
}

/**
 * Label one section of a pack where it is read: its reader returns nothing more
 * confidential than `c`. An entry that already has a label keeps it, and one that
 * says itself that it is workshop material is private whatever its section is.
 */
export function labelCandidates<T extends { readonly untrusted: boolean; readonly scope: string }>(
  candidates: readonly T[],
  c: IfcConfidentiality,
): readonly T[] {
  for (const candidate of candidates)
    if (readIfcTag(candidate) === undefined)
      stampIfcTag(
        candidate,
        candidate.scope === "workshop" ? "WorkshopPrivate" : c,
        candidate.untrusted ? "UntrustedFloor" : "TrustedServer",
      );
  return candidates;
}

/** A spread drops the label. This copy keeps it, and a source without one stays without. */
export function copyLabeled<T extends object>(source: T, patch: Partial<T>): T {
  const copy = { ...source, ...patch };
  const tag = readIfcTag(source);
  return tag === undefined ? copy : stampIfcTag(copy, tag.c, tag.i, tag.scope);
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

/**
 * Single audited confidentiality declassification boundary (M-05 AC 1).
 * Only named protocol justifications may lower confidentiality.
 */
export function declassify<
  FromC extends IfcConfidentiality,
  ToC extends IfcConfidentiality,
  I extends IfcIntegrity,
  T,
>(
  input: Labeled<FromC, I, T>,
  targetC: ToC,
  justification: DeclassifyJustification,
): Labeled<ToC, I, T> {
  const tag = readIfcTag(input);
  if (!tag) {
    throw new IfcViolationError("unlabeled", `ifc:declassify:${justification}`);
  }
  return labelValue(input.value, targetC, tag.i as I, `${justification}:${tag.c}->${targetC}`);
}

/**
 * Single audited integrity endorsement boundary (M-05 AC 1).
 * Only named sanitizer/verification justifications may raise integrity.
 */
export function endorse<
  C extends IfcConfidentiality,
  FromI extends IfcIntegrity,
  ToI extends IfcIntegrity,
  T,
>(
  input: Labeled<C, FromI, T>,
  targetI: ToI,
  justification: EndorseJustification,
): Labeled<C, ToI, T> {
  const tag = readIfcTag(input);
  if (!tag) {
    throw new IfcViolationError("unlabeled", `ifc:endorse:${justification}`);
  }
  return labelValue(input.value, tag.c as C, targetI, `${justification}:${tag.i}->${targetI}`);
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

/**
 * Seam (a): P12 review-pack & public-pack confidentiality guard (O(1) per candidate).
 * A review pack and a public page take only entries with a label that may flow
 * there. Everything else fails closed with IfcViolationError (500
 * IFC_LABEL_MISSING), also an entry that nobody labelled.
 */
export function assertPackCandidateIfc(
  candidate: unknown,
  profile: string,
  audience: "public" | "session",
  itemId: string,
): void {
  let tag: IfcRuntimeTag | undefined;
  try {
    tag = readIfcTag(candidate);
  } catch {
    throw new IfcViolationError(itemId, `pack-composer:${profile}-egress`);
  }
  if (profile === "review") {
    if (tag === undefined || !runtimeFlowsTo(tag, "ReviewBlinded", "UntrustedFloor")) {
      throw new IfcViolationError(itemId, "pack-composer:review-egress");
    }
  }
  if (audience === "public") {
    if (tag === undefined || !runtimeFlowsTo(tag, "Public", "UntrustedFloor")) {
      throw new IfcViolationError(itemId, "pack-composer:public-egress");
    }
  }
}

/**
 * Seam (d): Server-authored next_actions integrity guard (O(1) per action).
 * UntrustedFloor / SanitizedFloor / VerifiedProjection objects cannot enter next_actions.
 */
export function assertPackActionIntegrityIfc(action: unknown, actionId: string): void {
  let tag: IfcRuntimeTag | undefined;
  try {
    tag = readIfcTag(action);
  } catch {
    throw new IfcViolationError(actionId, "pack-composer:next-actions");
  }
  if (tag !== undefined && !runtimeFlowsTo(tag, "WorkshopPrivate", "TrustedServer")) {
    throw new IfcViolationError(actionId, "pack-composer:next-actions");
  }
}
