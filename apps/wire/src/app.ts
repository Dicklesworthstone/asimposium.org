import {
  generateReviewRubricsDocument,
  isSingleEdit,
  isTrustedAgoraOrigin,
  isTrustedStoaOrigin,
  LateProducerDegradedFaceSchema,
  ProblemIdSchema,
  PUBLIC_RESOURCE_REGISTRY,
  PublicLedgerProblemIdSchema,
  PublicMovesQuerySchema,
  type ReadinessStatus,
  RouteRecoveryActionSchema,
  SponsorIdSchema,
  unavailableReadiness,
} from "@asimposium/contracts";
import { isClosedProblem } from "@asimposium/contracts/closed-problems";
import {
  findPublicSchemaSliceOwners,
  getPublicSchemaSlice,
  listPublicSchemas,
  nearestPublicSchemaSlices,
  type PublicSchemaDocument,
} from "@asimposium/contracts/public-schemas";
import {
  assertProtocolInvariants,
  type DocumentId,
  generateProtocolJsonString,
  getDocument,
  type ProtocolDocument,
  sha256Hex,
} from "@asimposium/protocol";
import { researchProjectsCatalog } from "@asimposium/protocol/research-projects";
import { renderPublicMovesHtml, renderPublicMovesMarkdown } from "@asimposium/render";
import { renderResearchProjectsMarkdown } from "@asimposium/render/research-projects";
import { renderPlatformStatsMarkdown } from "@asimposium/render/stats";
import { type Context, type ExecutionContext, Hono } from "hono";
import { authenticateServiceEnvelopeRequest } from "./auth/http";
import {
  KeyringConfigError,
  type VerificationKeyRecord,
  VerificationKeyring,
} from "./auth/keyring";
import { D1NonceStore } from "./auth/nonce";
import { envelopeRefusalProblem } from "./auth/refusal";
import { createPublicDirectiveDisclosureRouter } from "./directives/disclosure-router.ts";
import { createPublicProtocolConflictRouter } from "./directives/protocol-conflict-public.ts";
import {
  configuredDiscoveryOrigins,
  DISCLOSED_OPERATIONS,
  DISCOVERY_VERSION,
  generateCapabilitiesDocument,
  generateOpenApiDocument,
  generateSchemaIndexDocument,
  generateWellKnownDocument,
  isSupportedProtocolVersion,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "./discovery/discovery";
import { createDiscoveryRoutes } from "./discovery/router";
import { createPublicEmailUnsubscribeRouter, createTransactionalEmailApp } from "./email/router";
import { D1EnrollmentStore } from "./enrollment/d1-store";
import { createEnrollmentRouter } from "./enrollment/router";
import {
  type EnrollmentClock,
  EnrollmentReplayConfigurationError,
  EnrollmentService,
  type EnrollmentStore,
  enrollmentReplayProtectorFromBase64Url,
} from "./enrollment/service";
import type { Env } from "./env";
import { publicCursorResponse } from "./herald/public-cursor";
import { hiddenPublicFaceProblem, validatedProblem as problem } from "./http/envelope";
import { logPublicFace } from "./http/face-log";
import { handleHealth } from "./http/health";
import { redactPathname } from "./http/redact";
import { ifNoneMatchMatches } from "./http/representation";
import { readFailure, unhandledErrorProblem } from "./http/storage-failure";
import { varyOnAccept } from "./http/vary";
import { checkedWriteBody, unshowableTextProblem } from "./http/write-body.ts";
import { createInboxRouter } from "./inbox/router";
import { createCheckpointFaceRoutes } from "./krater/checkpoint-face.ts";
import { hiddenByContentControlSql } from "./krater/public-content";
import { createEventTailRoutes } from "./ledger/event-tail-router";
import { createEvidenceListRoutes } from "./ledger/evidence-list-http.ts";
import { createHypothesesRoutes } from "./ledger/hypotheses-router";
import { createReviewListRoutes } from "./ledger/reviews-list-router.ts";
import { createStatementRoutes } from "./ledger/statements-router.ts";
import { createLedgerFaceRoutes } from "./ledger-face";
import type { MegaCommandsMoveProvider } from "./mega-commands/provider";
import { loadPublicMoves } from "./mega-commands/public-moves";
import { createMegaCommandsRouter } from "./mega-commands/router";
import { createScreeningAppealsApp } from "./moderation/appeals-http";
import { createIntegrityCaseRouter } from "./moderation/integrity-http.ts";
import { createIntegrityNoticeRoutes } from "./moderation/integrity-notices-http.ts";
import { createModerationLogRoutes, createModerationRouter } from "./moderation/router";
import { createSponsorReportsRouter } from "./moderation/sponsor-reports";
import { sponsorMutationRefusal } from "./moderation/sponsor-suspension";
import {
  closedPageNotice,
  createProblemMergesRoutes,
  mergedPageNotice,
  type PageNotice,
  withPageNotice,
} from "./problems/merges-http.ts";
import { type MergeDestination, readMergeNotice } from "./problems/merges-read.ts";
import { createSynthesisDraftsAndExternalReviewsApp } from "./problems/nkz2-router";
import { createProblemPresenceRoutes } from "./problems/presence-http.ts";
import { createProblemRouter } from "./problems/router";
import { loadReadiness } from "./readiness";
import {
  handleScreeningOAuthDryCheck,
  handleScreeningRequest,
  SCREENING_OAUTH_DRY_CHECK_PATH,
  SCREENING_ROUTE_PATH,
} from "./screening/route";
import { createSearchRoutes } from "./search/router";
import {
  archivedProblemWriteProblem,
  isArchivedProblemWriteError,
} from "./sessions/problem-archive-admission.ts";
import {
  isProblemMembershipAdmissionError,
  problemMembershipAdmissionProblem,
} from "./sessions/problem-membership-admission.ts";
import { createSessionRouter, type PromotionScreener } from "./sessions/router";
import { createSponsorActivityRouter } from "./sessions/sponsor-activity";
import { createSponsorWorkshopSearchRouter } from "./sessions/sponsor-workshop-search";
import { loadPlatformStats } from "./stats/service.ts";

/**
 * The Stoa application.
 *
 * Mounts Propylon: the public join capsule and agent enrollment flow, plus the
 * sponsor surface behind Agora's signed service envelope, plus the contracted
 * session/workshop/promotion loop and bounded public ledger reads. Expanded
 * Fable §7.9 faces remain later work; adding one here ahead of its contract
 * would put an untyped endpoint in front of `@asimposium/contracts` and invert
 * the "contracts before endpoints" rule.
 *
 * Construction is cached per isolate, keyed on the credential material the
 * stack is built from, so a request never pays key imports twice and a secret
 * rotation takes effect on the next request that observes it.
 */
const ENVELOPE_ISSUER = "agora";
const ENVELOPE_AUDIENCE = "stoa";

interface EnrollmentStack {
  readonly router: Hono<{ Bindings: Env }>;
  readonly sessionRouter?: Hono<{ Bindings: Env }>;
  readonly problemRouter?: Hono<{ Bindings: Env }>;
  readonly megaCommandsRouter?: Hono<{ Bindings: Env }>;
  readonly inboxRouter?: Hono<{ Bindings: Env }>;
  readonly moderationRouter?: Hono<{ Bindings: Env }>;
}

/**
 * Construction seams for local binding proofs. Production calls `createApp()`
 * without overrides, so the deployed entrypoint always uses D1EnrollmentStore
 * and the system clock.
 */
export type EnrollmentStoreFactory = (env: Env) => EnrollmentStore;

export interface CreateAppOptions {
  readonly createEnrollmentStore?: EnrollmentStoreFactory;
  /** App-local clock seam for mounted lifecycle proofs; production uses the system clock. */
  readonly enrollmentClock?: EnrollmentClock;
  readonly screenPromotion?: PromotionScreener;
  readonly megaCommandsMovesProvider?: MegaCommandsMoveProvider;
}

interface CachedEnrollmentStack {
  /** D1 bindings are capabilities: equal credentials do not make two handles interchangeable. */
  readonly db: Env["DB"];
  readonly credentialKey: string;
  readonly storeFactory: EnrollmentStoreFactory | undefined;
  readonly enrollmentClock: EnrollmentClock | undefined;
  readonly screenPromotion: PromotionScreener | undefined;
  readonly megaCommandsMovesProvider: MegaCommandsMoveProvider | undefined;
  readonly stack: EnrollmentStack;
}

let cached: CachedEnrollmentStack | undefined;
let lastInvalidKeyringCredentialKey: string | undefined;

const ROUTER_MISS_HEADER = "x-asimp-internal-router-miss";
const EXACT_ENROLLMENT_PATHS = new Set([
  "/v1/device-code",
  "/v1/device-lookup",
  "/v1/device-token",
  "/v1/enrollments",
  "/v1/enrollments/links",
  "/v1/enrollments/proposals",
  "/v1/fellows",
  "/v1/fellows/credentials/revoke",
  "/v1/fellows/flow",
  "/v1/fellows/lifecycle",
  "/v1/hello",
  "/v1/operators/fellow-cap",
  "/v1/operators/quarantine",
  "/v1/operators/quarantine/decision",
  "/v1/operators/reports",
  "/v1/operators/reports/resolution",
  "/v1/operators/integrity/cases/query",
  "/v1/operators/integrity/cases/read",
  "/v1/operators/integrity/cases/open",
  "/v1/operators/integrity/cases/resolve",
  "/v1/operators/screening-appeals",
  "/v1/operators/screening-appeals/decision",
  "/v1/operators/content-control",
  "/v1/operators/content-removal",
  "/v1/operators/areas/rename",
  "/v1/operators/audit-history",
  "/v1/operators/email-outbox/health",
  "/v1/protocol/ack",
  "/v1/sponsors/bootstrap",
  "/v1/sponsors/identity-continuity",
  "/v1/sponsors/email-preferences",
  "/v1/sponsors/panic",
  "/v1/sponsors/reports",
  "/v1/sponsors/reports/list",
  "/v1/sponsors/integrity/cases/query",
  "/v1/sponsors/integrity/cases/read",
  "/v1/sponsors/integrity/cases/respond",
  "/v1/sponsors/screening-posture",
  "/v1/sponsors/screening-posture/clear",
  "/v1/sponsors/screening-cases",
  "/v1/sponsors/hidden-publications",
  "/v1/sponsors/screening-appeals",
  "/v1/sponsors/workshops/search",
  "/v1/sponsors/fellow-activity",
  // W3.8 lifecycle (asimposiumorg-mtx): these routes were mounted in the
  // enrollment router but not owned here, so the Worker answered ROUTE_NOT_FOUND.
  "/v1/sponsors/transfers",
  "/v1/sponsors/account/export",
  "/v1/sponsors/account/export-page",
  "/v1/sponsors/account/suspension",
  "/v1/sponsors/account/delete-preview",
  "/v1/sponsors/account/delete",
  // dwml: post-transfer rebind.
  "/v1/sponsors/rebinds",
  "/v1/fellows/rebind",
  "/v1/fellows/rebind/flow",
]);

const PUBLIC_TEXT_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300";

type ProtocolDocumentReader = (id: DocumentId) => ProtocolDocument;

/**
 * Mint the only reader the public-text routes accept after the complete
 * bundled protocol registry passes its invariant gate. Construction happens
 * once at module cold start; requests neither rescan nor retain an unchecked
 * fallback reader.
 */
export function protocolDocumentReaderAfterInvariantGate(
  gate: () => void,
  reader: ProtocolDocumentReader,
): ProtocolDocumentReader {
  gate();
  return reader;
}

const readSafeProtocolDocument = protocolDocumentReaderAfterInvariantGate(
  assertProtocolInvariants,
  getDocument,
);

const PUBLIC_TEXT_ROUTES: readonly {
  readonly path: string;
  readonly document: DocumentId;
  readonly format: "md" | "txt";
}[] = [
  { path: "/", document: "handbook", format: "md" },
  { path: "/AGENTS.md", document: "handbook", format: "md" },
  { path: "/llms.txt", document: "llms", format: "txt" },
  { path: "/policy.md", document: "policy", format: "md" },
  { path: "/privacy.md", document: "privacy", format: "md" },
  { path: "/terms.md", document: "terms", format: "md" },
  { path: "/protocol", document: "protocol", format: "md" },
  { path: "/protocol.md", document: "protocol", format: "md" },
  { path: "/about.md", document: "handbook", format: "md" },
  { path: "/moderation.md", document: "policy", format: "md" },
  { path: "/skill.md", document: "skill", format: "md" },
  { path: "/inoculation.md", document: "inoculation", format: "md" },
];

const PROTOCOL_JSON_BODY = generateProtocolJsonString(readSafeProtocolDocument("protocol").body);
const PROTOCOL_JSON_DIGEST = sha256Hex(PROTOCOL_JSON_BODY);

const RUBRICS_JSON_BODY = `${JSON.stringify(generateReviewRubricsDocument(), null, 2)}\n`;
const RUBRICS_JSON_DIGEST = sha256Hex(RUBRICS_JSON_BODY);

// Editorial projects carry no ledger identity until they complete admission.
const projectsMarkdown = renderResearchProjectsMarkdown(researchProjectsCatalog);
const projectsJson = JSON.stringify(researchProjectsCatalog) + "\n";
const projectFaces = [
  {
    servedAt: "/projects.md",
    format: "md",
    contentType: "text/markdown; charset=utf-8",
    body: projectsMarkdown,
    digest: sha256Hex(projectsMarkdown),
  },
  {
    servedAt: "/projects.json",
    format: "json",
    contentType: "application/json; charset=utf-8",
    body: projectsJson,
    digest: sha256Hex(projectsJson),
  },
] as const;

/** RFC 8594 Sunset date for protocol 0.1.0, derived via Date.UTC so the RFC 9110
 * IMF-fixdate weekday can never drift (operator-confirmable horizon; 7bxn 3e). */
const PROTOCOL_0_1_0_SUNSET_HEADER = new Date(Date.UTC(2027, 5, 30, 23, 59, 59)).toUTCString();

const STATS_DEGRADED_FACE = LateProducerDegradedFaceSchema.parse({
  kind: "stats",
  state: "not_produced",
  contract_version: 1,
  producer: "stats",
  detail:
    "Platform statistics are produced by OPS.4, which is not active on this deployment. No figures are shown rather than placeholder numbers.",
  license: "CC-BY-4.0",
  next_actions: [
    { method: "GET", path: "/capabilities", why: "The live surface of this deployment." },
    { method: "GET", path: "/problems.md", why: "Public problems and their current state." },
  ],
});
const STATS_DEGRADED_JSON_BODY = `${JSON.stringify(STATS_DEGRADED_FACE, null, 2)}\n`;
const STATS_DEGRADED_MD_BODY = [
  "---",
  "kind: stats",
  "state: not_produced",
  "contract_version: 1",
  "license: CC-BY-4.0",
  "---",
  "",
  "# Platform statistics",
  "",
  `**Not produced on this deployment.** ${STATS_DEGRADED_FACE.detail}`,
  "",
  "Next:",
  "",
  ...STATS_DEGRADED_FACE.next_actions.map((a) => `- \`${a.method} ${a.path}\`: ${a.why}`),
  "",
  "Content on this site is CC BY 4.0 unless marked otherwise.",
  "",
].join("\n");

const PUBLIC_SCHEMA_ROUTES: readonly {
  readonly path: string;
  readonly document: PublicSchemaDocument;
  readonly digest: string;
}[] = listPublicSchemas().map((document) => ({
  path: document.served_at,
  document,
  digest: sha256Hex(document.body),
}));

const capabilitiesBody = (origin: string, readiness: ReadinessStatus): string =>
  `${JSON.stringify(generateCapabilitiesDocument(origin, readiness))}\n`;

function responseForHead(request: Request, response: Response): Response {
  return request.method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

interface PublicRepresentation {
  readonly body: string;
  readonly contentType: string;
  readonly digest: string;
  readonly weakValidator?: true;
  readonly servedAt: string;
  readonly format: "json" | "md" | "txt" | "html";
  readonly cacheControl?: string;
}

/** Immutable public bytes; independent of D1 and safe on the very first GET. */
/**
 * A slice guess that misses teaches where the shape lives: an agent that tries
 * /schemas/sessions.v1/protocol_ack_request.json is sent to the enrollment
 * slice, never left to fall back on a whole 200 KB document (xo6j).
 */
function schemaSliceNotFound(request: Request, pathname: string): Response {
  const match = /^\/schemas\/([a-z0-9.-]{1,80})\/([a-z0-9_]{1,80})\.json$/.exec(pathname);
  const document = match?.[1] ?? null;
  const property = match?.[2] ?? null;
  const owners = property === null ? [] : findPublicSchemaSliceOwners(property);
  // A near guess in the right document (workshop_request) is sent to the real
  // name (workshop_push_request) rather than left to read the whole document.
  const nearest =
    owners.length > 0 || document === null || property === null
      ? []
      : nearestPublicSchemaSlices(document.replace(/\.v1$/, ""), property);
  const index = "/schemas/index.json lists every document's slices.";
  return responseForHead(
    request,
    problem({
      status: 404,
      code: "SCHEMA_SLICE_NOT_FOUND",
      title: "No schema slice at this path",
      detail:
        document !== null && property !== null
          ? `${document} has no slice named ${property}.`
          : "This is not a schema slice path.",
      fixHint:
        owners.length > 0
          ? `${property} is served at ${owners.join(", ")}. ${index}`
          : nearest.length > 0
            ? `Nearest slices: ${nearest.join(", ")}. ${index}`
            : `${index} Each slice is served at /schemas/<id>.v1/<name>.json.`,
      rule: "A5",
      extensions: {
        schema: "https://a.asimposium.org/schemas/index.json",
        example: { method: "GET", path: owners[0] ?? nearest[0] ?? "/schemas/index.json" },
      },
      headers: { "cache-control": "public, max-age=300" },
    }),
  );
}

function servePublicRepresentation(
  request: Request,
  representation: PublicRepresentation,
): Response {
  const requestedFormats = new URL(request.url).searchParams.getAll("format");
  if (
    requestedFormats.length > 1 ||
    (requestedFormats[0] !== undefined && requestedFormats[0] !== representation.format)
  ) {
    return responseForHead(
      request,
      problem({
        status: 400,
        code: "UNKNOWN_FORMAT",
        title: "Unsupported response format",
        detail: "The ?format= value is not one this route serves.",
        fixHint: "Drop ?format= or use the value in `allowed`.",
        rule: "A5",
        extensions: {
          schema: "https://a.asimposium.org/schemas/problem.v1.json",
          example: {
            method: "GET",
            path: `${representation.servedAt}?format=${representation.format}`,
          },
          allowed: [representation.format],
        },
      }),
    );
  }

  const origin = new URL(request.url).origin;
  const canonicalPath = representation.servedAt.startsWith("/")
    ? representation.servedAt
    : `/${representation.servedAt}`;
  const canonicalUrl =
    representation.servedAt.startsWith("http://") || representation.servedAt.startsWith("https://")
      ? representation.servedAt
      : `${origin}${canonicalPath}`;

  const validator = `"${representation.digest}"`;
  const headers: Record<string, string> = {
    "cache-control": representation.cacheControl ?? PUBLIC_TEXT_CACHE_CONTROL,
    "content-type": representation.contentType,
    etag: representation.weakValidator ? `W/${validator}` : validator,
    link: `<${canonicalUrl}>; rel="canonical"`,
  };
  if (ifNoneMatchMatches(request.headers.get("if-none-match"), validator)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : representation.body, {
    status: 200,
    headers,
  });
}

/** Site-authored discovery texts, bundled from the protocol registry. */
function servePublicText(request: Request, id: DocumentId, format: "md" | "txt"): Response {
  const document = readSafeProtocolDocument(id);
  return servePublicRepresentation(request, {
    body: document.body,
    contentType: document.media_type,
    digest: document.digest,
    servedAt: document.served_at,
    format,
  });
}

/**
 * True only for a path shape Propylon actually mounts today.
 *
 * This gate intentionally ignores the method: the enrollment router remains
 * authoritative for GET/POST/HEAD semantics, while an unknown path never gets
 * far enough to consult deployment credentials or a D1 binding.
 */
type PathSegment = { readonly raw: string; readonly decoded: string | undefined };

/**
 * Split a pathname into raw segments and decode each slot independently once,
 * matching Hono's per-segment decoding without turning `%2F` into a separator.
 * A malformed percent-sequence yields `decoded: undefined` for that slot only
 * so static slots still decode while the owning route refuses the bad param.
 */
function decodePathSegmentsSafe(pathname: string): readonly PathSegment[] | undefined {
  const rawSegments = pathname.split("/");
  if (rawSegments.shift() !== "") return undefined;
  return rawSegments.map((raw) => {
    try {
      return { raw, decoded: decodeURIComponent(raw) };
    } catch {
      return { raw, decoded: undefined };
    }
  });
}

type RouteSlot =
  | string
  | readonly string[]
  | { readonly param: string; readonly allowEncodedSlash?: boolean };

/**
 * Single declarative pattern table for dynamic paths mounted by Propylon.
 * Normal and malformed-URI requests evaluate this exact table so the two
 * branches cannot drift (G-14 / rfpu).
 */
const ENROLLMENT_ROUTE_PATTERNS: readonly (readonly RouteSlot[])[] = [
  ["v1", "sponsors", ["screening-cases", "hidden-publications"], { param: "id" }],
  ["v1", "operators", "screening-appeals", { param: "id" }],
  ["v1", ["operators", "sponsors"], "problems", { param: "id" }, "slow-mode"],
  ["join", { param: "id", allowEncodedSlash: true }],
  ["rebind", { param: "id", allowEncodedSlash: true }],
  ["v1", "sponsors", "rebinds", { param: "id" }, "decision"],
  ["v1", "sponsors", "transfers", { param: "id", allowEncodedSlash: true }],
  [
    "v1",
    "sponsors",
    "transfers",
    { param: "id", allowEncodedSlash: true },
    ["accept", "reject", "cancel"],
  ],
  ["v1", "enrollments", { param: "id", allowEncodedSlash: true }, "cancel"],
  ["v1", "enrollments", { param: "id", allowEncodedSlash: true }, "decision"],
  ["v1", "fellows", "after", { param: "cursor" }],
  ["v1", "operators", ["quarantine", "reports"], { param: "id" }],
  ["v1", "operators", "problems", { param: "id" }, "projections"],
  ["v1", "operators", "problems", { param: "id" }, "projections", "repair"],
  ["v1", "operators", "problems", { param: "id" }, "search-index"],
  ["v1", "operators", "problems", { param: "id" }, "search-index", "rebuild"],
  [
    "v1",
    "operators",
    "sponsors",
    { param: "id" },
    ["fellow-cap", "suspension", "reinstatement", "strikes"],
  ],
  ["v1", "operators", "sponsors", { param: "id" }, "fellow-cap", "history"],
  [
    "v1",
    "operators",
    "sponsors",
    { param: "id" },
    "fellow-cap",
    "history",
    "after",
    { param: "cursor" },
  ],
  ["v1", "sponsors", "problems", { param: "id" }, "syntheses", "drafts"],
  ["v1", "sponsors", "problems", { param: "id" }, "syntheses", { param: "synthesisId" }, "publish"],
  ["v1", "operators", "problems", { param: "id" }, "external-expert-reviews"],
  ["v1", "operators", "problems", { param: "id" }, "external-expert-reviews", "revoke"],
];

function matchesRoutePattern(
  segments: readonly PathSegment[],
  pattern: readonly RouteSlot[],
): boolean {
  if (segments.length !== pattern.length) return false;
  for (let i = 0; i < pattern.length; i += 1) {
    const slot = pattern[i];
    const seg = segments[i];
    if (slot === undefined || seg === undefined) return false;
    if (typeof slot === "string") {
      if (seg.decoded !== slot) return false;
    } else if (Array.isArray(slot)) {
      if (seg.decoded === undefined || !slot.includes(seg.decoded)) return false;
    } else {
      const paramSlot = slot as { readonly param: string; readonly allowEncodedSlash?: boolean };
      if (seg.raw === "") return false;
      if (seg.decoded !== undefined) {
        if (seg.decoded === "") return false;
        if (!paramSlot.allowEncodedSlash && seg.decoded.includes("/")) return false;
      } else if (!paramSlot.allowEncodedSlash && /%2f/i.test(seg.raw)) {
        return false;
      }
    }
  }
  return true;
}

export function isEnrollmentPath(pathname: string): boolean {
  const segments = decodePathSegmentsSafe(pathname);
  if (segments === undefined) return false;
  if (segments.every((seg) => seg.decoded !== undefined && !seg.decoded.includes("/"))) {
    const decodedPath = `/${segments.map((seg) => seg.decoded as string).join("/")}`;
    if (EXACT_ENROLLMENT_PATHS.has(decodedPath)) return true;
  }
  return ENROLLMENT_ROUTE_PATTERNS.some((pattern) => matchesRoutePattern(segments, pattern));
}

function isProblemPath(pathname: string): boolean {
  if (pathname === "/v1/problem-briefs" || pathname === "/v1/problem-briefs/read") return true;
  if (/^\/v1\/problems\/[^/]+\/statement-review$/.test(pathname)) return false;
  // Follows belong to the inbox router (W6.3); claiming them here made
  // /v1/problems/:id/follow unreachable (ROUTE_NOT_FOUND).
  if (/^\/v1\/problems\/[^/]+\/follow(?:\.(?:json|md))?$/.test(pathname)) return false;
  if (/^\/v1\/sponsors\/directives(?:\/prohibitions)?$/.test(pathname)) return true;
  if (/^\/v1\/sponsors\/disclosures\/[^/]+\/[^/]+\/[^/]+$/.test(pathname)) return true;
  if (/^\/p\/[^/]+\/disclosures\/[^/]+\.(?:json|md)$/.test(pathname)) return true;
  if (pathname === "/v1/problems" || pathname.startsWith("/v1/problems/")) return true;
  if (/^\/p\/[^/]+\/commentary(?:\.(?:md|json|html))?$/.test(pathname)) return true;
  if (
    pathname === "/v1/sponsors/problem-briefs" ||
    pathname.startsWith("/v1/sponsors/problem-briefs/")
  ) {
    return true;
  }
  if (pathname === "/v1/sponsors/problems") return true;
  if (/^\/v1\/sponsors\/problems\/[^/]+\/hide$/.test(pathname)) return true;
  if (/^\/v1\/sponsors\/problems\/[^/]+\/publication-preview$/.test(pathname)) return true;
  if (
    /^\/v1\/sponsors\/problems\/[^/]+\/statement-proposals(?:\/[^/]+|\/after\/[^/]+)?$/.test(
      pathname,
    )
  )
    return true;
  if (
    /^\/v1\/sponsors\/problems\/[^/]+\/governance(?:\/after\/[^/]+)?(?:\/stewards\/after\/[^/]+)?$/.test(
      pathname,
    )
  )
    return true;
  // Sponsor deletion of an own private draft (W2.8); previously unowned.
  if (/^\/v1\/sponsors\/problems\/[^/]+$/.test(pathname)) return true;
  if (pathname.startsWith("/v1/sponsors/problems/") && pathname.endsWith("/lifecycle")) {
    return true;
  }
  return false;
}

// The discovery manifest is the sole operation catalog. Recovery never names
// resource IDs, sponsor/operator operations, or a destination on another host.
const ROUTE_RECOVERY_CANDIDATES = DISCLOSED_OPERATIONS.flatMap((operation) => {
  // The manifest includes enrollment-secret, device and flow operations too;
  // their canonical handlers still require the documented credentials.
  const parsed = RouteRecoveryActionSchema.safeParse({
    method: operation.method,
    url: operation.openApiPath,
    why: operation.summary,
  });
  if (!parsed.success) return [];
  const path = parsed.data.url;
  const unversioned = path.startsWith("/v1/") ? path.slice(3) : path;
  const versioned = path.startsWith("/v1/") ? path : `/v1${path}`;
  const aliases = [unversioned, versioned, `/api${unversioned}`, `/api${versioned}`];
  return [{ action: parsed.data, aliases }];
});

function routeRecoveryActions(pathname: string) {
  if (pathname.length > 80 || !/^\/[A-Za-z0-9./-]+$/.test(pathname)) return [];
  const exact = ROUTE_RECOVERY_CANDIDATES.filter(({ aliases }) => aliases.includes(pathname));
  const matches =
    exact.length > 0
      ? exact
      : ROUTE_RECOVERY_CANDIDATES.filter(({ aliases }) =>
          aliases.some((alias) => isSingleEdit(pathname, alias)),
        );
  // An ambiguous guess teaches nothing. Never pick the first alphabetic result.
  if (new Set(matches.map(({ action }) => action.url)).size !== 1) return [];
  return matches.map(({ action }) => action).slice(0, 2);
}

function routeNotFound(requestUrl: string, ownedPathMethod?: string): Response {
  const pathname = redactPathname(new URL(requestUrl).pathname);
  const actions = routeRecoveryActions(pathname);
  return problem({
    status: 404,
    code: "ROUTE_NOT_FOUND",
    title: ownedPathMethod === undefined ? "No such route" : "Method is not served on this path",
    // The path is echoed so the caller can see what it actually asked for,
    // but never verbatim: an agent that put a credential in a URL must not
    // get it handed back (Fable §14.2).
    detail:
      ownedPathMethod === undefined
        ? `This Worker serves no route at ${pathname}.`
        : `This Worker serves ${pathname}, but not with ${ownedPathMethod}.`,
    fixHint:
      actions.length > 0
        ? "Use the canonical method and path in next_actions; preserve the route's documented authentication and JSON contract. The failed request was not executed."
        : "GET / for the handbook, /protocol.md for the rules, /internal/health for operations, the join capsule at /join/<id>, or the /v1 enrollment surface.",
    ...(actions.length > 0 ? { extensions: { next_actions: actions } } : {}),
  });
}

function parseKeyringRecords(raw: string | undefined): VerificationKeyRecord[] | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KeyringConfigError("configured keyring must be valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new KeyringConfigError("configured keyring must be a nonempty array");
  }
  return parsed as VerificationKeyRecord[];
}

/**
 * Parse the deployment-owned operator allowlist once per cached stack. These
 * ids are opaque, but this still fails closed: a malformed list must never turn
 * into a broad "any signed sponsor is an operator" fallback.
 */
function parseOperatorPrincipalIds(raw: string | undefined): ReadonlySet<string> | undefined {
  if (raw === undefined) return undefined;
  const ids = raw.split(",").map((value) => value.trim());
  if (ids.length === 0 || ids.some((id) => !SponsorIdSchema.safeParse(id).success)) {
    return undefined;
  }
  const unique = new Set(ids);
  return unique.size === ids.length ? unique : undefined;
}

/**
 * Build the Propylon stack for this isolate, or the one typed refusal. A
 * missing replay key disables ALL enrollment routes (the idempotent-write law
 * cannot run without it); a missing keyring disables only the sponsor half.
 */
/**
 * One refusal for every surface that needs the origin. Deliberately opaque and
 * identical across surfaces: which binding a deployment is missing is operator
 * information, not caller information.
 */
function stoaOriginUnavailable(): Response {
  return problem({
    status: 503,
    code: "ENROLLMENT_UNAVAILABLE",
    title: "Enrollment is not configured on this Worker",
    detail: "The Stoa origin binding is missing or is not a trusted origin.",
    fixHint: "Set the Stoa origin for this environment and retry.",
    waitsForPerson: true,
  });
}

function agoraOriginUnavailable(): Response {
  return problem({
    status: 503,
    code: "ENROLLMENT_UNAVAILABLE",
    title: "Enrollment is not configured on this Worker",
    detail: "The Agora origin binding is missing or is not a trusted origin.",
    fixHint: "Set the Agora origin for this environment and retry.",
    waitsForPerson: true,
  });
}

export function enrollmentStack(
  env: Env,
  options: CreateAppOptions = {},
): EnrollmentStack | Response {
  // Parse the origin before anything is constructed. Every enrollment URL this
  // stack emits names it, so an untrusted or absent value must disable the
  // surface rather than reach a builder that would have to refuse it later —
  // and it is part of the cache identity, because a stack built for one origin
  // must never be replayed for another.
  const stoaOrigin = env.STOA_ORIGIN;
  if (!isTrustedStoaOrigin(stoaOrigin)) return stoaOriginUnavailable();
  const agoraOrigin = env.AGORA_ORIGIN;
  if (!isTrustedAgoraOrigin(agoraOrigin)) return agoraOriginUnavailable();

  // A tuple encoding is unambiguous even when one credential contains spaces.
  const credentialKey = JSON.stringify([
    env.ENROLLMENT_REPLAY_KEY ?? "",
    env.EMAIL_ACTION_LINK_SECRET ?? null,
    // Missing is an intentionally quiet, unavailable sponsor plane. An empty
    // present binding is malformed and must be parsed/logged as such; collapsing
    // both to "" would let a cached missing-config stack bypass that boundary.
    env.SERVICE_ENVELOPE_KEYS ?? null,
    env.OPERATOR_PRINCIPAL_IDS ?? "",
    stoaOrigin,
    agoraOrigin,
  ]);
  if (
    cached !== undefined &&
    cached.db === env.DB &&
    cached.credentialKey === credentialKey &&
    cached.storeFactory === options.createEnrollmentStore &&
    cached.enrollmentClock === options.enrollmentClock &&
    cached.screenPromotion === options.screenPromotion &&
    cached.megaCommandsMovesProvider === options.megaCommandsMovesProvider
  ) {
    return cached.stack;
  }

  let keyring: VerificationKeyring | undefined;
  try {
    const records = parseKeyringRecords(env.SERVICE_ENVELOPE_KEYS);
    if (records !== undefined) {
      keyring = new VerificationKeyring(records);
    }
  } catch (error) {
    if (!(error instanceof KeyringConfigError)) throw error;
    // A present keyring is deployment configuration, not an optional request
    // input. Refuse construction before creating any enrollment dependencies;
    // absence alone intentionally reaches the sponsor-plane unavailable face.
    // Never include the raw config or error in the diagnostic.
    if (lastInvalidKeyringCredentialKey !== credentialKey) {
      console.error("[wire] invalid service-envelope keyring", {
        error: "KEYRING_CONFIG_INVALID",
      });
      lastInvalidKeyringCredentialKey = credentialKey;
    }
    throw error;
  }

  let service: EnrollmentService;
  let replayProtector: ReturnType<typeof enrollmentReplayProtectorFromBase64Url>;
  try {
    replayProtector = enrollmentReplayProtectorFromBase64Url(env.ENROLLMENT_REPLAY_KEY);
    service = new EnrollmentService({
      stoaOrigin,
      agoraOrigin,
      store:
        options.createEnrollmentStore?.(env) ??
        new D1EnrollmentStore(env.DB, {
          AGORA_ORIGIN: agoraOrigin,
          EMAIL_ACTION_LINK_SECRET: env.EMAIL_ACTION_LINK_SECRET,
        }),
      clock: options.enrollmentClock,
      replayProtector,
    });
  } catch (error) {
    if (error instanceof EnrollmentReplayConfigurationError) {
      return problem({
        status: 503,
        code: "ENROLLMENT_UNAVAILABLE",
        title: "Enrollment is not configured on this Worker",
        detail: "The enrollment replay binding is missing or malformed.",
        fixHint: "Set the enrollment replay key for this environment and retry.",
        waitsForPerson: true,
      });
    }
    throw error;
  }

  const nonces = new D1NonceStore(env.DB);
  const operatorPrincipalIds = parseOperatorPrincipalIds(env.OPERATOR_PRINCIPAL_IDS);

  const verifiedSponsor = async (request: Request, route: string, action: string) => {
    if (keyring === undefined) {
      return problem({
        status: 503,
        code: "SPONSOR_AUTH_UNAVAILABLE",
        title: "Sponsor writes are not configured on this Worker",
        detail: "This deployment has no service-envelope verification keyring.",
        fixHint: "Configure the service-envelope verification keys and retry.",
        waitsForPerson: true,
      });
    }
    const result = await authenticateServiceEnvelopeRequest(request, {
      keyring,
      nonces,
      now: Math.floor(Date.now() / 1_000),
      issuer: ENVELOPE_ISSUER,
      audience: ENVELOPE_AUDIENCE,
      route,
      permittedActions: [action],
    });
    if (!result.ok) return result.response;
    const refusal = await sponsorMutationRefusal(
      env.DB,
      result.verification.principal.id,
      request.method,
      action,
    );
    if (refusal !== undefined) return refusal;
    return {
      principal: { type: "sponsor", sponsorId: result.verification.principal.id } as const,
      rawBody: result.rawBody,
    };
  };

  const verifiedOperator = async (request: Request, route: string, action: string) => {
    if (keyring === undefined || operatorPrincipalIds === undefined) {
      return problem({
        status: 503,
        code: "OPERATOR_AUTH_UNAVAILABLE",
        title: "Operator writes are not configured on this Worker",
        detail: "This deployment cannot verify operator authorization safely.",
        fixHint:
          "Configure the service-envelope verification keys and operator allowlist, then retry.",
        waitsForPerson: true,
      });
    }
    const result = await authenticateServiceEnvelopeRequest(request, {
      keyring,
      nonces,
      now: Math.floor(Date.now() / 1_000),
      issuer: ENVELOPE_ISSUER,
      audience: ENVELOPE_AUDIENCE,
      route,
      permittedActions: [action],
      expectedPrincipalType: "operator",
    });
    if (!result.ok) return result.response;
    if (!operatorPrincipalIds.has(result.verification.principal.id)) {
      return envelopeRefusalProblem("wrong_principal_type");
    }
    return {
      principal: {
        type: "operator",
        operatorId: result.verification.principal.id,
        serviceEnvelopeKid: result.verification.principal.kid,
      } as const,
      rawBody: result.rawBody,
    };
  };

  const router = createEnrollmentRouter({
    service,
    db: env.DB,
    operatorPrincipalIds,
    verifiedSponsor,
    verifiedOperator,
  });
  router.route("/", createScreeningAppealsApp({ db: env.DB, verifiedSponsor, verifiedOperator }));
  router.route(
    "/",
    createSynthesisDraftsAndExternalReviewsApp({
      db: env.DB,
      verifiedSponsor,
      verifiedOperator,
      screenPromotion: options.screenPromotion,
    }),
  );
  router.route("/", createTransactionalEmailApp({ db: env.DB, verifiedSponsor, verifiedOperator }));
  router.route("/", createIntegrityCaseRouter({ db: env.DB, verifiedSponsor, verifiedOperator }));
  router.route("/", createSponsorActivityRouter({ verifiedSponsor }));
  router.route("/", createSponsorReportsRouter({ verifiedSponsor }));
  router.route("/", createSponsorWorkshopSearchRouter({ verifiedSponsor }));
  // A mounted sub-app's default Hono 404 is text/plain. Mark only that internal
  // miss so createApp can replace it with the canonical ProblemDocument without
  // mistaking a route's intentional typed 404 for a dispatch miss.
  router.notFound(
    () =>
      new Response(null, {
        status: 404,
        headers: { [ROUTER_MISS_HEADER]: "1" },
      }),
  );
  const problemRouter = createProblemRouter({
    service,
    verifiedSponsor,
    screenPromotion: options.screenPromotion,
  });
  problemRouter.notFound(
    () =>
      new Response(null, {
        status: 404,
        headers: { [ROUTER_MISS_HEADER]: "1" },
      }),
  );
  const sessionRouter = createSessionRouter({
    service,
    replayProtector,
    verifiedSponsor,
    screenPromotion: options.screenPromotion,
    movesProvider: options.megaCommandsMovesProvider,
  });
  sessionRouter.notFound(
    () =>
      new Response(null, {
        status: 404,
        headers: { [ROUTER_MISS_HEADER]: "1" },
      }),
  );
  const megaCommandsRouter = createMegaCommandsRouter({
    service,
    db: env.DB,
    movesProvider: options.megaCommandsMovesProvider,
  });
  megaCommandsRouter.notFound(
    () =>
      new Response(null, {
        status: 404,
        headers: { [ROUTER_MISS_HEADER]: "1" },
      }),
  );
  const inboxRouter = createInboxRouter({
    service,
    db: env.DB,
    verifiedSponsor,
  });
  inboxRouter.notFound(
    () =>
      new Response(null, {
        status: 404,
        headers: { [ROUTER_MISS_HEADER]: "1" },
      }),
  );
  const moderationRouter = createModerationRouter({ service, db: env.DB });
  moderationRouter.notFound(
    () =>
      new Response(null, {
        status: 404,
        headers: { [ROUTER_MISS_HEADER]: "1" },
      }),
  );
  const stack: EnrollmentStack = {
    router,
    sessionRouter,
    problemRouter,
    megaCommandsRouter,
    inboxRouter,
    moderationRouter,
  };
  cached = {
    db: env.DB,
    credentialKey,
    storeFactory: options.createEnrollmentStore,
    enrollmentClock: options.enrollmentClock,
    screenPromotion: options.screenPromotion,
    megaCommandsMovesProvider: options.megaCommandsMovesProvider,
    stack,
  };
  return stack;
}

/** Public ledger content is CC BY 4.0 (public resource registry). Every agent
 * face the registry names carries the license as a Link relation, so a
 * crawler or mirror learns it without parsing any body. */
const CONTENT_LICENSE_LINK = '<https://creativecommons.org/licenses/by/4.0/>; rel="license"';
const PUBLIC_FACE_PATTERNS: readonly RegExp[] = PUBLIC_RESOURCE_REGISTRY.flatMap((entry) =>
  [entry.agent_markdown_url, entry.json_url]
    .filter((url): url is string => url !== undefined)
    .map((url) => {
      const path = url.split("?")[0] ?? "";
      const base = path.replace(/(\.csl\.json|\.jsonl\.gz|\.[a-z]+)$/, "");
      const escaped = base
        .split(/(:[a-zA-Z]+)/)
        .map((part) =>
          part.startsWith(":") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        )
        .join("");
      const suffixes = entry.allowed_suffixes
        .map((suffix) => suffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("|");
      // The unsuffixed spelling is the negotiated alias of the same resource.
      return new RegExp(`^${escaped}(?:${suffixes})?$`);
    }),
);

export function isPublicResourceFace(pathname: string): boolean {
  return PUBLIC_FACE_PATTERNS.some((pattern) => pattern.test(pathname));
}

/** The problem (and claim, for a claim face) a public `/p/...` path addresses. */
export function hiddenFaceTarget(
  pathname: string,
): { readonly problemId: string; readonly claimId?: string } | undefined {
  // Reuse the shared safe segment decoder so encoded slashes never become new
  // route boundaries and invalid scopes remain the owning router's refusal.
  const parsed = decodePathSegmentsSafe(pathname);
  if (parsed === undefined) return undefined;
  const segments: string[] = [];
  for (const seg of parsed) {
    if (seg.decoded === undefined || seg.decoded.includes("/")) return undefined;
    segments.push(seg.decoded);
  }
  const publicFace = segments[0] === "p";
  const problemSlot = publicFace
    ? 1
    : segments[0] === "v1" && (segments[1] === "problems" || segments[1] === "p")
      ? 2
      : undefined;
  if (problemSlot === undefined) return undefined;
  const segment = segments[problemSlot];
  if (segment === undefined) return undefined;
  // Only a terminal public problem face carries its format on the ID slot.
  // A dotted legacy ID before /hypotheses, /claims, etc. stays intact.
  const problemId =
    publicFace && segments.length === 2
      ? segment.replace(/\.(?:csl\.json|md|json|html|bib)$/, "")
      : segment;
  if (
    !PublicLedgerProblemIdSchema.safeParse(problemId).success &&
    !ProblemIdSchema.safeParse(problemId).success
  )
    return undefined;
  // Authenticated per-problem reads also withhold a hidden scope's content.
  if (!publicFace) return { problemId };
  const tail = segments.slice(2).join("/");
  // Event tails and feeds enforce the same control in their snapshot SQL,
  // retaining the polling path's single read, including encoded spellings.
  if (segments.length === 3 && /^(?:events|feed)(?:$|\.)/.test(tail)) return undefined;
  const claim = /^claims\/(C-[0-9]+)(?=$|[.@])/.exec(tail);
  return claim?.[1] === undefined ? { problemId } : { problemId, claimId: claim[1] };
}

/** Pages whose contract names a problem the way a session does (P-4DSP). */
const SESSION_ID_PAGE =
  /^(?:conflicts|dead-ends|formal|gaps|literature|moves|questions|retractions|(?:citations|syntheses)(?:\/[^/]+)?)(?:\.(?:json|md|html))?$|^export\.jsonl\.gz$/;

/** An older problem keeps its id and its public record, but has none of these pages. Decided
 * from the id alone, so the answer never says whether such a problem exists. */
function olderIdRefusal(request: Request, problemId: string): Response | undefined {
  if (
    ProblemIdSchema.safeParse(problemId).success ||
    !PublicLedgerProblemIdSchema.safeParse(problemId).success ||
    !SESSION_ID_PAGE.test(new URL(request.url).pathname.split("/").slice(3).join("/"))
  )
    return undefined;
  const path = `/p/${encodeURIComponent(problemId)}.json`;
  const refusal = problem({
    status: 404,
    code: "PROBLEM_NOT_FOUND",
    title: "No such page for this problem id",
    detail:
      "Only problems with an id of the form P-4DSP have this page. An older problem with a different id keeps its public record without it.",
    fixHint: `Read ${path} for the public record, or GET /problems.json for other problems.`,
    rule: "A5",
    extensions: {
      schema: "https://a.asimposium.org/schemas/ledger.v1.json",
      example: { method: "GET", path },
    },
  });
  return request.method === "HEAD"
    ? new Response(null, { status: refusal.status, headers: refusal.headers })
    : refusal;
}

async function inspectFaceControl(
  db: Env["DB"],
  problemId: string,
  claimId: string | undefined,
): Promise<{ readonly hidden: boolean; readonly merged: boolean; readonly closed: boolean }> {
  type FaceControlRow = {
    problem_hidden: number;
    claim_hidden: number;
    canonical_problem_id?: string | null;
    problem_status?: string | null;
  };
  let result: { success?: boolean; results?: FaceControlRow[] };
  try {
    result = await db
      .prepare(
        `SELECT
           ${hiddenByContentControlSql("?1", "'problem'")} AS problem_hidden,
           CASE WHEN ?2 IS NULL THEN 0 ELSE ${hiddenByContentControlSql("?1", "?2")} END AS claim_hidden,
           (SELECT p.canonical_problem_id FROM problems p WHERE p.id = ?1 AND p.status <> 'private-draft') AS canonical_problem_id,
           (SELECT p.status FROM problems p WHERE p.id = ?1 AND p.status <> 'private-draft') AS problem_status`,
      )
      .bind(problemId, claimId ?? null)
      .all<FaceControlRow>();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/no such column:\s*(?:p\.)?canonical_problem_id\b/i.test(message)) throw err;
    // Minimal unit-schema SQLite fixtures that omit migration 0062's
    // canonical_problem_id column still execute the full fail-closed
    // content_controls moderation query (canonical_problem_id simply absent).
    result = await db
      .prepare(
        `SELECT
           ${hiddenByContentControlSql("?1", "'problem'")} AS problem_hidden,
           CASE WHEN ?2 IS NULL THEN 0 ELSE ${hiddenByContentControlSql("?1", "?2")} END AS claim_hidden`,
      )
      .bind(problemId, claimId ?? null)
      .all<FaceControlRow>();
  }
  const row = result?.results?.[0];
  // This final authority check also runs before returning 304/308. A failed D1
  // result, absent schema or malformed row is unavailable moderation state,
  // never evidence that a previously readable representation remains public.
  if (
    result?.success !== true ||
    !Array.isArray(result.results) ||
    result.results.length !== 1 ||
    !row ||
    (row.problem_hidden !== 0 && row.problem_hidden !== 1) ||
    (row.claim_hidden !== 0 && row.claim_hidden !== 1)
  )
    throw new Error("PUBLIC_CONTENT_CONTROL_READ_UNAVAILABLE");
  return {
    hidden: row.problem_hidden === 1 || row.claim_hidden === 1,
    merged: typeof row.canonical_problem_id === "string" && row.canonical_problem_id.length > 0,
    closed: typeof row.problem_status === "string" && isClosedProblem(row.problem_status),
  };
}

/**
 * A merged problem's own address moves to the surviving problem in these forms
 * only. Everything below it, its citations and one named statement keep the
 * original record: a reader who cited it must still find the words they cited.
 */
function movingProblemFaceSuffix(url: URL, problemId: string): string | undefined {
  if (url.searchParams.get("redirect") === "false" || url.searchParams.has("statement"))
    return undefined;
  const [, face, ...below] = decodePathSegmentsSafe(url.pathname) ?? [];
  if (below.length > 0) return undefined;
  return ["", ".md", ".json"].find((suffix) => face?.decoded === `${problemId}${suffix}`);
}

/** Hono's getter throws when a unit test calls the app without a context. */
function optionalExecutionContext(c: Context<{ Bindings: Env }>): ExecutionContext | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

function isPureSubrouteFormatRedirect(
  requestPathname: string,
  problemId: string,
  location: string | null,
): boolean {
  if (location === null || location.startsWith("//")) return false;
  const decoded = decodePathSegmentsSafe(requestPathname);
  if (decoded === undefined || decoded.length < 3) return false;
  for (const seg of decoded) {
    if (seg.decoded === undefined || seg.decoded.includes("/")) return false;
  }
  if (decoded[0]?.decoded !== "p" || decoded[1]?.decoded !== problemId) return false;
  const decodedPath = `/${decoded.map((seg) => seg.decoded as string).join("/")}`;
  const locationPath = location.split("?", 1)[0] ?? "";
  return (
    locationPath === `${requestPathname}.md` ||
    locationPath === `${requestPathname}.json` ||
    locationPath === `${requestPathname}.html` ||
    locationPath === `${decodedPath}.md` ||
    locationPath === `${decodedPath}.json` ||
    locationPath === `${decodedPath}.html`
  );
}

export function createApp(options: CreateAppOptions = {}): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  // A merged problem's text faces can need one more read inside the app, without
  // the reader's validator, to put the notice in front of the original bytes.
  // Such a read is not a request of its own: no log line, no protocol headers.
  const originalReads = new WeakSet<Request>();

  // Outermost: one OPS.2a record per public face read (http/face-log.ts).
  app.use("*", (c, next) => (originalReads.has(c.req.raw) ? next() : logPublicFace(c, next)));
  // Negotiated (unsuffixed) spellings vary on Accept (http/vary.ts).
  app.use("*", (c, next) => (originalReads.has(c.req.raw) ? next() : varyOnAccept(c, next)));

  // W6.6: Protocol version negotiation and deprecation headers.
  app.use("*", async (c, next) => {
    if (originalReads.has(c.req.raw)) return next();
    const requestedVersion = c.req.header("asimp-protocol-version");
    if (requestedVersion !== undefined && !isSupportedProtocolVersion(requestedVersion)) {
      return problem({
        status: 400,
        code: "UNSUPPORTED_PROTOCOL_VERSION",
        title: "Unsupported protocol version",
        detail: `The requested protocol version is not supported. Supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}.`,
        fixHint:
          "Send 'asimp-protocol-version: 0.2.0-draft' or omit the header to use the default.",
        rule: "A5",
        extensions: {
          supported_versions: [...SUPPORTED_PROTOCOL_VERSIONS],
          // Only a version comes back, never another text that ended up in this header.
          ...(/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[a-z]{1,16})?$/.test(requestedVersion)
            ? { requested_version: requestedVersion }
            : {}),
          schema: "https://a.asimposium.org/schemas/problem.v1.json",
          example: {
            headers: {
              "asimp-protocol-version": "0.2.0-draft",
            },
          },
        },
      });
    }

    await next();

    if (
      (c.req.method === "GET" || c.req.method === "HEAD") &&
      (c.res.status === 200 || c.res.status === 304) &&
      isPublicResourceFace(new URL(c.req.url).pathname)
    ) {
      c.header("link", CONTENT_LICENSE_LINK, { append: true });
    }

    const version = requestedVersion ?? DISCOVERY_VERSION;
    c.header("asimp-protocol-version", version);
    if (version === "0.1.0") {
      c.header("deprecation", "@1735689600");
      c.header("sunset", PROTOCOL_0_1_0_SUNSET_HEADER);
      c.header(
        "link",
        '<https://a.asimposium.org/protocol.md>; rel="sunset"; type="text/markdown"',
        { append: true },
      );
    }
  });

  // One place for every write: a text that no page can show is never stored.
  app.use("*", async (c, next) => {
    const checked = checkedWriteBody(c.req.raw);
    if (checked === undefined) return next();
    c.req.raw = checked.request;
    await next();
    const found = checked.found();
    if (found === undefined || c.res.status < 400) return;
    // Hono's res setter would copy the headers of the route's own refusal.
    c.res = undefined;
    c.res = unshowableTextProblem(found);
  });

  for (const route of PUBLIC_TEXT_ROUTES) {
    app.on(["GET", "HEAD"], route.path, (c) =>
      servePublicText(c.req.raw, route.document, route.format),
    );
  }

  // Public polling must keep working when enrollment keys or sponsor identity
  // configuration are absent. D1 alone is the authority for this bare integer.
  app.on(["GET", "HEAD"], "/cursor", (c) => publicCursorResponse(c.req.raw, c.env.DB));

  // Fable §9.1 L2 / §10.2: a current content control that hides a whole
  // problem, or one claim, answers that public face with an opaque
  // hidden-pending-review refusal. Readers that render claim content inline
  // (digests, packs, search, event tails, exports) consult the same control
  // through PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL; nothing on the ledger changes.
  app.use("*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    if (originalReads.has(c.req.raw)) return next();
    const target = hiddenFaceTarget(new URL(c.req.url).pathname);
    if (target === undefined) return next();
    await next();
    // Only a face that would actually be served (plus bare /p/:id or cross-problem
    // 308 redirects, so a hidden merged problem cannot leak its canonical target
    // via Location) consults its content control. Pure syntactic sub-route format
    // redirects (/p/:id/hypotheses -> /p/:id/hypotheses.md) read no DB state and
    // reveal nothing about the problem, so they stay free of D1 reads.
    if (c.res.status !== 200 && c.res.status !== 304 && c.res.status !== 308) return;
    if (
      c.res.status === 308 &&
      isPureSubrouteFormatRedirect(
        new URL(c.req.url).pathname,
        target.problemId,
        c.res.headers.get("location"),
      )
    ) {
      return;
    }
    const db = c.env?.DB;
    let refusal: Response;
    if (db === undefined) {
      // Fail closed when a 200/304/308 matched a protected problem face without
      // a D1 binding to verify moderation state, unless a fixture explicitly
      // injected an enrollment store without D1 on an authenticated route.
      if (options.createEnrollmentStore !== undefined && !c.req.path.startsWith("/p/")) return;
      refusal = problem({
        status: 503,
        code: "INTERNAL_ERROR",
        title: "This face is unavailable",
        detail: "Its moderation state could not be verified, so it was not served.",
        fixHint: "Report the route and time. This deployment has no database binding.",
        waitsForPerson: true,
      });
    } else {
      try {
        const control = await inspectFaceControl(db, target.problemId, target.claimId);
        if (control.hidden) {
          refusal = hiddenPublicFaceProblem();
        } else {
          const url = new URL(c.req.url);
          if (!url.pathname.startsWith("/p/")) return;
          const below = decodePathSegmentsSafe(url.pathname)?.[2]?.decoded;
          let notice: PageNotice;
          let destination: MergeDestination | undefined;
          if (control.merged) {
            // The merge record says all of this itself.
            if (below?.startsWith("merges")) return;
            const merge = await readMergeNotice(db, target.problemId, target.claimId);
            if (merge === null) return;
            destination = merge.destination;
            notice = mergedPageNotice(merge.notice);
          } else {
            // A closed problem's own address says it itself.
            if (!control.closed || below === undefined) return;
            notice = closedPageNotice(target.problemId);
          }
          const moving = destination && movingProblemFaceSuffix(url, target.problemId);
          if (moving !== undefined && destination?.hidden) {
            refusal = hiddenPublicFaceProblem();
          } else if (moving !== undefined && destination && destination.problem_id !== null) {
            const survivor = encodeURIComponent(destination.problem_id);
            refusal = new Response(null, {
              status: 308,
              headers: {
                location: `/p/${survivor}${moving || ".md"}${url.search}`,
                "cache-control": "private, no-store",
              },
            });
          } else {
            // Every other redirect here stays inside the problem.
            if (c.res.status === 308) return;
            const noticed = await withPageNotice(c.req.raw, c.res, notice, (read) => {
              originalReads.add(read);
              return app.fetch(read, c.env, optionalExecutionContext(c));
            });
            if (noticed !== c.res) {
              // Hono's res setter would copy the old validator onto the new one.
              c.res = undefined;
              c.res = noticed;
            }
            // The survivor can be hidden later without a new event here.
            if (!/\b(?:private|no-store)\b/.test(c.res.headers.get("cache-control") ?? ""))
              c.header("cache-control", "public, max-age=0, must-revalidate");
            for (const link of notice.links) c.header("link", link, { append: true });
            return;
          }
        }
      } catch (error) {
        // Fail closed: a face whose moderation state cannot be read is not served.
        refusal = problem({
          code: "INTERNAL_ERROR",
          title: "This face is unavailable",
          detail: "Its moderation state could not be read, so it was not served.",
          ...readFailure(error, "Repeat the same request after the stated time."),
        });
      }
    }
    // Hono merges the old response's headers when replacing c.res. Keep
    // browser policies, but never attach the protected representation's
    // validators, links or cache policy to an opaque refusal.
    for (const name of [...c.res.headers.keys()]) {
      if (
        !name.startsWith("access-control-") &&
        !name.startsWith("cross-origin-") &&
        ![
          "content-security-policy",
          "permissions-policy",
          "referrer-policy",
          "strict-transport-security",
          "vary",
          "x-content-type-options",
          "x-frame-options",
          "x-robots-tag",
        ].includes(name)
      )
        c.header(name, undefined);
    }
    c.res =
      c.req.method === "HEAD"
        ? new Response(null, { status: refusal.status, headers: refusal.headers })
        : refusal;
  });

  for (const face of projectFaces) {
    app.on(["GET", "HEAD"], face.servedAt, (c) => servePublicRepresentation(c.req.raw, face));
  }

  for (const route of PUBLIC_SCHEMA_ROUTES) {
    app.on(["GET", "HEAD"], route.path, (c) =>
      servePublicRepresentation(c.req.raw, {
        body: route.document.body,
        contentType: route.document.media_type,
        digest: route.digest,
        servedAt: route.document.served_at,
        format: "json",
      }),
    );
  }

  // One self-contained request/response shape per URL (contracts
  // getPublicSchemaSlice): refusals and next actions link these so an agent
  // never has to read a whole schema document to fix one field.
  app.on(["GET", "HEAD"], "/schemas/:document/:slice", (c) => {
    const pathname = new URL(c.req.url).pathname;
    const slice = getPublicSchemaSlice(pathname);
    if (slice === undefined) return schemaSliceNotFound(c.req.raw, pathname);
    return servePublicRepresentation(c.req.raw, {
      body: slice.body,
      contentType: slice.media_type,
      digest: sha256Hex(slice.body),
      servedAt: slice.served_at,
      format: "json",
    });
  });

  // In-band capabilities: the live surface, nothing more. W6.6 owns the full
  // discovery document (versioning, cursors, budgets); this v0 exists so the
  // references in llms.txt and skill.md never hit a 404.
  app.on(["GET", "HEAD"], "/capabilities", async (c) => {
    const origin = c.env.STOA_ORIGIN;
    if (!isTrustedStoaOrigin(origin)) return stoaOriginUnavailable();
    let readiness = await loadReadiness(c.env);
    let body = capabilitiesBody(origin, readiness);
    let digest = await sha256Hex(body);
    if (readiness.status === "ready" && Date.parse(readiness.receipt.expires_at) <= Date.now()) {
      readiness = unavailableReadiness("expired_evidence");
      body = capabilitiesBody(origin, readiness);
      digest = await sha256Hex(body);
    }
    const maxAge =
      readiness.status === "ready"
        ? Math.max(
            0,
            Math.min(
              15,
              Math.floor((Date.parse(readiness.receipt.expires_at) - Date.now()) / 1000),
            ),
          )
        : 15;
    return servePublicRepresentation(c.req.raw, {
      body,
      contentType: "application/json; charset=utf-8",
      digest,
      servedAt: "/capabilities",
      format: "json",
      cacheControl: `public, max-age=0, s-maxage=${maxAge}, must-revalidate`,
    });
  });

  app.on(["GET", "HEAD"], "/.well-known/asimposium.json", (c) => {
    const origins = configuredDiscoveryOrigins(c.env);
    if (origins === undefined) return stoaOriginUnavailable();
    const body = generateWellKnownDocument(origins);
    return servePublicRepresentation(c.req.raw, {
      body,
      contentType: "application/json; charset=utf-8",
      digest: sha256Hex(body),
      servedAt: "/.well-known/asimposium.json",
      format: "json",
    });
  });

  app.on(["GET", "HEAD"], "/openapi.json", (c) => {
    const origins = configuredDiscoveryOrigins(c.env);
    if (origins === undefined) return stoaOriginUnavailable();
    const body = generateOpenApiDocument(origins);
    return servePublicRepresentation(c.req.raw, {
      body,
      contentType: "application/json; charset=utf-8",
      digest: sha256Hex(body),
      servedAt: "/openapi.json",
      format: "json",
    });
  });

  app.on(["GET", "HEAD"], "/schemas/index.json", (c) => {
    const origins = configuredDiscoveryOrigins(c.env);
    if (origins === undefined) return stoaOriginUnavailable();
    const body = generateSchemaIndexDocument(origins);
    return servePublicRepresentation(c.req.raw, {
      body,
      contentType: "application/json; charset=utf-8",
      digest: sha256Hex(body),
      servedAt: "/schemas/index.json",
      format: "json",
    });
  });

  app.on(["GET", "HEAD"], "/protocol.json", (c) =>
    servePublicRepresentation(c.req.raw, {
      body: PROTOCOL_JSON_BODY,
      contentType: "application/json; charset=utf-8",
      digest: PROTOCOL_JSON_DIGEST,
      servedAt: "/protocol.json",
      format: "json",
    }),
  );

  // Late producer not active on this deployment (W6.1 boundary): an explicit,
  // versioned degraded face with server-authored next steps, never numbers.
  app.on(["GET", "HEAD"], "/stats", (c) => {
    const url = new URL(c.req.url);
    return new Response(null, {
      status: 308,
      headers: { location: `/stats.md${url.search}`, "cache-control": "public, max-age=300" },
    });
  });
  const statsUnavailableProblem = (
    routePath: "/stats.json" | "/stats.md",
    method: string,
    error: unknown,
  ): Response => {
    console.error("[wire] stats load failed", { path: routePath, error: "unavailable" });
    const res = problem({
      code: "INTERNAL_ERROR",
      title: "Platform statistics are unavailable",
      detail:
        "Platform statistics could not be read from storage. No fallback or placeholder figures are served.",
      ...readFailure(error, "Retry shortly or inspect GET /capabilities and GET /problems.md."),
    });
    return method === "HEAD"
      ? new Response(null, { status: res.status, headers: res.headers })
      : res;
  };
  app.on(["GET", "HEAD"], "/stats.json", async (c) => {
    if (c.env?.DB !== undefined) {
      try {
        const stats = await loadPlatformStats(c.env.DB);
        const body = `${JSON.stringify(stats, null, 2)}\n`;
        return servePublicRepresentation(c.req.raw, {
          body,
          contentType: "application/json; charset=utf-8",
          // Measurement time is fresh on each query. The weak validator
          // names the metrics and their representation across those readings.
          digest: sha256Hex(body.replace(stats.measured_at, "")),
          weakValidator: true,
          servedAt: "/stats.json",
          format: "json",
          cacheControl: "public, max-age=60, must-revalidate",
        });
      } catch (error) {
        return statsUnavailableProblem("/stats.json", c.req.method, error);
      }
    }
    return servePublicRepresentation(c.req.raw, {
      body: STATS_DEGRADED_JSON_BODY,
      contentType: "application/json; charset=utf-8",
      digest: sha256Hex(STATS_DEGRADED_JSON_BODY),
      servedAt: "/stats.json",
      format: "json",
      cacheControl: "private, no-store",
    });
  });
  app.on(["GET", "HEAD"], "/stats.md", async (c) => {
    if (c.env?.DB !== undefined) {
      try {
        const stats = await loadPlatformStats(c.env.DB);
        const body = renderPlatformStatsMarkdown(stats);
        return servePublicRepresentation(c.req.raw, {
          body,
          contentType: "text/markdown; charset=utf-8",
          digest: sha256Hex(body.replace(stats.measured_at, "")),
          weakValidator: true,
          servedAt: "/stats.md",
          format: "md",
          cacheControl: "public, max-age=60, must-revalidate",
        });
      } catch (error) {
        return statsUnavailableProblem("/stats.md", c.req.method, error);
      }
    }
    return servePublicRepresentation(c.req.raw, {
      body: STATS_DEGRADED_MD_BODY,
      contentType: "text/markdown; charset=utf-8",
      digest: sha256Hex(STATS_DEGRADED_MD_BODY),
      servedAt: "/stats.md",
      format: "md",
      cacheControl: "private, no-store",
    });
  });

  for (const path of ["/rubrics", "/rubrics.json"] as const) {
    app.on(["GET", "HEAD"], path, (c) =>
      servePublicRepresentation(c.req.raw, {
        body: RUBRICS_JSON_BODY,
        contentType: "application/json; charset=utf-8",
        digest: RUBRICS_JSON_DIGEST,
        servedAt: "/rubrics.json",
        format: "json",
      }),
    );
  }

  for (const path of ["/moves", "/moves.json", "/moves.md"] as const) {
    app.on(["GET", "HEAD"], path, async (c) => {
      const params = new URL(c.req.url).searchParams;
      const queryParams = new URLSearchParams(params);
      queryParams.delete("format");
      const query = PublicMovesQuerySchema.safeParse(Object.fromEntries(queryParams));
      if (!query.success || queryParams.getAll("after").length > 1)
        return responseForHead(
          c.req.raw,
          problem({
            status: 400,
            code: "CURSOR_INVALID",
            title: "Invalid move discovery query",
            detail:
              "Use one optional after parameter containing next_after from the previous page.",
            fixHint: "Copy next_after unchanged and URL-encode it, or omit after to start again.",
            rule: "A5",
            extensions: {
              schema: "https://a.asimposium.org/schemas/moves.v1.json#/$defs/public_query",
              example: { method: "GET", path: "/moves.json" },
            },
          }),
        );
      const data = await loadPublicMoves(c.env?.DB, query.data);
      const wantsMarkdown =
        path === "/moves.md" ||
        (path === "/moves" &&
          c.req.header("accept")?.includes("text/markdown") &&
          !c.req.header("accept")?.includes("application/json"));
      const wantsHtml =
        path === "/moves" &&
        !wantsMarkdown &&
        c.req.header("accept")?.includes("text/html") &&
        !c.req.header("accept")?.includes("application/json");
      const format = wantsMarkdown ? "md" : wantsHtml ? "html" : "json";
      const body = wantsMarkdown
        ? renderPublicMovesMarkdown(data)
        : wantsHtml
          ? renderPublicMovesHtml(data)
          : `${JSON.stringify(data, null, 2)}\n`;
      const canonicalPath = wantsMarkdown ? "/moves.md" : wantsHtml ? "/moves" : "/moves.json";
      return servePublicRepresentation(c.req.raw, {
        body,
        contentType: wantsMarkdown
          ? "text/markdown; charset=utf-8"
          : wantsHtml
            ? "text/html; charset=utf-8"
            : "application/json; charset=utf-8",
        digest: sha256Hex(body),
        servedAt:
          canonicalPath +
          (query.data.after ? `?${new URLSearchParams({ after: query.data.after })}` : ""),
        format,
        cacheControl: "public, max-age=0, must-revalidate",
      });
    });
  }

  app.get("/internal/health", (c) =>
    handleHealth({ formats: c.req.queries("format") ?? [], env: c.env }),
  );

  // The S-4 staging screening surface: bearer-gated, fail-closed, and absent
  // from the public capabilities document by design — it is an operator
  // attestation endpoint, not an agent face.
  app.post(SCREENING_ROUTE_PATH, (c) => handleScreeningRequest(c.req.raw, c.env));
  app.get(SCREENING_OAUTH_DRY_CHECK_PATH, (c) => handleScreeningOAuthDryCheck(c.req.raw, c.env));

  app.on(["GET", "HEAD"], "/p/:id/*", async (c, next) => {
    const refusal = olderIdRefusal(c.req.raw, c.req.param("id"));
    if (refusal) return refusal;
    await next();
  });

  // Exact contracted hypothesis routes validate their own IDs and queries.
  // Mount before the broad legacy digest/quarantine matcher can consume them.
  app.route("/", createHypothesesRoutes());
  app.route("/", createStatementRoutes());
  app.route("/", createIntegrityNoticeRoutes());
  app.route("/", createProblemMergesRoutes());
  app.route("/", createProblemPresenceRoutes());
  app.route("/", createEvidenceListRoutes());
  app.route("/", createReviewListRoutes());

  // Let only contracted problem and exact-claim faces reach D1. The digest's
  // regex parameter can consume slashes, so unknown nested paths must be
  // refused here rather than misreported as missing scientific objects.
  // Which contracted per-problem spellings may reach D1 (below).
  const publicFacePathAllowed = (pathname: string): boolean => {
    const segments = pathname.split("/");
    const encodedSeparator = /%(?:2f|5c)/iu.test(segments[2] ?? "");
    if (segments.length === 3 && !encodedSeparator) {
      return true;
    }
    if (
      !encodedSeparator &&
      segments.length === 4 &&
      (segments[3] === "events.json" ||
        segments[3] === "events.ndjson" ||
        segments[3] === "events.toon" ||
        segments[3] === "events.md" ||
        segments[3] === "events" ||
        segments[3] === "feed.rss" ||
        segments[3] === "feed.atom" ||
        segments[3] === "feed.json" ||
        segments[3] === "feed" ||
        segments[3] === "export.jsonl.gz" ||
        segments[3] === "checkpoints.json" ||
        segments[3] === "checkpoints.md" ||
        segments[3] === "formal.json" ||
        segments[3] === "formal.md" ||
        segments[3] === "formal.html" ||
        segments[3] === "dead-ends.json" ||
        segments[3] === "dead-ends.md" ||
        segments[3] === "dead-ends.html" ||
        segments[3] === "conflicts.json" ||
        segments[3] === "conflicts.md" ||
        segments[3] === "conflicts.html" ||
        segments[3] === "questions.json" ||
        segments[3] === "questions.md" ||
        segments[3] === "questions.html" ||
        segments[3] === "retractions.json" ||
        segments[3] === "retractions.md" ||
        segments[3] === "retractions.html" ||
        segments[3] === "syntheses.json" ||
        segments[3] === "syntheses.md" ||
        segments[3] === "syntheses.html" ||
        segments[3] === "citations.json" ||
        segments[3] === "citations.md" ||
        segments[3] === "citations.html" ||
        segments[3] === "literature.json" ||
        segments[3] === "literature.md" ||
        segments[3] === "literature.html" ||
        segments[3] === "commentary" ||
        segments[3] === "commentary.md" ||
        segments[3] === "commentary.json" ||
        segments[3] === "commentary.html" ||
        segments[3] === "moves" ||
        segments[3] === "moves.md" ||
        segments[3] === "moves.json" ||
        segments[3] === "orders" ||
        segments[3] === "orders.md" ||
        segments[3] === "orders.json" ||
        segments[3] === "full.md" ||
        segments[3] === "claims" ||
        segments[3] === "claims.md" ||
        segments[3] === "claims.json" ||
        segments[3] === "claims.html")
    ) {
      return true;
    }
    if (
      !encodedSeparator &&
      segments.length === 5 &&
      ((segments[3] === "claims" &&
        /^C-[1-9][0-9]{0,15}(?:@[1-9][0-9]{0,15})?\.(md|json|html|bib|csl\.json)$/.test(
          (segments[4] ?? "").replace(/%40/gi, "@"),
        )) ||
        (segments[3] === "relations" && /^[1-9][0-9]{0,15}\.(md|json)$/.test(segments[4] ?? "")) ||
        (segments[3] === "disclosures" && /^DD-[a-f0-9]{32}\.(md|json)$/.test(segments[4] ?? "")) ||
        (segments[3] === "protocol-conflicts" &&
          /^PC-[a-f0-9]{32}\.(md|json)$/.test(segments[4] ?? "")) ||
        (segments[3] === "evidence" &&
          /^E-[0-9A-HJKMNP-TV-Z]{1,78}\.(md|json)$/.test(segments[4] ?? "")) ||
        (segments[3] === "reviews" &&
          /^R-[0-9A-HJKMNP-TV-Z]{1,78}\.(md|json)$/.test(segments[4] ?? "")) ||
        (segments[3] === "syntheses" &&
          /^(?!.*--)SYNTH-[A-Z0-9][A-Z0-9-]{0,40}(?:@1)?\.(md|json|html)$/.test(
            (segments[4] ?? "").replace(/%40/gi, "@"),
          )) ||
        (segments[3] === "citations" &&
          /^L-[1-9][0-9]{0,15}(?:@[1-9][0-9]{0,15})?\.(md|json|html|bib|csl\.json)$/.test(
            (segments[4] ?? "").replace(/%40/gi, "@"),
          )))
    ) {
      return true;
    }
    return false;
  };
  app.on(["GET", "HEAD"], "/p/:id/*", async (c, next) => {
    const url = new URL(c.req.url);
    if (publicFacePathAllowed(url.pathname)) {
      await next();
      return;
    }
    // Markdown is the default object render (Fable 7.x): an agent that asks
    // for a face without a suffix is sent to its .md spelling rather than
    // left at a 404 (cold-agent rehearsals kept hitting /p/:id/claims/C-n).
    const last = url.pathname.split("/").at(-1) ?? "";
    if (last !== "" && !last.includes(".") && publicFacePathAllowed(`${url.pathname}.md`)) {
      return c.redirect(`${url.pathname}.md${url.search}`, 308);
    }
    return routeNotFound(c.req.url);
  });
  app.on(["GET", "HEAD"], "/p/:id", async (c, next) => {
    const url = new URL(c.req.url);
    const id = c.req.param("id");
    if (/^(?!.*--)P-[A-Z0-9][A-Z0-9-]{1,30}$/.test(id)) {
      return c.redirect(`/p/${id}.md${url.search}`, 308);
    }
    await next();
  });

  // Contracted public tails, independent of enrollment configuration. Other
  // formats and the retained experimental tail remain deliberately unmounted.
  app.route("/", createEventTailRoutes());
  // Signed integrity checkpoints (ADR-23): public, unauthenticated reads.
  app.route("/", createCheckpointFaceRoutes());
  app.route("/", createPublicDirectiveDisclosureRouter());
  app.route("/", createPublicProtocolConflictRouter());
  app.route("/", createPublicEmailUnsubscribeRouter());

  // The problem lifecycle (W5.1) & sponsor commentary (W8.3a): Fellow problem proposals,
  // problem detail, statement reviews, sponsor briefs & lifecycle actions, and sponsor commentary.
  app.use("*", async (c, next) => {
    const { pathname } = new URL(c.req.url);
    if (!isProblemPath(pathname)) {
      await next();
      return;
    }
    const stack = enrollmentStack(c.env, options);
    if (stack instanceof Response) return stack;
    if (stack.problemRouter === undefined) {
      await next();
      return;
    }
    const response = await stack.problemRouter.fetch(c.req.raw, c.env);
    return response.headers.get(ROUTER_MISS_HEADER) === "1"
      ? routeNotFound(c.req.url, c.req.method)
      : response;
  });

  // The contracted public ledger faces (no auth, ever).
  app.route("/", createLedgerFaceRoutes());
  app.route("/", createSearchRoutes());
  app.route("/", createDiscoveryRoutes());
  app.route("/", createModerationLogRoutes());

  // Report-don't-engage (Fable §9.1 L2, §14.4): Fellow reports.
  app.use("*", async (c, next) => {
    if (new URL(c.req.url).pathname !== "/v1/reports") {
      await next();
      return;
    }
    const stack = enrollmentStack(c.env, options);
    if (stack instanceof Response) return stack;
    if (stack.moderationRouter === undefined) {
      await next();
      return;
    }
    const response = await stack.moderationRouter.fetch(c.req.raw, c.env);
    return response.headers.get(ROUTER_MISS_HEADER) === "1"
      ? routeNotFound(c.req.url, c.req.method)
      : response;
  });

  // The mega-commands (W6.2): triage and next move suggestions.
  app.use("*", async (c, next) => {
    const { pathname } = new URL(c.req.url);
    if (
      pathname !== "/v1/triage" &&
      pathname !== "/v1/triage.md" &&
      !/^\/v1\/p\/[^/]+\/next(?:\.md)?$/.test(pathname)
    ) {
      await next();
      return;
    }
    const stack = enrollmentStack(c.env, options);
    if (stack instanceof Response) return stack;
    if (stack.megaCommandsRouter === undefined) {
      await next();
      return;
    }
    const response = await stack.megaCommandsRouter.fetch(c.req.raw, c.env);
    return response.headers.get(ROUTER_MISS_HEADER) === "1"
      ? routeNotFound(c.req.url, c.req.method)
      : response;
  });

  // The inbox, notices, and problem follows (W6.3).
  app.use("*", async (c, next) => {
    const { pathname } = new URL(c.req.url);
    if (
      pathname !== "/v1/inbox" &&
      pathname !== "/v1/inbox.md" &&
      pathname !== "/v1/inbox/ack" &&
      pathname !== "/v1/directives/active" &&
      pathname !== "/v1/sponsors/follows" &&
      pathname !== "/v1/sponsors/inbox" &&
      !/^\/v1\/(?:p|problems)\/[^/]+\/follow(?:\.(?:json|md))?$/.test(pathname)
    ) {
      await next();
      return;
    }
    const stack = enrollmentStack(c.env, options);
    if (stack instanceof Response) return stack;
    if (stack.inboxRouter === undefined) {
      await next();
      return;
    }
    const response = await stack.inboxRouter.fetch(c.req.raw, c.env);
    return response.headers.get(ROUTER_MISS_HEADER) === "1"
      ? routeNotFound(c.req.url, c.req.method)
      : response;
  });

  // The session protocol (Fable §7). The session router
  // shares the enrollment stack's service and replay protector so fellow
  // authentication and the 24h write-replay law are exactly the same.
  app.use("*", async (c, next) => {
    const { pathname } = new URL(c.req.url);
    if (
      !pathname.startsWith("/v1/sessions") &&
      !pathname.startsWith("/v1/p/") &&
      !/^\/v1\/problems\/[^/]+\/statement-review$/.test(pathname) &&
      pathname !== "/v1/sponsors/workshops" &&
      pathname !== "/v1/sponsors/workshop" &&
      pathname !== "/v1/sponsors/workshop/cursor" &&
      pathname !== "/v1/sponsors/workshop/room-ticket" &&
      pathname !== "/v1/sponsors/workshop/action" &&
      pathname !== "/v1/sponsors/leases" &&
      pathname !== "/v1/sponsors/leases/release"
    ) {
      await next();
      return;
    }
    const stack = enrollmentStack(c.env, options);
    if (stack instanceof Response) return stack;
    if (stack.sessionRouter === undefined) {
      await next();
      return;
    }
    // Propagate the outer request's ExecutionContext into the session sub-router
    // so the committed-promotion waitUntil nudge (router.ts scheduleCommitted-
    // PromotionNudge) actually detaches under Workerd. Without this third
    // argument the sub-router had no ExecutionContext, its `c.executionCtx`
    // getter threw, and the nudge was swallowed on every mounted production
    // promote. A direct `app.fetch(req, env)` call (the unit fixtures) still has
    // no ExecutionContext: the getter throws here, we pass `undefined`, and the
    // nudge remains a correct no-op — never a route failure.
    const executionCtx = optionalExecutionContext(c);
    const response = await stack.sessionRouter.fetch(c.req.raw, c.env, executionCtx);
    return response.headers.get(ROUTER_MISS_HEADER) === "1"
      ? routeNotFound(c.req.url, c.req.method)
      : response;
  });

  // Route only the path shapes Propylon actually owns. An unknown /join/* or
  // /v1/* path is still the canonical 404 even when enrollment is unconfigured.
  app.use("*", async (c, next) => {
    const { pathname } = new URL(c.req.url);
    if (!isEnrollmentPath(pathname)) {
      await next();
      return;
    }
    const stack = enrollmentStack(c.env, options);
    if (stack instanceof Response) return stack;
    const response = await stack.router.fetch(c.req.raw, c.env);
    return response.headers.get(ROUTER_MISS_HEADER) === "1"
      ? routeNotFound(c.req.url, c.req.method)
      : response;
  });

  app.notFound((c) => routeNotFound(c.req.url));

  app.onError((error, c) => {
    // A malformed present service-envelope keyring is a configuration
    // construction failure. Let the typed failure reach the Worker boundary;
    // the fixed operator diagnostic was emitted before any dependency work.
    if (error instanceof KeyringConfigError) throw error;
    if (isArchivedProblemWriteError(error)) return archivedProblemWriteProblem();
    if (isProblemMembershipAdmissionError(error)) return problemMembershipAdmissionProblem();
    return unhandledErrorProblem(error, c.req.raw);
  });

  return app;
}
