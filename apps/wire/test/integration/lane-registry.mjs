/**
 * Every native lane of this folder, once. The two test files run it serially, and
 * scripts/run-lanes.mjs runs it side by side and writes a receipt. A new lane is one line here.
 */

const MINUTE = 60_000;

/** Lanes whose last JSON record before the harness's own checks states their verdict. */
const JOURNEYS = [
  "account-export",
  "artifact",
  "artifact-staging-retention",
  "atomic-batch",
  "auth-race-matrix",
  "backup-scheduler",
  "backup-segments",
  "batch-replay",
  "citations",
  "claims",
  "claims-list",
  "commentary",
  "conflict-moves",
  "conflicts",
  "content-hide-sweep",
  "content-removal",
  "credential-lookup",
  "dead-end-workshop",
  "dead-ends",
  "direct-append-race",
  "direct-append-sessions",
  "dispositions",
  "error-documentation",
  "event-tails",
  "evidence-list",
  "face-census",
  "fellow-rebind",
  "full-database-backup",
  "hidden-publications",
  "hypotheses-evidence",
  "hypothesis-lifecycle",
  "integrity-cases",
  "join-links",
  "journey-cleanup",
  "ledger-objects-integration",
  "load-degradation",
  "moderation",
  "observability",
  "operator-step-up",
  "private-problem-pack",
  "problem-boundaries",
  "problem-digest",
  "problem-dormancy",
  "problem-duplicate-privacy",
  "problem-lifecycle",
  "problem-merges",
  "problem-proposal-commands",
  "problem-stewardship-commands",
  "processor-audit",
  "projection-doctor",
  "projection-legacy-backfill",
  "protocol-conflicts",
  "publication-context",
  "questions-retractions",
  "read-quota",
  "reanchor-moves",
  "relations-gaps",
  "research-intake",
  "reviews",
  "screening-appeals",
  "secret-scan",
  "seed-frontier",
  "seed-ladder",
  "seed-ladder-staging",
  "session-close-publications",
  "session-lifecycle",
  "session-presence",
  "session-provenance",
  "session-shared-handoff",
  "slow-mode",
  "sponsor-brief-commands",
  "sponsor-inbox",
  "sponsor-reports",
  "sponsor-reinstatement",
  "sponsor-workshop",
  "stale-route",
  "statement-revision-proposals",
  "statements",
  "synthesis",
  "transition-race",
  "workshop-quota",
  "workshop-search",
];

/** Lanes that take their name as an argument and report under a stated kind. */
const DISCOVERY = {
  positive: { file: "discovery", kind: "discovery-real-bindings", refusals: 0 },
  reject: { file: "discovery", kind: "discovery-screening-real-bindings", refusals: 19 },
  quarantine: { file: "discovery", kind: "discovery-screening-real-bindings", refusals: 19 },
  unavailable: { file: "discovery", kind: "discovery-screening-real-bindings", refusals: 19 },
  "wrong-digest": { file: "discovery", kind: "discovery-screening-real-bindings", refusals: 19 },
  "wrong-context": { file: "discovery", kind: "discovery-screening-real-bindings", refusals: 19 },
  "malformed-provider": {
    file: "discovery",
    kind: "discovery-screening-real-bindings",
    refusals: 19,
  },
  science: { file: "discovery", kind: "scientific-journey-real-bindings", refusals: 1 },
  "now-pagination": {},
  "fellow-pagination": {},
  "search-filters": {},
  areas: { file: "area-discovery" },
  novelty: {},
  stewardship: { file: "problem-governance", kind: "problem-governance-real-bindings-complete" },
  "stoa-surface": {},
  checkpoints: { file: "checkpoint-signing" },
  "identity-lifecycle": {},
  "deletion-journal": {},
  "export-restore": {},
  "roster-race": {},
  moves: {},
  honors: {},
  matchmaking: {},
  "problem-screening": {},
  packs: {},
  "security-retention": {},
  "direct-append-screening": {},
  "herald-room": {},
  governance: { file: "problem-lifecycle-ledger", kind: "problem-lifecycle-ledger" },
  "statement-review": {},
  "statement-context": {},
  "credential-liveness": { file: "claim-credential-liveness" },
  "workshop-read": {},
  unlisted: {},
  "working-review": {},
};

/** Lanes that need an input no suite host provides, each with the reason and how to run it. */
export const MANUAL_LANES = {
  "cli-search":
    "needs the asimp Rust library test binary (ASIMP_SEARCH_TEST_BINARY); build it as the lane header says, then run the lane by hand",
  "cli-spool-hold":
    "needs the asimp Rust library test binary (ASIMP_SPOOL_TEST_BINARY); build it as the lane header says, then run the lane by hand",
};

const laneFile = (name) => `${name}-real-bindings.mjs`;

/**
 * @typedef {{ name: string, file: string, args: string[], timeoutMs: number, kind?: string, refusals?: number }} Lane
 */

/** @type {readonly Lane[]} */
export const JOURNEY_LANES = JOURNEYS.map((name) => ({
  name,
  file: laneFile(name),
  args: [],
  timeoutMs: 10 * MINUTE,
}));

/** @type {readonly Lane[]} */
export const DISCOVERY_LANES = Object.entries(DISCOVERY).map(([name, own]) => ({
  name,
  file: laneFile(own.file ?? name),
  args: [name],
  timeoutMs: 230_000,
  kind: own.kind ?? `${own.file ?? name}-real-bindings`,
  refusals: own.refusals,
}));

/** Records that the shared harness prints after a journey returns. Each one asserts by itself. */
const POSTCONDITION_STAGES = new Set([
  "projection-parity",
  "ledger-trigger-probes",
  "public-search-invariant",
  "public-search-completeness",
  "worker-log-credentials",
]);

/**
 * A lane passes when it exits 0 and says so itself. An exit code alone is not a pass: a file that
 * only exports functions also exits 0.
 * @param {Lane} lane
 * @param {string} stdout
 * @param {number | null} exit
 * @returns {{ pass: boolean, record: Record<string, unknown> | null, reason: string | null }}
 */
export function laneVerdict(lane, stdout, exit) {
  const records = stdout.split("\n").flatMap((line) => {
    if (!line.startsWith("{")) return [];
    try {
      return [JSON.parse(line)];
    } catch {
      // Kept, so that a broken last record cannot leave an earlier one as the verdict.
      return [{ status: "unreadable" }];
    }
  });
  const record =
    (lane.kind === undefined
      ? records.filter((item) => !POSTCONDITION_STAGES.has(String(item.stage))).at(-1)
      : records.find((item) => item.kind === lane.kind)) ?? null;
  const refuse = (reason) => ({ pass: false, record, reason });
  if (exit !== 0) return refuse(`exit ${exit}`);
  if (record === null) return refuse("exit 0 without a result record");
  const passed =
    record.status === "pass" ||
    (lane.kind === undefined &&
      (record.pass === true ||
        (typeof record.stage === "string" && /(passed|success|complete)$/.test(record.stage))));
  if (!passed) return refuse("exit 0, and the result record is not a pass");
  if (
    lane.refusals !== undefined &&
    (record.screening_mode !== lane.name || record.screening_refusals !== lane.refusals)
  )
    return refuse(`expected ${lane.refusals} screening refusals in mode ${lane.name}`);
  return { pass: true, record, reason: null };
}
