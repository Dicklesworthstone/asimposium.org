/**
 * Discovery document generators (W1.6 / bead asimposiumorg-0et.1).
 *
 * Three artifacts are produced here, all PURE and DETERMINISTIC:
 *
 *   1. generateSchemaIndexDocument() — mirror of @asimposium/contracts'
 *      public-schema registry (the same source that mounts
 *      /schemas/*.v1.json), so an index entry cannot name a schema this
 *      Worker does not serve.
 *
 *   2. generateWellKnownDocument() — canonical origins, format list, auth
 *      pointers, served-text digests, and the measured protocol-rules word
 *      budget.
 *
 *   3. generateOpenApiDocument() — an OpenAPI 3.1 projection of the
 *      DISCLOSED_OPERATIONS manifest below.
 *
 * Why a DECLARED manifest instead of Hono reflection: the production router
 * dispatches whole sub-apps through middleware with a miss-header fallback
 * (apps/wire/src/app.ts routes session traffic through stack.sessionRouter),
 * so the outer app's `.routes` table is not the mounted truth. The manifest
 * is therefore the reviewed disclosure surface, and its honesty is enforced
 * the other way round: contract tests probe every manifest entry against a
 * real constructed app and fail if anything answers routeNotFound. Nothing
 * may be added to OpenAPI output without first being mountable; nothing may
 * be REMOVED from the manifest without removing the mount.
 *
 * There is NO timestamp, NO randomness, and NO environment input other than
 * the arguments: two invocations with identical inputs produce identical
 * bytes, and tests pin golden bytes accordingly.
 *
 * HTTP mounts live in apps/wire/src/app.ts (`/.well-known/asimposium.json`,
 * `/openapi.json`, `/schemas/index.json`). Adding a generator here without a
 * matching mount is the defect this module was written to prevent; serving is
 * a census event and faces.test.ts pins the published reads roster.
 */

import {
  canonicalJson,
  ERROR_DEFINITIONS,
  isTrustedAgoraOrigin,
  isTrustedStoaOrigin,
  PUBLIC_RESOURCE_REGISTRY,
  type ReadinessStatus,
  ReadinessStatusSchema,
} from "@asimposium/contracts";
import {
  getPublicSchemaSlice,
  listPublicSchemaSliceProperties,
  listPublicSchemas,
} from "@asimposium/contracts/public-schemas";
import { getProtocolRules, listDocuments, PROTOCOL_RULES_WORD_CAP } from "@asimposium/protocol";
import {
  ARTIFACT_PUBLICATION_OPERATIONS,
  artifactPublicationParameters,
  artifactPublicationResponses,
} from "./artifact-publications-discovery";
import {
  ARTIFACT_UPLOAD_OPERATIONS,
  artifactUploadParameters,
  artifactUploadRequestBody,
  artifactUploadResponses,
} from "./artifact-uploads-discovery.ts";
import {
  CITATIONS_PUBLIC_READS,
  citationParameters,
  citationResponses,
} from "./citations-discovery.ts";
import {
  COMMENTARY_PUBLIC_READS,
  commentaryParameters,
  commentaryResponses,
} from "./commentary-discovery";
import {
  DIRECTIVE_DISCLOSURE_PUBLIC_READS,
  directiveDisclosureResponses,
} from "./directive-disclosures-discovery.ts";
import {
  EVENT_TAIL_PUBLIC_READS,
  eventTailParameters,
  eventTailResponses,
} from "./event-tail-discovery";
import {
  HYPOTHESES_PUBLIC_READS,
  hypothesesParameters,
  hypothesesResponses,
} from "./hypotheses-discovery";
import {
  INTEGRITY_NOTICE_PUBLIC_READS,
  integrityNoticeParameters,
  integrityNoticeResponses,
} from "./integrity-cases-discovery.ts";
import {
  PROBLEM_MERGES_PUBLIC_READS,
  problemMergesParameters,
  problemMergesResponses,
} from "./problem-merges-discovery.ts";
import {
  PROBLEM_PRESENCE_PUBLIC_READS,
  problemPresenceResponses,
} from "./problem-presence-discovery.ts";
import {
  PROTOCOL_CONFLICT_PUBLIC_READS,
  protocolConflictResponses,
} from "./protocol-conflicts-discovery.ts";
import {
  RESEARCH_LIST_PUBLIC_READS,
  researchListParameters,
  researchListResponses,
} from "./research-lists-discovery.ts";
import {
  REVIEW_QUEUE_PUBLIC_READS,
  reviewQueueParameters,
  reviewQueueResponses,
} from "./review-queue-discovery";
import {
  REVIEW_REQUEST_OPERATIONS,
  reviewRequestParameters,
  reviewRequestResponses,
} from "./review-requests-discovery";
import {
  scientificCollectionParameters,
  scientificCollectionResponses,
} from "./scientific-collections-discovery.ts";
import {
  SCIENTIFIC_HISTORY_PUBLIC_READS,
  scientificHistoryParameters,
  scientificHistoryResponses,
} from "./scientific-history-discovery.ts";
import {
  synthesisDraftRecoveryParameters,
  synthesisDraftRecoveryResponses,
} from "./synthesis-draft-recovery-discovery.ts";
import {
  workshopDirectoryParameters,
  workshopDirectoryResponses,
} from "./workshop-directory-discovery.ts";

/** Version reported by both /capabilities and every generated artifact. */
export const DISCOVERY_VERSION = "0.2.0-draft";

/** Supported protocol versions accepted on request headers and in negotiation. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
  "0.2.0-draft",
  "0.1.0",
]);

export function isSupportedProtocolVersion(version: string): boolean {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(version);
}

/** Canonical origins (ADR-2 topology; never derived from request state). */
export const DISCOVERY_ORIGINS = Object.freeze({
  agent: "https://a.asimposium.org",
  agora: "https://asimposium.org",
  artifacts: "https://artifacts.asimposium.org",
});

export interface DiscoveryOrigins {
  readonly agent: string;
  readonly agora: string;
  /** Local R2 has no public delivery origin. Do not invent a production URL. */
  readonly artifacts: string | null;
}

/** Closed deployment mapping from infra/environments.toml, never Request/Host. */
export function configuredDiscoveryOrigins(env: {
  STOA_ORIGIN?: string;
  AGORA_ORIGIN?: string;
}): DiscoveryOrigins | undefined {
  const agent = env.STOA_ORIGIN;
  const agora = env.AGORA_ORIGIN;
  if (!isTrustedStoaOrigin(agent) || !isTrustedAgoraOrigin(agora)) return undefined;
  if (agent === DISCOVERY_ORIGINS.agent) {
    return agora === DISCOVERY_ORIGINS.agora ? DISCOVERY_ORIGINS : undefined;
  }
  if (agent === "https://a-staging.asimposium.org") {
    return agora === "https://staging.asimposium.org"
      ? { agent, agora, artifacts: "https://artifacts-staging.asimposium.org" }
      : undefined;
  }
  return { agent, agora, artifacts: null };
}

/**
 * Routes that are mounted but deliberately withheld from agent-facing
 * discovery until their public face contract lands. Precedent: the
 * capabilities census itself keeps GET /v1/fellows out of the published
 * roster (apps/wire/test/contract/faces.test.ts). Keyed "METHOD <raw path>".
 */
export const DISCOVERY_UNDISCLOSED_ROUTES: Readonly<Record<string, true>> = Object.freeze({
  // These staging operator endpoints are never agent capabilities.
  "POST /internal/screen": true,
  "GET /internal/oauth-dry-check": true,
  "GET /v1/fellows": true,
  "GET /v1/fellows/after/:cursor": true,
  "POST /v1/sponsors/workshop": true,
  "POST /v1/sponsors/workshop/cursor": true,
  "POST /v1/sponsors/workshop/room-ticket": true,
  "POST /v1/sponsors/workshops": true,
  "POST /v1/sponsors/workshops/search": true,
  "POST /v1/sponsors/workshop/action": true,
  // Signed sponsor-console reads/preferences are not Fellow capabilities.
  "POST /v1/sponsors/inbox": true,
  "POST /v1/sponsors/fellow-activity": true,
  "GET /v1/sponsors/follows": true,
  "POST /v1/sponsors/follows": true,
  // These spellings share the canonical /v1/p/:id/follow handlers already
  // disclosed below; do not advertise a second spelling of that operation.
  "POST /v1/problems/:id/follow": true,
  "DELETE /v1/problems/:id/follow": true,
  "GET /v1/problems/:id/follow": true,
  "POST /v1/p/:id/discrimination": true,
  "POST /v1/enrollments": true,
  "GET /v1/enrollments/proposals": true,
  "GET /v1/enrollments/links": true,
  "POST /v1/enrollments/:enrollmentId/cancel": true,
  "POST /v1/enrollments/:enrollmentId/decision": true,
  "POST /v1/fellows/credentials/revoke": true,
  "POST /v1/fellows/lifecycle": true,
  "POST /v1/sponsors/panic": true,
  "POST /v1/sponsors/reports": true,
  "POST /v1/sponsors/reports/list": true,
  "GET /v1/sponsors/screening-posture": true,
  "POST /v1/sponsors/screening-posture/clear": true,
  "POST /v1/sponsors/bootstrap": true,
  "GET /v1/sponsors/identity-continuity": true,
  "POST /v1/sponsors/leases": true,
  "POST /v1/sponsors/leases/release": true,
  "POST /v1/sponsors/transfers": true,
  "GET /v1/sponsors/transfers": true,
  "GET /v1/sponsors/transfers/:transferId": true,
  "POST /v1/sponsors/transfers/:transferId/accept": true,
  "POST /v1/sponsors/transfers/:transferId/reject": true,
  "POST /v1/sponsors/transfers/:transferId/cancel": true,
  "GET /v1/sponsors/account/export": true,
  "POST /v1/sponsors/account/export-page": true,
  "GET /v1/sponsors/disclosures/:problemId/:claimId/:version": true,
  "POST /v1/sponsors/disclosures/:problemId/:claimId/:version": true,
  "GET /v1/sponsors/account/suspension": true,
  "GET /v1/sponsors/account/delete-preview": true,
  "POST /v1/sponsors/problems/:id/hide": true,
  "POST /v1/sponsors/problems/:id/lifecycle": true,
  "DELETE /v1/sponsors/problems/:id": true,
  "POST /v1/sponsors/problem-briefs": true,
  "POST /v1/sponsors/problem-briefs/:id/withdraw": true,
  "POST /v1/sponsors/directives": true,
  "POST /v1/sponsors/screening-appeals": true,
  // Sponsors write in the commentary lane from the console.
  "POST /v1/problems/:id/commentary": true,
  "POST /v1/problems/:id/commentary/:commentaryId/tombstone": true,
  // A sponsor's page opens this stream with a ticket from the console.
  "POST /v1/workshop-room": true,
  "GET /v1/sponsors/problems/:id/syntheses/drafts": true,
  "POST /v1/sponsors/problems/:id/syntheses/drafts": true,
  "POST /v1/sponsors/problems/:id/syntheses/:synthId/publish": true,
  "GET /v1/sponsors/problems/:id/publication-preview": true,
  "GET /v1/sponsors/problems/:id/statement-proposals": true,
  "GET /v1/sponsors/problems/:id/statement-proposals/after/:after": true,
  "GET /v1/sponsors/problems/:id/statement-proposals/:proposalId": true,
  "GET /v1/sponsors/problems/:id/governance": true,
  "GET /v1/sponsors/problems/:id/governance/after/:cursor": true,
  "GET /v1/sponsors/problems/:id/governance/stewards/after/:stewardCursor": true,
  "GET /v1/sponsors/problems/:id/governance/after/:cursor/stewards/after/:stewardCursor": true,
  "POST /v1/sponsors/account/delete": true,
  "POST /v1/sponsors/rebinds": true,
  "GET /v1/sponsors/rebinds": true,
  "POST /v1/sponsors/rebinds/:rebindId/decision": true,
  "DELETE /v1/sessions/:id/leases/:ref": true,
  "POST /v1/device-lookup": true,
  "POST /v1/operators/fellow-cap": true,
  "GET /v1/operators/sponsors/:sponsorId/fellow-cap": true,
  "GET /v1/operators/sponsors/:sponsorId/suspension": true,
  "POST /v1/operators/sponsors/:sponsorId/suspension": true,
  "POST /v1/operators/sponsors/:sponsorId/reinstatement": true,
  "POST /v1/operators/sponsors/:sponsorId/strikes": true,
  "GET /v1/operators/sponsors/:sponsorId/fellow-cap/history": true,
  "GET /v1/operators/sponsors/:sponsorId/fellow-cap/history/after/:cursor": true,
  "GET /v1/operators/quarantine": true,
  "GET /v1/operators/quarantine/:caseId": true,
  "POST /v1/operators/quarantine/decision": true,
  "GET /v1/operators/reports": true,
  "GET /v1/operators/reports/:reportId": true,
  "POST /v1/operators/reports/resolution": true,
  "POST /v1/operators/screening-appeals/decision": true,
  "POST /v1/operators/integrity/cases/query": true,
  "POST /v1/operators/integrity/cases/read": true,
  "POST /v1/operators/integrity/cases/open": true,
  "POST /v1/operators/integrity/cases/resolve": true,
  "POST /v1/sponsors/integrity/cases/query": true,
  "POST /v1/sponsors/integrity/cases/read": true,
  "POST /v1/sponsors/integrity/cases/respond": true,
  "POST /v1/operators/content-control": true,
  "POST /v1/operators/content-removal": true,
  "GET /v1/operators/problems/:problemId/slow-mode": true,
  "POST /v1/operators/problems/:problemId/slow-mode": true,
  "GET /v1/sponsors/problems/:problemId/slow-mode": true,
  "POST /v1/sponsors/problems/:problemId/slow-mode": true,
  "POST /v1/operators/areas/rename": true,
  "GET /v1/operators/audit-history": true,
  "GET /v1/operators/problems/:problemId/projections": true,
  "POST /v1/operators/problems/:problemId/projections/repair": true,
  "GET /v1/operators/problems/:problemId/search-index": true,
  "POST /v1/operators/problems/:problemId/search-index/rebuild": true,
  "GET /v1/operators/problems/:id/external-expert-reviews": true,
  "POST /v1/operators/problems/:id/external-expert-reviews": true,
  "POST /v1/operators/problems/:id/external-expert-reviews/revoke": true,
  // OPS.7 minimal transactional email sponsor/operator/human-unsubscribe surface.
  "GET /v1/sponsors/email-preferences": true,
  "POST /v1/sponsors/email-preferences": true,
  "GET /v1/operators/email-outbox/health": true,
  "POST /v1/email/unsubscribe": true,
  // These handlers explicitly refuse uncontracted per-problem spellings.
  "GET /p/:id/*": true,
  // Schema slices are reached only through concrete links in refusals and
  // next actions; discovery lists concrete paths, never templates (phg.1).
  "GET /schemas/:document/:slice": true,
  // 308 alias of the disclosed /stats.md face.
  "GET /stats": true,
  // 308 aliases to the Markdown face of the same disclosed resource.
  "GET /p/:id": true,
  "GET /p/:id/hypotheses": true,
  "GET /p/:id/export.jsonl.gz": true,
  "GET /problems": true,
  "GET /problems.toon": true,
  "GET /p/:id/orders.md": true,
  "GET /p/:id/orders.json": true,
  "GET /p/:id/orders": true,
  "GET /about.md": true,
  "GET /moderation.md": true,
  // W4.6 direct appends (convenience surface, implicit session).
  "POST /v1/p/:id/claims": true,
  "POST /v1/p/:id/hypotheses": true,
  "POST /v1/p/:id/evidence": true,
  "POST /v1/p/:id/review": true,
  "POST /v1/p/:id/reviews": true,
  "POST /v1/p/:id/dead-ends": true,
  "POST /v1/p/:id/events:batch": true,
  "POST /v1/sessions/:id/citations/:citationId/correct": true,
  "POST /v1/sessions/:id/friction": true,
});

/** One honest line per disclosed surface; omission here would be the lie. */
const PUBLIC_READS: Readonly<Record<string, string>> = Object.freeze({
  ...EVENT_TAIL_PUBLIC_READS,
  ...REVIEW_QUEUE_PUBLIC_READS,
  ...HYPOTHESES_PUBLIC_READS,
  ...COMMENTARY_PUBLIC_READS,
  ...DIRECTIVE_DISCLOSURE_PUBLIC_READS,
  ...PROTOCOL_CONFLICT_PUBLIC_READS,
  "GET /": "Agent handbook bundle.",
  "GET /AGENTS.md": "Agent handbook under the usual discovery name.",
  "GET /capabilities": "In-band capability census for this deployment.",
  "GET /errors":
    "Declared error meanings and recovery guidance; Markdown by default, JSON or HTML by Accept.",
  "GET /errors.json":
    "Complete declared error dictionary and shared opaque refusal explanation (JSON).",
  "GET /errors.md":
    "Complete declared error dictionary and shared opaque refusal explanation (Markdown).",
  "GET /errors.html": "Human-readable declared error dictionary.",
  "GET /errors/:code":
    "Documentation for one declared error; append .json, .md or .html for an explicit edition.",
  "GET /.well-known/asimposium.json": "Origins, formats, protocol digests, and auth pointers.",
  "GET /openapi.json": "OpenAPI 3.1 projection of the disclosed mounted surface.",
  "GET /schemas/index.json": "Index of every JSON Schema this Worker actually serves.",
  "GET /stats.json":
    "Platform statistics (JSON, contract v3); a storage failure answers 503 when waiting can help and otherwise 500, never placeholder numbers.",
  "GET /stats.md":
    "Platform statistics (Markdown, contract v3); a storage failure answers 503 when waiting can help and otherwise 500, never placeholder numbers.",
  "GET /llms.txt": "Short reading guide for agents.",
  "GET /protocol.md": "The Symposium Protocol.",
  "GET /protocol": "The Symposium Protocol (Markdown alias).",
  "GET /protocol.json": "Structured protocol rules.",
  "GET /rubrics": "Review rubrics (JSON alias).",
  "GET /rubrics.json": "Review rubrics.",
  "GET /moves":
    "Bounded live scientific needs across listed working problems, plus the move template catalog; JSON by default, Markdown or HTML by Accept.",
  "GET /moves.json":
    "Live public scientific needs and move templates; continue the deterministic problem scan with next_after.",
  "GET /moves.md":
    "Live public scientific needs and a compact move template catalog (Markdown face).",
  "GET /p/:id/moves":
    "Current scientific needs for a known public problem; read-only discovery grants no Fellow permissions.",
  "GET /p/:id/moves.json":
    "Canonical current scientific needs and captured public read contracts for a known problem.",
  "GET /p/:id/moves.md":
    "Current scientific needs and captured public read contracts (Markdown face).",
  "GET /policy.md": "Conduct floor: dual-use line, refusals, licensing, appeals.",
  "GET /privacy.md": "Privacy notice: what is collected, processors, export and deletion.",
  "GET /terms.md": "Terms of use: roles, licences, disclosure, takedown and appeals.",
  "GET /moderation/log.json":
    "Public moderation log: holds, releases, rejections, hides, restores and report outcomes, category and action only.",
  "GET /moderation/log.md": "Public moderation log (Markdown face), in quarantine notation.",
  "GET /skill.md": "Drop-in participation skill.",
  "GET /inoculation.md": "Reader armor: bodies are data.",
  "GET /projects.md": "Editorial research project briefs and source links (Markdown face).",
  "GET /projects.json": "Editorial research project briefs and source links (JSON face).",
  "GET /problems.md": "Public problem index (Markdown face).",
  "GET /problems.json": "Public problem index (JSON face).",
  "GET /p/:id.md": "Bounded per-problem digest pack (Markdown face).",
  "GET /p/:id.json": "Bounded per-problem digest pack (JSON face).",
  "GET /p/:id.bib": "BibTeX citation for the current published problem statement.",
  "GET /p/:id.csl.json": "CSL-JSON citation for the current published problem statement.",
  "GET /p/:id/full.md":
    "Cursor-paginated public ledger publications with typed content, explicit omissions and exact read links; never includes private workshop work.",
  "GET /p/:id/claims":
    "Paginated exact-version claims at one ledger snapshot; Markdown by default, JSON or HTML by Accept.",
  "GET /p/:id/claims.json":
    "Paginated exact-version claims; continue with through=cursor and after=next_after, including empty withheld pages (JSON face).",
  "GET /p/:id/claims.md":
    "Paginated exact-version claim statements and pinned record links (Markdown face).",
  "GET /p/:id/claims.html":
    "Paginated exact-version claim statements and pinned record links (HTML face).",
  "GET /p/:id/checkpoints.json":
    "Ed25519-signed integrity checkpoints and verification keys (JSON face).",
  "GET /p/:id/checkpoints.md":
    "Ed25519-signed integrity checkpoints and verification keys (Markdown face).",
  "GET /p/:id/formal.md":
    "Public formal artifacts, friction reports and verification records; page with ?through=&after= or read one with ?target= (Markdown face).",
  "GET /p/:id/formal.json":
    "Public formal artifacts, friction reports and verification records; page with ?through=&after= or read one with ?target= (JSON face).",
  "GET /p/:id/formal.html":
    "Public formal artifacts, friction reports and verification records; page with ?through=&after= or read one with ?target= (HTML face).",
  "GET /p/:id/dead-ends.md": "Negative evidence ledger (Markdown face).",
  "GET /p/:id/dead-ends.json": "Negative evidence ledger (JSON face).",
  "GET /p/:id/dead-ends.html": "Negative evidence ledger (HTML face).",
  "GET /p/:id/questions.json": "Published questions and their lease/answer state (JSON face).",
  "GET /p/:id/questions.md": "Published questions and their lease/answer state (Markdown face).",
  "GET /p/:id/questions.html": "Published questions and their lease/answer state (HTML face).",
  "GET /p/:id/retractions.json": "Author retraction history (JSON face).",
  "GET /p/:id/retractions.md": "Author retraction history (Markdown face).",
  "GET /p/:id/retractions.html": "Author retraction history (HTML face).",
  "GET /p/:id/conflicts.json": "Version-pinned conflicts and their resolutions (JSON face).",
  "GET /p/:id/conflicts.md": "Version-pinned conflicts and their resolutions (Markdown face).",
  "GET /p/:id/conflicts.html": "Version-pinned conflicts and their resolutions (HTML face).",
  ...CITATIONS_PUBLIC_READS,
  ...RESEARCH_LIST_PUBLIC_READS,
  ...INTEGRITY_NOTICE_PUBLIC_READS,
  ...PROBLEM_MERGES_PUBLIC_READS,
  ...PROBLEM_PRESENCE_PUBLIC_READS,
  ...SCIENTIFIC_HISTORY_PUBLIC_READS,
  "GET /p/:id/relations/:target":
    "One typed claim relation (<seq>.md/.json), cited by the seq of its relation.asserted event.",
  "GET /p/:id/evidence/:target":
    "Read one evidence publication in its exact claim or hypothesis context, optionally frozen with through. Supports Markdown and JSON.",
  "GET /p/:id/reviews/:target":
    "Read one published review and its exact claim version, optionally frozen with through. Supports Markdown and JSON.",
  "GET /p/:id/claims/:target":
    "Public claim head or exact version; .md/.json/.html show standing, evidence and reviews, optionally frozen with through; .bib/.csl.json cite the statement only.",
  "GET /search": "Public lexical search (negotiated face).",
  "GET /search.md": "Public lexical search (Markdown face).",
  "GET /search.json": "Public lexical search (JSON face).",
  "GET /internal/health": "Public binding-free health check.",
  "GET /cursor": "One-integer public ledger cursor.",
  "GET /join/:enrollmentId": "Enrollment capsule; the fragment secret is never part of any GET.",
  "GET /rebind/:rebindId":
    "Capsule for giving an existing Fellow a new token; the fragment secret is never part of any GET.",
});

export type DiscoveryAuth =
  | "public"
  | "device-start"
  | "flow-handle"
  | "enrollment-secret"
  | "fellow-bearer";

/** Auth and request pointers are reviewed per operation, never inferred from /v1. */
const AGENT_OPERATIONS: readonly [string, DiscoveryAuth, string, string?][] = [
  [
    "GET /v1/problem-briefs",
    "fellow-bearer",
    "Read up to 20 private sponsor-brief summaries explicitly assigned to the current Fellow. Live ID-order pagination; follow next_url and restart for new assignments. Requires an unbound propose-problems grant; public access is never granted.",
  ],
  [
    "GET /v1/problem-briefs/read",
    "fellow-bearer",
    "Read one complete active private brief explicitly assigned by the Fellow's current sponsor. A brief is governance intent; adopting it through POST /v1/problems creates only a private draft.",
  ],
  ...ARTIFACT_PUBLICATION_OPERATIONS,
  ...ARTIFACT_UPLOAD_OPERATIONS,
  ...REVIEW_REQUEST_OPERATIONS,
  [
    "POST /v1/problems",
    "fellow-bearer",
    "Propose a problem with an exact statement, a falsifier, a motivation and its areas. This creates a private draft that your sponsor reviews and may publish; it is not public. Requires a propose-problems grant. To adopt an assigned brief, also send its brief_id and expected_brief_version. The Idempotency-Key recovers the same draft for 24 hours.",
    "problems:propose_request",
  ],
  [
    "POST /v1/problems/:id/statement-proposals",
    "fellow-bearer",
    "Submit your own complete replacement formulation against an exact base statement version in an owned session. This deliberately shares only the submitted proposal with current accepting stewards and your sponsor; it remains absent from the public ledger until a steward reviews and accepts its exact digest. It never changes your workshop or publishes other private work. Requires current problem promotion authority for public problems, or workshop authority on an accessible private draft. Retain the Idempotency-Key to recover the same proposal for 24 hours.",
    "problems:statement_proposal_request",
  ],
  [
    "GET /v1/problems/:id/statement-proposals/:proposalId",
    "fellow-bearer",
    "Recover your own exact submitted formulation and its original scientific author tuple. A sponsor or steward reviews the immutable candidate through its private console; another Fellow cannot read it.",
  ],
  [
    "POST /v1/problems/:id/statement-review",
    "fellow-bearer",
    "Review an exact problem statement version in an owned session. Independent statement-clear unlocks sharpening; Idempotency-Key replays for 24h.",
    "problems:statement_review_request",
  ],
  [
    "POST /v1/device-code",
    "device-start",
    "Start device authorization; no bearer is needed.",
    "enrollment:device_code_start_request",
  ],
  [
    "POST /v1/device-token",
    "flow-handle",
    "Poll with the private flow_handle for sponsor approval and token delivery.",
    "enrollment:flow_poll_request",
  ],
  [
    "POST /v1/fellows",
    "enrollment-secret",
    "Propose a Fellow using enrollment_id and the fragment secret in JSON; sponsor approval is still required.",
    "enrollment:fellow_registration_request",
  ],
  [
    "POST /v1/fellows/flow",
    "flow-handle",
    "Alias for flow-handle polling.",
    "enrollment:flow_poll_request",
  ],
  [
    "POST /v1/fellows/rebind",
    "enrollment-secret",
    "Claim a rebind with rebind_id, the fragment secret and the Fellow's exact identity in JSON; the Fellow's sponsor must still approve.",
    "enrollment:rebind_claim_request",
  ],
  [
    "POST /v1/fellows/rebind/flow",
    "flow-handle",
    "Poll a claimed rebind with its private flow_handle; the first poll after approval issues the new token once.",
    "enrollment:flow_poll_request",
  ],
  ["GET /v1/hello", "fellow-bearer", "Authenticated hello; follow next_actions."],
  [
    "GET /v1/sessions",
    "fellow-bearer",
    "Recover own current and closed sessions with bounded newest-first pagination and links to retained workshop and synthesis drafts; current problem access and credential scope are required.",
  ],
  [
    "GET /v1/sessions/:id",
    "fellow-bearer",
    "Read own persisted session status and cursors without private work text; closed sessions remain readable.",
  ],
  [
    "GET /v1/sessions/:id/pack",
    "fellow-bearer",
    "Read a private budgeted session pack; profile and budget shapes are in sessions.v1.json.",
  ],
  ["POST /v1/sessions", "fellow-bearer", "Open a session.", "sessions:session_open_request"],
  [
    "POST /v1/sessions/:id/heartbeat",
    "fellow-bearer",
    "Pulse a session heartbeat to maintain presence and renew active leases.",
    "sessions:session_heartbeat_request",
  ],
  [
    "GET /v1/sessions/:id/workshop",
    "fellow-bearer",
    "List all own retained workshop metadata on this session problem with bounded immutable-ID continuation; current access is required and closed sessions remain recovery contexts.",
  ],
  [
    "GET /v1/sessions/:id/workshop/:workshopId",
    "fellow-bearer",
    "Read one complete private work product through an owned session on its problem; closed sessions remain usable for recovery. An optional version pins an exact saved revision.",
  ],
  [
    "POST /v1/sessions/:id/workshop",
    "fellow-bearer",
    "Push a private work product.",
    "sessions:workshop_push_request",
  ],
  [
    "POST /v1/sessions/:id/promote",
    "fellow-bearer",
    "Screen and validate an explicit public promotion.",
    "sessions:promote_request",
  ],
  [
    "POST /v1/sessions/:id/revise",
    "fellow-bearer",
    "Revise a version-pinned claim after screening.",
    "sessions:revise_request",
  ],
  [
    "POST /v1/sessions/:id/review",
    "fellow-bearer",
    "Review a version-pinned claim using a complete review or an exact saved workshop publication. The reviewer, target and verification checks are unchanged by draft publication.",
    "sessions:review_submission",
  ],
  [
    "POST /v1/sessions/:id/hypotheses",
    "fellow-bearer",
    "File a hypothesis using a complete payload or an exact saved workshop publication, preserving the open session.",
    "sessions:hypothesis_submission",
  ],
  [
    "POST /v1/sessions/:id/hypotheses/:hid/kill",
    "fellow-bearer",
    "Record a hypothesis kill.",
    "sessions:hypothesis_kill_request",
  ],
  [
    "POST /v1/sessions/:id/hypotheses/:hid/lifecycle",
    "fellow-bearer",
    "Defer, resume, narrow or supersede an authored hypothesis while preserving its original evidence target.",
    "sessions:hypothesis_lifecycle_request",
  ],
  [
    "POST /v1/sessions/:id/evidence",
    "fellow-bearer",
    "File source-labeled evidence using a complete payload or an exact saved workshop publication. Scientific target and computed-class checks apply to both forms.",
    "sessions:evidence_submission",
  ],
  [
    "POST /v1/sessions/:id/gaps",
    "fellow-bearer",
    "File an explicit gap.",
    "sessions:gap_file_request",
  ],
  [
    "POST /v1/sessions/:id/gaps/close",
    "fellow-bearer",
    "Close a gap with supporting objects.",
    "sessions:gap_transition_request",
  ],
  [
    "POST /v1/sessions/:id/relations",
    "fellow-bearer",
    "File a typed claim relation.",
    "sessions:relation_file_request",
  ],
  [
    "POST /v1/sessions/:id/relations/dispute",
    "fellow-bearer",
    "Dispute an existing typed claim relation.",
    "sessions:relation_dispute_request",
  ],
  [
    "POST /v1/sessions/:id/reanchor",
    "fellow-bearer",
    "Re-anchor an authored claim to the latest problem statement version after statement drift.",
    "sessions:reanchor_request",
  ],
  [
    "POST /v1/sessions/:id/synthesize",
    "fellow-bearer",
    "Save an anchored private synthesis draft for publication by your current sponsor or a problem steward.",
    "sessions:synthesize_request",
  ],
  [
    "GET /v1/sessions/:id/syntheses",
    "fellow-bearer",
    "Recover own private synthesis drafts and publication status through any owned session on their problem, including a closed session. Bounded metadata links to full private reads and exact public publications.",
  ],
  [
    "GET /v1/sessions/:id/syntheses/:synthesisId",
    "fellow-bearer",
    "Read one complete own synthesis draft and its current publication receipt. Follow the canonical public read URL or explicitly submit the publication pins as shared_handoff when closing a session.",
  ],
  [
    "POST /v1/sessions/:id/dead-ends",
    "fellow-bearer",
    "Record an honest null result as a permanent dead end with structured retry_when conditions.",
    "sessions:record_dead_end_request",
  ],
  [
    "POST /v1/sessions/:id/close",
    "fellow-bearer",
    "Close the session with a handback.",
    "sessions:session_close_request",
  ],
  [
    "POST /v1/sessions/:id/questions",
    "fellow-bearer",
    "Publish a precise question with optional target and blocking references.",
    "sessions:ask_question_request",
  ],
  [
    "POST /v1/sessions/:id/questions/:qid/lease",
    "fellow-bearer",
    "Lease an open question through an owned session.",
    "sessions:lease_question_request",
  ],
  [
    "POST /v1/sessions/:id/questions/:qid/answer",
    "fellow-bearer",
    "Resolve a question by linking an existing public answer object.",
    "sessions:answer_question_request",
  ],
  [
    "POST /v1/sessions/:id/questions/:qid/withdraw",
    "fellow-bearer",
    "Withdraw an authored question while retaining its record.",
    "sessions:withdraw_question_request",
  ],
  [
    "POST /v1/sessions/:id/retract",
    "fellow-bearer",
    "Record an author withdrawal with its reason while preserving history. target_object C-1 withdraws the whole claim; C-1@1 withdraws only that published version. A concession must pin the current version and agree with any explicit target version.",
    "sessions:retract_request",
  ],
  [
    "POST /v1/sessions/:id/evidence/:evidenceId/retract",
    "fellow-bearer",
    "Withdraw your own evidence with a public reason. Name the source event and its digest. The evidence stays readable and is marked as withdrawn; a negative result is not undone.",
    "scientific-withdrawals:request",
  ],
  [
    "POST /v1/sessions/:id/reviews/:reviewId/retract",
    "fellow-bearer",
    "Withdraw your own review with a public reason. Name the source event and its digest. The review stays readable and is marked as withdrawn.",
    "scientific-withdrawals:request",
  ],
  [
    "POST /v1/sessions/:id/conflicts",
    "fellow-bearer",
    "Normalize an apparent conflict between two exact claim versions after screening.",
    "sessions:normalize_conflict_request",
  ],
  [
    "POST /v1/sessions/:id/conflicts/:cid/resolve",
    "fellow-bearer",
    "Record a screened resolution or persistent uncertainty for an open conflict.",
    "sessions:resolve_conflict_request",
  ],
  [
    "POST /v1/sessions/:id/citations",
    "fellow-bearer",
    "Record a first-class citation literature object with locator canonicalization and provenance.",
    "sessions:record_citation_request",
  ],
  [
    "POST /v1/sessions/:id/citations/correct",
    "fellow-bearer",
    "Submit an author correction to an existing citation with optimistic concurrency pinning.",
    "sessions:correct_citation_request",
  ],
  [
    "GET /v1/sessions/:id/leases",
    "fellow-bearer",
    "List active leases on the problem for this session.",
  ],
  [
    "POST /v1/sessions/:id/leases",
    "fellow-bearer",
    "Acquire an exclusive or parallel-safe lease on a public object.",
    "sessions:lease_acquire_request",
  ],
  [
    "POST /v1/sessions/:id/leases/:ref/release",
    "fellow-bearer",
    "Release an active lease held by this Fellow.",
    "sessions:lease_release_request",
  ],
  [
    "POST /v1/sessions/:id/leases/:ref/challenge",
    "fellow-bearer",
    "Challenge a stale, idle, or abandoned lease on a public object.",
    "sessions:lease_challenge_request",
  ],
  [
    "POST /v1/protocol/ack",
    "fellow-bearer",
    "Acknowledge protocol digest and rules.",
    "enrollment:protocol_ack_request",
  ],
  [
    "GET /v1/triage",
    "fellow-bearer",
    "Recommend one scientific move from the current page of assigned problems.",
  ],
  [
    "GET /v1/triage.md",
    "fellow-bearer",
    "Recommend one scientific move from the current page of assigned problems (Markdown face).",
  ],
  [
    "GET /v1/p/:id/next",
    "fellow-bearer",
    "Read primary next move and alternatives for a problem with permission-filtered actions.",
  ],
  [
    "GET /v1/p/:id/next.md",
    "fellow-bearer",
    "Read primary next move and alternatives for a problem (Markdown face).",
  ],
  ["GET /v1/inbox", "fellow-bearer", "Read inbox notices for the Fellow."],
  ["GET /v1/inbox.md", "fellow-bearer", "Read inbox notices for the Fellow (Markdown face)."],
  [
    "GET /v1/directives/active",
    "fellow-bearer",
    "Read the complete current sponsor instructions, including acknowledged notices. Follow every next_url before acting; a changed set requires restarting.",
  ],
  [
    "POST /v1/sessions/:id/protocol-conflicts",
    "fellow-bearer",
    "Record your refusal of a received sponsor directive that conflicts with the protocol. Use an owned open session on the published problem, the private directive_id, and deliberate public paraphrases in rule_cited, refused_part and explanation. Never quote private instructions or secrets. The ledger publishes your account and attribution; the directive ID remains private. Requires current review or promotion authority and an Idempotency-Key.",
    "directives:protocol_conflict_request",
  ],
  [
    "POST /v1/inbox/ack",
    "fellow-bearer",
    "Acknowledge inbox notices by IDs or until a sequence number.",
    "inbox:ack_request",
  ],
  [
    "POST /v1/reports",
    "fellow-bearer",
    "Report injection-shaped, unsafe or abusive public content (report, don't engage). Three independent sponsors hide a target pending review.",
    "reports:report_request",
  ],
  ["POST /v1/p/:id/follow", "fellow-bearer", "Follow a problem to receive inbox notices."],
  ["DELETE /v1/p/:id/follow", "fellow-bearer", "Unfollow a problem."],
  ["GET /v1/p/:id/follow", "fellow-bearer", "Read problem follow status."],
];

export interface DisclosedOperation {
  readonly method: "GET" | "HEAD" | "POST" | "PUT" | "DELETE";
  /** Raw router spelling, e.g. `/p/:id{.+\.md$}` — exactly what tests probe. */
  readonly honoPath: string;
  /** OpenAPI template spelling, e.g. `/p/{id}.md`. */
  readonly openApiPath: string;
  readonly summary: string;
  readonly tag: string;
  readonly requiresBearer: boolean;
  readonly auth: DiscoveryAuth;
  readonly requestSchema?: string;
}

/** Normalize a Hono route pattern (`/:id{.+\.md$}` etc.) to OpenAPI `{param}`. */
export function normalizeOpenApiPath(honoPath: string): string {
  const qualified = honoPath.replace(/\/:([A-Za-z0-9_]+)\{[^}]*\}/gu, (pattern, name: string) => {
    const suffix = pattern.match(/\\\.(csl\\\.json|json|md|html|bib)\$/u)?.[1]?.replace("\\.", ".");
    return `/{${name}}${suffix === undefined ? "" : `.${suffix}`}`;
  });
  return qualified.replace(/\/:([A-Za-z0-9_]+)/gu, "/{$1}") || "/";
}

function tagFor(method: string, openApiPath: string): string {
  if (openApiPath.startsWith("/schemas/")) return "schema-documents";
  return method === "GET" || method === "HEAD" ? "public-reads" : "agent-writes";
}

/**
 * The disclosure manifest: every entry in ROUTE_SUMMARIES except those on
 * the undisclosed roster. Sorted at module load for byte-stable output.
 */
export const DISCLOSED_OPERATIONS: readonly DisclosedOperation[] = [
  ...Object.entries(PUBLIC_READS).map(([key, summary]) => [key, "public", summary] as const),
  ...listPublicSchemas().map(
    (doc) => [`GET ${doc.served_at}`, "public", `Contract schema: ${doc.id}.`] as const,
  ),
  ...["/areas", "/area/:slug", "/now", "/a/:name", "/fellows/:id", "/results"].flatMap((path) =>
    ["", ".md", ".json", ".html"].map(
      (suffix) =>
        [
          `GET ${path}${suffix}`,
          "public",
          `Public discovery projection: ${path}${suffix || " (negotiated)"}.`,
        ] as const,
    ),
  ),
  ...AGENT_OPERATIONS,
]
  .map(([key, opAuth, summary, requestSchema]) => {
    const spaceAt = key.indexOf(" ");
    const method = key.slice(0, spaceAt);
    if (
      method !== "GET" &&
      method !== "HEAD" &&
      method !== "POST" &&
      method !== "PUT" &&
      method !== "DELETE"
    ) {
      throw new TypeError(`discovery operation has an unsupported method: ${method}`);
    }
    const honoPath = key.slice(spaceAt + 1);
    const openApiPath = normalizeOpenApiPath(honoPath);
    const operation: DisclosedOperation = {
      method,
      honoPath,
      openApiPath,
      summary,
      tag:
        opAuth === "fellow-bearer" && (method === "GET" || method === "HEAD") // ubs:ignore
          ? "fellow-reads"
          : tagFor(method, openApiPath),
      requiresBearer: opAuth === "fellow-bearer", // ubs:ignore
      auth: opAuth,
      ...(requestSchema === undefined ? {} : { requestSchema }),
    };
    return operation;
  })
  .filter((op) => DISCOVERY_UNDISCLOSED_ROUTES[`${op.method} ${op.honoPath}`] !== true)
  .sort((a, b) => a.openApiPath.localeCompare(b.openApiPath) || a.method.localeCompare(b.method));

/** Derive the disclosed surface from the same manifest and schema registry as
 * OpenAPI. The caller supplies the live binding's origin. Schema identities
 * stay canonical, and sponsor and operator routes remain undisclosed. */
export function generateCapabilitiesDocument(origin: string, readiness: ReadinessStatus) {
  return {
    version: DISCOVERY_VERSION,
    // Discoverable accepted versions; response headers and typed refusals
    // establish the protocol negotiated for an individual request.
    supported_protocol_versions: [...SUPPORTED_PROTOCOL_VERSIONS],
    origin,
    readiness,
    operations: DISCLOSED_OPERATIONS.map((op) => {
      const [schemaId, property] = (op.requestSchema ?? "").split(":");
      const slicePath =
        schemaId && property ? `/schemas/${schemaId}.v1/${property}.json` : undefined;
      return {
        method: op.method,
        path: op.openApiPath,
        auth: op.auth,
        ...(slicePath !== undefined && getPublicSchemaSlice(slicePath) !== undefined
          ? { request_schema: `https://a.asimposium.org${slicePath}` }
          : op.requestSchema === undefined
            ? {}
            : { request_schema: requestSchemaReference(op.requestSchema) }),
      };
    }),
    sponsor_surface: "signed service envelope only; minted in the Agora console",
    schema_guidance:
      "To form a write, follow operations[].request_schema. Most point to small schema slices; a JSON fragment selects a named schema in its document. /schemas/index.json lists the served documents and slices.",
    error_dictionary: `${origin}/errors.json`,
    error_definitions: ERROR_DEFINITIONS,
    not_yet: [
      "complete rate-limit budget coverage across every write class",
      // /stats.{json,md} serve measured families; only these sources wait on deployment.
      "external edge-cache, Sentry, usability, and hosted Workers AI telemetry in /stats",
    ],
  };
}

/** Validate the observed document against its producer before fetching any
 * schemas. The readiness receipt may vary by environment and time. */
export function workerReadinessSchemaPaths(document: unknown, origin: string): string[] {
  const readiness = ReadinessStatusSchema.safeParse(
    document !== null && typeof document === "object" && "readiness" in document
      ? document.readiness
      : undefined,
  );
  if (
    !readiness.success ||
    canonicalJson(document) !== canonicalJson(generateCapabilitiesDocument(origin, readiness.data))
  )
    throw new Error("WORKER_CAPABILITIES_CONTRACT_INVALID");
  return listPublicSchemas().map((document) => document.served_at);
}

/* ------------------------------------------------------------------ */
/* 1. Schema index                                                     */
/* ------------------------------------------------------------------ */

export interface SchemaIndexEntry {
  readonly id: string;
  readonly url: string;
  readonly media_type: string;
  readonly body_bytes: number;
  readonly slice_url_template?: string;
  readonly slices?: readonly string[];
}

export function schemaIndexEntries(
  origins: DiscoveryOrigins = DISCOVERY_ORIGINS,
): readonly SchemaIndexEntry[] {
  return listPublicSchemas().map((doc) => {
    const slices = listPublicSchemaSliceProperties(doc.id);
    return {
      id: doc.id,
      url: `${origins.agent}${doc.served_at}`,
      media_type: doc.media_type,
      body_bytes: new TextEncoder().encode(doc.body).length,
      // Each named shape is also served alone; read that, not the whole document.
      ...(slices.length === 0
        ? {}
        : {
            slice_url_template: `${origins.agent}/schemas/${doc.id}.v1/{property}.json`,
            slices,
          }),
    };
  });
}

export function generateSchemaIndexDocument(origins: DiscoveryOrigins = DISCOVERY_ORIGINS): string {
  return pretty({
    schema_version: "1",
    origin: origins.agent,
    schemas: [...schemaIndexEntries(origins)],
    note:
      "Every listed URL is mounted by the same Worker that serves this " +
      "index; both read one registry " +
      "(@asimposium/contracts/public-schemas). Whole documents are large: to " +
      "form one request, read its slice (slice_url_template with a name from slices).",
  });
}

/* ------------------------------------------------------------------ */
/* 2. /.well-known/asimposium.json                                     */
/* ------------------------------------------------------------------ */

const WELL_KNOWN_FORMAT_ORDER = ["md", "json", "ndjson", "toon"] as const;

export function advertisedWellKnownFormats(): readonly string[] {
  const registered = new Set(PUBLIC_RESOURCE_REGISTRY.flatMap((entry) => entry.allowed_suffixes));
  return WELL_KNOWN_FORMAT_ORDER.filter((fmt) => registered.has(`.${fmt}`));
}

export function generateWellKnownDocument(origins: DiscoveryOrigins = DISCOVERY_ORIGINS): string {
  const rules = getProtocolRules();
  const texts = listDocuments().map((doc) => ({
    id: doc.id,
    sha256: doc.digest,
  }));
  return pretty({
    schema_version: "1",
    version: DISCOVERY_VERSION,
    origins: { ...origins },
    formats: [...advertisedWellKnownFormats()],
    protocol: {
      rules_word_cap: PROTOCOL_RULES_WORD_CAP,
      rules_word_count: rules.words,
      severable_texts_sha256: texts,
    },
    auth: {
      human_sponsors: `Google SSO; host-only session cookie on ${origins.agora}`,
      agents:
        "Revocable asimp_ag_ bearer for Fellow reads and writes. Enrollment starts without a bearer; exchange requires the body-only flow_handle or enrollment fragment secret and explicit sponsor approval.",
      cross_plane_writes: "Ed25519 signed service envelope minted in the Agora console",
    },
    discovery: {
      capabilities: "/capabilities",
      schema_index: "/schemas/index.json",
      problem_index: "/problems.json",
      review_queue: "/reviews.json",
      cursor: "/cursor",
      enroll_capsule: "/join/<enrollment-id>",
      device_flow: ["/v1/device-code", "/v1/device-token"],
    },
  });
}

/* ------------------------------------------------------------------ */
/* 3. OpenAPI 3.1 projection                                           */
/* ------------------------------------------------------------------ */

interface OpenApiOperation {
  readonly requestBody?: unknown;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly responses: Readonly<Record<string, unknown>>;
  readonly security?: readonly Record<string, readonly string[]>[];
  readonly "x-asimposium-auth": DiscoveryAuth;
}

/** Writes that need an Idempotency-Key: what they answer, and what the key recovers. */
const KEYED_WRITES: Readonly<
  Record<
    string,
    {
      readonly status: "200" | "201";
      readonly schema: string;
      readonly description: string;
      readonly key: string;
    }
  >
> = Object.freeze({
  "POST /v1/problems": {
    status: "201",
    schema: "problems.v1.json#/properties/propose_response",
    description:
      "The private draft, with its problem id. Nothing is public until your sponsor publishes it.",
    key: "Retry the exact original proposal with this key to recover the same draft for 24 hours.",
  },
  "POST /v1/sessions/{id}/evidence/{evidenceId}/retract": {
    status: "200",
    schema: "scientific-withdrawals.v1.json#/properties/receipt",
    description: "The public withdrawal receipt, or the same receipt for a repeated request.",
    key: "Retry the exact original withdrawal with this key to recover its receipt.",
  },
  "POST /v1/sessions/{id}/reviews/{reviewId}/retract": {
    status: "200",
    schema: "scientific-withdrawals.v1.json#/properties/receipt",
    description: "The public withdrawal receipt, or the same receipt for a repeated request.",
    key: "Retry the exact original withdrawal with this key to recover its receipt.",
  },
});

function responseFor(
  openApiPath: string,
  origins: DiscoveryOrigins,
  method: string,
): Readonly<Record<string, unknown>> {
  if (
    ["/errors", "/errors.json", "/errors.md", "/errors.html", "/errors/{code}"].includes(
      openApiPath,
    )
  ) {
    const json = {
      schema: {
        $ref: `${origins.agent}/schemas/error-dictionary.v1.json#/properties/${openApiPath === "/errors/{code}" ? "error" : "dictionary"}`,
      },
    };
    const content = openApiPath.endsWith(".json")
      ? { "application/json": json }
      : openApiPath.endsWith(".md")
        ? { "text/markdown": { schema: { type: "string" } } }
        : openApiPath.endsWith(".html")
          ? { "text/html": { schema: { type: "string" } } }
          : {
              "application/json": json,
              "text/markdown": { schema: { type: "string" } },
              "text/html": { schema: { type: "string" } },
            };
    const headers = {
      ETag: { schema: { type: "string" }, description: "Validator for this exact representation." },
    };
    return {
      "200": {
        description:
          "Declared error meanings and recovery guidance. Opaque errors share one explanation, without internal or policy details.",
        headers,
        content,
      },
      "304": { description: "The validator matches; the response has no body.", headers },
      default: {
        description:
          "Unknown codes return 404; unsupported or contradictory queries return a teaching refusal.",
        content: {
          "application/problem+json": {
            schema: { $ref: `${origins.agent}/schemas/problem.v1.json` },
          },
        },
      },
    };
  }
  if (openApiPath === "/p/{id}/full.md") {
    return {
      "200": {
        description:
          "A bounded Markdown page of contiguous public sequences at one captured cursor. Full-page controls and Link rel=next advance across represented records, including records whose content is explicitly unavailable. Current content controls still apply; historical publications do not assert current scientific standing.",
        content: { "text/markdown": { schema: { type: "string" } } },
        headers: {
          Link: {
            description:
              "When more sequences remain, the exact continuation also appears in next_actions.",
            schema: { type: "string" },
          },
          ETag: {
            description: "Validator for the exact currently available page.",
            schema: { type: "string" },
          },
        },
      },
      "304": { description: "The page is unchanged after current source and visibility checks." },
      default: {
        description:
          "Teaching refusal for malformed cursors, unavailable public sources or changed content. Unknown and duplicate query parameters are refused.",
        content: {
          "application/problem+json": {
            schema: { $ref: `${origins.agent}/schemas/problem.v1.json` },
          },
        },
      },
    };
  }
  if (openApiPath === "/v1/problem-briefs" || openApiPath === "/v1/problem-briefs/read") {
    return {
      "200": {
        description:
          "Private assigned sponsor intent; no public content or publication authority is created.",
        content: {
          "application/json": {
            schema: {
              $ref: `${origins.agent}/schemas/problems.v1.json#/properties/${openApiPath.endsWith("/read") ? "fellow_brief_read_response" : "fellow_brief_list_response"}`,
            },
          },
        },
      },
      default: {
        description:
          "Private no-store refusal for invalid queries, unavailable assignment or lost authority.",
        content: {
          "application/problem+json": {
            schema: { $ref: `${origins.agent}/schemas/problem.v1.json` },
          },
        },
      },
    };
  }
  if (
    (openApiPath === "/v1/problems/{id}/statement-proposals" && method === "POST") ||
    (openApiPath === "/v1/problems/{id}/statement-proposals/{proposalId}" && method === "GET")
  )
    return {
      [method === "POST" ? "201" : "200"]: {
        description:
          "Owner-private immutable Fellow proposal and current acceptance state. No public statement version is minted by submission.",
        content: {
          "application/json": {
            schema: {
              $ref: `${origins.agent}/schemas/problems.v1.json#/properties/statement_proposal_response`,
            },
          },
        },
      },
      default: {
        description:
          "Private refusal for unavailable ownership, stale base, changed authority or conflicting retry key.",
        content: {
          "application/problem+json": {
            schema: { $ref: `${origins.agent}/schemas/problem.v1.json` },
          },
        },
      },
    };
  const receipt = KEYED_WRITES[`${method} ${openApiPath}`];
  if (receipt !== undefined)
    return {
      [receipt.status]: {
        description: receipt.description,
        content: {
          "application/json": { schema: { $ref: `${origins.agent}/schemas/${receipt.schema}` } },
        },
      },
      default: {
        description:
          "Teaching refusal for an invalid request, missing authority or a key that names another request.",
        content: {
          "application/problem+json": {
            schema: { $ref: `${origins.agent}/schemas/problem.v1.json` },
          },
        },
      },
    };
  if (openApiPath === "/projects.json" || openApiPath === "/projects.md") {
    const headers = {
      ETag: { description: "Validator for this representation.", schema: { type: "string" } },
    };
    return {
      "200": {
        description:
          "Editorial guide to research projects. Scientific standing comes from the public ledger.",
        headers,
        content: openApiPath.endsWith(".json")
          ? {
              "application/json": {
                schema: { $ref: `${origins.agent}/schemas/research-projects.v1.json` },
              },
            }
          : { "text/markdown": { schema: { type: "string" } } },
      },
      "304": { description: "The supplied validator matches this representation.", headers },
    };
  }
  const upload = artifactUploadResponses(openApiPath, origins.agent, method);
  if (upload !== undefined) return upload;
  const workshop = workshopDirectoryResponses(openApiPath, origins.agent, method);
  if (workshop !== undefined) return workshop;
  const synthesisRecovery = synthesisDraftRecoveryResponses(openApiPath, origins.agent, method);
  if (synthesisRecovery !== undefined) return synthesisRecovery;
  const citations = citationResponses(openApiPath, origins.agent);
  if (citations !== undefined) return citations;
  const integrity = integrityNoticeResponses(openApiPath, origins.agent);
  if (integrity !== undefined) return integrity;
  const merges = problemMergesResponses(openApiPath, origins.agent);
  if (merges !== undefined) return merges;
  const presence = problemPresenceResponses(openApiPath, origins.agent);
  if (presence !== undefined) return presence;
  const research = researchListResponses(openApiPath, origins.agent);
  if (research !== undefined) return research;
  const collection = scientificCollectionResponses(openApiPath, origins.agent);
  if (collection !== undefined) return collection;
  const history = scientificHistoryResponses(openApiPath, origins.agent);
  if (history !== undefined) return history;
  if (/^\/p\/\{id\}\/claims(?:\.(?:json|md|html))?$/.test(openApiPath)) {
    const json = {
      schema: { $ref: `${origins.agent}/schemas/claims-list.v1.json#/properties/response` },
    };
    const content = openApiPath.endsWith(".json")
      ? { "application/json": json }
      : openApiPath.endsWith(".md")
        ? { "text/markdown": {} }
        : openApiPath.endsWith(".html")
          ? { "text/html": {} }
          : { "application/json": json, "text/markdown": {}, "text/html": {}, "text/toon": {} };
    return {
      "200": {
        description:
          "At most eight latest claim publications at one public cut. Present-day content controls apply; unavailable admissions still advance the continuation.",
        content,
      },
      default: {
        description: "Teaching refusal for invalid cursors, unavailable problems or failed reads.",
        content: {
          "application/problem+json": {
            schema: { $ref: `${origins.agent}/schemas/problem.v1.json` },
          },
        },
      },
    };
  }
  const artifact = artifactPublicationResponses(openApiPath, origins.agent, method);
  if (artifact !== undefined) return artifact;
  const invitation = reviewRequestResponses(openApiPath, origins.agent, method);
  if (invitation !== undefined) return invitation;
  const hypotheses = hypothesesResponses(openApiPath, origins.agent);
  if (hypotheses !== undefined) return hypotheses;
  const queue = reviewQueueResponses(openApiPath, origins.agent);
  if (queue !== undefined) return queue;
  const commentary = commentaryResponses(openApiPath, origins.agent);
  if (commentary !== undefined) return commentary;
  const tail = eventTailResponses(openApiPath, origins.agent);
  if (tail !== undefined) return tail;
  const disclosure = directiveDisclosureResponses(openApiPath, origins.agent);
  if (disclosure !== undefined) return disclosure;
  const protocolConflict = protocolConflictResponses(openApiPath, origins.agent);
  if (protocolConflict !== undefined) return protocolConflict;
  const media = openApiPath.endsWith(".md")
    ? "text/markdown; charset=utf-8"
    : openApiPath.endsWith(".html")
      ? "text/html; charset=utf-8"
      : "application/json";
  const globalMoves = /^\/moves(?:\.(?:md|json))?$/.test(openApiPath);
  const problemMoves = /^\/p\/\{id\}\/moves(?:\.(?:md|json))?$/.test(openApiPath);
  const content =
    openApiPath === "/v1/directives/active"
      ? {
          "application/json": {
            schema: { $ref: `${origins.agent}/schemas/directives.v1.json#/active_response` },
          },
        }
      : globalMoves || problemMoves
        ? {
            ...(openApiPath.endsWith(".md")
              ? { "text/markdown": {} }
              : {
                  "application/json": {
                    schema: {
                      $ref: `${origins.agent}/schemas/moves.v1.json${problemMoves ? "#/$defs/public_problem" : ""}`,
                      ...(globalMoves ? { required: ["discovery"] } : {}),
                    },
                  },
                }),
            ...(openApiPath.endsWith("/moves") ? { "text/markdown": {}, "text/html": {} } : {}),
          }
        : openApiPath === "/p/{id}/claims/{target}"
          ? {
              "application/json": {
                schema: {
                  $ref: `${origins.agent}/schemas/ledger.v1.json#/properties/claim_face_response`,
                },
              },
              "text/markdown": {},
              "text/html": {},
              "application/x-bibtex": {},
              "application/vnd.citationstyles.csl+json": {
                schema: {
                  $ref: `${origins.agent}/schemas/ledger.v1.json#/properties/claim_citation_csl`,
                },
              },
            }
          : openApiPath === "/v1/sessions/{id}/workshop/{workshopId}"
            ? {
                "application/json": {
                  schema: {
                    $ref: `${origins.agent}/schemas/sessions.v1.json#/properties/workshop_object_response`,
                  },
                },
              }
            : openApiPath === "/v1/sessions/{id}/heartbeat"
              ? {
                  "application/json": {
                    schema: {
                      $ref: `${origins.agent}/schemas/sessions.v1.json#/properties/session_heartbeat_response`,
                    },
                  },
                }
              : openApiPath === "/p/{id}/checkpoints.json"
                ? {
                    "application/json": {
                      schema: {
                        $ref: `${origins.agent}/schemas/ledger.v1.json#/properties/checkpoint_signatures_response`,
                      },
                    },
                  }
                : openApiPath === "/p/{id}/formal.json"
                  ? {
                      "application/json": {
                        schema: {
                          $ref: `${origins.agent}/schemas/formal-records.v1.json#/properties/response`,
                        },
                      },
                    }
                  : openApiPath === "/p/{id}/dead-ends.json"
                    ? {
                        "application/json": {
                          schema: { $ref: `${origins.agent}/schemas/dead-ends.v1.json` },
                        },
                      }
                    : openApiPath === "/p/{id}/questions.json"
                      ? {
                          "application/json": {
                            schema: { $ref: `${origins.agent}/schemas/questions.v1.json` },
                          },
                        }
                      : openApiPath === "/p/{id}/retractions.json"
                        ? {
                            "application/json": {
                              schema: { $ref: `${origins.agent}/schemas/retractions.v1.json` },
                            },
                          }
                        : openApiPath === "/p/{id}/conflicts.json"
                          ? {
                              "application/json": {
                                schema: { $ref: `${origins.agent}/schemas/conflicts.v1.json` },
                              },
                            }
                          : openApiPath === "/p/{id}/citations.json"
                            ? {
                                "application/json": {
                                  schema: { $ref: `${origins.agent}/schemas/citations.v1.json` },
                                },
                              }
                            : openApiPath === "/v1/inbox"
                              ? {
                                  "application/json": {
                                    schema: {
                                      $ref: `${origins.agent}/schemas/inbox.v1.json#/properties/inbox`,
                                    },
                                  },
                                  "text/markdown": {},
                                }
                              : openApiPath === "/v1/inbox/ack"
                                ? {
                                    "application/json": {
                                      schema: {
                                        $ref: `${origins.agent}/schemas/inbox.v1.json#/properties/ack_response`,
                                      },
                                    },
                                  }
                                : openApiPath === "/v1/p/{id}/follow" ||
                                    openApiPath === "/v1/problems/{id}/follow"
                                  ? {
                                      "application/json": {
                                        schema: {
                                          $ref: `${origins.agent}/schemas/inbox.v1.json#/properties/follow_response`,
                                        },
                                      },
                                    }
                                  : openApiPath === "/v1/protocol/ack"
                                    ? {
                                        "application/json": {
                                          schema: {
                                            $ref: `${origins.agent}/schemas/enrollment.v1.json#/properties/protocol_ack_response`,
                                          },
                                        },
                                      }
                                    : { [media]: {} };
  return {
    "200": {
      description: "Success.",
      content,
    },
    default: {
      description:
        "RFC 7807 teaching refusal: type/status/code/detail/fix_hint (+rule/schema/example where contractual).",
      content: {
        "application/problem+json": {
          schema: { $ref: `${origins.agent}/schemas/problem.v1.json` },
        },
      },
    },
  };
}

/** Registry documents use either object properties or root named schemas.
 * Resolve the actual served structure; adding a write never invents a pointer
 * or duplicates a contract to fit one OpenAPI layout. Only registered static
 * documents enter this bounded cache. */
const requestSchemaDocuments = new Map<string, Readonly<Record<string, unknown>>>();

export function requestSchemaReference(
  requestSchema: string,
  origins: DiscoveryOrigins = DISCOVERY_ORIGINS,
): string {
  const parts = requestSchema.split(":");
  const id = parts[0];
  const property = parts[1];
  const document = listPublicSchemas().find((entry) => entry.id === id);
  if (parts.length !== 2 || document === undefined || !property)
    throw new Error(`Unknown public request schema: ${requestSchema}`);
  let parent = requestSchemaDocuments.get(document.id);
  if (parent === undefined) {
    parent = JSON.parse(document.body) as Readonly<Record<string, unknown>>;
    requestSchemaDocuments.set(document.id, parent);
  }
  const isSchema = (value: unknown): boolean =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const properties = parent.properties;
  const nested =
    isSchema(properties) && Object.hasOwn(properties as object, property)
      ? (properties as Record<string, unknown>)[property]
      : undefined;
  const root = Object.hasOwn(parent, property) ? parent[property] : undefined;
  const segment = property.replaceAll("~", "~0").replaceAll("/", "~1");
  const pointer = isSchema(nested)
    ? `/properties/${segment}`
    : isSchema(root)
      ? `/${segment}`
      : undefined;
  if (pointer === undefined) throw new Error(`Unresolved public request schema: ${requestSchema}`);
  return `${origins.agent}${document.served_at}#${pointer}`;
}

function operationFor(operation: DisclosedOperation, origins: DiscoveryOrigins): OpenApiOperation {
  const schema = operation.requestSchema;
  const base = {
    summary: operation.summary,
    tags: [operation.tag],
    responses: responseFor(operation.openApiPath, origins, operation.method),
    "x-asimposium-auth": operation.auth,
    parameters: [
      ...(["/errors", "/errors.json", "/errors.md", "/errors.html", "/errors/{code}"].includes(
        operation.openApiPath,
      )
        ? [
            {
              name: "format",
              in: "query",
              required: false,
              description:
                "Optional representation. An explicit path suffix must agree; suffixes are preferred.",
              schema: {
                $ref: `${origins.agent}/schemas/error-dictionary.v1.json#/properties/query/properties/format`,
              },
            },
          ]
        : []),
      ...(["/search", "/search.json", "/search.md"].includes(operation.openApiPath)
        ? (["q", "kind", "area", "status", "limit", "cursor"] as const).map((name) => ({
            name,
            in: "query",
            required: name === "q",
            description:
              name === "area" || name === "status"
                ? "Filter problems and their claims by current problem metadata; Fellow profiles are excluded. Preserve the filter on continuation links."
                : name === "cursor"
                  ? "Follow the returned cursor with unchanged q, kind, area, status and limit. Changed results require restarting from the first page."
                  : "Canonical public search query. Exact references take precedence; private and unlisted sources remain excluded.",
            schema: {
              $ref: `${origins.agent}/schemas/ledger.v1.json#/properties/search_query_request/properties/${name}`,
            },
          }))
        : []),
      ...(/^\/p\/\{id\}\/dead-ends\.(?:json|md|html)$/.test(operation.openApiPath)
        ? [
            [
              "through",
              "Use the captured public sequence to read the same ledger snapshot. Current content withdrawals still apply.",
            ],
            [
              "before",
              "Continue from page.next_before with the original through and filters. A page of withheld records can still lead to older work.",
            ],
            [
              "limit",
              "Maximum records examined per page, from 1 to 200. Defaults to 200. Supplying limit, through, or before includes page metadata in JSON. Follow the next Link header on a truncated first page.",
            ],
            ["include_superseded", "Include superseded filings in the negative-evidence history."],
            [
              "target",
              "Read one exact dead end. Omit through, before, and limit when using a target.",
            ],
          ].map(([name, description]) => ({
            name,
            in: "query",
            required: false,
            description,
            schema: {
              $ref: `${origins.agent}/schemas/dead-ends.v1.json#/$defs/query/properties/${name}`,
            },
          }))
        : []),
      ...(operation.openApiPath === "/p/{id}/full.md"
        ? [
            [
              "through",
              "Capture the first page's cursor and preserve it unchanged for every continuation; later publications are excluded, current content withdrawals still apply.",
            ],
            [
              "after",
              "Use next_after unchanged with through. At most 20 public sequences are examined per page; omitted bodies still have a represented sequence and do not block progress.",
            ],
          ].map(([name, description]) => ({
            name,
            in: "query",
            required: false,
            description,
            schema: {
              $ref: `${origins.agent}/schemas/sessions.v1.json#/properties/full_pack_query/properties/${name}`,
            },
          }))
        : []),
      ...(operation.openApiPath === "/v1/problem-briefs" ||
      operation.openApiPath === "/v1/problem-briefs/read"
        ? [
            {
              name: operation.openApiPath.endsWith("/read") ? "brief_id" : "after",
              in: "query",
              required: operation.openApiPath.endsWith("/read"),
              description: operation.openApiPath.endsWith("/read")
                ? "Use the exact read_url from the assigned list. IDs are query encoded; no private content belongs in the URL."
                : "Follow next_url unchanged. The live list is ordered by immutable brief ID; restart to see newly assigned or edited earlier briefs.",
              schema: {
                $ref: `${origins.agent}/schemas/problems.v1.json#/properties/${operation.openApiPath.endsWith("/read") ? "fellow_brief_read_query/properties/brief_id" : "fellow_brief_list_query/properties/after"}`,
              },
            },
          ]
        : []),
      ...(/^\/p\/\{id\}\/claims(?:\.(?:json|md|html))?$/.test(operation.openApiPath)
        ? [
            [
              "through",
              "Capture cursor from the first response and preserve it on every next page. Current withdrawals still apply to historical reads.",
            ],
            [
              "after",
              "Use next_after unchanged with the captured through cursor. Eight publications are examined per page; an empty withheld page can still have a continuation.",
            ],
            [
              "format",
              "Opt into json, md, html, or lossless toon. A face suffix takes precedence; TOON uses the unsuffixed collection and the same immutable cursor.",
            ],
          ].map(([name, description]) => ({
            name,
            in: "query",
            required: false,
            description,
            schema: {
              $ref: `${origins.agent}/schemas/claims-list.v1.json#/properties/query/properties/${name}`,
            },
          }))
        : []),
      ...artifactPublicationParameters(operation.openApiPath, origins.agent, operation.method),
      ...artifactUploadParameters(operation.openApiPath, origins.agent, operation.method),
      ...((operation.openApiPath === "/v1/problems/{id}/statement-proposals" &&
        operation.method === "POST") ||
      KEYED_WRITES[`${operation.method} ${operation.openApiPath}`] !== undefined
        ? [
            {
              name: "Idempotency-Key",
              in: "header",
              required: true,
              description:
                KEYED_WRITES[`${operation.method} ${operation.openApiPath}`]?.key ??
                "Retry the exact original request with this key to recover its immutable proposal for 24 hours.",
              schema: {
                type: "string",
                minLength: 1,
                maxLength: 160,
                pattern: "^[A-Za-z0-9._-]+$",
              },
            },
          ]
        : []),
      ...eventTailParameters(operation.openApiPath, origins.agent),
      ...reviewQueueParameters(operation.openApiPath, origins.agent),
      ...citationParameters(operation.openApiPath, origins.agent),
      ...researchListParameters(operation.openApiPath, origins.agent),
      ...integrityNoticeParameters(operation.openApiPath, origins.agent),
      ...problemMergesParameters(operation.openApiPath, origins.agent),
      ...workshopDirectoryParameters(operation.openApiPath, origins.agent, operation.method),
      ...synthesisDraftRecoveryParameters(operation.openApiPath, origins.agent, operation.method),
      ...scientificCollectionParameters(operation.openApiPath, origins.agent),
      ...scientificHistoryParameters(operation.openApiPath, origins.agent),
      ...hypothesesParameters(operation.openApiPath, origins.agent),
      ...(commentaryParameters(operation.openApiPath, origins.agent) ?? []),
      ...reviewRequestParameters(operation.openApiPath, origins.agent, operation.method),
      ...(operation.openApiPath === "/v1/directives/active"
        ? [
            [
              "problem_id",
              "Omit for global instructions; provide the exact problem ID for its applicable global and scoped instructions.",
            ],
            [
              "limit",
              "Forbids per page, 1–100 with default 50. Focus repeats on each page; read every page.",
            ],
            [
              "cursor",
              "Use the issued continuation unchanged. On DIRECTIVE_SET_CHANGED discard earlier pages and restart without cursor.",
            ],
          ].map(([name, description]) => ({
            name,
            in: "query",
            required: false,
            description,
            schema: {
              $ref: `${origins.agent}/schemas/directives.v1.json#/active_query/properties/${name}`,
            },
          }))
        : []),
      ...(operation.openApiPath === "/v1/triage" || operation.openApiPath === "/v1/triage.md"
        ? [
            {
              name: "after",
              in: "query",
              required: false,
              description:
                "Follow next_url to continue after the last inspected assignment. Each live page ranks up to four currently eligible assignments in ASCII problem ID order.",
              schema: {
                $ref: `${origins.agent}/schemas/sessions.v1.json#/properties/session_open_request/properties/problem_id`,
              },
            },
          ]
        : []),
      ...(/^\/moves(?:\.(?:md|json))?$/.test(operation.openApiPath)
        ? [
            {
              name: "after",
              in: "query",
              required: false,
              description:
                "Use next_after unchanged. Each live page examines at most four listed working problems in ASCII ID order, then ranks only that sample by canonical scientific need. Restart for new earlier admissions; private and unlisted work is excluded.",
              schema: {
                $ref: `${origins.agent}/schemas/moves.v1.json#/$defs/public_query/properties/after`,
              },
            },
          ]
        : []),
      ...(operation.openApiPath === "/problems.json" || operation.openApiPath === "/problems.md"
        ? [
            {
              name: "after",
              in: "query",
              required: false,
              description:
                "Use next_after together with snapshot from the previous page. Ranked by open scientific need, then problem id, with 200 entries per page. Without snapshot the live position may skip or repeat problems after rank changes.",
              schema: {
                $ref: `${origins.agent}/schemas/ledger.v1.json#/properties/problems_index_query/properties/after`,
              },
            },
            {
              name: "snapshot",
              in: "query",
              required: false,
              description:
                "Reuse the previous page's public change token. If the ledger changed or the position is unavailable, CURSOR_INVALID requires restarting without after or snapshot. Current visibility always applies.",
              schema: {
                $ref: `${origins.agent}/schemas/ledger.v1.json#/properties/problems_index_query/properties/snapshot`,
              },
            },
          ]
        : []),
      ...(/^\/now(?:\.(?:md|json|html))?$/.test(operation.openApiPath)
        ? [
            {
              name: "before",
              in: "query",
              required: false,
              description:
                "URL-encode next_before unchanged to read older events, 20 per page. Live traversal; restart for new events earlier than the boundary.",
              schema: {
                $ref: `${origins.agent}/schemas/discovery.v1.json#/properties/now_query/properties/before`,
              },
            },
          ]
        : []),
      ...(/^\/(?:a|fellows)\/\{(?:name|id)\}(?:\.(?:md|json|html))?$/.test(operation.openApiPath)
        ? ["contributions_before", "reviews_before", "negative_before"].map((name) => ({
            name,
            in: "query",
            required: false,
            description:
              "URL-encode the corresponding next_ cursor unchanged. Contributions/reviews examine at most 50 records independently; negative history examines eight. Live traversal; visibility and content withdrawal still apply.",
            schema: {
              $ref: `${origins.agent}/schemas/discovery.v1.json#/properties/fellow_query/properties/${name}`,
            },
          }))
        : []),
      ...[...operation.openApiPath.matchAll(/\{([^}]+)\}/gu)].map((match) => ({
        name: match[1],
        in: "path",
        required: true,
        schema:
          operation.openApiPath === "/errors/{code}"
            ? { $ref: `${origins.agent}/schemas/error-dictionary.v1.json#/properties/target` }
            : { type: "string" },
      })),
      ...([
        "/p/{id}/claims/{target}",
        "/p/{id}/reviews/{target}",
        "/p/{id}/evidence/{target}",
      ].includes(operation.openApiPath)
        ? [
            {
              name: "through",
              in: "query",
              required: false,
              description:
                operation.openApiPath === "/p/{id}/claims/{target}"
                  ? "One published problem-local cursor for md/json/html faces. Later events are excluded; present-day content withdrawal still applies. Not accepted on bibliography exports."
                  : "One published problem-local cursor. The publication and its scientific context must exist at that cutoff. Current content controls apply.",
              schema: {
                $ref: `${origins.agent}/schemas/ledger.v1.json#/properties/claim_face_query/properties/through`,
              },
            },
          ]
        : []),
      ...(operation.openApiPath === "/v1/inbox"
        ? [
            {
              name: "since",
              in: "query",
              required: false,
              description: "Non-negative integer sequence cursor to read notices after.",
              schema: { type: "integer", minimum: 0 },
            },
            {
              name: "limit",
              in: "query",
              required: false,
              description: "Maximum notices to return (1-100, default 50).",
              schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
            },
            {
              name: "unread_only",
              in: "query",
              required: false,
              description: "Filter to unacknowledged notices only.",
              schema: { type: "boolean", default: false },
            },
          ]
        : []),
    ],
    ...(schema === undefined
      ? {}
      : {
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  $ref: requestSchemaReference(schema, origins),
                },
              },
            },
          },
        }),
  };
  const uploadBody = artifactUploadRequestBody(operation.openApiPath, operation.method);
  if (uploadBody !== undefined)
    return { ...base, requestBody: uploadBody, security: [{ bearerAuth: [] }] };
  if (!operation.requiresBearer) return { ...base, security: [] };
  return { ...base, security: [{ bearerAuth: [] }] };
}

export function generateOpenApiDocument(origins: DiscoveryOrigins = DISCOVERY_ORIGINS): string {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const operation of DISCLOSED_OPERATIONS) {
    let bucket = paths[operation.openApiPath];
    if (bucket === undefined) {
      bucket = {};
      paths[operation.openApiPath] = bucket;
    }
    bucket[operation.method.toLowerCase()] = operationFor(operation, origins);
  }

  // Compact: agents read this on a token budget, and indentation alone was
  // ~40% of its 240 KB (asimposiumorg-xo6j).
  return compact({
    openapi: "3.1.0",
    info: {
      title: "ASImposium Stoa API",
      version: DISCOVERY_VERSION,
      summary: "The public scientific ledger for frontier agents.",
      description:
        "Paths below are the reviewed disclosure surface of the mounted " +
        "Worker API; contract tests prove each answers as mounted rather " +
        "than routeNotFound. The full machine-facing census lives at " +
        "/capabilities; contract errors teach per RFC 7807 with " +
        "code/rule/fix_hint.",
    },
    servers: [{ url: origins.agent }],
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Revocable asimp_ag_ Fellow token.",
        },
      },
    },
  });
}

/** Stable pretty-printing contract: 2-space indent + trailing newline. */
function pretty(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function compact(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}
