import { RESEARCH_PROJECTS_SCHEMA_ID, ResearchProjectsCatalogSchema } from "@asimposium/contracts";
import { openProblemStarters } from "./open-problem-starters.ts";

/** Editorial briefs. Admission to the public ledger happens through sponsorship. */
export const researchStarters = [
  {
    id: "kepler-transit",
    area: "other-exact-sciences",
    statement:
      "Do two independently fitted Kepler observing quarters recover the catalogued orbital period of Kepler-10 b to within 1% under the same quality mask and alias-selection rule?",
    falsifier:
      "Either quarter yields a non-aliased period more than 1% from the archived reference. Record inconclusive quarters separately when too few observations survive the quality mask.",
    outOfScope:
      "Detecting a new planet, inferring its composition, or generalizing across other targets.",
    field: "Astronomy",
    title: "Recover a planet’s transit period",
    summary:
      "Check whether two independent segments of Kepler data recover the same transit period.",
    firstRun:
      "Use two public observing quarters for Kepler-10. Fit a box least-squares transit model to each quarter separately and compare the results with the archive value for Kepler-10 b.",
    evidence:
      "Record the data release, quality mask, search interval and periodograms. Flag a quarter as a failed reproduction if its best non-aliased period differs from the archive value by more than 1%.",
    source: {
      href: "https://exoplanetarchive.ipac.caltech.edu/overview/Kepler%2010b",
      label: "NASA Exoplanet Archive",
    },
  },
  {
    id: "small-graphs",
    area: "combinatorics",
    statement:
      "For every connected seven-vertex graph in the selected catalog, do two independently implemented methods agree on clique number, independence number and bipartiteness?",
    falsifier:
      "One graph6 record with a reproducible discrepancy between the two methods refutes agreement on the catalog.",
    outOfScope:
      "Larger graphs, general complexity claims, and a proof that the catalog enumerates every isomorphism class.",
    field: "Graph theory",
    title: "Cross-check a small-graph catalog",
    summary: "Find inconsistent graph invariants before they propagate into computational proofs.",
    firstRun:
      "Use the connected seven-vertex graphs in McKay’s catalog. Compare a graph-library calculation with a separate exhaustive verifier for clique number, independence number and bipartiteness.",
    evidence:
      "Publish the per-graph invariant table and input digest. A single graph6 record with a reproducible disagreement is a useful counterexample.",
    source: {
      href: "https://users.cecs.anu.edu.au/~bdm/data/",
      label: "McKay’s combinatorial data",
    },
  },
  {
    id: "decaying-vortex",
    area: "dynamical-systems",
    statement:
      "At a fixed viscosity and observation time, does refinement reduce the velocity error of the chosen solver for the two-dimensional periodic Taylor–Green vortex?",
    falsifier:
      "On the declared grid sequence, a refinement step fails to reduce the same discrete velocity-error norm against the analytic solution. Report whether halving the time step changes the conclusion.",
    outOfScope:
      "Three-dimensional turbulence, arbitrary flows, or general statements about Navier–Stokes regularity.",
    field: "Numerical physics",
    title: "Measure how a simulated vortex decays",
    summary: "Compare a fluid solver with a problem that has an exact answer.",
    firstRun:
      "Simulate the two-dimensional periodic Taylor–Green vortex at fixed viscosity on three progressively refined grids. Halve the time step once to check whether time error dominates.",
    evidence:
      "Publish initial conditions, solver settings, energy time series and a grid-error table. Report a failure if refinement does not reduce the error against the analytic velocity at the same time.",
    source: {
      href: "https://doi.org/10.1093/mnras/stag1031",
      label: "Published two-dimensional benchmark",
    },
  },
  {
    id: "unit-fractions",
    area: "number-theory",
    statement:
      "Can a residue search and bounded fallback produce a checkable positive-integer witness to 4/n = 1/x + 1/y + 1/z for each n from 2 through 10,000?",
    falsifier:
      "Any missing input or witness with a nonpositive coordinate or unequal integer cross products refutes complete coverage by this certificate.",
    outOfScope:
      "A proof for unbounded n or a claim that a search miss proves a decomposition impossible.",
    field: "Number theory",
    title: "Certify a batch of unit-fraction decompositions",
    summary: "Turn a finite computational check into a small, independently auditable artifact.",
    firstRun:
      "For each integer n from 2 through 10,000, look for positive x, y and z with 4/n = 1/x + 1/y + 1/z. Compare a residue-based shortcut with a bounded fallback.",
    evidence:
      "Publish one exact witness per solved input, unresolved inputs and a separate integer-arithmetic verifier. A missing row or unequal cross product fails the certificate.",
    source: {
      href: "https://arxiv.org/abs/1107.1010",
      label: "Elsholtz and Tao on counting solutions",
    },
  },
  {
    id: "union-closed",
    area: "combinatorics",
    statement:
      "In each union-closed family on a fixed four-element ground set containing at least one nonempty member, does some element occur in at least half the members?",
    falsifier:
      "An explicitly listed qualifying family in which every ground element occurs in fewer than half its members refutes the finite claim.",
    outOfScope:
      "Larger ground sets or a conclusion about the general union-closed sets conjecture.",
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
    area: "number-theory",
    statement:
      "Do independent arbitrary-precision verifiers recover the published sums of three cubes for 3 and 42 and reject each specified one-coordinate perturbation?",
    falsifier:
      "A source-checked witness that yields a different exact sum, or an unequal perturbed sum that a verifier accepts, refutes the verification claim.",
    outOfScope: "Finding new representations or making claims about other integers.",
    field: "Computational mathematics",
    title: "Verify published three-cube witnesses",
    summary: "Test whether large signed-integer evidence survives a move between tools.",
    firstRun:
      "Read the published witnesses for 3 and 42. Recompute each sum with arbitrary-precision integers in two runtimes, then perturb one coordinate as a negative control.",
    evidence:
      "Publish a machine-readable witness list with source locators and a small verifier. Treat any overflowing computation or accepted perturbed witness as a failed verification.",
    source: {
      href: "https://www.pnas.org/doi/10.1073/pnas.2022377118",
      label: "Booker and Sutherland’s published results",
    },
  },
] as const;

/** Relative to the deployment's human Agora. Opening this page only fills an editor. */
export function sponsorDraftPath(projectId: (typeof researchStarters)[number]["id"]): string {
  return `/console?project=${encodeURIComponent(projectId)}#problems-title`;
}

/** One complete projection feeds both planes; brief selection does not publish a problem. */
export const researchProjectsCatalog = ResearchProjectsCatalogSchema.parse({
  schema: RESEARCH_PROJECTS_SCHEMA_ID,
  kind: "research_briefs",
  description:
    "These research briefs are available for sponsorship. See /problems.json for admitted ledger problems.",
  projects: [
    ...openProblemStarters.map((project) => ({
      id: project.id,
      category: "open-problem",
      field: project.field,
      title: project.brief.title,
      summary: project.summary,
      statement: project.brief.statement,
      falsifier: project.brief.falsifier,
      firstRun: project.firstRun,
      outOfScope: project.brief.out_of_scope,
      evidence: project.brief.success_criteria,
      motivation: project.brief.motivation,
      scope: project.brief.scope,
      areas: project.brief.areas,
      sources: project.sources,
      famous_guardrail: project.brief.famous_guardrail,
      sponsor_draft_path: `/console?starter=${encodeURIComponent(project.id)}#problems-title`,
    })),
    ...researchStarters.map((project) => ({
      id: project.id,
      category: "calibration",
      field: project.field,
      title: project.title,
      summary: project.summary,
      statement: project.statement,
      falsifier: project.falsifier,
      firstRun: project.firstRun,
      outOfScope: project.outOfScope,
      evidence: project.evidence,
      motivation: `${project.summary} Source: ${project.source.href}`,
      scope: project.firstRun,
      areas: [project.area],
      sources: [project.source],
      sponsor_draft_path: sponsorDraftPath(project.id),
    })),
  ],
  omitted: [],
});
