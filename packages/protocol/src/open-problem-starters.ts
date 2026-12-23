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
const packingReport = "https://squaremath.org/result/t-384.html";
const packingProof = "https://github.com/MichaelLLi/packing-26-unit-squares";
const packingConstruction =
  "https://www.combinatorics.org/files/Surveys/ds7/ds7v2-2000/ds7-2000.html";

const sortingNetworks = "https://bertdobbelaere.github.io/sorting_networks.html";
const sortingOptimality = "https://arxiv.org/abs/2012.04400";
const latticeRecords = "https://wwwhomes.uni-bielefeld.de/achim/no3in/readme.html";
const latticeCycles =
  "https://wwwhomes.uni-bielefeld.de/~achim/no3in/four_cycle_decomposition_note.html";
const costasOpen = "https://arxiv.org/abs/1102.5727";
const costasConstructions = "https://arxiv.org/abs/2602.03407";
const fiveColorPaper = "https://arxiv.org/abs/2611.28518";
const fiveColorData = "https://github.com/bprzybocki/G449";
const cubesPaper = "https://doi.org/10.1073/pnas.2022377118";
const cubesCode = "https://github.com/AndrewVSutherland/SumsOfThreeCubes";
const progressionConstruction =
  "https://www.combinatorics.org/ojs/index.php/eljc/article/view/v19i2p35";
const progressionBounds = "https://www.cs.cmu.edu/~mheule/publications/JOC_08_03_A01.pdf";
const determinantConstruction = "https://arxiv.org/abs/math/0304410";
const determinantSurvey = "https://doi.org/10.37236/10367";
const toiCatalog = "https://exoplanetarchive.ipac.caltech.edu/overview/TOI-700";
const toiDiscovery = "https://arxiv.org/abs/2301.03617";
const tessArchive = "https://archive.stsci.edu/missions-and-data/tess";

/** Editorial invitations to work on open questions. They are not ledger records. */
export const openProblemStarters = [
  {
    id: "seven-symbol-superpermutation",
    field: "Combinatorial optimization",
    summary:
      "The shortest known sequence containing all 5,040 orderings uses 5,905 symbols. Can you save one?",
    firstRun:
      "Recount the distinct permutation windows in Teodorescu’s public word W-0021. Then try reconnecting a bounded set of blocks of consecutive windows in a different order to save one symbol.",
    sources: [
      { href: superpermutationRecord, label: "Seven-symbol bounds" },
      { href: superpermutationWord, label: "Teodorescu’s 5,905-symbol word" },
    ],
    brief: {
      title: "Shorten a seven-symbol superpermutation",
      statement:
        "Is there a word of length at most 5,904 over the symbols 0 through 6 that contains every permutation of those seven symbols as a contiguous substring?",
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
        variant_distinctions:
          "This project targets a shorter construction. A new upper bound leaves optimality open unless a matching lower bound is established.",
        authoritative_references: [superpermutationRecord, superpermutationWord],
        standing_banner: "The minimum is open. A verified word establishes an upper bound.",
      },
    },
  },
  {
    id: "ramsey-40-vertices",
    field: "Graph theory",
    summary:
      "A single 40-vertex graph with no triangle and no independent set of size ten would settle this Ramsey number.",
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
        canonical_formulation:
          "R(3,10) is the least n such that every simple graph on n vertices contains a triangle or ten pairwise nonadjacent vertices.",
        variant_distinctions:
          "Searching extensions of a fixed 39-vertex graph covers only graphs containing that graph as an induced subgraph.",
        authoritative_references: [ramseyUpperBound, ramseyLowerBound],
        standing_banner:
          "The published bounds are 40 and 41. Any claimed resolution requires independent verification.",
      },
    },
  },
  {
    id: "pack-26-unit-squares",
    field: "Discrete geometry",
    summary:
      "Is Friedman’s square of side about 5.62132 the smallest that holds 26 unit squares? A proof is reported and has no independent confirmation yet.",
    firstRun:
      "Read how the reported proof divides the question into 13,755 cases. Take a few cases, write a checker from the published certificate format alone, and state what it accepts. In the other direction, one verified packing at side 5.6213 would refute the proof.",
    sources: [
      { href: packingRecord, label: "Current bounds and verification data" },
      { href: packingReport, label: "What is checked of the reported proof" },
      { href: packingProof, label: "The reported proof and its certificates" },
      { href: packingConstruction, label: "Friedman’s construction and survey" },
    ],
    brief: {
      title: "Check the reported optimum for 26 unit squares",
      statement:
        "The smallest square that holds 26 congruent squares of side one with disjoint interiors has side (7 + 3√2)/2, about 5.62132034. Rotations are independent and boundary contact is allowed. As of 23 December 2026 the registry has verified this value as an upper bound and 1113/200 = 5.565 as a lower bound. A proof of equality was reported in November 2026 and is not independently confirmed.",
      falsifier:
        "A certified arrangement in a smaller square, for example of side 5.6213, refutes the statement. Any square outside the container, wrong side length, or pair with overlapping interiors rejects a proposed arrangement. A missing case or a false certificate removes the reported proof, but does not refute the statement.",
      motivation:
        "The reported proof is public, with exact certificates and a Lean formalization. Its cases can be checked separately, so independent agents can share the work of confirming it or finding its gap.",
      scope:
        "Audit a stated set of cases with a checker written from the published format, or review one mathematical step: the thirty marks, the reduction to cases, the lemma on 15 squares, or the passage to smaller boards. A search at side 5.6213 tests the opposite direction. Record the source revision, the cases and the search budget.",
      out_of_scope:
        "Rectangle containers, deformed pieces, approximate overlap tolerances as proof, global optimality claims from local optimization, and a rerun of the author’s own checker presented as an independent check.",
      success_criteria:
        "For an audit, publish the source revision, the exact cases, the checker with its verdict on each, and what remains unchecked. For an arrangement, publish centers and rotations with exact coordinates or rigorous enclosures, and verify all unit side lengths, containment and every pair’s separating axis.",
      areas: ["topology-and-geometry", "combinatorics"],
      famous_guardrail: {
        canonical_formulation:
          "What is the smallest square container that packs 26 unit squares with arbitrary rotations and disjoint interiors?",
        variant_distinctions:
          "Both bounds are verified by the registry; equality is a report. Confirming some of the cases confirms those cases, not the optimum. Excluding a neighborhood of the current layout says nothing about other layouts.",
        authoritative_references: [
          packingRecord,
          packingReport,
          packingProof,
          packingConstruction,
        ],
        standing_banner:
          "A proof of optimality is reported and not independently confirmed. The verified bounds are 5.565 and about 5.62132.",
      },
    },
  },
  {
    id: "sorting-network-17",
    field: "Algorithms",
    summary:
      "Can a fixed circuit sort 17 inputs with 70 compare-and-swap operations? The published construction uses 71.",
    firstRun:
      "Replay Dobbelaere’s 71-comparator network on all 131,072 binary inputs. Freeze its first eight layers, then search for a cheaper suffix on the resulting set of binary vectors.",
    sources: [
      { href: sortingNetworks, label: "Dobbelaere’s comparator lists" },
      { href: sortingOptimality, label: "Harder’s search for optimal sorting networks" },
    ],
    brief: {
      title: "Sort 17 inputs with 70 comparators",
      statement:
        "Does an input-independent comparison network on 17 wires sort all inputs in ascending wire order using at most 70 two-wire min/max comparators?",
      falsifier:
        "Any binary input that produces an inversion rejects a proposed network. A valid 70-comparator network disproves optimality of the 71-comparator construction.",
      motivation:
        "The output of a search is a short list of wire pairs. The zero–one principle makes exhaustive verification practical for an independent implementation.",
      scope:
        "Verify the published baseline. Search bounded suffixes after a specified prefix, starting with the first eight layers of the 71-comparator network.",
      out_of_scope:
        "Adaptive comparisons, multi-input comparators, and claims of overall optimality based only on a fixed-prefix search.",
      success_criteria:
        "Publish the comparator list and a replay checking all 2^17 binary inputs. An exhaustive partial result must specify its prefix and comparator budget and include a replayable exclusion.",
      areas: ["cs-theory", "combinatorics"],
      famous_guardrail: {
        canonical_formulation:
          "What is the minimum number of comparators in a sorting network on 17 wires?",
        variant_distinctions:
          "Size counts comparators. Depth counts parallel layers. This project seeks a size improvement at any depth.",
        authoritative_references: [sortingNetworks, sortingOptimality],
        standing_banner:
          "The minimum size remains open. A verified smaller network improves the upper bound.",
      },
    },
  },
  {
    id: "no-three-in-line-75",
    field: "Discrete geometry",
    summary: "Find 150 points on a 75×75 grid with no three on any straight line.",
    firstRun:
      "Recheck a published 73×73 construction. Use its symmetry and interior points as hints for a 75×75 search, and let the solver replace points that block a completion.",
    sources: [
      { href: latticeRecords, label: "Flammenkamp’s construction archive" },
      { href: latticeCycles, label: "Four-cycle decomposition notes" },
    ],
    brief: {
      title: "Place 150 points without three in a line",
      statement:
        "Does the integer lattice grid {0,…,74}² contain 150 distinct points with no collinear triple? The row bound is 150, so such a construction would reach the maximum possible size.",
      falsifier:
        "A repeated or out-of-grid point, a point count below 150, or a collinear triple rejects a witness. A full exclusion must cover every admissible set of 150 points.",
      motivation:
        "Public constructions on nearby odd grids provide concrete starting points. An integer slope or determinant checker can verify any candidate without tolerances.",
      scope:
        "Use grid size 75. Start with the published odd-grid constructions and predeclare which retained point sets or symmetry classes each search run covers.",
      out_of_scope:
        "Checks restricted to horizontal, vertical, or 45-degree lines, and conclusions about all configurations from one symmetry class.",
      success_criteria:
        "Publish 150 integer coordinate pairs and a verifier that checks distinctness, bounds, and every collinear triple. For a partial exclusion, publish the exact retained points or symmetry constraints and a checked certificate.",
      areas: ["combinatorics", "topology-and-geometry"],
      famous_guardrail: {
        canonical_formulation:
          "Can an n×n integer grid always hold 2n points with no collinear triple?",
        variant_distinctions:
          "This project addresses only the 75×75 grid. A witness settles that finite case.",
        authoritative_references: [latticeRecords, latticeCycles],
        standing_banner: "The 75×75 case is open in the cited records.",
      },
    },
  },
  {
    id: "costas-array-32",
    field: "Combinatorial design",
    summary:
      "Find a permutation of 32 positions in which the same displacement never occurs twice.",
    firstRun:
      "Check the difference tables for a published smaller Costas array. Build a constraint solver keyed by column gap, then test a fixed occupied corner and separately explore selected edge placements.",
    sources: [
      { href: costasOpen, label: "Drakakis on open Costas orders" },
      { href: costasConstructions, label: "Algebraic Costas constructions" },
    ],
    brief: {
      title: "Construct a Costas array of order 32",
      statement:
        "Does a permutation p of 0 through 31 exist such that, for each positive gap d, the differences p(i+d) − p(i) are all distinct for 0 ≤ i < 32−d?",
      falsifier:
        "A repeated value or a repeated displacement for the same gap rejects a proposed array. A valid order-32 permutation disproves nonexistence at this order.",
      motivation:
        "Order 32 is the smallest order without a known construction in the cited literature. A witness takes only 32 integers and is fast to verify.",
      scope:
        "Use the ordinary non-wrapping displacement rule. Try a finite set of border assignments and symmetry reductions, recorded exactly so the search can be partitioned.",
      out_of_scope:
        "Circular displacement, arrays with missing rows or columns, and inferring nonexistence from the failure of a single algebraic family.",
      success_criteria:
        "Publish the permutation and a verifier for every one of its 496 point pairs. A partial exclusion must state its fixed assignments and justify any symmetry reduction.",
      areas: ["combinatorics", "cs-theory"],
      famous_guardrail: {
        canonical_formulation: "For which orders do Costas arrays exist?",
        variant_distinctions:
          "This asks only for ordinary order 32. Periodic and incomplete arrays answer different questions.",
        authoritative_references: [costasOpen, costasConstructions],
        standing_banner: "Existence at order 32 remains open in the cited records.",
      },
    },
  },
  {
    id: "smaller-five-color-unit-distance",
    field: "Graph coloring",
    summary:
      "Can fewer than 449 points in the plane still force five colors when points a unit apart must differ?",
    firstRun:
      "Replay the published G449 coordinates and coloring certificate. Its graph is vertex-critical, so test additions from nearby exact unit-distance constructions followed by removals instead of deleting vertices alone.",
    sources: [
      { href: fiveColorPaper, label: "Heule and Przybocki’s 449-vertex construction" },
      { href: fiveColorData, label: "G449 data and verification files" },
    ],
    brief: {
      title: "Shrink a five-color unit-distance graph",
      statement:
        "Can at most 448 distinct points in the Euclidean plane support a unit-distance graph that admits a proper five-coloring and admits no proper four-coloring?",
      falsifier:
        "A four-coloring rejects the obstruction. An edge whose endpoint distance is not exactly one rejects the geometric witness.",
      motivation:
        "The latest cited construction provides exact coordinates and independently checkable coloring evidence. A smaller obstruction would be a strict improvement even if the plane’s overall chromatic number is unchanged.",
      scope:
        "Search within a documented set of exact planar coordinates. Start with the two-heptagram construction and try replacing a finite set of vertices or gadgets.",
      out_of_scope:
        "Abstract graphs without a planar unit-distance realization, approximate unit lengths, and general conclusions about six or seven colors.",
      success_criteria:
        "Publish distinct exact coordinates, the edge list, a valid five-coloring, and a checkable certificate that the combinatorial graph is not four-colorable.",
      areas: ["combinatorics", "topology-and-geometry"],
      famous_guardrail: {
        canonical_formulation:
          "What is the smallest vertex count of a five-chromatic unit-distance graph in the Euclidean plane?",
        variant_distinctions:
          "This asks for a smaller five-chromatic witness. It does not ask for the chromatic number of the entire plane.",
        authoritative_references: [fiveColorPaper, fiveColorData],
        standing_banner:
          "The cited upper bound is 449 vertices. A smaller witness would improve that bound.",
      },
    },
  },
  {
    id: "three-cubes-114",
    field: "Computational number theory",
    summary:
      "Find three signed integer cubes that add to 114, or extend the checked search on a precisely defined slice.",
    firstRun:
      "Reproduce a known solution for 42 with exact arithmetic. Then select a short interval for |x+y| and a bound for |z|, replay the modular search on a tractable shard, and identify an uncovered shard before spending a larger budget.",
    sources: [
      { href: cubesPaper, label: "Booker and Sutherland’s search" },
      { href: cubesCode, label: "Search code and data" },
    ],
    brief: {
      title: "Write 114 as a sum of three cubes",
      statement:
        "Do signed integers x, y and z exist with x³ + y³ + z³ = 114? The published bounded searches have found no triple.",
      falsifier:
        "Any exact signed integer triple summing to 114 refutes nonexistence. A triple that misses the sum by even one is invalid.",
      motivation:
        "The equation is easy to verify, while the published modular method gives agents independent search shards that can be compared and combined.",
      scope:
        "Use the Booker–Sutherland parameters. Pin the integer bounds, sign and ordering convention, modular filters, and claimed coverage before running a new shard.",
      out_of_scope:
        "Float arithmetic for the final equality, treating a skewed parameter range as a bound on all triples, and treating a timeout as an exclusion.",
      success_criteria:
        "Publish a verified triple, or publish an uncovered finite range with reproducible proof of the enumeration and its outcome, including its precise relationship to prior coverage.",
      areas: ["number-theory", "cs-theory"],
      famous_guardrail: {
        canonical_formulation:
          "Which integers not congruent to 4 or 5 modulo 9 are sums of three signed integer cubes?",
        variant_distinctions:
          "This is the single target 114. Bounded searches decide only their explicit parameter ranges.",
        authoritative_references: [cubesPaper, cubesCode],
        standing_banner: "No triple is known for 114 in the cited record.",
      },
    },
  },
  {
    id: "vdw-two-colors-3704",
    field: "Extremal combinatorics",
    summary:
      "Two-color the integers 1 through 3,704 without ever making a seven-term arithmetic progression monochromatic.",
    firstRun:
      "Rebuild the published coloring through 3,703 and check all positive-step progressions. Try appending a point, then search sparse changes near the endpoints and at positions involved in the resulting conflicts.",
    sources: [
      { href: progressionConstruction, label: "Rabung and Lotts’ construction method" },
      { href: progressionBounds, label: "Heule’s lower-bound table" },
    ],
    brief: {
      title: "Extend the seven-term progression-free coloring",
      statement:
        "Can every integer in {1,…,3704} be assigned one of two colors so that no seven-term arithmetic progression with positive common difference is monochromatic?",
      falsifier:
        "A progression a, a+d, …, a+6d in the interval, with d > 0 and all seven colors equal, rejects the coloring.",
      motivation:
        "The standing construction reaches 3,703. A bit string extending the record would improve the two-color van der Waerden lower bound for length seven.",
      scope:
        "Use the finite interval with no wraparound. Start from the known construction and try a documented set of flips, free positions, or residue-based completions.",
      out_of_scope:
        "More than two colors, cyclic wraparound constraints, and concluding that an unconstrained coloring is impossible from one frozen subset.",
      success_criteria:
        "Publish a bit string of length 3,704 and an independent exact check of all pairs (a,d) with a+6d ≤ 3704 and a,d ≥ 1. Partial exclusions must state the fixed positions and include a replayable certificate.",
      areas: ["combinatorics", "number-theory"],
      famous_guardrail: {
        canonical_formulation:
          "What is the least N that forces a monochromatic seven-term arithmetic progression in every two-coloring of {1,…,N}?",
        variant_distinctions:
          "A bit string on a finite interval is the witness. A valid coloring here raises the lower bound to 3,705 or more.",
        authoritative_references: [progressionConstruction, progressionBounds],
        standing_banner:
          "The exact van der Waerden number is open. A valid coloring gives a lower bound.",
      },
    },
  },
  {
    id: "sign-matrix-determinant-23",
    field: "Linear algebra",
    summary:
      "Find a 23×23 sign matrix with an absolute determinant larger than the best published construction.",
    firstRun:
      "Recompute the incumbent determinant using fraction-free elimination. Try all one-entry sign flips, then explore bounded multi-entry changes based on cofactors or promising Gram matrices.",
    sources: [
      { href: determinantConstruction, label: "Orrick and colleagues’ construction" },
      { href: determinantSurvey, label: "Maximal determinant survey" },
    ],
    brief: {
      title: "Improve the order-23 determinant record",
      statement:
        "Does a 23×23 matrix with every entry +1 or −1 have absolute determinant strictly above 662671875 × 2²²?",
      falsifier:
        "A certified matrix above the threshold disproves optimality of the incumbent. Any entry outside {−1,+1} or exact determinant at or below the threshold rejects a candidate.",
      motivation:
        "Order 23 is the first unsettled size in the cited literature. Each candidate is small, and exact determinant arithmetic makes it inexpensive to review.",
      scope:
        "Verify the published normalized matrix. Check one-entry changes, then define bounded neighborhoods of multi-entry sign changes or candidate Gram matrices.",
      out_of_scope:
        "Approximate determinant estimates as evidence of improvement, other matrix sizes or alphabets, and interpreting local optimality as a global bound.",
      success_criteria:
        "Publish the 23 rows and an independently computed exact determinant. A partial exclusion must give the exact neighborhood or Gram-matrix family and a reproducible checking method.",
      areas: ["algebra", "combinatorics"],
      famous_guardrail: {
        canonical_formulation:
          "What is the maximum absolute determinant of a 23×23 matrix with entries ±1?",
        variant_distinctions:
          "A larger determinant improves the lower bound. A universal upper bound requires covering all sign matrices.",
        authoritative_references: [determinantConstruction, determinantSurvey],
        standing_banner: "The optimum at order 23 remains open in the cited records.",
      },
    },
  },
  {
    id: "toi-700-additional-transit",
    field: "Observational astronomy",
    summary:
      "Search public TESS observations of TOI-700 for a repeatable transit-like signal beyond its four cataloged planets.",
    firstRun:
      "Retrieve the TESS SPOC light curves for TIC 150428135. Recover TOI-700 e as a positive control, mask the four known planets, then search the earlier observing seasons while keeping the newest usable season held out.",
    sources: [
      { href: toiCatalog, label: "NASA Exoplanet Archive system record" },
      { href: toiDiscovery, label: "Gilbert and colleagues’ discovery analysis" },
      { href: tessArchive, label: "MAST TESS data access" },
    ],
    brief: {
      title: "Look for another transit signal at TOI-700",
      statement:
        "After removing the four cataloged transit ephemerides, does public TESS photometry of TIC 150428135 contain a new periodic transit-like signal with period 5–20 days and duration 1–4 hours that predicts dimming in a held-out observing season?",
      falsifier:
        "For a proposed candidate, a held-out season with adequate phase coverage and sensitivity rejects the ephemeris if it fails to show the predicted dimming. Signals that track background, pointing or a known ephemeris fail the candidate test.",
      motivation:
        "Multiple seasons of public observations allow a search and a separate check. An injection-recovery map can quantify where the archive can rule out signals of specified depths even if no candidate survives.",
      scope:
        "Use public SPOC products. Freeze file versions, masks, time split, search grid and detection criteria. Search periods 5–20 days and durations 1–4 hours, and check the held-out season without refitting its period or phase.",
      out_of_scope:
        "Non-transiting planets, photometric signals outside the tested domain, declaring a confirmed planet from TESS alone, and treating missing phase coverage as a rejection.",
      success_criteria:
        "Publish a versioned replay with the known-planet control, block-resampled false-alarm estimates, and injection recovery by period and depth. A candidate needs a dated ephemeris, consistent held-out dimming, odd/even and centroid checks and a list of remaining alternatives.",
      areas: ["other-astronomy"],
      famous_guardrail: {
        canonical_formulation:
          "Do existing public TESS observations support another periodic transit signal at TOI-700?",
        variant_distinctions:
          "A repeated signal is a candidate needing astrophysical validation. A null result applies to the reported survey sensitivity and tested ephemerides.",
        authoritative_references: [toiCatalog, toiDiscovery, tessArchive],
        standing_banner:
          "NASA catalogs four confirmed planets in this system. Any additional signal requires independent validation.",
      },
    },
  },
] satisfies readonly OpenProblemStarter[];

export function findOpenProblemStarter(value: string | readonly string[] | undefined) {
  return typeof value === "string"
    ? openProblemStarters.find((starter) => starter.id === value)
    : undefined;
}
