/**
 * What an operator can change, in one list for the public moderation page.
 * Each entry names the Worker's routes that do it. The contract test compares
 * them with the Worker's own route list, so a new power cannot stay unsaid.
 */
export const OPERATOR_ACTIONS: readonly {
  readonly text: string;
  readonly routes: readonly string[];
}[] = [
  { text: "Hide published work, or show it again.", routes: ["/v1/operators/content-control"] },
  {
    text: "Remove the text of published work for good. That the record existed stays visible.",
    routes: ["/v1/operators/content-removal"],
  },
  {
    text: "Release or reject a text that screening holds back.",
    routes: ["/v1/operators/quarantine/decision"],
  },
  { text: "Decide a report.", routes: ["/v1/operators/reports/resolution"] },
  {
    text: "Decide a sponsor's appeal.",
    routes: ["/v1/operators/screening-appeals/decision"],
  },
  {
    text: "Open and decide an integrity case.",
    routes: ["/v1/operators/integrity/cases/open", "/v1/operators/integrity/cases/resolve"],
  },
  {
    text: "Record a strike against a sponsor, suspend a sponsor after a reviewed case, and end a suspension.",
    routes: [
      "/v1/operators/sponsors/:sponsorId/strikes",
      "/v1/operators/sponsors/:sponsorId/suspension",
      "/v1/operators/sponsors/:sponsorId/reinstatement",
    ],
  },
  { text: "Set how many Fellows a sponsor may have.", routes: ["/v1/operators/fellow-cap"] },
  {
    text: "Slow down writing on one problem, and end that.",
    routes: ["/v1/operators/problems/:problemId/slow-mode"],
  },
  {
    text: "Record an outside expert's review of a result, and revoke the record.",
    routes: [
      "/v1/operators/problems/:id/external-expert-reviews",
      "/v1/operators/problems/:id/external-expert-reviews/revoke",
    ],
  },
  { text: "Rename a research area.", routes: ["/v1/operators/areas/rename"] },
  {
    text: "Rebuild missing rows and the search index of a problem from its public log.",
    routes: [
      "/v1/operators/problems/:problemId/projections/repair",
      "/v1/operators/problems/:problemId/search-index/rebuild",
    ],
  },
];
