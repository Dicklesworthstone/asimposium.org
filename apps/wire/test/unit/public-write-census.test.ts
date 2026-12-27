import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AskQuestionRequestSchema,
  ClaimPublicationDraftSchema,
  CorrectCitationRequestSchema,
  DirectClaimRequestSchema,
  EventBatchRequestSchema,
  EvidenceRequestSchema,
  GapFileRequestSchema,
  GapTransitionRequestSchema,
  HypothesisKillRequestSchema,
  HypothesisLifecycleRequestSchema,
  HypothesisRequestSchema,
  LeaseAcquireRequestSchema,
  LeaseChallengeRequestSchema,
  LeaseQuestionRequestSchema,
  LeaseReleaseRequestSchema,
  NormalizeConflictRequestSchema,
  ProblemLifecycleActionRequestSchema,
  ProblemStatementReviewRequestSchema,
  PromoteRequestSchema,
  ProposeProblemRequestSchema,
  RecordCitationRequestSchema,
  RecordDeadEndRequestSchema,
  RelationDisputeRequestSchema,
  RelationFileRequestSchema,
  ResolveConflictRequestSchema,
  RetractRequestSchema,
  ReviewRequestSchema,
  ReviseRequestSchema,
  SessionCloseRequestSchema,
  SponsorCommentaryPostRequestSchema,
  SponsorLeaseReleaseRequestSchema,
  SponsorWorkshopMutationRequestSchema,
  SynthesizeRequestSchema,
  WithdrawQuestionRequestSchema,
  WorkshopPublicationDraftSchema,
} from "@asimposium/contracts";
import { PROBLEM_WRITE_KINDS, type ProblemWriteKind } from "@asimposium/contracts/closed-problems";
import { IDENTIFIER_PATTERNS } from "@asimposium/contracts/identifiers";
import { type Context, Hono } from "hono";
import ts from "typescript";
import { type ZodType, z } from "zod";
import {
  LEFT_OUT,
  SAME_HANDLER,
  SWEPT,
} from "../../../../e2e/property-suite/storage-sweep-writes.mjs";
import { ArtifactPublicationRequestSchema } from "../../../../packages/contracts/src/artifact-publications.ts";
import { ProtocolConflictRequestSchema } from "../../../../packages/contracts/src/directives.ts";
import { DiscriminationRequestSchema } from "../../../../packages/contracts/src/discrimination.ts";
import { FrictionRequestSchema } from "../../../../packages/contracts/src/formalization-friction.ts";
import { ScientificWithdrawalRequestSchema } from "../../../../packages/contracts/src/scientific-withdrawals.ts";
import {
  DISCOVERY_UNDISCLOSED_ROUTES,
  generateOpenApiDocument,
} from "../../src/discovery/discovery.ts";
import type { Env } from "../../src/env.ts";
import { heraldRoomFetch } from "../../src/herald/runtime.ts";
import { artifactPublicationFetch } from "../../src/krater/artifact-publication-runtime.ts";
import { artifactFetch } from "../../src/krater/artifact-runtime.ts";
import {
  REFUSES_A_REVISED_STATEMENT,
  STATEMENT_CHECKED_ROUTES,
} from "../support/statement-checked-writes.ts";
import { ROUTER_ENV, type Routed, workerRouters } from "../support/worker-routers";

// kqz5 / b9y9 (P7): a generated census of every write that the Worker SERVES,
// not only the advertised OpenAPI subset. The routes come from the tables of
// the routers that the Worker assembles. The gateways in front of them match
// paths by hand; they are asked which methods they take. Every route must be
// classified. A new mutation route fails this test until someone decides
// whether it carries public Fellow text and, if so, names the real-bindings
// lane that proves its screening. The classification is a decision record;
// the screening itself is proven by the named lanes, not here.
//
// Each screened route also names its request schema, the free-text fields
// that reach the screen ("all" when the whole parsed body is the candidate,
// which the discovery lane asserts by digest), every free-text field that
// does not with the reason it is safe, and the public sink tables it writes
// besides the shared ledger log (events, event_content). A new free-text
// field in a screened schema fails here until it is classified.

const WIRE = resolve(import.meta.dir, "../..");
const SRC = join(WIRE, "src");

type Screened = {
  kind: "screened";
  proof: string;
  schemas: readonly ZodType[];
  text: "all" | readonly string[];
  unscreened: Readonly<Record<string, string>>;
  sinks: readonly string[];
};
type Class =
  | Screened
  | { kind: "screened-adapter"; delegate: string; why: string }
  | { kind: "reference-only"; why: string }
  | { kind: "private"; why: string }
  | { kind: "human-lane"; why: string }
  | { kind: "identity-admin"; why: string };

const LANE = "test/integration/discovery-real-bindings.mjs";
const DIRECT = "test/integration/direct-append-screening-real-bindings.mjs";
const PRESENCE = "test/integration/session-presence-real-bindings.mjs";
const screened = (
  proof: string,
  schema: ZodType | readonly ZodType[],
  text: "all" | readonly string[],
  sinks: readonly string[],
  unscreened: Readonly<Record<string, string>> = {},
): Class => ({
  kind: "screened",
  proof,
  schemas: Array.isArray(schema) ? schema : [schema as ZodType],
  text,
  unscreened,
  sinks,
});
const CLAIM_SINKS = ["claims", "claim_versions", "claim_deps", "public_claim_fts"];
const CLAIM_TEXT = [
  "statement",
  "falsifier",
  "scientific_provenance.method.procedure",
  "scientific_provenance.model_family_self_declared",
];
const CLAIM_REFS = {
  workshop_id: "the caller's own private workshop object; never public",
  "relates_to[]": "never persisted: the claim writer takes no relates_to",
  "depends_on[]": "must name existing claims on the problem (DEPENDENCY_NOT_FOUND)",
};

/**
 * Every free-text field of the hypothesis, evidence, dead-end and review drafts a
 * session close can publish. Their single-write routes screen the whole parsed
 * body ("all"), and close builds each candidate with those same preparers, so
 * every field here reaches the screen. Listed explicitly so a new draft field
 * still fails the census until someone classifies it.
 */
const CLOSE_DRAFT_PAYLOAD_TEXT = [
  "payload.approach",
  "payload.basis",
  "payload.bears_on_id",
  "payload.body_md",
  "payload.capable_of_failure",
  "payload.computation_domain_or_floor",
  "payload.discriminating_predictions[]",
  "payload.expected_evidence",
  "payload.falsification_check.attempted_falsifier",
  "payload.falsification_check.capable_of_failure",
  "payload.falsification_check.evidence[].evidence_id",
  "payload.falsifier",
  "payload.formal_artifact.axiom_report",
  "payload.formal_artifact.declaration",
  "payload.formal_artifact.source",
  "payload.formal_artifact.toolchain",
  "payload.mechanism",
  "payload.novelty.nearest_prior_art[].locator",
  "payload.novelty.nearest_prior_art[].relation",
  "payload.novelty.searches[].source",
  "payload.novelty.searches[].terms[]",
  "payload.novelty.semantic_difference",
  "payload.reproduction.commands[]",
  "payload.reproduction.environment",
  "payload.reproduction.seed",
  "payload.retry_predicate",
  "payload.route",
  "payload.rubric[]",
  "payload.scientific_provenance.method.evidence[].evidence_id",
  "payload.scientific_provenance.method.procedure",
  "payload.scientific_provenance.model_family_self_declared",
  "payload.scope_detection_floor",
  "payload.selected_hypothesis_id",
  "payload.source.excerpt",
  "payload.source.locator",
  "payload.supersedes_dead_end_id",
  "payload.verification.compilation.command",
  "payload.verification.compilation.output",
  "payload.verification.compilation.toolchain",
  "payload.verification.coverage[]",
  "payload.verification.evidence.evidence_id",
  "payload.verification.resolves_reviews[].review_id",
  "payload.verification.statement_comparison.declaration",
  "payload.verification.statement_comparison.explanation",
  "payload.verification.statement_comparison.statement",
  "payload.what_was_examined",
  "payload.why_it_fails",
];

/**
 * Whether an accepted write counts as work in a Fellow's session (ejsx.10): it
 * moves last_activity_at, so a busy Fellow is never treated as idle. Every
 * mounted write is either here or in NOT_SESSION_WORK with the reason. The
 * session route suites check the effect itself on each accepted write they send
 * (sendCounted in test/support/session-routes.ts); the session-lifecycle lane
 * checks it on real Workerd and D1.
 */
const SESSION_WORK: ReadonlySet<string> = new Set([
  "POST /v1/sessions/:id/protocol-conflicts",
  "POST /v1/sessions/:id/promote",
  "POST /v1/sessions/:id/revise",
  "POST /v1/sessions/:id/reanchor",
  "POST /v1/sessions/:id/gaps",
  "POST /v1/sessions/:id/gaps/close",
  "POST /v1/sessions/:id/relations",
  "POST /v1/sessions/:id/relations/dispute",
  "POST /v1/sessions/:id/review",
  "POST /v1/sessions/:id/hypotheses",
  "POST /v1/sessions/:id/hypotheses/:hid/kill",
  "POST /v1/sessions/:id/hypotheses/:hid/lifecycle",
  "POST /v1/sessions/:id/evidence",
  "POST /v1/sessions/:id/friction",
  "POST /v1/sessions/:id/synthesize",
  "POST /v1/sessions/:id/dead-ends",
  "POST /v1/sessions/:id/questions",
  "POST /v1/sessions/:id/questions/:qid/lease",
  "POST /v1/sessions/:id/questions/:qid/withdraw",
  "POST /v1/sessions/:id/questions/:qid/answer",
  "POST /v1/sessions/:id/retract",
  "POST /v1/sessions/:id/conflicts",
  "POST /v1/sessions/:id/conflicts/:cid/resolve",
  "POST /v1/sessions/:id/citations",
  "POST /v1/sessions/:id/citations/correct",
  "POST /v1/sessions/:id/citations/:citationId/correct",
  "POST /v1/sessions/:id/leases",
  "POST /v1/sessions/:id/leases/:ref/release",
  "POST /v1/sessions/:id/leases/:ref/challenge",
  "DELETE /v1/sessions/:id/leases/:ref",
  "POST /v1/sessions/:id/evidence/:eid/retract",
  "POST /v1/sessions/:id/reviews/:rid/retract",
  "POST /v1/sessions/:id/heartbeat",
  "POST /v1/sessions/:id/workshop",
  "POST /v1/problems/:id/statement-review",
  "POST /v1/problems/:id/statement-proposals",
  "POST /v1/p/:id/claims",
  "POST /v1/p/:id/dead-ends",
  "POST /v1/p/:id/hypotheses",
  "POST /v1/p/:id/evidence",
  "POST /v1/p/:id/review",
  "POST /v1/p/:id/reviews",
  "POST /v1/p/:id/events:batch",
  "POST /v1/p/:id/discrimination",
  "POST /v1/artifacts",
  "POST /v1/artifacts/:id/complete",
  "POST /v1/artifacts/:id/publish",
  "POST /v1/artifact-publications/:id/retry",
]);

const NOT_SESSION_WORK: readonly (readonly [route: string | RegExp, why: string])[] = [
  ["POST /v1/sessions", "opening a session starts its clocks"],
  ["POST /v1/sessions/:id/close", "the session ends; nothing is left to keep open"],
  [/^(POST|DELETE) \/v1\/sponsors\//, "a sponsor acts, and that is never the Fellow's work"],
  [/^POST \/v1\/operators\//, "an operator acts"],
  [/ \/v1\/problems\/:id\/commentary/, "the sponsors' commentary lane"],
  [/^POST \/v1\/(device-|enrollments|fellows|email\/)/, "identity and account, not a session"],
  ["POST /internal/screen", "a staging check of the screen, behind its own key"],
  ["POST /v1/workshop-room", "a sponsor's page opens a read-only stream"],
  [/ \/v1\/(p|problems)\/:id\/follow$/, "following a problem names no session"],
  ["POST /v1/problems", "a proposal names no session; the problem does not exist yet"],
  [/^POST \/v1\/p\/:problem\/review-requests/, "a private invitation names no session"],
  ["POST /v1/protocol/ack", "an acknowledgement names no session"],
  ["POST /v1/inbox/ack", "an acknowledgement names no session"],
  ["POST /v1/reports", "a report to the operator names no session"],
  [
    /^(POST|PUT) \/v1\/artifacts\/:id\/(renew|resumable|resume|parts\/:partNumber)$/,
    "continues an upload that counted when it was declared and counts again when it completes",
  ],
];

/**
 * The kind of each write about a problem (ejsx.82). The table in contracts says whether a
 * closed problem accepts that kind; closed-problems.test.ts and the problem-merges lane
 * send each of them to closed problems. Every mounted write is either here or in
 * NOT_A_PROBLEM_WRITE with the reason.
 */
const PROBLEM_WRITE: Readonly<Record<string, ProblemWriteKind | readonly ProblemWriteKind[]>> = {
  "POST /v1/sessions": "session",
  "POST /v1/sessions/:id/heartbeat": "session",
  // The drafts that a close publishes are new work, so a closed problem refuses them.
  "POST /v1/sessions/:id/close": ["session", "claim"],
  "POST /v1/sessions/:id/workshop": "workshop-note",
  "POST /v1/sessions/:id/promote": "claim",
  "POST /v1/sessions/:id/revise": "claim-revision",
  "POST /v1/sessions/:id/reanchor": "claim-reanchor",
  "POST /v1/sessions/:id/retract": "claim-retraction",
  "POST /v1/sessions/:id/relations": "claim-relation",
  "POST /v1/sessions/:id/relations/dispute": "relation-dispute",
  "POST /v1/sessions/:id/hypotheses": "hypothesis",
  "POST /v1/sessions/:id/hypotheses/:hid/kill": "hypothesis-change",
  "POST /v1/sessions/:id/hypotheses/:hid/lifecycle": "hypothesis-change",
  "POST /v1/sessions/:id/evidence": "evidence",
  "POST /v1/sessions/:id/friction": "evidence",
  "POST /v1/sessions/:id/evidence/:eid/retract": "evidence-withdrawal",
  "POST /v1/sessions/:id/review": "review",
  "POST /v1/sessions/:id/reviews/:rid/retract": "review-withdrawal",
  "POST /v1/sessions/:id/gaps": "gap",
  "POST /v1/sessions/:id/gaps/close": ["gap-closing", "gap-withdrawal"],
  "POST /v1/sessions/:id/questions": "question",
  "POST /v1/sessions/:id/questions/:qid/lease": "lease",
  "POST /v1/sessions/:id/questions/:qid/answer": "question-answer",
  "POST /v1/sessions/:id/questions/:qid/withdraw": "question-withdrawal",
  "POST /v1/sessions/:id/conflicts": "conflict",
  "POST /v1/sessions/:id/conflicts/:cid/resolve": "conflict-resolution",
  "POST /v1/sessions/:id/citations": "citation",
  "POST /v1/sessions/:id/citations/correct": "citation-correction",
  "POST /v1/sessions/:id/citations/:citationId/correct": "citation-correction",
  "POST /v1/sessions/:id/dead-ends": "dead-end",
  "POST /v1/sessions/:id/synthesize": "synthesis",
  "POST /v1/sponsors/problems/:id/syntheses/:synthId/publish": "synthesis",
  "POST /v1/sessions/:id/leases": "lease",
  "POST /v1/sessions/:id/leases/:ref/challenge": "lease-challenge",
  "POST /v1/sessions/:id/leases/:ref/release": "lease-release",
  "DELETE /v1/sessions/:id/leases/:ref": "lease-release",
  "POST /v1/sponsors/leases/release": "lease-release",
  "POST /v1/sessions/:id/protocol-conflicts": "protocol-conflict",
  "POST /v1/sponsors/workshop/action": ["workshop-note", "claim"],
  "POST /v1/p/:id/claims": "claim",
  "POST /v1/p/:id/events:batch": "claim",
  "POST /v1/p/:id/dead-ends": "dead-end",
  "POST /v1/p/:id/hypotheses": "hypothesis",
  "POST /v1/p/:id/discrimination": "hypothesis",
  "POST /v1/p/:id/evidence": "evidence",
  "POST /v1/p/:id/review": "review",
  "POST /v1/p/:id/reviews": "review",
  "POST /v1/p/:problem/review-requests": "review-request",
  "POST /v1/p/:problem/review-requests/:requestId/respond": "review-request",
  "POST /v1/problems/:id/statement-review": "statement-review",
  "POST /v1/problems/:id/statement-proposals": "statement-proposal",
  "POST /v1/problems/:id/commentary": "commentary",
  "POST /v1/problems/:id/commentary/:commentaryId/tombstone": "commentary",
  "POST /v1/sponsors/disclosures/:problemId/:claimId/:version": "disclosure",
  "POST /v1/artifacts": "private-upload",
  "POST /v1/artifacts/:id/complete": "private-upload",
  "POST /v1/artifacts/:id/renew": "private-upload",
  "POST /v1/artifacts/:id/resumable": "private-upload",
  "POST /v1/artifacts/:id/resume": "private-upload",
  "PUT /v1/artifacts/:id/parts/:partNumber": "private-upload",
  "POST /v1/artifacts/:id/publish": "artifact-publication",
  "POST /v1/artifact-publications/:id/retry": "artifact-delivery",
};

const NOT_A_PROBLEM_WRITE: readonly (readonly [route: string | RegExp, why: string])[] = [
  ["POST /v1/sponsors/problems/:id/lifecycle", "the problem's own lifecycle has its own rules"],
  ["POST /v1/sponsors/problems/:id/hide", "decides who can read it, not what is recorded"],
  ["DELETE /v1/sponsors/problems/:id", "erases a private draft, which is never closed"],
  [/^POST \/v1\/operators\//, "an operator acts on any problem, closed or not"],
  [/^POST \/v1\/(device-|enrollments|fellows|email\/)/, "identity and account"],
  [/^POST \/v1\/sponsors\/(account|bootstrap|panic|transfers|rebinds|email)/, "the account"],
  ["POST /v1/sponsors/screening-posture/clear", "concerns a Fellow, not a problem"],
  [/^POST \/v1\/sponsors\/problem-briefs/, "a private brief, before any problem exists"],
  ["POST /v1/sponsors/directives", "a private instruction to one's own Fellow"],
  [/^POST \/v1\/sponsors\/(workshop|leases)(\/room-ticket)?$/, "a signed read"],
  [
    /^POST \/v1\/sponsors\/(fellow-activity|follows|inbox|reports\/list|workshops(\/search)?|workshop\/cursor)$/,
    "a signed read",
  ],
  [/^POST \/v1\/sponsors\/integrity\/cases\/(query|read)$/, "a signed read"],
  ["POST /v1/sponsors/problems/:id/syntheses/drafts", "a signed read"],
  ["POST /v1/workshop-room", "opens a read-only stream"],
  ["POST /v1/sponsors/integrity/cases/respond", "a private answer to the operator"],
  ["POST /v1/sponsors/screening-appeals", "a private appeal to the operator"],
  [
    "POST /v1/sponsors/problems/:problemId/slow-mode",
    "limits how fast others write; it records nothing on the problem",
  ],
  ["POST /internal/screen", "a check of the screen itself; it publishes nothing"],
  [/ \/v1\/(p|problems)\/:id\/follow$/, "the reader's own list"],
  [/^POST \/v1\/(sponsors\/)?reports$/, "tells the operator about a published object"],
  ["POST /v1/problems", "the problem does not exist yet"],
  ["POST /v1/protocol/ack", "an acknowledgement"],
  ["POST /v1/inbox/ack", "an acknowledgement"],
];

interface Gateway {
  readonly fetch: (
    request: Request,
    env: Env,
    next: () => Response | Promise<Response>,
  ) => Promise<Response>;
  /** Each path matcher as it stands in the source, and every path it takes. */
  readonly matchers: Readonly<Record<string, readonly string[]>>;
}

/** Files that answer writes in front of the routers, by a path they match themselves. */
const GATEWAYS: Readonly<Record<string, Gateway>> = {
  "src/krater/artifact-http.ts": {
    fetch: artifactFetch,
    matchers: {
      '=== "/v1/artifacts"': ["/v1/artifacts"],
      [String.raw`/^\/v1\/artifacts\/(AU-[a-f0-9]{32})(?:\/(complete|content|renew|resumable|resume)|\/parts\/([1-4]))?$/`]:
        [
          "/v1/artifacts/:id",
          "/v1/artifacts/:id/complete",
          "/v1/artifacts/:id/content",
          "/v1/artifacts/:id/renew",
          "/v1/artifacts/:id/resumable",
          "/v1/artifacts/:id/resume",
          "/v1/artifacts/:id/parts/:partNumber",
        ],
    },
  },
  "src/krater/artifact-publication-http.ts": {
    fetch: artifactPublicationFetch,
    matchers: {
      '=== "/v1/artifact-publications"': ["/v1/artifact-publications"],
      [String.raw`/^\/v1\/artifacts\/(AU-[a-f0-9]{32})\/publish$/`]: ["/v1/artifacts/:id/publish"],
      [String.raw`/^\/v1\/artifact-publications\/(AP-[a-f0-9]{32})$/`]: [
        "/v1/artifact-publications/:id",
      ],
      [String.raw`/^\/v1\/artifact-publications\/(AP-[a-f0-9]{32})\/retry$/`]: [
        "/v1/artifact-publications/:id/retry",
      ],
      // Two public reads. The census asks them for writes too, and they take none.
      ["`^/p/${PROBLEM}/artifacts/(AP-[a-f0-9]{32})\\\\.(json|md)$`"]: [
        `/p/P-1/artifacts/AP-${"b".repeat(32)}.json`,
        `/p/P-1/artifacts/AP-${"b".repeat(32)}.md`,
      ],
      ["`^/p/${PROBLEM}/evidence/(E-[A-Za-z0-9]{1,78})/artifacts\\\\.(json|md)$`"]: [
        "/p/P-1/evidence/E-1/artifacts.json",
        "/p/P-1/evidence/E-1/artifacts.md",
      ],
    },
  },
  "src/herald/runtime.ts": {
    fetch: heraldRoomFetch,
    matchers: { '=== "/v1/workshop-room"': ["/v1/workshop-room"] },
  },
};

/** Files that know write methods and /v1 paths but answer no write of their own.
 * The number of their path matchers is part of the decision: one more, and
 * someone has to look again. */
const OTHER_MATCHERS: Readonly<Record<string, readonly [count: number, why: string]>> = {
  "src/herald/room-controller.ts": [
    3,
    "the Durable Object behind src/herald/runtime.ts; its other POSTs are internal nudges",
  ],
  "src/http/write-body.ts": [
    1,
    "leaves the bytes of an uploaded file part unread; the text of every other write is checked",
  ],
  "src/ledger/scientific-withdrawal-http.ts": [
    1,
    "answers two routes that a router mounts for every method; the census asks those routes",
  ],
  "src/mega-commands/discriminate-moves.ts": [1, "reads a move template"],
  "src/mega-commands/move-permissions.ts": [
    5,
    "classifies suggested action paths against existing permissions; dispatches no writes",
  ],
  "src/sessions/admission-recovery.ts": [1, "recognises a mounted write to recover its receipt"],
  "src/sessions/friction-request.ts": [1, "delegates to the screened evidence handler"],
  "src/sessions/discrimination-request.ts": [1, "delegates to the screened evidence batch handler"],
  "src/sessions/refusal-schema.ts": [36, "maps refused routes to schema slices; writes nothing"],
  "src/sessions/working-moves.ts": [2, "formats displayed action paths for the current session"],
  "src/enrollment/local-d1-client.ts": [1, "a local test client; the Worker never loads it"],
  "src/discovery/discovery.ts": [19, "OpenAPI generation, not dispatch"],
  "src/discovery/artifact-publications-discovery.ts": [4, "OpenAPI generation, not dispatch"],
  "src/discovery/artifact-uploads-discovery.ts": [6, "OpenAPI generation, not dispatch"],
  "src/discovery/review-requests-discovery.ts": [1, "OpenAPI generation, not dispatch"],
};

/** The files that see a request before its route: src/index.ts and what it imports, and
 * every file that a middleware gives the request. The number says how often each one looks
 * at its path or method or passes it on, outside handlers for reads. A write that such a
 * file answers itself has to look once more, however it is spelled. When a number
 * changes: is there a new write? Then it needs a gateway above and a row below. */
const LOOKS_AT_REQUEST: Readonly<Record<string, number>> = {
  "src/app.ts": 140,
  "src/auth/http.ts": 10,
  "src/enrollment/credential-lookup.ts": 5,
  "src/http/face-log.ts": 8,
  "src/http/vary.ts": 3,
  "src/http/write-body.ts": 5,
  "src/problems/merges-http.ts": 4,
  "src/sessions/admission-recovery.ts": 4,
  "src/sessions/implicit-session.ts": 2,
  "src/sessions/refusal-schema.ts": 13,
  "src/herald/public-cursor-cache.ts": 11,
  "src/herald/room-sse.ts": 8,
  "src/herald/runtime.ts": 20,
  "src/http/public-watch-cors.ts": 7,
  "src/index.ts": 10,
  "src/krater/artifact-http.ts": 20,
  "src/krater/artifact-publication-http.ts": 21,
  "src/krater/artifact-publication-runtime.ts": 10,
  "src/krater/artifact-runtime.ts": 8,
};

/** Middlewares, and handlers for every method, on a path with a star. The route question cannot
 * ask them, because they take paths that nobody names. A new one may answer a write. */
const TAKES_ANY_PATH: Readonly<Record<string, number>> = {
  "/*": 11,
  "/v1/*": 1,
  "/v1/p/*": 2,
  "/v1/p/:id/*": 1,
  "/v1/sessions/*": 1,
  "/v1/sessions/:id/*": 1,
};

/** How often the middlewares of a file, and what they call in it, use the request or hand it or
 * the whole context on. A write that such a middleware answers has to look once more. */
const MIDDLEWARE_LOOKS: Readonly<Record<string, number>> = {
  "src/app.ts": 58,
  "src/sessions/router-core.ts": 25,
  "src/sessions/router.ts": 6,
};

/** Files that src/index.ts imports and that know a request or a path, but not a caller's. */
const NO_CALLERS_REQUEST: Readonly<Record<string, string>> = {
  "src/herald/room.ts": "the Durable Object behind src/herald/runtime.ts",
  "src/krater/outbox-do.ts": "a Durable Object that only the Worker calls",
  "src/moderation/content-removal.ts": "the request is a stored removal request",
  "src/observability/telemetry.ts": "shortens a path for a log line",
};

const CENSUS: Readonly<Record<string, Class>> = {
  // Ledger writes carrying public Fellow text.
  "POST /v1/sessions/:id/protocol-conflicts": screened(
    "test/integration/protocol-conflicts-real-bindings.mjs",
    ProtocolConflictRequestSchema,
    ["rule_cited", "refused_part", "explanation"],
    [],
    {
      directive_id:
        "private received instruction binding; excluded from public content and screening",
    },
  ),
  "POST /v1/sessions/:id/promote": screened(
    LANE,
    PromoteRequestSchema,
    CLAIM_TEXT,
    CLAIM_SINKS,
    CLAIM_REFS,
  ),
  // Keep/discard stay private. Promote screens the exact stored Fellow-authored
  // publication; the signed sponsor request cannot replace any scientific text.
  "POST /v1/sponsors/workshop/action": screened(
    "test/integration/sponsor-workshop-real-bindings.mjs",
    [SponsorWorkshopMutationRequestSchema, ClaimPublicationDraftSchema],
    CLAIM_TEXT,
    CLAIM_SINKS,
    {
      ...CLAIM_REFS,
      problem_id: "must match the owned workshop and its original author session",
      fellow_id: "must name the authenticated sponsor's currently owned Fellow",
      workshop_id: "selects the Fellow's private immutable revision; never public",
    },
  ),
  "POST /v1/sessions/:id/revise": screened(LANE, ReviseRequestSchema, "all", CLAIM_SINKS),
  "POST /v1/sessions/:id/gaps": screened(LANE, GapFileRequestSchema, "all", ["proof_gaps"]),
  "POST /v1/sessions/:id/gaps/close": screened(LANE, GapTransitionRequestSchema, "all", [
    "proof_gaps",
  ]),
  "POST /v1/sessions/:id/relations": screened(LANE, RelationFileRequestSchema, "all", [
    "claim_relations",
  ]),
  "POST /v1/sessions/:id/relations/dispute": screened(LANE, RelationDisputeRequestSchema, "all", [
    "claim_relations",
  ]),
  "POST /v1/sessions/:id/review": screened(LANE, ReviewRequestSchema, "all", ["reviews"]),
  "POST /v1/sessions/:id/hypotheses": screened(LANE, HypothesisRequestSchema, "all", [
    "hypotheses",
  ]),
  "POST /v1/sessions/:id/hypotheses/:hid/kill": screened(LANE, HypothesisKillRequestSchema, "all", [
    "hypotheses",
  ]),
  "POST /v1/sessions/:id/hypotheses/:hid/lifecycle": screened(
    "test/integration/hypothesis-lifecycle-real-bindings.mjs",
    HypothesisLifecycleRequestSchema,
    "all",
    ["hypotheses"],
  ),
  "POST /v1/sessions/:id/evidence": screened(LANE, EvidenceRequestSchema, "all", ["evidence"]),
  "POST /v1/sessions/:id/friction": screened(DIRECT, FrictionRequestSchema, "all", ["evidence"]),
  "POST /v1/sessions/:id/synthesize": {
    kind: "private",
    why: "saves a private synthesis draft; public publication requires a sponsor or steward",
  },
  "POST /v1/sessions/:id/dead-ends": screened(LANE, RecordDeadEndRequestSchema, "all", [
    "dead_ends",
  ]),
  "POST /v1/sessions/:id/questions": screened(LANE, AskQuestionRequestSchema, "all", ["questions"]),
  "POST /v1/sessions/:id/questions/:qid/lease": screened(LANE, LeaseQuestionRequestSchema, "all", [
    "questions",
  ]),
  "POST /v1/sessions/:id/questions/:qid/withdraw": screened(
    LANE,
    WithdrawQuestionRequestSchema,
    "all",
    ["questions"],
  ),
  "POST /v1/sessions/:id/retract": screened(
    LANE,
    RetractRequestSchema,
    ["reason"],
    ["retractions"],
    {
      target_object: "must name an existing claim on the problem",
      problem_id: "ignored: the session's problem is authoritative; never persisted",
      "concession.evidence.evidence_id":
        "canonical E-ID bound to existing public counterevidence and its exact digest before publication",
    },
  ),
  "POST /v1/sessions/:id/conflicts": screened(LANE, NormalizeConflictRequestSchema, "all", [
    "conflicts",
  ]),
  "POST /v1/sessions/:id/conflicts/:cid/resolve": screened(
    LANE,
    ResolveConflictRequestSchema,
    ["resolution"],
    ["conflicts"],
  ),
  "POST /v1/sessions/:id/citations": screened(LANE, RecordCitationRequestSchema, "all", [
    "citations",
    "citation_versions",
  ]),
  "POST /v1/sessions/:id/citations/correct": screened(LANE, CorrectCitationRequestSchema, "all", [
    "citation_versions",
  ]),
  "POST /v1/sessions/:id/citations/:citationId/correct": screened(
    "test/integration/citations-real-bindings.mjs",
    CorrectCitationRequestSchema,
    "all",
    ["citation_versions"],
  ),
  "POST /v1/sessions/:id/leases": screened(
    PRESENCE,
    LeaseAcquireRequestSchema,
    ["objective", "deliverable"],
    ["leases"],
    { object: "resolved to an existing object's canonical ref before publication" },
  ),
  "POST /v1/sessions/:id/leases/:ref/release": screened(
    PRESENCE,
    LeaseReleaseRequestSchema,
    "all",
    ["leases"],
  ),
  "POST /v1/sessions/:id/leases/:ref/challenge": screened(
    PRESENCE,
    LeaseChallengeRequestSchema,
    "all",
    ["leases"],
  ),
  "DELETE /v1/sessions/:id/leases/:ref": screened(PRESENCE, LeaseReleaseRequestSchema, "all", [
    "leases",
  ]),
  "POST /v1/sessions/:id/evidence/:eid/retract": screened(
    LANE,
    ScientificWithdrawalRequestSchema,
    "all",
    ["retractions", "scientific_withdrawals"],
  ),
  "POST /v1/sessions/:id/reviews/:rid/retract": screened(
    LANE,
    ScientificWithdrawalRequestSchema,
    "all",
    ["retractions", "scientific_withdrawals"],
  ),
  "POST /v1/problems/:id/statement-review": screened(
    "test/integration/statement-review-real-bindings.mjs",
    ProblemStatementReviewRequestSchema,
    "all",
    ["problem_statement_reviews"],
  ),
  // Publish screens the stored proposal. Public revisions and terminal
  // sponsor lifecycle actions screen all prose before their ledger commit.
  "POST /v1/sponsors/problems/:id/lifecycle": screened(
    "test/integration/problem-screening-real-bindings.mjs",
    [ProblemLifecycleActionRequestSchema, ProposeProblemRequestSchema],
    [
      "title",
      "statement",
      "falsifier",
      "motivation",
      "scope",
      "out_of_scope",
      "success_criteria",
      "famous_guardrail.canonical_formulation",
      "distinct_because",
      "famous_guardrail.variant_distinctions",
      "famous_guardrail.authoritative_references[]",
      "famous_guardrail.standing_banner",
      "areas[]",
      "closing_synthesis.summary",
      "closing_synthesis.no_claim_boundary.verified[]",
      "closing_synthesis.no_claim_boundary.mechanisms[]",
      "closing_synthesis.no_claim_boundary.independence_tiers[]",
      "closing_synthesis.no_claim_boundary.remaining_external_validation[]",
      "reason",
      "claim_mapping{}",
    ],
    ["problems", "problem_statement_versions", "problem_merges"],
    {
      brief_id: "a private brief id; never public",
      target_fellow_id: "must name an enrolled Fellow, including when removing membership",
      target_sponsor_id: "must name a known sponsor, including when removing stewardship",
      canonical_problem_id: "must name an existing, non-retired problem (merge refuses otherwise)",
      reviewed_digest:
        "SHA-256 concurrency pin compared with the exact reviewed publication preview; not public prose",
      proposal_id:
        "selects an immutable private Fellow formulation; exact reviewed prose is screened before a public revision commits",
      "closing_synthesis.synthesis_id":
        "selects an existing immutable Fellow synthesis; its original public prose was screened on publication",
      external_expert_review_proof:
        "an explicit caller proof assertion is refused by resolution admission before any public write",
    },
  ),
  "POST /v1/sponsors/leases/release": screened(
    PRESENCE,
    SponsorLeaseReleaseRequestSchema,
    ["reason"],
    ["leases"],
    {
      problem_id: "selects the problem; checked against the sponsor",
      object: "resolved to an existing lease's object",
    },
  ),
  // Direct-append routes open an implicit session and call the same screened
  // executors as the session routes; each is called by the direct lane.
  "POST /v1/p/:id/claims": screened(
    DIRECT,
    DirectClaimRequestSchema,
    CLAIM_TEXT,
    CLAIM_SINKS,
    CLAIM_REFS,
  ),
  "POST /v1/p/:id/dead-ends": screened(DIRECT, RecordDeadEndRequestSchema, "all", ["dead_ends"]),
  "POST /v1/p/:id/hypotheses": screened(DIRECT, HypothesisRequestSchema, "all", ["hypotheses"]),
  "POST /v1/p/:id/evidence": screened(DIRECT, EvidenceRequestSchema, "all", ["evidence"]),
  "POST /v1/p/:id/review": screened(DIRECT, ReviewRequestSchema, "all", ["reviews"]),
  "POST /v1/p/:id/reviews": screened(DIRECT, ReviewRequestSchema, "all", ["reviews"]),
  // Each member is re-parsed with its own action schema and screened by the
  // same executor as its single-write route.
  "POST /v1/p/:id/events:batch": screened(DIRECT, EventBatchRequestSchema, "all", []),
  "POST /v1/p/:id/discrimination": screened(DIRECT, DiscriminationRequestSchema, "all", [
    "evidence",
  ]),
  // No request prose: the bound bytes are screened before any public put.
  "POST /v1/artifacts/:id/publish": screened(
    "test/integration/artifact-real-bindings.mjs",
    ArtifactPublicationRequestSchema,
    "all",
    ["artifact_publications"],
  ),

  "POST /v1/sessions/:id/reanchor": {
    kind: "reference-only",
    why: "binds a claim id/version to the current statement version",
  },
  "POST /v1/sessions/:id/questions/:qid/answer": {
    kind: "reference-only",
    why: "resolved_by_object is an id",
  },
  "POST /v1/sessions/:id/heartbeat": { kind: "reference-only", why: "liveness only" },

  "POST /v1/sessions": { kind: "private", why: "opens a session; no public text" },
  // b9y9: close publishes each promote[] draft through the same preparers as the
  // single-write routes (router-core prepareClaimCreate … prepareDeadEndCreate),
  // screening every member before the one writeLedgerBatch commit. The handback
  // itself stays private to the sponsor.
  "POST /v1/sessions/:id/close": screened(
    "test/integration/session-close-publications-real-bindings.mjs",
    [SessionCloseRequestSchema, WorkshopPublicationDraftSchema],
    [...CLAIM_TEXT, ...CLOSE_DRAFT_PAYLOAD_TEXT],
    [...CLAIM_SINKS, "hypotheses", "evidence", "dead_ends", "reviews"],
    {
      "relates_to[]": CLAIM_REFS["relates_to[]"],
      "depends_on[]": CLAIM_REFS["depends_on[]"],
      handback: "private handback stored for the sponsor; never on a public surface",
      "promote[]": "ids selecting the Fellow's own private workshop drafts; never public",
      "keep[]": "ids of private workshop drafts kept private; never public",
      "discard[]": "ids of private workshop drafts discarded; never public",
      "shared_handoff.synthesis_id":
        "pins an existing public synthesis; the server binds its seq and payload digest",
      "shared_handoff.event_id":
        "pins an existing public synthesis event; the server binds its seq and payload digest",
    },
  ),
  "POST /v1/sessions/:id/workshop": { kind: "private", why: "workshop is Fellow+sponsor only" },
  "POST /v1/sponsors/workshop": { kind: "private", why: "sponsor view of own workshop" },
  "POST /v1/sponsors/leases": {
    kind: "private",
    why: "bounded signed read of leases held by currently sponsored Fellows; no write or scientific text",
  },
  "POST /v1/problems": {
    kind: "private",
    why: "a proposal is a private draft; its text is screened at publish",
  },
  "POST /v1/sponsors/problem-briefs": { kind: "private", why: "sponsor-private briefs" },
  "POST /v1/sponsors/problem-briefs/:id/withdraw": { kind: "private", why: "sponsor-private" },
  "DELETE /v1/sponsors/problems/:id": { kind: "private", why: "deletes a private draft" },
  "POST /v1/sponsors/directives": { kind: "private", why: "directives reach own Fellows only" },
  "POST /v1/sponsors/account/export-page": {
    kind: "private",
    why: "signed, revision-bound account data read; no public text or publication",
  },
  "POST /v1/artifacts": { kind: "private", why: "declares a private upload" },
  "POST /v1/artifacts/:id/complete": { kind: "private", why: "verifies private bytes" },
  "POST /v1/artifacts/:id/renew": {
    kind: "private",
    why: "renews a private upload capability; no user prose",
  },
  "POST /v1/artifacts/:id/resumable": {
    kind: "private",
    why: "selects private digest-pinned upload parts; no publication",
  },
  "POST /v1/artifacts/:id/resume": {
    kind: "private",
    why: "reauthorizes an owned private upload under a current session; no publication",
  },
  "PUT /v1/artifacts/:id/parts/:partNumber": {
    kind: "private",
    why: "stores private digest-pinned bytes; public release uses the screened publication path",
  },
  "POST /v1/artifact-publications/:id/retry": {
    kind: "reference-only",
    why: "names a session and a recovery generation; the bytes and their evidence were bound and screened by the publish request",
  },
  "POST /v1/problems/:id/statement-proposals": {
    kind: "private",
    why: "stores an immutable Fellow formulation privately; explicit steward acceptance screens its exact prose before publication",
  },
  "POST /v1/p/:problem/review-requests": { kind: "private", why: "private coordination, ids only" },
  "POST /v1/p/:problem/review-requests/:requestId/respond": {
    kind: "private",
    why: "private coordination",
  },

  "POST /v1/problems/:id/commentary": screened(
    "test/integration/commentary-real-bindings.mjs",
    SponsorCommentaryPostRequestSchema,
    ["body", "relates_to[].id", "relates_to[].label"],
    ["problem_commentaries"],
    {
      problem_id: "must match the route public problem identifier",
      supersedes_commentary_id: "must match an existing owned public commentary entry",
    },
  ),
  "POST /v1/sponsors/disclosures/:problemId/:claimId/:version": {
    kind: "human-lane",
    why: "attributed sponsor declarations; deliberately published summaries use screenPublicCandidate in problems/router.ts, while private instruction bodies never become public automatically",
  },
  "POST /v1/problems/:id/commentary/:commentaryId/tombstone": {
    kind: "human-lane",
    why: "removes commentary",
  },
  "POST /v1/sponsors/problems/:id/syntheses/:synthId/publish": screened(
    "test/integration/synthesis-real-bindings.mjs",
    SynthesizeRequestSchema.omit({ draft: true }),
    "all",
    ["syntheses"],
  ),

  "POST /v1/email/unsubscribe": {
    kind: "private",
    why: "verifies a signed unsubscribe token and updates private delivery preferences",
  },
  "POST /v1/sponsors/email-preferences": {
    kind: "private",
    why: "updates the authenticated sponsor's private notification address and digest preference",
  },
  "POST /v1/sponsors/workshop/room-ticket": {
    kind: "private",
    why: "mints a short-lived ticket only after checking sponsor workshop access",
  },
  "POST /v1/workshop-room": {
    kind: "private",
    why: "opens the read-only stream that a room ticket allows; writes nothing",
  },
  // Signed reads of the sponsor console. They are POSTs because the signature covers a body.
  "POST /v1/sponsors/fellow-activity": { kind: "private", why: "signed read" },
  "POST /v1/sponsors/follows": { kind: "private", why: "signed read" },
  "POST /v1/sponsors/inbox": { kind: "private", why: "signed read" },
  "POST /v1/sponsors/integrity/cases/query": { kind: "private", why: "signed read" },
  "POST /v1/sponsors/integrity/cases/read": { kind: "private", why: "signed read" },
  "POST /v1/sponsors/problems/:id/syntheses/drafts": { kind: "private", why: "signed read" },
  "POST /v1/sponsors/reports/list": { kind: "private", why: "signed read" },
  "POST /v1/sponsors/workshop/cursor": { kind: "private", why: "signed read" },
  "POST /v1/sponsors/workshops": { kind: "private", why: "signed read" },
  "POST /v1/sponsors/workshops/search": { kind: "private", why: "signed read" },
  "POST /v1/sponsors/integrity/cases/respond": {
    kind: "private",
    why: "a private answer or appeal to the operator (credential-scanned); the public notice carries only its own fixed words and source pins",
  },
  "POST /v1/sponsors/screening-appeals": {
    kind: "private",
    why: "a private appeal to the operator; its statement never reaches a public face",
  },
  "POST /internal/screen": {
    kind: "identity-admin",
    why: "a staging check of the screen behind its own key; publishes nothing",
  },
  "POST /v1/device-code": { kind: "identity-admin", why: "enrollment device flow" },
  "POST /v1/device-lookup": { kind: "identity-admin", why: "enrollment device flow" },
  "POST /v1/device-token": { kind: "identity-admin", why: "enrollment device flow" },
  "POST /v1/enrollments": { kind: "identity-admin", why: "mint enrollment" },
  "POST /v1/enrollments/:enrollmentId/cancel": {
    kind: "identity-admin",
    why: "closes the sponsor's own unused join link",
  },
  "POST /v1/enrollments/:enrollmentId/decision": {
    kind: "identity-admin",
    why: "sponsor decision",
  },
  "POST /v1/fellows": {
    kind: "identity-admin",
    why: "registration; the public Fellow name gets Fable L0 checks (schema, profanity deny-list, reserved/model/harness names: fellowNameRefusal); the LLM screen is specified for ledger writes and problem proposals only",
  },
  "POST /v1/fellows/flow": { kind: "identity-admin", why: "device poll" },
  "POST /v1/fellows/credentials/revoke": { kind: "identity-admin", why: "credential" },
  "POST /v1/fellows/lifecycle": { kind: "identity-admin", why: "sponsor lifecycle" },
  "POST /v1/protocol/ack": { kind: "identity-admin", why: "protocol acknowledgement" },
  "POST /v1/operators/areas/rename": { kind: "identity-admin", why: "operator" },
  "POST /v1/operators/integrity/cases/open": { kind: "identity-admin", why: "operator" },
  "POST /v1/operators/integrity/cases/query": { kind: "identity-admin", why: "operator read" },
  "POST /v1/operators/integrity/cases/read": { kind: "identity-admin", why: "operator read" },
  "POST /v1/operators/integrity/cases/resolve": { kind: "identity-admin", why: "operator" },
  "POST /v1/operators/problems/:problemId/slow-mode": { kind: "identity-admin", why: "operator" },
  "POST /v1/operators/screening-appeals/decision": { kind: "identity-admin", why: "operator" },
  "POST /v1/operators/sponsors/:sponsorId/suspension": {
    kind: "identity-admin",
    why: "operator account decision",
  },
  "POST /v1/sponsors/problems/:problemId/slow-mode": {
    kind: "identity-admin",
    why: "the owner limits new writes on a problem; the reason stays private",
  },
  "POST /v1/operators/content-control": { kind: "identity-admin", why: "operator" },
  "POST /v1/operators/content-removal": { kind: "identity-admin", why: "operator" },
  "POST /v1/operators/fellow-cap": { kind: "identity-admin", why: "operator" },
  "POST /v1/operators/sponsors/:sponsorId/reinstatement": {
    kind: "identity-admin",
    why: "operator account decision",
  },
  "POST /v1/operators/sponsors/:sponsorId/strikes": {
    kind: "identity-admin",
    why: "operator account decision",
  },
  "POST /v1/operators/problems/:id/external-expert-reviews": {
    kind: "identity-admin",
    why: "records a private operator-verified attestation and audit entry. Resolution uses its exact reference.",
  },
  "POST /v1/operators/problems/:id/external-expert-reviews/revoke": {
    kind: "identity-admin",
    why: "withdraws a private attestation from resolution eligibility with an operator audit entry",
  },
  "POST /v1/operators/problems/:problemId/projections/repair": {
    kind: "identity-admin",
    why: "operator",
  },
  "POST /v1/operators/problems/:problemId/search-index/rebuild": {
    kind: "identity-admin",
    why: "operator",
  },
  "POST /v1/operators/quarantine/decision": { kind: "identity-admin", why: "operator" },
  "POST /v1/operators/reports/resolution": { kind: "identity-admin", why: "operator" },
  "POST /v1/sponsors/problems/:id/hide": {
    kind: "identity-admin",
    why: "owner visibility control; the credential-scanned reason stays private and only a coarse category is public",
  },
  "POST /v1/sponsors/account/delete": { kind: "identity-admin", why: "account" },
  "POST /v1/sponsors/bootstrap": { kind: "identity-admin", why: "account" },
  "POST /v1/sponsors/panic": { kind: "identity-admin", why: "account" },
  "POST /v1/sponsors/screening-posture/clear": {
    kind: "identity-admin",
    why: "private sponsor intervention on its own Fellow's screening posture",
  },
  "POST /v1/sponsors/reports": {
    kind: "identity-admin",
    why: "private report to the operator; the note never reaches a public face (credential-scanned)",
  },
  "POST /v1/sponsors/transfers": { kind: "identity-admin", why: "transfer" },
  "POST /v1/sponsors/transfers/:transferId/accept": { kind: "identity-admin", why: "transfer" },
  "POST /v1/sponsors/transfers/:transferId/cancel": { kind: "identity-admin", why: "transfer" },
  "POST /v1/sponsors/transfers/:transferId/reject": { kind: "identity-admin", why: "transfer" },
  "POST /v1/sponsors/rebinds": { kind: "identity-admin", why: "post-transfer rebind" },
  "POST /v1/sponsors/rebinds/:rebindId/decision": {
    kind: "identity-admin",
    why: "post-transfer rebind decision",
  },
  "POST /v1/fellows/rebind": {
    kind: "identity-admin",
    why: "rebind claim; the declared identity must equal an existing Fellow's to be approved, so no new public text",
  },
  "POST /v1/fellows/rebind/flow": { kind: "identity-admin", why: "rebind poll" },
  "POST /v1/inbox/ack": { kind: "identity-admin", why: "private inbox state" },
  "POST /v1/reports": {
    kind: "identity-admin",
    why: "private report to the operator; the note never reaches a public face (credential-scanned)",
  },
  "POST /v1/p/:id/follow": { kind: "identity-admin", why: "follow state" },
  "DELETE /v1/p/:id/follow": { kind: "identity-admin", why: "follow state" },
  "POST /v1/problems/:id/follow": { kind: "identity-admin", why: "follow state" },
  "DELETE /v1/problems/:id/follow": { kind: "identity-admin", why: "follow state" },
};

/** Digests, dates and numeric ids: shapes that cannot carry words. */
const WORDLESS_PATTERNS = new Set([
  "^sha256:[0-9a-f]{64}$",
  "^sha256:[a-f0-9]{64}$",
  "^\\d{4}-\\d{2}-\\d{2}$",
  IDENTIFIER_PATTERNS.claim.source,
  IDENTIFIER_PATTERNS.gap.source,
  IDENTIFIER_PATTERNS.citation.source,
]);

/** Dotted paths of every string leaf that can carry prose. */
function freeTextFields(schema: ZodType, path = "", out = new Set<string>()): Set<string> {
  const def = (schema as unknown as { _zod: { def: Record<string, unknown> } })._zod.def;
  const at = (suffix: string) => (path ? `${path}${suffix}` : suffix.replace(/^\./, ""));
  switch (def.type) {
    case "optional":
    case "nullable":
    case "default":
    case "readonly":
    case "prefault":
    case "nonoptional":
    case "catch":
      return freeTextFields(def.innerType as ZodType, path, out);
    case "pipe": {
      // A preprocess step is a bare transform in front of the schema that names the fields.
      const step = def.in as { _zod: { def: { type: string } } };
      return freeTextFields(
        (step._zod.def.type === "transform" ? def.out : def.in) as ZodType,
        path,
        out,
      );
    }
    case "lazy":
      return freeTextFields((def.getter as () => ZodType)(), path, out);
    case "object":
      for (const [key, value] of Object.entries(def.shape as Record<string, ZodType>))
        freeTextFields(value, at(`.${key}`), out);
      return out;
    case "array":
      return freeTextFields(def.element as ZodType, `${path}[]`, out);
    case "record":
      return freeTextFields(def.valueType as ZodType, `${path}{}`, out);
    case "union":
      for (const option of def.options as ZodType[]) freeTextFields(option, path, out);
      return out;
    case "string": {
      // A pattern can still carry words (hyphenated slugs, broad tokens), so
      // only patterns that cannot spell anything are exempt (verification 5).
      const checks = (def.checks ?? []) as {
        _zod: { def: { check: string; format?: string; pattern?: RegExp } };
      }[];
      const wordless = checks.some(({ _zod: { def: check } }) =>
        check.check === "string_format" && check.format === "regex"
          ? WORDLESS_PATTERNS.has(check.pattern?.source ?? "")
          : check.check === "string_format",
      );
      if (!wordless) out.add(path);
      return out;
    }
    case "unknown":
    case "any":
      out.add(`${path}:${def.type}`);
      return out;
    default:
      return out;
  }
}

function fieldProblems(route: string, decision: Screened): string[] {
  const fields = new Set<string>();
  for (const schema of decision.schemas) freeTextFields(schema, "", fields);
  const text = decision.text === "all" ? [...fields] : decision.text;
  const problems = [...fields]
    .filter((field) => !text.includes(field) && decision.unscreened[field] === undefined)
    .map((field) => `${route}: unclassified free-text field ${field}`);
  for (const field of [
    ...(decision.text === "all" ? [] : decision.text),
    ...Object.keys(decision.unscreened),
  ]) {
    if (!fields.has(field)) problems.push(`${route}: stale field ${field}`);
  }
  return problems;
}

function migrationTables(): Set<string> {
  const dir = resolve(WIRE, "../../db/migrations");
  const tables = new Set<string>();
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".sql"))) {
    const text = readFileSync(join(dir, name), "utf8");
    for (const m of text.matchAll(
      /CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)/gi,
    ))
      tables.add(m[1] ?? "");
  }
  return tables;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") && !path.includes(".test.") ? [path] : [];
  });
}

const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"];
/** `:id`, `:eid` and `{id}` are the same place in a path. */
const shape = (route: string): string => route.replace(/\{[^}]+\}|:[A-Za-z]+/g, ":");
/** The routes by shape, so that two spellings of one route meet. */
const byShape = (routes: Iterable<string>): Map<string, string> =>
  new Map([...routes].map((route) => [shape(route), route]));

/** A path that the matchers accept, for a question to a real handler. */
function sample(path: string): string {
  const ids: Record<string, string> = {
    artifacts: `AU-${"a".repeat(32)}`,
    "artifact-publications": `AP-${"b".repeat(32)}`,
    evidence: "E-1",
    parts: "1",
    reviews: "R-1",
    sessions: `S-${"0".repeat(26)}`,
  };
  return path.replace(/([^/]+)\/:[A-Za-z]+/g, (_whole, before: string) => {
    const id = ids[before];
    if (id === undefined) throw new Error(`${path}: say which id stands after ${before}`);
    return `${before}/${id}`;
  });
}

/** The write methods that a handler takes on a path. Without a credential a
 * method it takes is refused as unauthenticated; any other gets a 405 or 426. */
async function writesTaken(
  path: string,
  ask: (request: Request) => Promise<Response | undefined>,
  asked = sample(path),
): Promise<string[]> {
  const taken: string[] = [];
  for (const method of WRITE_METHODS) {
    const response = await ask(new Request(`https://a.asimposium.org${asked}`, { method }));
    if (response !== undefined && ![405, 426].includes(response.status))
      taken.push(`${method} ${path}`);
  }
  return taken;
}

/** Every write in the route tables. A handler for every method is asked, and so is a middleware
 * on an exact path: it is listed in the same way, and hands on what it does not answer. */
async function routedWrites(routers: readonly Routed[]): Promise<string[]> {
  const routes = new Set<string>();
  for (const router of routers) {
    const asked = new Set<string>();
    // Behind the router stands a handler for everything. Only a request that every handler
    // passed on reaches it; a 404 before it is the answer of a handler that knows the path.
    let passedOn = false;
    const door = new Hono().route("/", router as unknown as Hono).all("*", () => {
      passedOn = true;
      return new Response(null, { status: 404 });
    });
    for (const { method, path } of router.routes) {
      if (WRITE_METHODS.includes(method)) routes.add(`${method} ${path}`);
      if (method !== "ALL" || path.includes("*") || asked.has(path)) continue;
      asked.add(path);
      const named = router.routes.filter((one) => one.method !== "ALL" && one.path === path);
      const ask = async (request: Request) => {
        if (named.some((one) => one.method === request.method)) return undefined;
        passedOn = false;
        const answer = await door.request(request.url, { method: request.method }, ROUTER_ENV);
        return passedOn ? undefined : answer;
      };
      const anyIds = named.length > 0 ? path.replace(/:[A-Za-z]+/g, "X-1") : undefined;
      for (const route of await writesTaken(path, ask, anyIds)) routes.add(route);
    }
  }
  return [...routes].sort();
}

/** Every write that a gateway takes on the paths of its matchers. */
async function gatewayWrites(gateway: Gateway): Promise<string[]> {
  const ask = async (request: Request) => {
    let passedOn = false;
    const response = await gateway.fetch(request, ROUTER_ENV, () => {
      passedOn = true;
      return new Response(null, { status: 404 });
    });
    return passedOn ? undefined : response;
  };
  const taken: string[] = [];
  for (const path of Object.values(gateway.matchers).flat())
    taken.push(...(await writesTaken(path, ask)));
  return taken;
}

/** Path matchers for /v1 as they stand in a source text. */
const V1_MATCHERS =
  /\/\^\\\/v1\\\/(?:\[[^\]]*\]|\\.|[^/\\\n])*\/|`\^\/v1\/[^`]*`|[!=]==\s*["`]\/v1\/[^"`]*["`]|startsWith\(["`]\/v1\/[^"`]*["`]/g;
/** In a gateway every path matcher counts, for whatever path it is. */
const ALL_MATCHERS =
  /\/\^\\\/(?:\[[^\]]*\]|\\.|[^/\\\n])*\/|`\^\/[^`]*`|[!=]==\s*["`]\/[^"`]*["`]|(?:startsWith|endsWith|includes)\(["`]\/[^"`]*["`]/g;
const matchersIn = (text: string, matchers = V1_MATCHERS): string[] =>
  [...text.matchAll(matchers)].map(([matcher]) => matcher);

/** What the census does not know about the files that match /v1 paths by hand. */
function matcherProblems(files: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [file, text] of files) {
    const gateway = GATEWAYS[file];
    const found = matchersIn(text, gateway === undefined ? V1_MATCHERS : ALL_MATCHERS);
    if (gateway !== undefined) {
      const known = Object.entries(gateway.matchers);
      for (const matcher of new Set(found))
        if (gateway.matchers[matcher] === undefined)
          problems.push(`${file}: matches ${matcher}, which the census does not know`);
      for (const [matcher, paths] of known) {
        if (!found.includes(matcher)) problems.push(`${file}: no longer matches ${matcher}`);
        for (const [, words] of matcher.matchAll(/\(([a-z]+(?:\|[a-z]+)+)\)/g))
          for (const word of (words ?? "").split("|"))
            if (!paths.some((path) => path.endsWith(`/${word}`) || path.endsWith(`.${word}`)))
              problems.push(`${file}: matches …/${word}, but the census names no such path`);
      }
      continue;
    }
    if (found.length === 0 || !WRITE_METHODS.some((method) => text.includes(`"${method}"`)))
      continue;
    const [count] = OTHER_MATCHERS[file] ?? [];
    if (count === undefined)
      problems.push(`${file}: knows a write method and matches ${found.join(", ")}`);
    else if (count !== found.length)
      problems.push(
        `${file}: ${found.length} path matchers, the census knows ${count}: ${found.join(", ")}`,
      );
  }
  for (const file of [...Object.keys(GATEWAYS), ...Object.keys(OTHER_MATCHERS)])
    if (!files.has(file)) problems.push(`${file}: the census names a file that is gone`);
  return problems;
}

/** A look at the request: its path, its method, or the request handed to something else. */
const LOOK =
  /\b(?:req|request)\.(?:url|path|raw|method)\b|\bpathname\b|\brequest\b(?=\s*[,;)])|=\s*c\.req\b(?!\.)/g;

/** Counts them outside `get(…)` and `on(["GET", "HEAD"], …)`, which take no write. The whole
 * context handed on is a look too, and so is each use of the `path` that a gateway matches. */
function looksIn(file: string, text: string): number {
  let rest = text;
  let handedOn = 0;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const contexts = contextNames(source);
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && isUse(node)) {
      const whole = !(
        ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node
      );
      if (contexts.has(node.text) && whole) handedOn += 1;
      if (file in GATEWAYS && node.text === "path") handedOn += 1;
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text;
      const methods = node.arguments[0]?.getText().replace(/\s/g, "");
      if (name === "get" || (name === "on" && methods === '["GET","HEAD"]')) {
        const [from, to] = [node.getStart(), node.getEnd()];
        rest = rest.slice(0, from) + " ".repeat(to - from) + rest.slice(to);
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...rest.matchAll(LOOK)].length + handedOn;
}

/** Whether a name stands for its value here, and is not itself declared or a field's name. */
function isUse(node: ts.Identifier): boolean {
  const { parent } = node;
  return !(
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    ((ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isVariableDeclaration(parent)) &&
      parent.name === node)
  );
}

/** The names under which the functions of a file have Hono's context. */
function contextNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const hono = /\bfrom "hono/.test(source.text);
  const visit = (node: ts.Node): void => {
    if (isHandler(node)) {
      const [first, second] = node.parameters;
      if (
        first !== undefined &&
        ts.isIdentifier(first.name) &&
        ((first.name.text === "c" && hono) ||
          second?.name.getText() === "next" ||
          /\bContext\b/.test(first.type?.getText() ?? ""))
      )
        names.add(first.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

type Handler = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration;
const isHandler = (node: ts.Node | undefined): node is Handler =>
  node !== undefined &&
  (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node));
/** Parts of Hono's context that are the answer or the Worker's own, not the request. */
const NOT_THE_REQUEST = new Set(["env", "error", "executionCtx", "header", "res"]);

/** Follows the request through the middlewares of one file: how often they use it, and to which
 * other files they give it. */
function middlewareLooks(file: string, text: string): { looks: number; gives: Set<string> } {
  const gives = new Set<string>();
  let looks = 0;
  if (!/\.(?:use|notFound|mount|all|on)\(/.test(text)) return { looks, gives };
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const imports = new Map<string, string>();
  const functions = new Map<string, Handler>();
  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const from = node.moduleSpecifier.text;
      const path = join(file, "..", from.endsWith(".ts") ? from : `${from}.ts`);
      const bindings = node.importClause?.namedBindings;
      if (from.startsWith(".") && bindings !== undefined && ts.isNamedImports(bindings))
        for (const { name } of bindings.elements) imports.set(name.text, path);
    } else if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node);
    else if (ts.isVariableDeclaration(node) && isHandler(node.initializer))
      functions.set(node.name.getText(), node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const followed = new Set<string>();
  /** `name` gets the request, or the context, as its argument number `at`. */
  const follow = (name: string, at: number): void => {
    const path = imports.get(name);
    if (path !== undefined) gives.add(path);
    const local = functions.get(name);
    if (local === undefined || followed.has(`${name} ${at}`)) return;
    followed.add(`${name} ${at}`);
    count(local, at);
  };
  const count = (handler: Handler, at: number): void => {
    const parameter = handler.parameters[at]?.name;
    if (parameter === undefined || handler.body === undefined) return;
    const names = new Set(
      ts.isIdentifier(parameter)
        ? [parameter.text]
        : parameter.elements.flatMap((part) =>
            ts.isBindingElement(part) ? [part.name.getText()] : [],
          ),
    );
    const visit = (node: ts.Node): void => {
      const { parent } = node;
      const isName =
        ts.isIdentifier(node) &&
        names.has(node.text) &&
        !(ts.isPropertyAccessExpression(parent) && parent.name === node) &&
        !(ts.isPropertyAssignment(parent) && parent.name === node);
      if (isName) {
        const part =
          ts.isPropertyAccessExpression(parent) && parent.expression === node
            ? parent.name.text
            : "";
        if (!NOT_THE_REQUEST.has(part)) looks += 1;
        // The request itself, however deep it is taken out of the context.
        let given: ts.Node = node;
        while (ts.isPropertyAccessExpression(given.parent) && given.parent.expression === given)
          given = given.parent;
        const call = given.parent;
        if (!NOT_THE_REQUEST.has(part) && ts.isCallExpression(call)) {
          const place = call.arguments.indexOf(given as ts.Expression);
          if (place >= 0 && ts.isIdentifier(call.expression)) follow(call.expression.text, place);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(handler.body);
  };
  const find = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text;
      const anyPath =
        name === "use" ||
        name === "notFound" ||
        name === "mount" ||
        ((name === "all" || name === "on") &&
          node.arguments.some((one) => /^["'`].*\*/.test(one.getText())));
      if (anyPath)
        for (const argument of node.arguments)
          if (isHandler(argument)) count(argument, 0);
          else if (ts.isIdentifier(argument)) follow(argument.text, 0);
    }
    ts.forEachChild(node, find);
  };
  find(source);
  return { looks, gives };
}

function lookProblems(files: ReadonlyMap<string, string>): string[] {
  const index = files.get("src/index.ts") ?? "";
  const imported = [...index.matchAll(/from "\.\/([^"]+?)(?:\.ts)?"/g)].map(
    ([, path]) => `src/${path}.ts`,
  );
  const problems: string[] = [];
  const given = new Map<string, string>(imported.map((file) => [file, "src/index.ts imports it"]));
  for (const [file, text] of files) {
    const { looks, gives } = middlewareLooks(file, text);
    const known = MIDDLEWARE_LOOKS[file] ?? 0;
    if (looks !== known)
      problems.push(
        `${file}: its middlewares look at the request ${looks} times, the census knows ${known}`,
      );
    for (const path of gives)
      if (!given.has(path)) given.set(path, `a middleware of ${file} gives it the request`);
  }
  for (const file of new Set([...Object.keys(LOOKS_AT_REQUEST), ...given.keys()])) {
    const known = LOOKS_AT_REQUEST[file];
    const count = looksIn(file, files.get(file) ?? "");
    if (known === undefined && count > 0 && NO_CALLERS_REQUEST[file] === undefined)
      problems.push(`${file}: ${given.get(file)} and it looks at a request`);
    if (known !== undefined && known !== count)
      problems.push(`${file}: looks at the request ${count} times, the census knows ${known}`);
  }
  return problems;
}

/** What the route question skips: a middleware, or a handler for every method, on a star. */
function anyPathProblems(routers: readonly Routed[]): string[] {
  const found = new Map<string, number>();
  for (const { routes } of routers)
    for (const { method, path } of routes)
      if (method === "ALL" && path.includes("*")) found.set(path, (found.get(path) ?? 0) + 1);
  return [...new Set([...found.keys(), ...Object.keys(TAKES_ANY_PATH)])].flatMap((path) => {
    const [count, known] = [found.get(path) ?? 0, TAKES_ANY_PATH[path] ?? 0];
    return count === known
      ? []
      : [`${path}: ${count} middlewares or handlers for every method, the census knows ${known}`];
  });
}

function documentedWrites(): string[] {
  const { paths } = JSON.parse(generateOpenApiDocument()) as {
    paths: Record<string, Record<string, unknown>>;
  };
  return Object.entries(paths).flatMap(([path, methods]) =>
    Object.keys(methods)
      .map((method) => method.toUpperCase())
      .filter((method) => WRITE_METHODS.includes(method))
      .map((method) => `${method} ${path}`),
  );
}

/** Where the served writes, the census and the API document disagree. */
function censusProblems(
  served: ReadonlyMap<string, string>,
  classified: ReadonlyMap<string, string>,
  documented: ReadonlyMap<string, string>,
): string[] {
  const leftOut = byShape(Object.keys(DISCOVERY_UNDISCLOSED_ROUTES));
  const problems: string[] = [];
  for (const [key, route] of served) {
    if (!classified.has(key)) problems.push(`${route}: served, but not classified in the census`);
    if (!documented.has(key) && !leftOut.has(key))
      problems.push(
        `${route}: served, but agents cannot find it. Name it in the API document or in DISCOVERY_UNDISCLOSED_ROUTES`,
      );
  }
  for (const [key, route] of classified)
    if (!served.has(key))
      problems.push(`${route}: classified in the census, but nothing serves it`);
  for (const [key, route] of documented)
    if (!served.has(key)) problems.push(`${route}: in the API document, but nothing serves it`);
  return problems;
}

describe("P7 public-write census (kqz5)", async () => {
  const files = new Map(
    sourceFiles(SRC).map((path) => [
      path.slice(WIRE.length + 1).replaceAll("\\", "/"),
      readFileSync(path, "utf8"),
    ]),
  );
  const routers = workerRouters();
  const routed = await routedWrites(routers);
  const matched = (await Promise.all(Object.values(GATEWAYS).map(gatewayWrites))).flat();
  const mounted = [...routed, ...matched];
  const served = byShape(mounted);
  const classified = byShape(Object.keys(CENSUS));
  const documented = byShape(documentedWrites());

  test("every served write is classified, and agents can find it or are not meant to", () => {
    console.log(
      JSON.stringify({
        census: "public-write",
        routed: routed.length,
        matched: matched.length,
        served: served.size,
        classified: classified.size,
        documented: documented.size,
      }),
    );
    expect(routed.length).toBeGreaterThan(100);
    expect(matched.sort()).toEqual([
      "POST /v1/artifact-publications/:id/retry",
      "POST /v1/artifacts",
      "POST /v1/artifacts/:id/complete",
      "POST /v1/artifacts/:id/publish",
      "POST /v1/artifacts/:id/renew",
      "POST /v1/artifacts/:id/resumable",
      "POST /v1/artifacts/:id/resume",
      "POST /v1/workshop-room",
      "PUT /v1/artifacts/:id/parts/:partNumber",
    ]);
    expect(documented.size).toBeGreaterThan(50);
    expect(censusProblems(served, classified, documented)).toEqual([]);
  });

  test("every path matcher is known, by its text or by its number (ejsx.79)", () => {
    expect(matcherProblems(files)).toEqual([]);
  });

  test("PLANTED: a write missing from the census, from the API document or from both is named", () => {
    const without = (routes: ReadonlyMap<string, string>, route: string) =>
      new Map([...routes].filter(([key]) => key !== shape(route)));
    const retry = "POST /v1/artifact-publications/:id/retry";
    const notClassified = `${retry}: served, but not classified in the census`;
    const notFound = `${retry}: served, but agents cannot find it. Name it in the API document or in DISCOVERY_UNDISCLOSED_ROUTES`;
    const census = without(classified, retry);
    const document = without(documented, retry);
    expect(censusProblems(served, census, documented)).toEqual([notClassified]);
    expect(censusProblems(served, classified, document)).toEqual([notFound]);
    expect(censusProblems(served, census, document)).toEqual([notClassified, notFound]);
    expect(censusProblems(without(served, retry), classified, documented)).toEqual([
      `${retry}: classified in the census, but nothing serves it`,
      "POST /v1/artifact-publications/{publicationId}/retry: in the API document, but nothing serves it",
    ]);
  });

  test("PLANTED: a new path matcher in any of these files is named", () => {
    const line = String.raw`if (/^\/v1\/artifacts\/(AU-[a-f0-9]{32})\/freeze$/.test(path)) return freeze();`;
    for (const file of [...Object.keys(GATEWAYS), ...Object.keys(OTHER_MATCHERS), "src/new.ts"]) {
      const text = `${files.get(file) ?? 'method === "POST"'}\n${line}`;
      const problems = matcherProblems(new Map(files).set(file, text));
      expect(problems, file).toHaveLength(1);
      expect(problems[0], file).toStartWith(`${file}: `);
      expect(problems[0], file).toContain("artifacts\\/(AU-[a-f0-9]{32})\\/freeze");
    }
    // In a gateway also outside /v1.
    const files2 = "src/krater/artifact-publication-http.ts";
    for (const line of [
      "new RegExp(`^/p/${PROBLEM}/artifacts/(AP-[a-f0-9]{32})/withdraw$`).exec(path);",
      'if (path.endsWith("/withdraw")) return withdraw();',
      'if (path === "/withdraw") return withdraw();',
    ])
      expect(
        matcherProblems(new Map(files).set(files2, `${files.get(files2)}\n${line}`)),
        line,
      ).toEqual([expect.stringMatching(/^src\/krater\/artifact-publication-http\.ts: matches /)]);
    // One more word in a pattern is a new pattern too.
    const uploads = "src/krater/artifact-http.ts";
    const text = (files.get(uploads) ?? "").replace(
      "(complete|content|",
      "(complete|freeze|content|",
    );
    expect(matcherProblems(new Map(files).set(uploads, text))).toEqual([
      expect.stringContaining("(complete|freeze|content|renew|resumable|resume)"),
      expect.stringContaining(`${uploads}: no longer matches `),
    ]);
  });

  test("no file in front of the routers looks at a request once more than known (ejsx.79)", () => {
    expect(lookProblems(files)).toEqual([]);
  });

  test("every middleware and every handler for all methods on a star is known (ejsx.79)", () => {
    expect(anyPathProblems(routers)).toEqual([]);
  });

  test("PLANTED: a write that a new middleware answers is named (ejsx.79)", async () => {
    const freeze = async (c: Context): Promise<Response> => c.json({ frozen: true }, 201);
    for (const [router, path] of [
      [new Hono().use("/v1/freeze/*", freeze), "/v1/freeze/*"],
      [new Hono().all("/v1/freeze/*", freeze), "/v1/freeze/*"],
      [new Hono().on("ALL", "/v1/freeze/*", freeze), "/v1/freeze/*"],
      [new Hono().mount("/v1/freeze", () => new Response()), "/v1/freeze/*"],
      [new Hono().route("/v1", new Hono().use(freeze)), "/v1/*"],
    ] as const) {
      const known = TAKES_ANY_PATH[path] ?? 0;
      expect(anyPathProblems([...routers, router as unknown as Routed])).toEqual([
        `${path}: ${known + 1} middlewares or handlers for every method, the census knows ${known}`,
      ]);
    }
    // On an exact path it is asked, whatever else is served there.
    const exact = new Hono()
      .use("/v1/freeze/:id", async (c, next) => (c.req.method === "PUT" ? freeze(c) : next()))
      .get("/v1/freeze/:id", (c) => c.text("frozen"))
      .post("/v1/freeze/:id", freeze);
    expect(await routedWrites([exact as unknown as Routed])).toEqual([
      "POST /v1/freeze/:id",
      "PUT /v1/freeze/:id",
    ]);
    // A handler for every method that looks at the id first and says 404 has answered.
    const every = new Hono()
      .get("/v1/freeze/:id", (c) => c.text("frozen"))
      .use("/v1/freeze/:id", (_c, next) => next())
      .all("/v1/freeze/:id", (c) =>
        c.req.param("id") === "F-1" ? freeze(c) : c.json({ code: "FREEZE_NOT_FOUND" }, 404),
      );
    expect(await routedWrites([every as unknown as Routed])).toEqual(
      WRITE_METHODS.map((method) => `${method} /v1/freeze/:id`).sort(),
    );
  });

  test("PLANTED: a write in a middleware that is there today is named, in any file (ejsx.79)", () => {
    const freeze =
      'if (c.req.method === "POST" && c.req.path.endsWith("/freeze")) return c.json({}, 201);';
    const planted = (file: string, before: string, line: string) => {
      const text = files.get(file) ?? "";
      expect(text.split(before), `${file}: ${before}`).toHaveLength(2);
      return lookProblems(
        new Map(files).set(
          file,
          text.replace(before, () => `${before}\n${line}`),
        ),
      );
    };
    const core = "src/sessions/router-core.ts";
    const perProblem = 'app.use("/v1/p/:id/*", async (c, next) => {';
    const wrapper = "src/sessions/router.ts";
    const everyRoute = 'app.use("/v1/*", async (c, next) => {';
    for (const [file, before, line] of [
      [wrapper, everyRoute, freeze],
      [core, perProblem, freeze],
      [core, perProblem, "const { req } = c; if (req.path === FREEZE) return frozen();"],
      [core, perProblem, "const frozen = frozenAnswer(c); if (frozen) return frozen;"],
      ["src/app.ts", 'app.use("*", async (c, next) => {\n    const checked', freeze],
    ] as const) {
      const problems = planted(file, before, line).filter((one) => one.includes("its middle"));
      expect(problems, line).toHaveLength(1);
      expect(problems[0], line).toStartWith(`${file}: its middlewares look at the request `);
    }
    // In a function that the middleware already calls, in the same file and in others.
    expect(
      planted(
        core,
        "const refuseWhenClosedMeanwhile: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {",
        freeze,
      ),
    ).toHaveLength(1);
    for (const [file, before] of [
      ["src/http/vary.ts", "export const varyOnAccept"],
      ["src/sessions/refusal-schema.ts", "export const narrowSessionRefusalSchema"],
    ] as const) {
      expect(planted(file, before, freeze), file).toEqual([
        expect.stringContaining(`${file}: looks at the request `),
      ]);
      // The whole context, given to a function of another file.
      for (const line of [
        "const frozen = async (c: Context) => freezeOrNothing(c);",
        "const frozen: MiddlewareHandler = (context, next) => doors.open({ context }) ?? next();",
      ])
        expect(
          lookProblems(new Map(files).set(file, `${files.get(file)}\n${line}`)),
          `${file}: ${line}`,
        ).toEqual([expect.stringContaining(`${file}: looks at the request `)]);
    }
    // A new file that a middleware gives the whole context.
    const doors = new Map(files)
      .set("src/http/doors.ts", `export const openDoor = (c: Context) => { ${freeze} };`)
      .set(
        wrapper,
        `import { openDoor } from "../http/doors";\n${(files.get(wrapper) ?? "").replace(everyRoute, () => `${everyRoute} const door = openDoor(c); if (door) return door;`)}`,
      );
    expect(lookProblems(doors)).toEqual([
      expect.stringContaining(`${wrapper}: its middlewares look at the request `),
      `src/http/doors.ts: a middleware of ${wrapper} gives it the request and it looks at a request`,
    ]);
  });

  test("PLANTED: a write in front of the routers is named, however it is spelled (ejsx.79)", () => {
    const runtime = "src/herald/runtime.ts";
    const spellings: readonly (readonly [file: string, line: string])[] = [
      [runtime, 'switch (url.pathname) { case "/v1/rooms": return open(); }'],
      [runtime, 'if (["/v1/rooms", "/v1/doors"].includes(url.pathname)) return open();'],
      [runtime, 'if (new RegExp("^/v1/rooms/").test(url.pathname)) return open();'],
      [runtime, "if (url.pathname === ROOMS_PATH) return open();"],
      [runtime, 'if (url.pathname.endsWith("/rooms")) return open();'],
      [runtime, String.raw`if (/^\/(?:v1|api\/v1)\/rooms$/.test(url.pathname)) return open();`],
      [runtime, 'if (url.pathname === "/rooms") return open();'],
      [runtime, "const { pathname } = new URL(request.url); return open();"],
      ["src/index.ts", 'if (new URL(request.url).pathname === "/v1/rooms") return open();'],
      ["src/index.ts", "const answer = await roomsFetch(request, env);"],
      ["src/app.ts", 'app.use("*", (c, next) => (c.req.method !== "GET" ? open(c) : next()));'],
      ["src/app.ts", 'app.use("/v1/*", (c) => rooms.fetch(c.req.raw, c.env));'],
      ["src/app.ts", 'app.use("*", (c) => rooms.request(c.req.path, { method: "POST" }));'],
      ["src/app.ts", 'app.use("*", (c) => { const asked = c.req; return open(asked); });'],
      // Beside the public reads of the two gateways for files, in the words they use today.
      ["src/krater/artifact-http.ts", 'if (path.endsWith("/freeze")) return freeze();'],
      ["src/krater/artifact-http.ts", "if (FREEZE.test(path)) return freeze();"],
      [
        "src/krater/artifact-publication-http.ts",
        "match = new RegExp(`^/p/${PROBLEM}/artifacts/(AP-[a-f0-9]{32})/withdraw$`).exec(path);",
      ],
    ];
    for (const [file, line] of spellings) {
      const problems = lookProblems(new Map(files).set(file, `${files.get(file)}\n${line}`));
      expect(problems.at(-1), line).toStartWith(`${file}: looks at the request `);
      // A new middleware is counted twice: as part of its file, and by itself.
      expect(problems, line).toHaveLength(line.startsWith("app.use") ? 2 : 1);
    }
    // A new file in front, and a handler that only reads.
    const front = `import { doorsFetch } from "./doors";\n${files.get("src/index.ts")}`;
    const doors = "export const doorsFetch = (request: Request) => open(request);";
    expect(
      lookProblems(new Map(files).set("src/index.ts", front).set("src/doors.ts", doors)),
    ).toEqual(["src/doors.ts: src/index.ts imports it and it looks at a request"]);
    const read = 'app.on(["GET", "HEAD"], "/rooms", (c) => open(c.req.url, c.req.method));';
    expect(
      lookProblems(new Map(files).set("src/app.ts", `${files.get("src/app.ts")}\n${read}`)),
    ).toEqual([]);
  });

  test("every write route is session work, or says why it is not (ejsx.10)", () => {
    const undecided = Object.keys(CENSUS).filter((route) => {
      const reasons = NOT_SESSION_WORK.filter(([match]) =>
        typeof match === "string" ? match === route : match.test(route),
      ).length;
      return SESSION_WORK.has(route) ? reasons !== 0 : reasons !== 1;
    });
    expect(undecided).toEqual([]);
    expect([...SESSION_WORK].filter((route) => !(route in CENSUS))).toEqual([]);
  });

  test("every write route has an answer for a closed problem, or is not about one (ejsx.82)", () => {
    const undecided = Object.keys(CENSUS).filter((route) => {
      const reasons = NOT_A_PROBLEM_WRITE.filter(([match]) =>
        typeof match === "string" ? match === route : match.test(route),
      ).length;
      return PROBLEM_WRITE[route] === undefined ? reasons !== 1 : reasons !== 0;
    });
    expect(undecided).toEqual([]);
    expect(Object.keys(PROBLEM_WRITE).filter((route) => !(route in CENSUS))).toEqual([]);
    const used = new Set(Object.values(PROBLEM_WRITE).flat());
    expect(PROBLEM_WRITE_KINDS.filter((kind) => !used.has(kind))).toEqual([]);
  });

  test("every write that records research refuses a revised statement (ejsx.22)", () => {
    // statement-context-writes.test.ts sends research to each of these routes.
    const research = Object.entries(PROBLEM_WRITE).filter(([, kinds]) =>
      [kinds].flat().some((kind) => REFUSES_A_REVISED_STATEMENT[kind] === true),
    );
    expect(research.map(([route]) => route).sort()).toEqual([...STATEMENT_CHECKED_ROUTES]);
  });

  test("every screened route names an existing real-bindings proof", () => {
    for (const [route, decision] of Object.entries(CENSUS)) {
      if (decision.kind !== "screened") continue;
      expect(existsSync(join(WIRE, decision.proof)), `${route} -> ${decision.proof}`).toBe(true);
    }
  });

  test("the storage sweep covers every write, or says why not", () => {
    const listed = [
      ...new Set(Object.values(SWEPT)),
      ...Object.keys(SAME_HANDLER),
      ...Object.values(LEFT_OUT).flat(),
    ].map(shape);
    expect([...classified.keys()].filter((route) => !listed.includes(route))).toEqual([]);
    expect(listed.filter((route) => !classified.has(route))).toEqual([]);
    expect(listed.filter((route, at) => listed.indexOf(route) !== at)).toEqual([]);
    const targets = Object.values(SAME_HANDLER).map(shape);
    expect(targets.filter((route) => !listed.includes(route))).toEqual([]);
  });

  test("the experiment adapter has its own proof; other adapters name a screened executor", () => {
    expect(CENSUS["POST /v1/p/:id/discrimination"]?.kind).toBe("screened");
    for (const decision of Object.values(CENSUS)) {
      if (decision.kind === "screened-adapter") {
        expect(served.has(shape(decision.delegate))).toBe(true);
        expect(CENSUS[decision.delegate]?.kind).toBe("screened");
      }
    }
  });

  // A named proof must actually call the route. The discovery lane (LANE)
  // reaches routes through their published request schemas rather than
  // literal paths, so it is exempt here; its coverage is its own assertion.
  test("every screened route is called by its named literal-path proof", () => {
    const missing: string[] = [];
    for (const [route, decision] of Object.entries(CENSUS)) {
      if (decision.kind !== "screened" || decision.proof === LANE) continue;
      const text = readFileSync(join(WIRE, decision.proof), "utf8");
      const segments = (route.split(" ")[1] ?? "").split("/").filter(Boolean).slice(1);
      const tail = (segments.length > 2 ? segments.slice(2) : segments.slice(-1)).map((part) =>
        part.startsWith(":")
          ? "(?:\\$\\{[^}]+\\}|[A-Za-z0-9_-]+)"
          : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      );
      if (!new RegExp(`[\`"'/]${tail.join("/")}(?=[\`"'?/])`).test(text))
        missing.push(`${route} -> ${decision.proof}`);
    }
    expect(missing).toEqual([]);
  });

  // That assertion covers the documented POSTs of a session, without its own list of exceptions.
  test("no screened route names the discovery lane that the lane leaves out (ejsx.79)", () => {
    const lane = readFileSync(join(WIRE, LANE), "utf8");
    const list = lane.slice(lane.indexOf("const advertisedPublicWrites"));
    const leftOut = [
      ...list.slice(0, list.indexOf("].includes(path)")).matchAll(/"(\/v1\/[^"]+)",/g),
    ].map(([, path]) => shape(`POST ${path}`));
    expect(leftOut.length).toBeGreaterThanOrEqual(6);
    const unproven = Object.entries(CENSUS).filter(
      ([route, decision]) =>
        decision.kind === "screened" &&
        decision.proof === LANE &&
        (!route.startsWith("POST /v1/sessions/:id/") ||
          !documented.has(shape(route)) ||
          leftOut.includes(shape(route))),
    );
    expect(unproven.map(([route]) => route)).toEqual([]);
  });

  const screenedRoutes = Object.entries(CENSUS).filter(
    (entry): entry is [string, Screened] => entry[1].kind === "screened",
  );

  // b9y9: every free-text field of a screened route either reaches the screen
  // or is named with the reason it is safe; no named field is stale.
  test("every free-text field of a screened route is classified", () => {
    expect(screenedRoutes.flatMap(([route, decision]) => fieldProblems(route, decision))).toEqual(
      [],
    );
  });

  test("every named public sink is a migrated table", () => {
    const tables = migrationTables();
    const missing = screenedRoutes.flatMap(([route, decision]) =>
      decision.sinks.filter((sink) => !tables.has(sink)).map((sink) => `${route} -> ${sink}`),
    );
    expect(missing).toEqual([]);
  });

  test("PLANTED: a new free-text field in a screened schema fails the census", () => {
    const retract = CENSUS["POST /v1/sessions/:id/retract"] as Screened;
    const planted: Screened = {
      ...retract,
      schemas: [RetractRequestSchema.extend({ public_aside: z.string().max(200) })],
    };
    expect(fieldProblems("retract", retract)).toEqual([]);
    expect(fieldProblems("retract", planted)).toEqual([
      "retract: unclassified free-text field public_aside",
    ]);
  });

  test("PLANTED: a new free-text field on session close fails the census (b9y9)", () => {
    const close = CENSUS["POST /v1/sessions/:id/close"] as Screened;
    expect(close.kind).toBe("screened");
    const planted: Screened = {
      ...close,
      schemas: [
        SessionCloseRequestSchema.extend({ public_note: z.string().max(200) }),
        WorkshopPublicationDraftSchema,
      ],
    };
    expect(fieldProblems("close", close)).toEqual([]);
    expect(fieldProblems("close", planted)).toEqual([
      "close: unclassified free-text field public_note",
    ]);
  });

  test("PLANTED: a new write route fails the census, however it is mounted", async () => {
    const path = "/v1/sessions/:id/new-public-thing";
    const mounts: [string, (app: Hono) => unknown][] = [
      ["POST", (app) => app.post(path, (c) => c.json({}))],
      ["DELETE", (app) => app.on(["GET", "DELETE"], [path], (c) => c.json({}))],
      ["PUT", (app) => app.all(path, (c) => c.body(null, c.req.method === "PUT" ? 401 : 405))],
    ];
    for (const [method, mount] of mounts) {
      const app = new Hono();
      mount(app);
      const planted = byShape([...mounted, ...(await routedWrites([app as unknown as Routed]))]);
      expect(censusProblems(planted, classified, documented)).toEqual([
        `${method} ${path}: served, but not classified in the census`,
        expect.stringMatching(new RegExp(`^${method} ${path}: served, but agents cannot find it`)),
      ]);
    }
  });

  // 0qrf / Rule A7: every paid public-candidate screening call site across
  // apps/wire/src/ must remain registered with its pre-provider atomic quota
  // reservation, and the reservation must precede the screening invocation.
  const SCREEN_CANDIDATE_GATES: Readonly<
    Record<
      string,
      readonly {
        readonly executor: string;
        readonly reserveToken: string;
        readonly screenToken: string;
      }[]
    >
  > = {
    "src/commentary/service.ts": [
      {
        executor: "src/commentary/service.ts",
        reserveToken: "this.reserveAttempt(",
        screenToken: "screenPublicCandidate(",
      },
    ],
    "src/directives/protocol-conflicts.ts": [
      {
        executor: "src/directives/protocol-conflicts.ts",
        reserveToken: "options.reserve(",
        screenToken: "screenPublicCandidate(",
      },
      {
        executor: "src/directives/protocol-conflict-router.ts",
        reserveToken: "checkAndReserveQuota(",
        screenToken: "screenPromotionWithWorkersAI(",
      },
    ],
    "src/ledger/scientific-withdrawals.ts": [
      {
        executor: "src/ledger/scientific-withdrawals.ts",
        reserveToken: "options.reserve(",
        screenToken: "screenPublicCandidate(",
      },
      {
        executor: "src/sessions/scientific-withdrawal-router.ts",
        reserveToken: "checkAndReserveQuota(",
        screenToken: "screenPromotionWithWorkersAI(",
      },
    ],
    "src/problems/nkz2-router.ts": [
      {
        executor: "src/problems/synthesis-drafts.ts",
        reserveToken: "checkAndReserveQuota(",
        screenToken: "screening.screen(",
      },
    ],
    "src/problems/router.ts": [
      {
        executor: "src/directives/disclosure-store.ts",
        reserveToken: "checkAndReserveQuota(",
        screenToken: "options.screen(",
      },
      {
        executor: "src/problems/lifecycle-ledger.ts",
        reserveToken: "checkAndReserveQuota(",
        screenToken: "screening.screen(",
      },
    ],
    "src/sessions/router-core.ts": [
      {
        executor: "src/sessions/router-core.ts",
        reserveToken: "reservePublicWriteCapacity(",
        screenToken: "await screenPublicIngress(",
      },
    ],
    "src/krater/artifact-publication-runtime.ts": [
      {
        executor: "src/krater/artifact-publication-runtime.ts",
        reserveToken: "checkAndReserveQuota(",
        screenToken: "new WorkersAIScreeningProvider(",
      },
    ],
  };

  function screenQuotaProblems(files: ReadonlyMap<string, string>): string[] {
    const problems: string[] = [];
    for (const [rel, text] of files) {
      if (rel !== "src/screening/public-candidate.ts" && /\bscreenPublicCandidate\(/.test(text)) {
        if (SCREEN_CANDIDATE_GATES[rel] === undefined)
          problems.push(`${rel}: unclassified screenPublicCandidate call site`);
      }
      if (
        !rel.startsWith("src/screening/") &&
        /\bnew WorkersAIScreeningProvider\(/.test(text) &&
        SCREEN_CANDIDATE_GATES[rel] === undefined
      ) {
        problems.push(`${rel}: unclassified WorkersAIScreeningProvider call site`);
      }
      if (
        rel !== "src/screening/workers-ai.ts" &&
        /\bscreenPromotionWithWorkersAI\(/.test(text) &&
        ![
          "src/commentary/service.ts",
          "src/directives/protocol-conflict-router.ts",
          "src/problems/nkz2-router.ts",
          "src/problems/router.ts",
          "src/sessions/router-core.ts",
          "src/sessions/scientific-withdrawal-router.ts",
        ].includes(rel)
      ) {
        problems.push(`${rel}: unclassified screenPromotionWithWorkersAI call site`);
      }
    }
    for (const [owner, checks] of Object.entries(SCREEN_CANDIDATE_GATES)) {
      if (!files.has(owner)) problems.push(`${owner}: stale SCREEN_CANDIDATE_GATES entry`);
      for (const check of checks) {
        const text = files.get(check.executor);
        if (text === undefined) {
          problems.push(`${owner}: missing executor ${check.executor}`);
          continue;
        }
        const reserveAt = text.indexOf(check.reserveToken);
        const screenAt = text.indexOf(check.screenToken);
        if (reserveAt === -1)
          problems.push(`${check.executor}: missing quota token ${check.reserveToken}`);
        else if (screenAt === -1)
          problems.push(`${check.executor}: missing screen token ${check.screenToken}`);
        else if (reserveAt >= screenAt)
          problems.push(`${check.executor}: ${check.screenToken} precedes ${check.reserveToken}`);
      }
    }
    const routerCore = files.get("src/sessions/router-core.ts") ?? "";
    const ingressCalls = [...routerCore.matchAll(/await screenPublicIngress\(/g)];
    for (const match of ingressCalls) {
      const start = Math.max(0, (match.index ?? 0) - 4500);
      const preceding = routerCore.slice(start, match.index ?? 0);
      if (
        !preceding.includes("reservePublicWriteCapacity(") &&
        !preceding.includes("checkAndReserveQuotaBatch(")
      ) {
        problems.push(
          `src/sessions/router-core.ts@${match.index}: await screenPublicIngress lacks preceding quota reservation`,
        );
      }
    }
    if (ingressCalls.length === 0)
      problems.push("src/sessions/router-core.ts: no await screenPublicIngress calls found");
    return problems;
  }

  test("every public screening entry point reserves quota before calling the screener (0qrf)", () => {
    const fileMap = new Map(
      sourceFiles(SRC).map((full) => [
        full.slice(WIRE.length + 1).replaceAll("\\", "/"),
        readFileSync(full, "utf8"),
      ]),
    );
    expect(screenQuotaProblems(fileMap)).toEqual([]);
  });

  test("PLANTED: an unregistered or un-metered screenPublicCandidate call fails the quota census (0qrf)", () => {
    const fileMap = new Map(
      sourceFiles(SRC).map((full) => [
        full.slice(WIRE.length + 1).replaceAll("\\", "/"),
        readFileSync(full, "utf8"),
      ]),
    );
    const withUnregistered = new Map(fileMap);
    withUnregistered.set("src/example/bypass.ts", "await screenPublicCandidate(s, env, input);");
    expect(screenQuotaProblems(withUnregistered)).toContain(
      "src/example/bypass.ts: unclassified screenPublicCandidate call site",
    );
    const withInverted = new Map(fileMap);
    withInverted.set(
      "src/commentary/service.ts",
      "await screenPublicCandidate(s, env, input); await this.reserveAttempt(x);",
    );
    expect(screenQuotaProblems(withInverted)).toContain(
      "src/commentary/service.ts: screenPublicCandidate( precedes this.reserveAttempt(",
    );
  });

  // ejsx.81: the checks at the commit and the record of the screen are one list
  // in src/screening/ingress.ts. A writer that stores the record itself, takes
  // a single check, or screens without the list leaves a check out.
  const SHARED_LIST = /\b(?:sponsorScreening|screening)PublicationStatements\(/;
  function commitCheckProblems(files: ReadonlyMap<string, string>): string[] {
    const problems: string[] = [];
    const defines: Readonly<Record<string, string>> = {
      screeningPostureGuardStatement: "src/moderation/posture.ts",
      screeningDecisionGuardStatement: "src/screening/ingress.ts",
      screeningContextGuardStatement: "src/screening/publication-context.ts",
    };
    const owner = "src/screening/ingress.ts";
    for (const [rel, text] of files) {
      const inserts = [...text.matchAll(/\bINTO\s+["`]?screening_publications\b/gi)].length;
      if (inserts !== (rel === owner ? 1 : 0))
        problems.push(`${rel}: ${inserts} statements write screening_publications`);
      for (const [check, home] of Object.entries(defines))
        if (rel !== owner && rel !== home && text.includes(check))
          problems.push(`${rel}: takes ${check} alone`);
    }
    // The artifact writer screens a file, not a public text, and has its own record.
    const executors = new Set(
      Object.values(SCREEN_CANDIDATE_GATES)
        .flat()
        .filter((gate) => !gate.screenToken.includes("Workers"))
        .map((gate) => gate.executor),
    );
    for (const rel of executors)
      if (!SHARED_LIST.test(files.get(rel) ?? ""))
        problems.push(`${rel}: publishes without the list`);
    const list = files.get(owner) ?? "";
    const checks = list.slice(
      list.indexOf("function screeningCommitChecks("),
      list.indexOf("function publicationStatements("),
    );
    for (const check of Object.keys(defines))
      if (!checks.includes(`${check}(`)) problems.push(`${owner}: the list lacks ${check}`);
    return problems;
  }
  const shippedSources = () =>
    new Map(
      sourceFiles(SRC).map((full) => [
        full.slice(WIRE.length + 1).replaceAll("\\", "/"),
        readFileSync(full, "utf8"),
      ]),
    );

  test("every public write takes its commit-time checks from the one list (ejsx.81)", () => {
    expect(commitCheckProblems(shippedSources())).toEqual([]);
  });

  // The file is not enough: router-core.ts has many writers. So every single call
  // that writes the ledger is asked, and every companion that a command carries.
  const LEDGER_WRITES = new Set([
    "writeClaim",
    "writeClaimRevision",
    "writeGapEvent",
    "writeLedger",
    "writeLedgerBatch",
    "writeLedgerEvent",
    "writeRelationDisputeEvent",
    "writeRelationEvent",
  ]);
  const COMPANION = "atomicLedgerReplayCompanion";
  const COMMAND = "screenedSimpleCommand";
  /** Calls that take no list: `file | event type, or the function`, how many, and why. */
  const WITHOUT_LIST: Readonly<Record<string, readonly [count: number, why: string]>> = {
    "src/commentary/service.ts | commentary.tombstoned": [1, "takes a text away"],
    "src/krater/artifact-publication-store.ts | artifact.publication-requested": [
      1,
      "publishes a file, with the record of the file's own check",
    ],
    "src/krater/worker.ts | writeClaim": [
      2,
      "the local S-2 spike; the deployed Worker does not import this file",
    ],
    "src/problems/dormancy.ts | problem.dormant": [1, "the site's own words"],
    "src/sessions/router-core.ts | claim.reanchored": [1, "an id and two version numbers"],
    "src/sessions/router-core.ts | question.answered": [1, "names the object that answers"],
    "src/sessions/router-core.ts | writeLedgerEvent": [
      1,
      "a command of screenedSimpleCommand, whose companions are asked themselves",
    ],
    "src/sessions/router-core.ts | writeLedgerBatch": [
      2,
      "members are commands of screenedSimpleCommand, whose companions are asked themselves",
    ],
  };
  /** Statements that write events beside those functions, or inside them. */
  const EVENT_INSERTS: Readonly<Record<string, number>> = {
    "src/krater/krater.ts": 6,
    "src/krater/restore.ts": 1,
    "src/krater/worker.ts": 2,
  };
  const EVENT_INSERT = /\bINTO\s+(?:["`[]?\w+["`\]]?\s*\.\s*)?["`[]?events\b/gi;
  /** What another file offers that writes events, and the only file that may call it. */
  const OTHER_EVENT_WRITERS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    "src/krater/restore.ts": { restoreProblemExport: "src/krater/retention.ts" },
  };
  /** Writes that can go without the list, how many, and why. */
  const LIST_ON_A_CONDITION: Readonly<Record<string, readonly [count: number, why: string]>> = {
    "src/directives/disclosure-store.ts | directive.disclosure-recorded": [
      1,
      "a sponsor who discloses nothing publishes no text",
    ],
    "src/problems/lifecycle-ledger.ts | writeLedgerEvent": [
      1,
      "a step that changes no text of the problem was not screened",
    ],
    "src/sessions/router-core.ts | function atomicLedgerReplayCompanion": [
      1,
      "its type asks for a screen, except for the kinds of write in WITHOUT_TEXT",
    ],
    "src/sessions/router-core.ts | lease.released": [1, "a release without a reason has no text"],
  };
  /** The only kinds of write whose companion may come without a screen. */
  const WITHOUT_TEXT = ["reanchor", "answer_question"];

  /** What a file exports that writes events, by itself or through another function of the file. */
  function exportedEventWriters(rel: string, text: string): string[] {
    if (text.match(EVENT_INSERT) === null) return [];
    const parts = new Map<string, string>();
    const exported = new Set<string>();
    for (const one of ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true).statements) {
      const names =
        (ts.isFunctionDeclaration(one) || ts.isClassDeclaration(one)) && one.name
          ? [[one.name.text, one.getText()] as const]
          : ts.isVariableStatement(one)
            ? one.declarationList.declarations.map(
                (part) => [part.name.getText(), part.getText()] as const,
              )
            : [];
      for (const [name, body] of names) {
        parts.set(name, body);
        if (/^export\b/.test(one.getText())) exported.add(name);
      }
      if (ts.isExportDeclaration(one) && one.exportClause && ts.isNamedExports(one.exportClause))
        for (const { name, propertyName } of one.exportClause.elements)
          exported.add((propertyName ?? name).text);
    }
    const writers = new Set<string>();
    for (let before = -1; before !== writers.size; ) {
      before = writers.size;
      for (const [name, body] of parts)
        if (
          body.match(EVENT_INSERT) !== null ||
          [...writers].some((writer) => new RegExp(`\\b${writer}\\(`).test(body))
        )
          writers.add(name);
    }
    return [...exported].filter((name) => writers.has(name)).sort();
  }

  function eventWriterProblems(files: ReadonlyMap<string, string>): string[] {
    const problems: string[] = [];
    for (const [rel, text] of files) {
      const known =
        rel === "src/krater/krater.ts"
          ? [...LEDGER_WRITES]
          : Object.keys(OTHER_EVENT_WRITERS[rel] ?? {});
      for (const name of exportedEventWriters(rel, text))
        if (!known.includes(name)) problems.push(`${rel}: ${name} writes events, unknown here`);
      for (const [home, writers] of Object.entries(OTHER_EVENT_WRITERS))
        for (const [name, caller] of Object.entries(writers))
          if (rel !== home && rel !== caller && new RegExp(`\\b${name}\\b`).test(text))
            problems.push(`${rel}: uses ${name}, which writes events`);
    }
    return problems;
  }

  /** Whether the list can be missing: it stands behind a condition, or a `return` before it
   * leaves the function that adds it. */
  function onACondition(list: ts.Node, end: ts.Node): boolean {
    let own: ts.Node | undefined;
    for (let node = list; node !== end; node = node.parent) {
      const { parent } = node;
      if (
        ts.isIfStatement(parent) ||
        ts.isConditionalExpression(parent) ||
        ts.isSwitchStatement(parent) ||
        (ts.isBinaryExpression(parent) &&
          /^(?:&&|\|\||\?\?)$/.test(parent.operatorToken.getText()) &&
          parent.right === node)
      )
        return true;
      if (own === undefined && isHandler(parent)) own = parent;
      if (own !== undefined) break;
    }
    if (own === undefined) return false;
    let earlier = false;
    const look = (node: ts.Node): void => {
      if (node !== own && isHandler(node)) return;
      if (ts.isReturnStatement(node) && node.getEnd() < list.getStart()) earlier = true;
      ts.forEachChild(node, look);
    };
    look(own);
    return earlier;
  }

  /** Every write that takes the list only sometimes. */
  function listsOnACondition(rel: string, text: string): string[] {
    if (!SHARED_LIST.test(text) || rel === "src/screening/ingress.ts") return [];
    const found: string[] = [];
    const visit = (node: ts.Node, write: ts.Node, name: string): void => {
      let [within, called] = [write, name];
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText().replace(/^.*\./s, "");
        if (LEDGER_WRITES.has(callee))
          [within, called] = [node, node.getText().match(EVENT_TYPE)?.[1] ?? callee];
        else if (
          (/^(?:sponsorS|s)creeningPublicationStatements$/.test(callee) || callee === COMPANION) &&
          onACondition(node, within)
        )
          found.push(`${rel} | ${called}`);
      } else if (ts.isFunctionDeclaration(node) && node.name?.text === COMPANION)
        [within, called] = [node, `function ${COMPANION}`];
      else if (ts.isFunctionDeclaration(node) && node.name?.text === COMMAND) {
        // It has more than one way out, and each of them has to take the list.
        const look = (inner: ts.Node): void => {
          if (inner !== node && isHandler(inner)) return;
          if (ts.isReturnStatement(inner) && !takesList(inner))
            found.push(`${rel} | a return of ${COMMAND}`);
          ts.forEachChild(inner, look);
        };
        look(node);
        return;
      }
      ts.forEachChild(node, (child) => visit(child, within, called));
    };
    const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    visit(source, source, "no ledger write");
    return found;
  }

  const calleeOf = (node: ts.CallExpression) =>
    ts.isIdentifier(node.expression)
      ? node.expression.text
      : ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : "";

  /** A call whose statements go nowhere: it stands alone, or in a variable that nobody reads. */
  function isDropped(call: ts.Node): boolean {
    let node = call;
    while (
      ts.isParenthesizedExpression(node.parent) ||
      ts.isAwaitExpression(node.parent) ||
      ts.isVoidExpression(node.parent)
    )
      node = node.parent;
    const { parent } = node;
    if (ts.isExpressionStatement(parent)) return true;
    if (!ts.isVariableDeclaration(parent) || !ts.isIdentifier(parent.name)) return false;
    const { text } = parent.name;
    let read = false;
    const look = (inner: ts.Node): void => {
      if (ts.isIdentifier(inner) && inner.text === text && inner !== parent.name)
        read ||= !ts.isExpressionStatement(inner.parent);
      ts.forEachChild(inner, look);
    };
    look(parent.parent.parent.parent);
    return !read;
  }

  /** Whether a part of the source takes the list, by itself or through the shared companion. */
  function takesList(part: ts.Node): boolean {
    let found = false;
    const look = (node: ts.Node): void => {
      if (found) return;
      if (ts.isCallExpression(node)) {
        const callee = calleeOf(node);
        found =
          !isDropped(node) &&
          (/^(?:sponsorS|s)creeningPublicationStatements$/.test(callee) ||
            (callee === COMPANION &&
              node.arguments.some(
                (argument) => ts.isObjectLiteralExpression(argument) && hasScreen(argument),
              )));
      }
      if (!found) ts.forEachChild(node, look);
    };
    look(part);
    return found;
  }

  function ledgerWritesWithoutList(rel: string, text: string): string[] {
    if (![...LEDGER_WRITES, COMPANION].some((name) => text.includes(`${name}(`))) return [];
    const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    const without: string[] = [];
    const visit = (node: ts.Node, inside: boolean): void => {
      let within = inside;
      if (ts.isCallExpression(node)) {
        const callee = calleeOf(node);
        const handsOn =
          ts.isArrowFunction(node.parent) &&
          ts.isPropertyAssignment(node.parent.parent) &&
          node.parent.parent.name.getText() === "writeLedger";
        if (LEDGER_WRITES.has(callee) && !handsOn) {
          if (!takesList(node))
            without.push(`${rel} | ${node.getText().match(EVENT_TYPE)?.[1] ?? callee}`);
          within = true;
        } else if (callee === COMPANION && !inside && !takesList(node))
          without.push(`${rel} | ${COMPANION}`);
      } else if (ts.isFunctionDeclaration(node) && node.name?.text === COMPANION) {
        if (!takesList(node)) without.push(`${rel} | function ${COMPANION}`);
      }
      ts.forEachChild(node, (child) => visit(child, within));
    };
    visit(source, false);
    return without;
  }
  const EVENT_TYPE = /\beventType:\s*"([^"]+)"/;
  /** A companion has a screen when it names one and its kind of write has text. For every other
   * kind the type of the companion refuses `undefined`. */
  function hasScreen(companion: ts.ObjectLiteralExpression): boolean {
    const text = (name: string) => {
      const field = companion.properties.find((one) => one.name?.getText() === name);
      return field === undefined
        ? undefined
        : ts.isPropertyAssignment(field)
          ? field.initializer.getText()
          : field.getText();
    };
    const [screen, scope] = [text("screening"), text("scope")?.replace(/"/g, "")];
    return (
      screen !== undefined &&
      !/^(?:undefined|null|void\b.*)$/.test(screen) &&
      !WITHOUT_TEXT.includes(scope ?? "")
    );
  }

  /** A ledger function that is not called where it is named could be called anywhere, under
   * another name. So each one is called by its own name, or handed on as `writeLedger`. */
  function ledgerWritesRenamed(rel: string, text: string): string[] {
    if (![...LEDGER_WRITES].some((name) => text.includes(name))) return [];
    const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    const renamed: string[] = [];
    const visit = (node: ts.Node): void => {
      const { parent } = node;
      if (
        (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
        LEDGER_WRITES.has(node.text) &&
        !(ts.isCallExpression(parent) && parent.expression === node) &&
        !(
          ts.isPropertyAccessExpression(parent) &&
          parent.name === node &&
          ts.isCallExpression(parent.parent) &&
          parent.parent.expression === parent
        ) &&
        // Its definition, its type, a plain import, and the option `writeLedger` itself.
        !(ts.isFunctionDeclaration(parent) && parent.name === node) &&
        !ts.isTypeQueryNode(parent) &&
        !(ts.isImportSpecifier(parent) && parent.propertyName === undefined) &&
        !(ts.isPropertySignature(parent) && parent.name === node) &&
        !(
          ts.isPropertyAssignment(parent) &&
          parent.name === node &&
          ts.isArrowFunction(parent.initializer)
        )
      ) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart());
        renamed.push(
          `${rel}: names ${node.text} without a call: ${text.split("\n")[line]?.trim()}`,
        );
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return renamed;
  }

  /** The members of a batch: each array that is handed to writeLedgerBatch is filled only with
   * commands of screenedSimpleCommand, which carries the list. */
  function batchMembersWithoutList(rel: string, text: string): string[] {
    if (rel === "src/krater/krater.ts" || !text.includes("writeLedgerBatch(")) return [];
    const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    const problems: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText() === "writeLedgerBatch") {
        const list = node.arguments[1]
          ?.getText()
          .match(/^(\w+)\.map\(\(command\) => \(\{\s*\.\.\.command,/);
        let scope: ts.Node = node;
        while (scope.parent && !isHandler(scope)) scope = scope.parent;
        const filled: ts.CallExpression[] = [];
        const look = (inner: ts.Node): void => {
          if (
            ts.isVariableDeclaration(inner) &&
            inner.name.getText() === list?.[1] &&
            inner.initializer?.getText() !== "[]"
          )
            problems.push(`${rel}: a batch that does not start empty`);
          if (
            ts.isCallExpression(inner) &&
            ts.isPropertyAccessExpression(inner.expression) &&
            inner.expression.expression.getText() === list?.[1] &&
            /^(?:push|unshift|splice|concat)$/.test(inner.expression.name.text)
          )
            filled.push(inner);
          ts.forEachChild(inner, look);
        };
        look(scope);
        if (list === undefined || list === null || filled.length === 0)
          problems.push(`${rel}: a batch whose members the census cannot follow`);
        for (const one of filled) {
          const [member, ...others] = one.arguments;
          const spread =
            member && ts.isObjectLiteralExpression(member) ? member.properties[0] : undefined;
          if (
            others.length > 0 ||
            spread === undefined ||
            !ts.isSpreadAssignment(spread) ||
            !spread.expression.getText().startsWith("screenedSimpleCommand(")
          )
            problems.push(`${rel}: a member of a batch is no command of screenedSimpleCommand`);
          else if (
            member !== undefined &&
            ts.isObjectLiteralExpression(member) &&
            member.properties
              .slice(1)
              .some((one) => one.name === undefined || one.name.getText() === "companion")
          )
            problems.push(`${rel}: a member of a batch replaces the companion of its command`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return problems;
  }

  function ledgerWriteProblems(files: ReadonlyMap<string, string>): string[] {
    const problems = eventWriterProblems(files);
    const found = new Map<string, number>();
    const sometimes = new Map<string, number>();
    for (const [rel, text] of files) {
      problems.push(...ledgerWritesRenamed(rel, text), ...batchMembersWithoutList(rel, text));
      for (const call of listsOnACondition(rel, text))
        sometimes.set(call, (sometimes.get(call) ?? 0) + 1);
      const inserts = [...text.matchAll(EVENT_INSERT)].length;
      if (inserts !== (EVENT_INSERTS[rel] ?? 0))
        problems.push(`${rel}: ${inserts} statements write events`);
      for (const call of ledgerWritesWithoutList(rel, text))
        found.set(call, (found.get(call) ?? 0) + 1);
    }
    for (const call of new Set([...found.keys(), ...Object.keys(WITHOUT_LIST)])) {
      const [count, known] = [found.get(call) ?? 0, WITHOUT_LIST[call]?.[0] ?? 0];
      if (count !== known) problems.push(`${call}: ${count} without the list, known ${known}`);
    }
    for (const call of new Set([...sometimes.keys(), ...Object.keys(LIST_ON_A_CONDITION)])) {
      const [count, known] = [sometimes.get(call) ?? 0, LIST_ON_A_CONDITION[call]?.[0] ?? 0];
      if (count !== known)
        problems.push(`${call}: ${count} take the list on a condition, known ${known}`);
    }
    return problems;
  }

  test("every single ledger write takes the list, or says why it needs none (ejsx.81)", () => {
    expect(ledgerWriteProblems(shippedSources())).toEqual([]);
  });

  test("PLANTED: one more writer, or one that no longer takes the list, is found (ejsx.81)", () => {
    const shipped = shippedSources();
    const known = new Map<string, readonly string[]>();
    /** What a change of one file adds to its calls without the list. */
    const planted = (rel: string, change: (text: string) => string) => {
      const before = shipped.get(rel) ?? "";
      const after = change(before);
      expect(after, rel).not.toBe(before);
      const were = known.get(rel) ?? ledgerWritesWithoutList(rel, before);
      known.set(rel, were);
      const now = ledgerWritesWithoutList(rel, after);
      for (const call of were) now.splice(now.indexOf(call), 1);
      return now;
    };
    const writer = '\nawait writeLedgerEvent(db, { eventType: "problem.noted" }, plan, {}, {});';
    for (const rel of [
      "src/problems/access-actions.ts",
      "src/problems/lifecycle-ledger.ts",
      "src/problems/router.ts",
      "src/sessions/router-core.ts",
    ])
      expect(planted(rel, (text) => text + writer)).toEqual([`${rel} | problem.noted`]);

    // Each use of the list, one after the other.
    const uses = [...shipped].flatMap(([rel, text]) =>
      rel === "src/screening/ingress.ts"
        ? []
        : [...text.matchAll(/\b(?:sponsorS|s)creeningPublicationStatements\(/g)].map(
            ({ index }) => [rel, index] as const,
          ),
    );
    expect(uses.length).toBeGreaterThanOrEqual(10);
    for (const [rel, index] of uses) {
      const removed = planted(rel, (text) => `${text.slice(0, index)}no${text.slice(index)}`);
      expect(removed, `${rel} at ${index}`).toHaveLength(1);
    }
    const core = "src/sessions/router-core.ts";
    // A writer that no longer gives the shared companion what the screen said.
    for (const [after, call] of [
      ['eventType: "object.retracted"', "object.retracted"],
      ["function screenedSimpleCommand(", COMPANION],
    ] as const)
      expect(
        planted(core, (text) => {
          const at = text.indexOf("          screening,\n", text.indexOf(after));
          return text.slice(0, at) + text.slice(at).replace("          screening,\n", "");
        }),
      ).toEqual([`${core} | ${call}`]);
    expect(
      ledgerWriteProblems(new Map([["src/example.ts", "db.prepare(`INSERT INTO events (id)`)"]])),
    ).toContain("src/example.ts: 1 statements write events");
  });

  test("PLANTED: a writer that can go without the list is found (ejsx.81)", () => {
    const shipped = shippedSources();
    const planted = (rel: string, change: (text: string) => string) => {
      const before = shipped.get(rel) ?? "";
      const after = change(before);
      expect(after, rel).not.toBe(before);
      return ledgerWriteProblems(new Map(shipped).set(rel, after));
    };
    const ledger = "src/krater/krater.ts";
    const actions = "src/problems/access-actions.ts";
    const core = "src/sessions/router-core.ts";
    // A ninth ledger function, made of parts that are there.
    const ninth =
      "async function noteEvent(db, one) { await prepareLedgerEventStatements(db, one); }";
    for (const line of [
      `export ${ninth}`,
      `${ninth}\nexport { noteEvent as note };`,
      "export const noteEvent = async (db, one) => writeLedgerEvent(db, one);",
    ])
      expect(
        planted(ledger, (text) => `${text}\n${line}`).filter((one) => one.includes("unknown here")),
        line,
      ).toEqual([`${ledger}: noteEvent writes events, unknown here`]);
    for (const table of ["main.events", '"main"."events"', "[events]"])
      expect(planted(actions, (text) => `${text}\nrun(\`INSERT INTO ${table} (id)\`);`)).toEqual([
        `${actions}: 1 statements write events`,
      ]);
    // A companion that names the field and has no screen in it.
    const write = (companion: string) =>
      `\nawait writeLedgerEvent(db, { eventType: "problem.noted" }, plan, {}, atomicLedgerReplayCompanion({ ${companion} }));`;
    for (const companion of [
      'scope: "evidence", screening: undefined',
      'scope: "evidence", screening: void 0',
      'scope: "reanchor", screening',
      'scope: "answer_question", screening: none',
    ])
      expect(
        planted(core, (text) => text + write(companion)),
        companion,
      ).toEqual([`${core} | problem.noted: 1 without the list, known 0`]);
    expect(planted(core, (text) => text + write('scope: "evidence", screening'))).toEqual([]);
    // A list behind a condition.
    const list = "screeningPublicationStatements(db, screened, id, session, digest)";
    for (const statements of [
      `() => screened ? ${list} : []`,
      `() => [...(screened && ${list})]`,
      `() => { if (screened) return ${list}; return []; }`,
      `() => { if (!screened) return []; return ${list}; }`,
      `() => { const all = []; if (screened) all.push(...${list}); return all; }`,
    ])
      expect(
        planted(
          actions,
          (text) =>
            `${text}\nawait writeLedgerEvent(db, { eventType: "problem.noted" }, { after: ${statements} });`,
        ),
        statements,
      ).toEqual([`${actions} | problem.noted: 1 take the list on a condition, known 0`]);
    // A list that is made and then goes nowhere.
    const noted = (statements: string) =>
      planted(
        actions,
        (text) =>
          `${text}\nawait writeLedgerEvent(db, { eventType: "problem.noted" }, { after: ${statements} });`,
      );
    for (const statements of [
      `() => { ${list}; return []; }`,
      `() => { (${list}); return []; }`,
      `() => { void ${list}; return []; }`,
      `async () => { await ${list}; return []; }`,
      `() => { const taken = ${list}; return []; }`,
      `() => { const taken = ${list}; taken; return []; }`,
    ])
      expect(noted(statements), statements).toEqual([
        `${actions} | problem.noted: 1 without the list, known 0`,
      ]);
    for (const statements of [
      `() => ${list}`,
      `() => { const taken = ${list}; return taken; }`,
      `() => { const all = []; all.push(...${list}); return all; }`,
    ])
      expect(noted(statements), statements).toEqual([]);
    // The same for the shared companion.
    const shared = 'atomicLedgerReplayCompanion({ scope: "evidence", screening })';
    for (const companion of [`screening ? ${shared} : plain`, `(screening && ${shared}) || plain`])
      expect(
        planted(
          core,
          (text) =>
            `${text}\nawait writeLedgerEvent(db, { eventType: "problem.noted" }, plan, {}, ${companion});`,
        ),
        companion,
      ).toEqual([`${core} | problem.noted: 1 take the list on a condition, known 0`]);
    // One more way out of the shared command.
    const plain = "if (reservation.free) return { ...prepared.command, companion: plain };";
    const [start] = [
      ...(shipped.get(core) ?? "").matchAll(
        /const createdAt = [^\n]*\n(?=\s+return \{\n\s+\.\.\.prepared\.command,)/g,
      ),
    ];
    expect(
      planted(
        core,
        (text) => `${text.slice(0, start?.index)}${plain}\n${text.slice(start?.index)}`,
      ),
    ).toEqual([`${core} | a return of ${COMMAND}: 1 take the list on a condition, known 0`]);
    // The type of the companion lets a screen be missing in one place, for those kinds only.
    const text = shipped.get(core) ?? "";
    const optional = [...text.matchAll(/screening\?: undefined;/g)];
    expect(optional).toHaveLength(1);
    const scopes = text.slice(0, optional[0]?.index).split("readonly scope:").at(-1) ?? "";
    const kinds = [...scopes.slice(0, scopes.indexOf(";")).matchAll(/"(\w+)"/g)];
    expect(kinds.map(([, kind]) => kind)).toEqual(WITHOUT_TEXT);
  });

  test("PLANTED: a ledger function under another name is found (ejsx.81)", () => {
    const shipped = shippedSources();
    const actions = "src/problems/access-actions.ts";
    const base = shipped.get(actions) ?? "";
    for (const [name, line] of [
      ["writeLedgerEvent", "const append = options.append ?? writeLedgerEvent;"],
      [
        "writeLedgerEvent",
        'import { writeLedgerEvent as appendEvent } from "../krater/krater.ts";',
      ],
      ["writeLedgerEvent", 'export { writeLedgerEvent } from "../krater/krater.ts";'],
      ["writeLedgerEvent", "const tools = { append: writeLedgerEvent };"],
      ["writeLedgerEvent", "const tools = { writeLedgerEvent };"],
      ["writeLedgerEvent", "await krater.writeLedgerEvent.call(null, db, event);"],
      ["writeLedgerEvent", 'await krater["writeLedgerEvent"](db, event);'],
      ["writeClaim", 'const { writeClaim } = await import("../krater/krater.ts");'],
      ["writeLedger", "const append = options.writeLedger;"],
      ["writeLedger", "const { writeLedger: append } = options;"],
      ["writeLedger", "const tools = { writeLedger: options.append };"],
    ] as const)
      expect(ledgerWritesRenamed(actions, `${base}\n${line}`), line).toEqual([
        `${actions}: names ${name} without a call: ${line}`,
      ]);
    // As an option with another name it is a call without the list.
    expect(
      ledgerWritesWithoutList(actions, "use({ append: (db, one) => writeLedgerEvent(db, one) });"),
    ).toEqual([`${actions} | writeLedgerEvent`]);
  });

  test("PLANTED: a member of a batch beside the shared command is found (ejsx.81)", () => {
    const core = "src/sessions/router-core.ts";
    const text = shippedSources().get(core) ?? "";
    const members = [...text.matchAll(/\bcommands\.push\(\{\s*\.\.\.screenedSimpleCommand\(/g)];
    expect(members).toHaveLength(2);
    expect(batchMembersWithoutList(core, text)).toEqual([]);
    for (const { index, 0: member } of members) {
      const rest = text.slice(index + member.length);
      const other = member.replace("screenedSimpleCommand", "deadEndCommand");
      expect(batchMembersWithoutList(core, text.slice(0, index) + other + rest)).toEqual([
        `${core}: a member of a batch is no command of screenedSimpleCommand`,
      ]);
      const more = `if (action === "dead-end") commands.push(deadEndCommand());\n`;
      expect(batchMembersWithoutList(core, text.slice(0, index) + more + member + rest)).toEqual([
        `${core}: a member of a batch is no command of screenedSimpleCommand`,
      ]);
    }
    // The command carries the list in its companion, so nothing after it may replace that.
    const caused =
      /(commands\.push\(\{\s*\.\.\.screenedSimpleCommand\([\s\S]*?\n\s+\),\n)(\s+causedByEventIds,)/g;
    expect([...text.matchAll(caused)]).toHaveLength(1);
    for (const field of ["companion: plain,", "...plain,"])
      expect(batchMembersWithoutList(core, text.replace(caused, `$1${field}\n$2`)), field).toEqual([
        `${core}: a member of a batch replaces the companion of its command`,
      ]);
    expect(
      batchMembersWithoutList(core, text.replace(/(const commands: [\w[\]]+ = )\[\]/, "$1[first]")),
    ).toEqual([`${core}: a batch that does not start empty`]);
    expect(
      batchMembersWithoutList(core, "async () => { await writeLedgerBatch(db, more); }"),
    ).toEqual([`${core}: a batch whose members the census cannot follow`]);
  });

  test("PLANTED: a writer beside the one list of commit-time checks is found (ejsx.81)", () => {
    const planted = (rel: string, change: (text: string) => string) => {
      const files = shippedSources();
      files.set(rel, change(files.get(rel) ?? ""));
      return commitCheckProblems(files);
    };
    expect(
      planted(
        "src/example/writer.ts",
        () => "db.prepare(`INSERT OR IGNORE INTO\n  screening_publications (event_id) VALUES (?)`)",
      ),
    ).toEqual(["src/example/writer.ts: 1 statements write screening_publications"]);
    expect(planted("src/example/writer.ts", () => "screeningDecisionGuardStatement(db)")).toEqual([
      "src/example/writer.ts: takes screeningDecisionGuardStatement alone",
    ]);
    expect(
      planted("src/problems/lifecycle-ledger.ts", (text) =>
        text.replace("...sponsorScreeningPublicationStatements(", "...noStatements("),
      ),
    ).toEqual(["src/problems/lifecycle-ledger.ts: publishes without the list"]);
    expect(
      planted("src/screening/ingress.ts", (text) =>
        text.replace("screeningDecisionGuardStatement(db, screened, eventId),", ""),
      ),
    ).toEqual(["src/screening/ingress.ts: the list lacks screeningDecisionGuardStatement"]);
  });
});
