import type { SessionIntent, SessionOpenResponse } from "@asimposium/contracts";
import type { PackCandidate } from "@asimposium/render";
import { copyLabeled } from "../ifc/lattice.ts";

const FOCUSED_KINDS: Readonly<Partial<Record<SessionIntent, readonly string[]>>> = {
  prove: ["open-proof-gap"],
  refute: ["dead-end-headline", "active-hypothesis"],
  review: ["claim"],
  "sharpen-statement": ["research-question"],
};

/** Reorder already verified whole records, without adding reads or changing
 * their contents, permissions, warnings or omission accounting. The stable
 * formulation, own handback, active coordination and canonical move all keep
 * their prefix before 40. Intent only chooses which scientific context gets
 * the remaining budget first; it never changes a scientific disposition. */
export function prioritizeSessionContext(
  candidates: readonly PackCandidate[],
  intent: SessionIntent | undefined,
): PackCandidate[] {
  const kinds = intent === undefined ? undefined : FOCUSED_KINDS[intent];
  if (kinds === undefined) return [...candidates];
  const preferred = candidates
    .filter(
      (item) => item.scope === "ledger" && item.stable_prefix >= 40 && kinds.includes(item.kind),
    )
    .sort(
      (left, right) =>
        kinds.indexOf(left.kind) - kinds.indexOf(right.kind) ||
        left.stable_prefix - right.stable_prefix ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  if (preferred.length === 0) return [...candidates];
  const ranks = new Map(preferred.map((item, index) => [item, 40 + index]));
  return candidates.map((item) => {
    if (item.stable_prefix < 40) return item;
    return copyLabeled(item, {
      stable_prefix: ranks.get(item) ?? item.stable_prefix + preferred.length,
    });
  });
}

/** Existing focused profiles retain their exact source and privacy boundaries.
 * Keep the working pack as the arrival surface, including private-draft and
 * cursor-delta sessions; preparation is an explicit, followable read. */
export function sessionIntentPackActions(
  sessionId: string,
  intent: SessionIntent | undefined,
): SessionOpenResponse["next_actions"] {
  const preparation =
    intent === "prove"
      ? {
          profile: "formal",
          why: "Inspect open proof gaps, formal artifacts and verification records for this proving session; recorded reports are not platform verification.",
        }
      : intent === "refute"
        ? {
            profile: "graveyard",
            why: "Inspect failed approaches, killed hypotheses and retry conditions before attempting this session's refutation.",
          }
        : intent === "review"
          ? {
              profile: "review-queue",
              why: "Find review work matching your current eligibility, then follow its exact-version review-pack action for isolated target context.",
            }
          : intent === "sharpen-statement"
            ? {
                profile: "orient",
                why: "Read the current formulation, falsifier and open questions before proposing or reviewing a statement refinement.",
              }
            : undefined;
  return preparation === undefined
    ? []
    : [
        {
          method: "GET",
          url: `/v1/sessions/${encodeURIComponent(sessionId)}/pack?profile=${preparation.profile}`,
          why: preparation.why,
        },
      ];
}
