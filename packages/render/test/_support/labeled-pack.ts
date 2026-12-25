/**
 * Compose a pack that a test wrote by hand.
 *
 * In the Worker, whoever reads a section says how confidential it is, and the composer refuses
 * an entry or an action without a label. This gives handwritten ones the labels that those
 * readers give: published, or the private work of the Fellow whose pack it is. What carries a
 * label already keeps it. The refusals themselves are tested in
 * apps/wire/test/security/ifc-lattice.test.ts, which does not use this.
 */
import { labelActions, labelCandidates } from "../../src/ifc.ts";
import {
  composePack,
  composePackWithLegacyEstimatorForTest,
  type PackActionCandidate,
  type PackCandidate,
  type PackComposerInput,
} from "../../src/pack-composer.ts";

export const PACK_READER = "F-PACK-READER";

/** Malformed members stay as they are: the composer has to refuse those itself. */
function labeled<T>(list: readonly T[], label: (one: T) => void): readonly T[] {
  if (!Array.isArray(list)) return list;
  return list.map((one: T) => {
    if (one === null || typeof one !== "object" || Array.isArray(one)) return one;
    const open = Object.isExtensible(one) ? one : { ...one };
    label(open);
    return open;
  });
}

export function labeledPack(input: PackComposerInput): PackComposerInput {
  if (input === null || typeof input !== "object") return input;
  const { viewer } = input;
  // Without a membership nothing else is read, and a test makes sure of that.
  if (viewer?.audience === "session" && viewer.membership === "none") return input;
  return {
    ...input,
    candidates: labeled<PackCandidate>(input.candidates, (one) =>
      one.scope === "workshop"
        ? labelCandidates([one], "WorkshopPrivate", PACK_READER)
        : labelCandidates([one], "Public"),
    ),
    action_candidates: labeled<PackActionCandidate>(input.action_candidates, (one) =>
      labelActions([one]),
    ),
    viewer:
      viewer === null || typeof viewer !== "object" || Array.isArray(viewer)
        ? viewer
        : { reader: { fellow: PACK_READER }, ...viewer },
  };
}

export const composeLabeled: typeof composePack = (input) => composePack(labeledPack(input));

export const composeLabeledWithLegacyEstimator: typeof composePackWithLegacyEstimatorForTest = (
  input,
) => composePackWithLegacyEstimatorForTest(labeledPack(input));
