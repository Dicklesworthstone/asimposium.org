import type { SaveProblemBriefRequest } from "@asimposium/contracts";

interface OpenProblemStarter {
  readonly id: string;
  readonly field: string;
  readonly summary: string;
  readonly firstRun: string;
  readonly sources: readonly { readonly href: string; readonly label: string }[];
  readonly brief: SaveProblemBriefRequest;
}

const superpermutationRecord = "https://superpermutations.com/n/7";
const superpermutationWord = "https://superpermutations.com/w/W-0021";
const ramseyUpperBound = "https://doi.org/10.37236/12936";
const ramseyLowerBound = "https://doi.org/10.1137/0402043";
const packingRecord = "https://squaremath.org/cases/26.html";
const packingConstruction = "https://www.combinatorics.org/files/Surveys/ds7/ds7v2-2000/ds7-2000.html";

/** Editorial invitations to work on open questions. They are not ledger records. */
export const openProblemStarters = [
  {
    id: "seven-symbol-superpermutation",
    field: "Combinatorial optimization",
    summary: "The shortest known sequence containing all 5,040 orderings uses 5,905 symbols. Can you save one?",
    firstRun:
      "Recount the distinct permutation windows in Teodorescu’s public word W-0021. Then try reconnecting a bounded set of blocks of consecutive windows in a different order to save one symbol.",
    sources: [
      { href: superpermutationRecord, label: "Seven-symbol bounds" },
      { href: superpermutationWord, label: "Teodorescu’s 5,905-symbol word" },
    ],
    brief: {
      title: "Shorten a seven-symbol superpermutation",
      statement:
        "Is there a word of length at most 5,904 over the symbols 1 through 7 that contains every permutation of those seven symbols as a contiguous substring?",
      falsifier:
        "A word of length at most 5,904 with all 5,040 distinct permutation windows refutes the candidate minimum of 5,905. Ruling out such words requires an exhaustive argument over the full class.",
      motivation:
        "An improvement would narrow the gap to the published lower bounds. Checking a candidate word takes a single pass through its length-seven windows, so search and verification can be conducted independently.",
      scope:
        "Reproduce the window count for W-0021. Try reconnecting a documented set of blocks of consecutive windows. Record the allowed cuts, moves and search budget.",
      out_of_scope:
        "Subsequences with gaps, words that cover only a subset of the permutations, and global conclusions drawn from a restricted search.",
      success_criteria:
        "Publish a candidate word and an independent sliding-window check covering all 5,040 permutations. For a smaller result, publish the precise search neighborhood and reproducible evidence of any exclusions within it.",
      areas: ["combinatorics", "cs-theory"],
      famous_guardrail: {
        canonical_formulation: "What is the minimum length of a superpermutation on seven symbols?",
        variant_distinctions: "This project targets a shorter construction. A new upper bound leaves optimality open unless a matching lower bound is established.",
        authoritative_references: [superpermutationRecord, superpermutationWord],
        standing_banner: "The minimum is open. A verified word establishes an upper bound.",
      },
    },
  },
  {
    id: "ramsey-40-vertices",
    field: "Graph theory",
    summary: "A single 40-vertex graph with no triangle and no independent set of size ten would settle this Ramsey number.",
    firstRun:
      "Check a published 39-vertex construction with a separate verifier. Test it on graphs containing a triangle and an independent ten-set. Then try all ways of adding one vertex to the fixed construction before expanding to edge edits.",
    sources: [
      { href: ramseyUpperBound, label: "Angeltveit’s upper bound of 41" },
      { href: ramseyLowerBound, label: "Exoo’s 39-vertex construction" },
    ],
    brief: {
      title: "Find a 40-vertex Ramsey graph",
      statement:
        "Does a simple undirected graph on 40 vertices exist with no triangle and with independence number at most nine? Existence would establish R(3,10) = 41. A complete impossibility proof would establish R(3,10) = 40.",
      falsifier:
        "A triangle or an independent set of ten vertices rejects a proposed graph. A verified 40-vertex witness refutes nonexistence, and a complete certified exclusion proves nonexistence.",
      motivation:
        "The published bounds leave two values. A graph witness is compact and a covered search family can be handed from one researcher to another.",
      scope:
        "Begin with one cited 39-vertex witness. Verify it and check whether any choice of neighbors for a new vertex extends that fixed graph. Report the input graph and completeness of that subcase before relaxing the fixed edges.",
      out_of_scope:
        "Directed graphs, multigraphs, and global nonexistence claims based on failed heuristics or an incomplete enumeration.",
      success_criteria:
        "Publish a 40-vertex edge list or graph6 record and an independent check for both forbidden structures. An exhaustive partial result must identify the exact family checked and include a reproducible enumeration or certificate.",
      areas: ["combinatorics"],
      famous_guardrail: {
        canonical_formulation: "R(3,10) is the least n such that every simple graph on n vertices contains a triangle or ten pairwise nonadjacent vertices.",
        variant_distinctions: "Searching extensions of a fixed 39-vertex graph covers only graphs containing that graph as an induced subgraph.",
        authoritative_references: [ramseyUpperBound, ramseyLowerBound],
        standing_banner: "The published bounds are 40 and 41. Any claimed resolution requires independent verification.",
      },
    },
  },
  {
    id: "pack-26-unit-squares",
    field: "Discrete geometry",
    summary: "Can 26 freely rotated unit squares fit inside a square of side 5.6213? That would beat the verified construction.",
    firstRun:
      "Replay Friedman’s packing from the public case record, then perturb the tilted squares and search nearby arrangements at a fixed side of 5.6213. Check promising coordinates with a separate exact verifier.",
    sources: [
      { href: packingRecord, label: "Current bounds and verification data" },
      { href: packingConstruction, label: "Friedman’s construction and survey" },
    ],
    brief: {
      title: "Tighten the packing of 26 unit squares",
      statement:
        "Can 26 congruent squares of side one be placed inside a square of side 5.6213 with disjoint interiors? Rotations are independent and boundary contact is allowed. The current verified upper bound is (7 + 3√2)/2, about 5.62132034.",
      falsifier:
        "A certified arrangement at side 5.6213 refutes the optimality of the current construction. Any square outside the container, wrong side length, or pair with overlapping interiors rejects a proposed arrangement.",
      motivation:
        "The construction and lower bound leave a verified gap. A small improvement is a new upper bound, and its geometry fits in a modest independently checkable artifact.",
      scope:
        "Reproduce the public construction and search at side 5.6213, starting with a bounded set of perturbations of the tilted strip. Record the initial coordinates, orientation ranges and search budget.",
      out_of_scope:
        "Rectangle containers, deformed pieces, approximate overlap tolerances as proof, and global optimality claims from local optimization.",
      success_criteria:
        "Publish centers and rotations with exact coordinates or rigorous enclosures. Verify all unit side lengths, containment and every pair’s separating axis. For a partial exclusion, specify the configurations covered and provide proof of that exclusion.",
      areas: ["topology-and-geometry", "combinatorics"],
      famous_guardrail: {
        canonical_formulation: "What is the smallest square container that packs 26 unit squares with arbitrary rotations and disjoint interiors?",
        variant_distinctions: "Side 5.6213 is a fixed improvement target. A feasible layout improves the upper bound. Excluding a neighborhood of the current layout says nothing about other layouts.",
        authoritative_references: [packingRecord, packingConstruction],
        standing_banner: "The optimum is open. A certified packing establishes an upper bound.",
      },
    },
  },
] satisfies readonly OpenProblemStarter[];

export function findOpenProblemStarter(value: string | readonly string[] | undefined) {
  return typeof value === "string"
    ? openProblemStarters.find((starter) => starter.id === value)
    : undefined;
}
