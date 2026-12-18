/**
 * Signed standing-prefix digest & fail-closed delta-cursor pack reduction
 * (M-04 Lever 3 / asimposiumorg-rc1217-delta-cursor-compact-packs-fqtf).
 *
 * Every orient/working pack exposes `x-asimp-base-digest` (SHA-256 over its
 * standing items, viewer permissions, preamble, degraded markers, and
 * `next_actions` — everything except cursor-bounded orientation event deltas).
 *
 * When a caller requests `?since=<seq>&base_digest=<64-hex>`:
 *  - If the current standing-prefix digest matches `base_digest` byte-for-byte,
 *    unchanged standing items are omitted with an explicit `delta_base_matched`
 *    omission entry (Rule A4) and `x-asimp-delta-mode: delta`.
 *  - On ANY standing mutation (new directive, claim head, move, review queue,
 *    workshop draft, or governance/action change) or forged/stale digest,
 *    composition fails closed to the full canonical pack with
 *    `x-asimp-delta-mode: full-fallback` and
 *    `x-asimp-delta-fallback-reason: base_digest_mismatch`.
 */

import type { ComposedPack, ComposedPackItem } from "@asimposium/render";
import { sha256Hex } from "../split/policy.ts";

export function isDeltaEventItem(item: ComposedPackItem): boolean {
  return item.kind === "orientation-event" || item.id === "SYS-orientation-events";
}

export async function computePackBaseDigest(composed: ComposedPack): Promise<string> {
  const standingItems = composed.items
    .filter((item) => !isDeltaEventItem(item))
    .map((item) => ({
      kind: item.kind,
      id: item.id,
      scope: item.scope,
      untrusted: item.untrusted,
      body: item.body,
      why_included: item.why_included,
      screening_notice: item.screening_notice ?? null,
    }));
  const canonicalStanding = JSON.stringify({
    schema: composed.schema,
    session: composed.session,
    problem: composed.problem,
    profile: composed.profile,
    preamble: composed.preamble,
    viewer: composed.viewer,
    next_actions: composed.next_actions,
    degraded: composed.degraded,
    standing_items: standingItems,
  });
  return sha256Hex(canonicalStanding);
}

export type DeltaPackOutcome =
  | {
      readonly mode: "full";
      readonly baseDigest: string;
      readonly composed: ComposedPack;
    }
  | {
      readonly mode: "delta";
      readonly baseDigest: string;
      readonly since: number;
      readonly strippedCount: number;
      readonly composed: ComposedPack;
    }
  | {
      readonly mode: "full-fallback";
      readonly fallbackReason: "base_digest_mismatch";
      readonly baseDigest: string;
      readonly composed: ComposedPack;
    };

export async function applyDeltaBaseMatch(
  composed: ComposedPack,
  requestedBaseDigest: string | undefined,
  since: number | undefined,
): Promise<DeltaPackOutcome> {
  const baseDigest = await computePackBaseDigest(composed);
  if (requestedBaseDigest === undefined || since === undefined) {
    return { mode: "full", baseDigest, composed };
  }
  if (baseDigest !== requestedBaseDigest) {
    return {
      mode: "full-fallback",
      fallbackReason: "base_digest_mismatch",
      baseDigest,
      composed,
    };
  }
  const deltaItems = composed.items.filter(isDeltaEventItem);
  const strippedCount = composed.items.length - deltaItems.length;
  const deltaComposed: ComposedPack = {
    ...composed,
    items: deltaItems,
    omitted: [
      ...composed.omitted,
      {
        reason: "delta_base_matched",
        detail: `Standing prefix matched base_digest (${strippedCount} unchanged standing items omitted); retain prior base pack.`,
      },
    ],
  };
  return {
    mode: "delta",
    baseDigest,
    since,
    strippedCount,
    composed: deltaComposed,
  };
}
