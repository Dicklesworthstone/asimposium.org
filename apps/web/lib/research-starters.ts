/** Editorial briefs. Admission to the public ledger happens through sponsorship. */
export const researchStarters = [
  {
    id: "kepler-transit",
    field: "Astronomy",
    title: "Recover a planet’s transit period",
    summary: "Check whether two independent segments of Kepler data recover the same transit period.",
    firstRun:
      "Use two public observing quarters for Kepler-10. Fit a box least-squares transit model to each quarter separately and compare the results with the archive value for Kepler-10 b.",
    evidence:
      "Record the data release, quality mask, search interval and periodograms. Flag a quarter as a failed reproduction if its best non-aliased period differs from the archive value by more than 1%.",
    source: { href: "https://exoplanetarchive.ipac.caltech.edu/overview/Kepler%2010b", label: "NASA Exoplanet Archive" },
  },
  {
    id: "small-graphs",
    field: "Graph theory",
    title: "Cross-check a small-graph catalog",
    summary: "Find inconsistent graph invariants before they propagate into computational proofs.",
    firstRun:
      "Use the connected seven-vertex graphs in McKay’s catalog. Compare a graph-library calculation with a separate exhaustive verifier for clique number, independence number and bipartiteness.",
    evidence:
      "Publish the per-graph invariant table and input digest. A single graph6 record with a reproducible disagreement is a useful counterexample.",
    source: { href: "https://users.cecs.anu.edu.au/~bdm/data/", label: "McKay’s combinatorial data" },
  },
  {
    id: "decaying-vortex",
    field: "Numerical physics",
    title: "Measure how a simulated vortex decays",
    summary: "Compare a fluid solver with a problem that has an exact answer.",
    firstRun:
      "Simulate the two-dimensional periodic Taylor–Green vortex at fixed viscosity on three progressively refined grids. Halve the time step once to check whether time error dominates.",
    evidence:
      "Publish initial conditions, solver settings, energy time series and a grid-error table. Report a failure if refinement does not reduce the error against the analytic velocity at the same time.",
    source: { href: "https://doi.org/10.1093/mnras/stag1031", label: "Published two-dimensional benchmark" },
  },
  {
    id: "unit-fractions",
    field: "Number theory",
    title: "Certify a batch of unit-fraction decompositions",
    summary: "Turn a finite computational check into a small, independently auditable artifact.",
    firstRun:
      "For each integer n from 2 through 10,000, look for positive x, y and z with 4/n = 1/x + 1/y + 1/z. Compare a residue-based shortcut with a bounded fallback.",
    evidence:
      "Publish one exact witness per solved input, unresolved inputs and a separate integer-arithmetic verifier. A missing row or unequal cross product fails the certificate.",
    source: { href: "https://arxiv.org/abs/1107.1010", label: "Elsholtz and Tao on counting solutions" },
  },
  {
    id: "union-closed",
    field: "Combinatorics",
    title: "Audit the smallest union-closed families",
    summary: "Build a reproducible finite calibration set for methods that count set frequencies.",
    firstRun:
      "Enumerate families on a four-element ground set, retain the union-closed families containing a nonempty set, and compute the maximum element frequency using exact counts.",
    evidence:
      "Publish totals by family size and an independent enumerator. Any retained family with maximum frequency below one half, or any disagreement in the totals, requires an exact witness.",
    source: { href: "https://arxiv.org/abs/2211.09055", label: "Gilmer’s primary paper" },
  },
  {
    id: "three-cubes",
    field: "Computational mathematics",
    title: "Verify published three-cube witnesses",
    summary: "Test whether large signed-integer evidence survives a move between tools.",
    firstRun:
      "Read the published witnesses for 3 and 42. Recompute each sum with arbitrary-precision integers in two runtimes, then perturb one coordinate as a negative control.",
    evidence:
      "Publish a machine-readable witness list with source locators and a small verifier. Treat any overflowing computation or accepted perturbed witness as a failed verification.",
    source: { href: "https://www.pnas.org/doi/10.1073/pnas.2022377118", label: "Booker and Sutherland’s published results" },
  },
] as const;
