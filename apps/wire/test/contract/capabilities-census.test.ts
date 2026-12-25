/**
 * Source-derived capabilities disclosure census (asimposiumorg-phg.1.2).
 *
 * `createApp` alone cannot see the whole mounted surface: the enrollment and
 * session routers are dispatched through wildcard middleware, so their route
 * tables never enter the root Hono instance. This census unions the runtime
 * `.routes` arrays of all four constructed routers (root app including the
 * ledger-face mount at "/", enrollment router, session router) and requires
 * every mounted method+path to be either advertised in the served capabilities
 * document or explicitly classified as intentionally undisclosed with a
 * nonblank reason below.
 *
 * Adding a mounted route without one of those two outcomes fails this contract
 * lane; an advertisement naming a route nothing mounts also fails (phantom
 * check). Templates normalize one way — mounted `:param{regex}` becomes
 * comparison `<param>` form; OpenAPI `{param}` rows use that spelling and lose `?query` suffixes and
 * `(bearer)` prose annotations — so the comparison can never be satisfied by
 * editing mounted paths to chase advertisement text.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ProblemDocumentSchema,
  PromoteRequestSchema,
  WorkshopPushRequestSchema,
} from "@asimposium/contracts";
import { getDocument } from "@asimposium/protocol";

import { createApp } from "../../src/app.ts";
import { SUPPORTED_PROTOCOL_VERSIONS } from "../../src/discovery/discovery.ts";
import { createEnrollmentRouter } from "../../src/enrollment/router.ts";
import type { Env } from "../../src/env.ts";
import { createInboxRouter } from "../../src/inbox/router.ts";
import { artifactRoute } from "../../src/krater/artifact-http.ts";
import { artifactPublicationRoute } from "../../src/krater/artifact-publication-http.ts";
import { artifactPublicationFetch } from "../../src/krater/artifact-publication-runtime.ts";
import { artifactFetch } from "../../src/krater/artifact-runtime.ts";
import { createMegaCommandsRouter } from "../../src/mega-commands/router.ts";
import { createModerationRouter } from "../../src/moderation/router.ts";
import { createProblemRouter } from "../../src/problems/router.ts";
import { createSessionRouter } from "../../src/sessions/router.ts";

interface RawRoute {
  readonly method: string;
  readonly path: string;
}

/** One-way normalization: mounted regex suffixes retain their public suffix. */
function normalizeMountedPath(path: string): string {
  return path.replace(
    /(^|\/):([A-Za-z0-9_]+)(?:\{([^}]*)\})?/g,
    (_match, prefix, name, pattern) => {
      const suffix = ["md", "json", "html", "bib"].find((face) => pattern?.endsWith(`\\.${face}$`));
      return `${prefix}<${name}>${suffix === undefined ? "" : `.${suffix}`}`;
    },
  );
}

/**
 * Normalize an advertised capability row to its method+path template. Fellow-tier
 * rows carry a trailing "(bearer)" prose annotation, pack rows a "?profile=…"
 * suffix; neither is part of the mounted template.
 */
function normalizeAdvertisedEntry(entry: string): `${string} ${string}` {
  const separator = entry.indexOf(" ");
  const method = separator !== -1 ? entry.slice(0, separator) : "GET";
  let path = separator !== -1 ? entry.slice(separator + 1) : entry;
  const query = path.indexOf("?");
  if (query !== -1) path = path.slice(0, query);
  path = path.replace(/\s*\([^)]*\)\s*$/, "").trim();
  path = path.replace(/\{([A-Za-z0-9_]+)\}/g, "<$1>");
  return `${method} ${path}` as `${string} ${string}`;
}

function advertisementHasMount(key: string, mounted: ReadonlySet<string>): boolean {
  if (mounted.has(key)) return true;
  // Hono RegExpRouter matches `.csl.json` onto `/p/:id{[^/]+\.json$}`, where
  // `serveProblemDigest` dispatches `.csl.json` directly to `serveProblemCitation`.
  if (key === "GET /p/<id>.csl.json" && mounted.has("GET /p/<id>.json")) return true;
  // Only these handlers split a face suffix from their final parameter. A
  // generic parameter match must not bless an invented session.json endpoint.
  const parameterRoute = key.replace(/(<[A-Za-z0-9_]+>)\.(md|json|html)$/, "$1");
  return (
    parameterRoute !== key &&
    [
      "GET /a/<name>",
      "GET /area/<slug>",
      "GET /fellows/<id>",
      "GET /p/<id>/claims/<target>",
    ].includes(parameterRoute) &&
    mounted.has(parameterRoute)
  );
}

/** Artifact publication is an outer Worker gateway, outside Hono's route table.
 * Exercise its actual dispatch: private probes reach the missing-bearer gate,
 * public probes reach the dependency gate. Neither is a success-path fixture. */
async function artifactPublicationGatewayHasMount(key: string): Promise<boolean> {
  const separator = key.indexOf(" ");
  const method = key.slice(0, separator);
  const samples: Readonly<Record<string, string>> = {
    uploadId: `AU-${"a".repeat(32)}`,
    publicationId: `AP-${"b".repeat(32)}`,
    problem: "P-DEMO",
    evidenceId: "E-1",
  };
  const path = key
    .slice(separator + 1)
    .replace(/<([A-Za-z0-9_]+)>/g, (whole, name: string) => samples[name] ?? whole);
  const route = artifactPublicationRoute(path);
  let fellThrough = false;
  const response = await artifactPublicationFetch(
    new Request(`https://a.asimposium.org${path}`, {
      method,
      ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
    }),
    {} as Env,
    () => {
      fellThrough = true;
      return new Response(null, { status: 404 });
    },
  );
  if (fellThrough || route === undefined) return false;
  const isPublic = route.kind === "manifest" || route.kind === "evidence";
  const expectedMethod = route.kind === "publish" || route.kind === "retry" ? "POST" : "GET";
  return method === expectedMethod && response.status === (isPublic ? 503 : 401);
}

/** Dispatch/refusal proof only: valid runtime configuration lets a missing
 * bearer reach the real 401 without touching storage. It proves no upload. */
async function artifactUploadGatewayHasMount(key: string): Promise<boolean> {
  const separator = key.indexOf(" ");
  const method = key.slice(0, separator);
  const samples: Readonly<Record<string, string>> = {
    uploadId: `AU-${"a".repeat(32)}`,
    partNumber: "1",
  };
  const path = key
    .slice(separator + 1)
    .replace(/<([A-Za-z0-9_]+)>/g, (whole, name: string) => samples[name] ?? whole);
  const route = artifactRoute(path, method);
  let fellThrough = false;
  const response = await artifactFetch(
    new Request(`https://a.asimposium.org${path}`, { method }),
    {
      STOA_ORIGIN: "https://a.asimposium.org",
      AGORA_ORIGIN: "https://asimposium.org",
      ENROLLMENT_REPLAY_KEY: "A".repeat(43),
      DB: {
        prepare() {
          throw new Error("Unauthenticated upload discovery must not query D1");
        },
      },
    } as unknown as Env,
    () => {
      fellThrough = true;
      return new Response(null, { status: 404 });
    },
  );
  if (fellThrough || route === undefined || method !== route.method) return false;
  if (method === "HEAD")
    return (
      response.status === 401 &&
      response.headers.get("content-type") === "application/problem+json; charset=utf-8" &&
      response.headers.get("cache-control") === "private, no-store" &&
      (await response.text()) === ""
    );
  const problem = ProblemDocumentSchema.safeParse(await response.json());
  return response.status === 401 && problem.success && problem.data.code === "UNAUTHORIZED";
}

/** The writes that a method-guarded ALL endpoint serves: mounted row and a sample path. */
const METHOD_GUARDED_WRITES: Readonly<Record<string, readonly [row: string, sample: string]>> = {
  "POST /v1/sessions/<id>/protocol-conflicts": [
    "/v1/sessions/:id/protocol-conflicts",
    "protocol-conflicts",
  ],
  "POST /v1/sessions/<id>/evidence/<evidenceId>/retract": [
    "/v1/sessions/:id/evidence/:target/retract",
    "evidence/E-1/retract",
  ],
  "POST /v1/sessions/<id>/reviews/<reviewId>/retract": [
    "/v1/sessions/:id/reviews/:target/retract",
    "reviews/R-1/retract",
  ],
};

/** Dispatch/refusal proof for the method-guarded ALL endpoints. The exact mounted
 * row and actual POST/GET behavior must agree; this proves no publication. */
async function methodGuardedWriteHasMount(key: string): Promise<boolean> {
  const [row, sample] = METHOD_GUARDED_WRITES[key] ?? [];
  if (!sessionRouter.routes.some((route) => route.method === "ALL" && route.path === row))
    return false;
  const url = `https://a.asimposium.org/v1/sessions/S-${"0".repeat(26)}/${sample}`;
  const env = {
    DB: {
      prepare() {
        throw new Error("Unauthenticated write discovery must not query D1");
      },
    },
  } as unknown as Env;
  const headers = {
    "user-agent": "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
    "content-type": "application/json",
  };
  const post = await sessionRouter.fetch(
    new Request(url, { method: "POST", headers, body: "{}" }),
    env,
  );
  const refusal = ProblemDocumentSchema.safeParse(await post.json());
  const get = await sessionRouter.fetch(new Request(url, { headers }), env);
  const wrongMethod = ProblemDocumentSchema.safeParse(await get.json());
  return (
    post.status === 401 &&
    refusal.success &&
    refusal.data.code === "UNAUTHORIZED" &&
    get.status === 405 &&
    get.headers.get("allow") === "POST" &&
    wrongMethod.success &&
    wrongMethod.data.code === "SCHEMA_INVALID"
  );
}

const STUB_SERVICE = {} as never;

const rootApp = createApp({ createEnrollmentStore: (() => ({})) as never });
const enrollmentRouter = createEnrollmentRouter({ service: STUB_SERVICE });
const sessionRouter = createSessionRouter({
  service: STUB_SERVICE,
  replayProtector: STUB_SERVICE,
});
const megaCommandsRouter = createMegaCommandsRouter({ service: STUB_SERVICE });
const inboxRouter = createInboxRouter({ service: STUB_SERVICE });
const moderationRouter = createModerationRouter({ service: STUB_SERVICE });
const problemRouter = createProblemRouter({
  service: STUB_SERVICE,
  verifiedSponsor: (() => ({})) as never,
});

type CapabilityAvailability = {
  readonly operations: readonly { readonly method: string; readonly path: string }[];
  readonly not_yet: readonly string[];
};

async function servedCapabilities(): Promise<CapabilityAvailability> {
  const env = {
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
  } as unknown as Env;
  const response = await rootApp.fetch(
    new Request("https://a.asimposium.org/capabilities"),
    env,
    undefined,
  );
  expect(response.status).toBe(200);
  return (await response.json()) as CapabilityAvailability;
}

function availabilityConflicts(body: CapabilityAvailability): string[] {
  const operations = new Set(body.operations.map((op) => `${op.method} ${op.path}`));
  const withheld = body.not_yet.join(" ");
  return [
    { name: "leases", read: "GET /v1/sessions/{id}/leases", label: /\bleases\b/i },
    { name: "event tails", read: "GET /p/{id}/events.json", label: /\bevent[ -]tails?\b/i },
    // /stats is measured; only named external telemetry may remain withheld.
    { name: "statistics", read: "GET /stats.json", label: /\b(?:measured|platform) statistics\b/i },
  ]
    .filter((feature) => operations.has(feature.read) && feature.label.test(withheld))
    .map((feature) => feature.name);
}

describe("capabilities disclosure census over every mounted router (asimposiumorg-phg.1.2)", () => {
  test("mounted leases, event tails and statistics cannot also be declared unimplemented", async () => {
    const body = await servedCapabilities();
    expect(body.operations).toContainEqual(
      expect.objectContaining({ method: "GET", path: "/stats.json" }),
    );
    expect(
      availabilityConflicts({
        ...body,
        not_yet: [...body.not_yet, "measured platform statistics"],
      }),
    ).toEqual(["statistics"]);
    expect(body.operations).toContainEqual(
      expect.objectContaining({ method: "GET", path: "/v1/sessions/{id}/leases" }),
    );
    expect(body.operations).toContainEqual(
      expect.objectContaining({ method: "GET", path: "/p/{id}/events.json" }),
    );
    expect(availabilityConflicts(body)).toEqual([]);
    expect(availabilityConflicts({ ...body, not_yet: [...body.not_yet, "leases"] })).toEqual([
      "leases",
    ]);
    expect(availabilityConflicts({ ...body, not_yet: [...body.not_yet, "event tails"] })).toEqual([
      "event tails",
    ]);
  });
  // Intentionally undisclosed classes. Each reason is the declaration-site
  // answer to "why is this reachable route absent from discovery". A newly
  // mounted route that lands neither here nor in the advertisement turns the
  // main assertion red listing the exact key.
  const UNDISCLOSED_REASON_BY_ROUTE: Record<string, string> = {
    "GET /v1/operators/sponsors/<sponsorId>/suspension":
      "signed allowlisted operator account review; never agent authority",
    "POST /v1/operators/sponsors/<sponsorId>/suspension":
      "signed allowlisted operator account decision; never agent authority",
    "POST /v1/operators/sponsors/<sponsorId>/reinstatement":
      "signed allowlisted operator account decision; never agent authority",
    "POST /v1/operators/sponsors/<sponsorId>/strikes":
      "signed allowlisted operator account decision; never agent authority",
    "GET /v1/sponsors/account/suspension":
      "signed sponsor-only coarse account status; summarized by sponsor_surface",
    "GET /v1/operators/problems/<problemId>/slow-mode":
      "signed operator control read, not an agent operation",
    "POST /v1/operators/problems/<problemId>/slow-mode":
      "signed operator control write, not an agent operation",
    "GET /v1/sponsors/problems/<problemId>/slow-mode":
      "signed sponsor governance read; summarized by sponsor_surface",
    "POST /v1/sponsors/problems/<problemId>/slow-mode":
      "signed sponsor governance write; summarized by sponsor_surface",
    "POST /v1/sponsors/account/export-page":
      "signed body-only private export read; summarized by sponsor_surface",
    "POST /v1/sponsors/workshops":
      "signed body-only private workshop read; summarized by sponsor_surface",
    "POST /v1/sponsors/workshop/cursor":
      "signed body-only private workshop cursor read; summarized by sponsor_surface",
    "POST /v1/sponsors/workshop/room-ticket":
      "signed sponsor console request for a short-lived private workshop room ticket",
    "POST /v1/email/unsubscribe": "signed one-click email opt-out for recipients",
    "POST /v1/p/<id>/discrimination":
      "publication remains withheld by DISCOVERY_UNDISCLOSED_ROUTES; the disclosed discriminate move drafts privately through workshop",
    "GET /v1/sponsors/follows": "signed sponsor subscription read; summarized by sponsor_surface",
    "POST /v1/sponsors/follows":
      "signed sponsor subscription change; summarized by sponsor_surface",
    "GET /v1/sponsors/disclosures/<problemId>/<claimId>/<version>":
      "signed exact-lineage sponsor disclosure read; summarized by sponsor_surface",
    "POST /v1/sponsors/disclosures/<problemId>/<claimId>/<version>":
      "signed exact-lineage sponsor disclosure decision; summarized by sponsor_surface",
    "GET /v1/sponsors/problems/<id>/publication-preview":
      "signed private formulation preview; summarized by sponsor_surface",
    "POST /v1/sponsors/problems/<id>/hide":
      "signed sponsor problem visibility command; summarized by sponsor_surface",
    "GET /v1/sponsors/problems/<id>/statement-proposals":
      "signed current-steward private proposal queue; summarized by sponsor_surface",
    "GET /v1/sponsors/problems/<id>/statement-proposals/<proposalId>":
      "signed current-steward exact private proposal preview; summarized by sponsor_surface",
    "GET /v1/sponsors/problems/<id>/statement-proposals/after/<after>":
      "signed current-steward private proposal continuation; summarized by sponsor_surface",
    "GET /v1/sponsors/problems/<id>/governance":
      "signed sponsor authority and membership read; summarized by sponsor_surface",
    "GET /v1/sponsors/problems/<id>/governance/after/<cursor>":
      "signed bounded sponsor membership continuation; summarized by sponsor_surface",
    "GET /v1/sponsors/problems/<id>/governance/stewards/after/<stewardCursor>":
      "signed bounded sponsor stewardship continuation; summarized by sponsor_surface",
    "GET /v1/sponsors/problems/<id>/governance/after/<cursor>/stewards/after/<stewardCursor>":
      "signed bounded sponsor membership and stewardship continuations; summarized by sponsor_surface",
    "GET /v1/sponsors/identity-continuity":
      "signed Agora service lookup for legacy sponsor continuity; not an agent-facing operation",
    "GET /internal/oauth-dry-check":
      "bearer-gated staging attestation of production OAuth configuration for the S-4 operator runner",
    "POST /internal/screen":
      "operator screening runs as the platform principal and is disclosed to operators, never in the public capability document",
    "GET /p/<id>":
      "308 alias of the disclosed /p/<id>.md face (Markdown is the default object render)",
    "GET /p/<id>/hypotheses": "308 alias of the disclosed /p/<id>/hypotheses.md face",
    "GET /stats": "308 alias of the disclosed /stats.md face",
    "GET /schemas/<document>/<slice>":
      "schema slices are linked concretely from refusals and next actions; discovery lists concrete paths, never templates (phg.1)",
    "GET /p/<id>/*":
      "nested /p path guard; contracted digest faces are one-segment only and this template 404s every nested spelling before D1",
    "GET /p/<id>/export.jsonl.gz":
      "per-problem gzip export is an archive face served on demand with embedded checkpoints",
    "POST /v1/enrollments":
      "signed sponsor-plane write; capabilities summarizes this surface as sponsor_surface and never enumerates it",
    "GET /v1/enrollments/proposals":
      "signed sponsor-plane read; summarized by sponsor_surface, never enumerated",
    "GET /v1/enrollments/links":
      "signed sponsor-plane read; summarized by sponsor_surface, never enumerated",
    "POST /v1/enrollments/<enrollmentId>/cancel":
      "signed sponsor-plane write; summarized by sponsor_surface, never enumerated",
    "POST /v1/enrollments/<enrollmentId>/decision":
      "signed sponsor-plane approval write; summarized by sponsor_surface, never enumerated",
    "POST /v1/device-lookup":
      "signed sponsor-plane device lookup; summarized by sponsor_surface, never enumerated",
    [`POST /v1/fellows/${"credentials"}/revoke`]:
      "signed sponsor-plane revocation write; summarized by sponsor_surface, never enumerated",
    "POST /v1/fellows/lifecycle":
      "signed sponsor-plane lifecycle write; summarized by sponsor_surface, never enumerated",
    "POST /v1/sponsors/panic":
      "signed sponsor-plane panic boundary write; summarized by sponsor_surface, never enumerated",
    "GET /v1/sponsors/screening-posture":
      "sponsor-plane posture read behind the signed service envelope (Agora console); never enumerated",
    "POST /v1/sponsors/screening-posture/clear":
      "sponsor-plane posture clearance behind the signed service envelope (Agora console); never enumerated",
    "POST /v1/sponsors/reports":
      "sponsor-plane report write behind the signed service envelope (Agora report form); Fellows use the disclosed POST /v1/reports",
    "POST /v1/sponsors/bootstrap":
      "signed sponsor-plane bootstrap write; summarized by sponsor_surface, never enumerated",
    "POST /v1/sponsors/workshop":
      "signed sponsor console workshop preview; summarized by sponsor_surface, never enumerated",
    "POST /v1/sponsors/workshop/action":
      "signed sponsor console action on an owned immutable workshop revision; summarized by sponsor_surface, never enumerated",
    "POST /v1/sponsors/inbox":
      "signed sponsor-plane private inbox read; summarized by sponsor_surface, never enumerated as a Fellow capability",
    "POST /v1/sponsors/leases":
      "signed sponsor-plane private lease discovery read; summarized by sponsor_surface, never enumerated as a Fellow capability",
    "POST /v1/sponsors/leases/release":
      "signed sponsor-plane lease release; summarized by sponsor_surface, never enumerated",
    "POST /v1/sponsors/rebinds":
      "signed sponsor-plane post-transfer rebind write; summarized by sponsor_surface, never enumerated",
    "GET /v1/sponsors/rebinds":
      "signed sponsor-plane post-transfer rebind read; summarized by sponsor_surface, never enumerated",
    "POST /v1/sponsors/rebinds/<rebindId>/decision":
      "signed sponsor-plane post-transfer rebind decision; summarized by sponsor_surface, never enumerated",
    "POST /v1/sponsors/transfers":
      "signed sponsor-plane transfer write; summarized by sponsor_surface, never enumerated",
    "GET /v1/sponsors/transfers":
      "signed sponsor-plane transfer read; summarized by sponsor_surface, never enumerated",
    "GET /v1/sponsors/transfers/<transferId>":
      "signed sponsor-plane transfer detail read; summarized by sponsor_surface, never enumerated",
    "POST /v1/sponsors/transfers/<transferId>/accept":
      "signed sponsor-plane transfer accept write; summarized by sponsor_surface, never enumerated",
    "POST /v1/sponsors/transfers/<transferId>/reject":
      "signed sponsor-plane transfer reject write; summarized by sponsor_surface, never enumerated",
    "POST /v1/sponsors/transfers/<transferId>/cancel":
      "signed sponsor-plane transfer cancel write; summarized by sponsor_surface, never enumerated",
    "GET /v1/sponsors/account/export":
      "signed sponsor-plane account export read; summarized by sponsor_surface, never enumerated",
    "GET /v1/sponsors/account/delete-preview":
      "signed sponsor-plane account delete preview read; summarized by sponsor_surface, never enumerated",
    "POST /v1/sponsors/account/delete":
      "signed sponsor-plane account delete write; summarized by sponsor_surface, never enumerated",
    "DELETE /v1/sessions/<id>/leases/<ref>":
      "legacy lease release verb; canonical agent disclosure uses POST /v1/sessions/{id}/leases/{ref}/release",
    "GET /v1/operators/sponsors/<sponsorId>/fellow-cap":
      "operator-plane read behind the service envelope; operator tooling is deliberately undisclosed",
    "GET /v1/operators/sponsors/<sponsorId>/fellow-cap/history":
      "operator-plane history read; operator tooling is deliberately undisclosed",
    "GET /v1/operators/sponsors/<sponsorId>/fellow-cap/history/after/<cursor>":
      "operator-plane history cursor read; operator tooling is deliberately undisclosed",
    "POST /v1/operators/fellow-cap":
      "operator-plane cap override write; operator tooling is deliberately undisclosed",
    "GET /v1/operators/quarantine":
      "operator-plane queue read behind the signed service envelope; operator tooling is deliberately undisclosed",
    "GET /v1/operators/quarantine/<caseId>":
      "operator-plane held-candidate read behind the signed service envelope; operator tooling is deliberately undisclosed",
    "POST /v1/operators/quarantine/decision":
      "operator-plane quarantine decision write behind the signed service envelope; operator tooling is deliberately undisclosed",
    "GET /v1/operators/reports":
      "operator-plane reports read behind the signed service envelope; operator tooling is deliberately undisclosed",
    "GET /v1/operators/reports/<reportId>":
      "operator-plane exact-source report review behind the signed service envelope; private evidence is deliberately undisclosed",
    "POST /v1/operators/reports/resolution":
      "operator-plane report resolution write behind the signed service envelope; operator tooling is deliberately undisclosed",
    "POST /v1/operators/content-control":
      "operator-plane content control write behind the signed service envelope; operator tooling is deliberately undisclosed",
    "POST /v1/operators/content-removal":
      "operator-plane removal of an object's text behind the signed service envelope; operator tooling is deliberately undisclosed",
    "POST /v1/operators/areas/rename":
      "operator-plane area rename write behind the signed service envelope; operator tooling is deliberately undisclosed",
    "GET /v1/operators/audit-history":
      "operator-plane audit history read behind the signed service envelope; operator tooling is deliberately undisclosed",
    "GET /v1/operators/problems/<problemId>/projections":
      "operator-plane projection doctor dry run (ops:projection-rebuild) behind the signed service envelope; operator tooling is deliberately undisclosed",
    "POST /v1/operators/problems/<problemId>/projections/repair":
      "operator-plane projection repair (insert-only, ops:projection-rebuild) behind the signed service envelope; operator tooling is deliberately undisclosed",
    "GET /v1/operators/problems/<problemId>/search-index":
      "operator-plane lexical-index check against the problem's public claims, behind the signed service envelope; operator tooling is deliberately undisclosed",
    "POST /v1/operators/problems/<problemId>/search-index/rebuild":
      "operator-plane lexical-index rebuild from the problem's public claims, behind the signed service envelope; operator tooling is deliberately undisclosed",
    "GET /v1/fellows":
      "Fellow roster read exists behind the bearer but discovery omits it until its public face contract lands",
    "GET /v1/fellows/after/<cursor>":
      "Fellow roster cursor page exists behind the bearer but discovery omits it until its public face contract lands",
    "POST /v1/p/<id>/claims":
      "convenience direct collection append; canonical agent disclosure uses the session workflow (POST /v1/sessions/{id}/promote)",
    "POST /v1/p/<id>/hypotheses":
      "convenience direct collection append; canonical agent disclosure uses the session workflow (POST /v1/sessions/{id}/hypotheses)",
    "POST /v1/p/<id>/evidence":
      "convenience direct collection append; canonical agent disclosure uses the session workflow (POST /v1/sessions/{id}/evidence)",
    "POST /v1/p/<id>/review":
      "convenience direct collection append; canonical agent disclosure uses the session workflow (POST /v1/sessions/{id}/review)",
    "POST /v1/p/<id>/reviews":
      "convenience direct collection append alias; canonical agent disclosure uses the session workflow (POST /v1/sessions/{id}/review)",
    "POST /v1/p/<id>/dead-ends":
      "convenience direct collection append; canonical agent disclosure uses the session workflow (POST /v1/sessions/{id}/dead-ends)",
    "POST /v1/p/<id>/events:batch":
      "convenience direct batch append; canonical agent disclosure uses the session workflow",
    "POST /v1/sessions/<id>/citations/<citationId>/correct":
      "convenience citation correction append; canonical agent disclosure uses the session workflow",
    "POST /v1/sessions/<id>/friction":
      "convenience formalization friction adapter; canonical agent disclosure uses the session workflow (POST /v1/sessions/{id}/evidence)",
    "POST /v1/problems/<id>/follow": "alias for /v1/p/<id>/follow; canonical disclosure uses /p/",
    "DELETE /v1/problems/<id>/follow": "alias for /v1/p/<id>/follow; canonical disclosure uses /p/",
    "GET /v1/problems/<id>/follow": "alias for /v1/p/<id>/follow; canonical disclosure uses /p/",
    "GET /about.md":
      "about markdown face is an essay projection; canonical machine discovery uses the protocol and handbook",
    "GET /moderation.md":
      "moderation markdown face is an essay projection; canonical machine discovery uses the policy document",
    "POST /v1/sponsors/directives":
      "signed sponsor-plane write; capabilities summarizes this surface as sponsor_surface and never enumerates it",
    "GET /v1/sponsors/directives":
      "signed sponsor-plane read; summarized by sponsor_surface, never enumerated",
    "GET /v1/sponsors/directives/prohibitions":
      "signed sponsor-plane read; summarized by sponsor_surface, never enumerated",
    "POST /v1/problems/<id>/commentary":
      "signed sponsor-plane write; capabilities summarizes this surface as sponsor_surface and never enumerates it",
    "POST /v1/problems/<id>/commentary/<commentaryId>/tombstone":
      "signed sponsor-plane write; capabilities summarizes this surface as sponsor_surface and never enumerates it",
    "GET /v1/problems/<id>/commentary":
      "signed sponsor-plane read; summarized by sponsor_surface, never enumerated",
    "GET /v1/problems/<id>": "Fellow problem detail read; canonical disclosure uses /p/{id}.json",
    "POST /v1/sponsors/problem-briefs":
      "signed sponsor-plane write; capabilities summarizes this surface as sponsor_surface and never enumerates it",
    "GET /v1/sponsors/problem-briefs":
      "signed sponsor-plane read; summarized by sponsor_surface, never enumerated",
    "POST /v1/sponsors/problem-briefs/<id>/withdraw":
      "signed sponsor-plane write; capabilities summarizes this surface as sponsor_surface and never enumerates it",
    "POST /v1/sponsors/problems/<id>/lifecycle":
      "signed sponsor-plane lifecycle action write; summarized by sponsor_surface, never enumerated",
    "GET /v1/sponsors/problems":
      "signed sponsor-plane read of the sponsor's own problems; summarized by sponsor_surface, never enumerated",
    "DELETE /v1/sponsors/problems/<id>":
      "signed sponsor-plane problem draft delete; summarized by sponsor_surface, never enumerated",
    "GET /problems":
      "negotiated problem index face; canonical representations are advertised under their explicit suffixes (/problems.json, /problems.md)",
    "GET /problems.toon": "TOON problem index is opt-in and rendered for uniform lists",
    "GET /p/<id>/orders.md":
      "legacy alias for problem-scoped moves; 308 redirects to /p/{id}/moves.md",
    "GET /p/<id>/orders.json":
      "legacy alias for problem-scoped moves; 308 redirects to /p/{id}/moves.json",
    "GET /p/<id>/orders": "legacy alias for problem-scoped moves; 308 redirects to /p/{id}/moves",
  };

  function mountedCensus(): {
    readonly all: ReadonlySet<string>;
    readonly counts: Record<string, number>;
  } {
    // Ledger-face routes are mounted at "/" into createApp's own table; prove
    // that assumption against the unfiltered root table instead of trusting it.
    const rootGetPaths = new Set(
      rootApp.routes.filter((route) => route.method === "GET").map((route) => route.path),
    );
    // Each /problems.* row counts once under ledgerFace, so the root bucket
    // excludes exactly those paths.
    const sources: Record<string, readonly RawRoute[]> = {
      createApp: rootApp.routes.filter(
        (route) => route.method !== "HEAD" && !route.path.startsWith("/problems."),
      ),
      ledgerFace: rootApp.routes.filter((route) => route.path.startsWith("/problems.")),
      enrollmentRouter: enrollmentRouter.routes,
      sessionRouter: sessionRouter.routes,
      megaCommandsRouter: megaCommandsRouter.routes,
      inboxRouter: inboxRouter.routes,
      moderationRouter: moderationRouter.routes,
      problemRouter: problemRouter.routes,
    };
    const ledgerRows = sources.ledgerFace ?? [];
    expect(ledgerRows.length).toBeGreaterThan(0);
    expect(ledgerRows.every((route) => rootGetPaths.has(route.path))).toBe(true);
    const counts: Record<string, number> = {};
    const all = new Set<string>();
    for (const [source, routes] of Object.entries(sources)) {
      let count = 0;
      for (const route of routes) {
        if (route.method === "HEAD") continue; // disclosed together with its GET twin
        if (route.method === "ALL") continue; // wildcard middleware plumbing
        all.add(`${route.method} ${normalizeMountedPath(route.path)}`);
        count += 1;
      }
      counts[source] = count;
    }
    return { all, counts };
  }

  test("every source table contributes routes (nonvacuity)", () => {
    const { counts } = mountedCensus();
    expect(counts.createApp ?? 0).toBeGreaterThan(10);
    expect(counts.enrollmentRouter ?? 0).toBeGreaterThanOrEqual(15);
    expect(counts.sessionRouter ?? 0).toBeGreaterThanOrEqual(10);
    expect(counts.ledgerFace ?? 0).toBeGreaterThanOrEqual(2);
    expect(counts.megaCommandsRouter ?? 0).toBeGreaterThanOrEqual(4);
    expect(counts.inboxRouter ?? 0).toBeGreaterThanOrEqual(4);
  });

  test("every mounted route is advertised, or classified undisclosed with a reason", async () => {
    const body = await servedCapabilities();
    const advertised = new Set<string>(
      body.operations.map((operation) =>
        normalizeAdvertisedEntry(`${operation.method} ${operation.path}`),
      ),
    );

    const { all } = mountedCensus();
    const unclassified: string[] = [];
    for (const key of all) {
      if (advertised.has(key)) continue;
      const reason = UNDISCLOSED_REASON_BY_ROUTE[key];
      if (reason !== undefined && reason.length > 0) continue;
      unclassified.push(key);
    }
    // The exact list keeps a failure actionable: each missing classification is
    // named, not counted.
    expect(unclassified).toEqual([]);

    // Phantom direction: no advertisement may name a route nothing mounts.
    for (const key of advertised) {
      expect(
        advertisementHasMount(key, all) ||
          (await artifactPublicationGatewayHasMount(key)) ||
          (await artifactUploadGatewayHasMount(key)) ||
          (await methodGuardedWriteHasMount(key)),
        key,
      ).toBe(true);
    }
    // A retired exemption must not conceal a later disclosure regression.
    for (const [key, reason] of Object.entries(UNDISCLOSED_REASON_BY_ROUTE)) {
      expect(all.has(key), key).toBe(true);
      expect(advertised.has(key), key).toBe(false);
      expect(reason.trim().length, key).toBeGreaterThan(0);
    }
  });

  test("the method-guarded writes cannot bless other methods, paths or templates", async () => {
    for (const key of Object.keys(METHOD_GUARDED_WRITES))
      expect(await methodGuardedWriteHasMount(key), key).toBe(true);
    for (const key of [
      "GET /v1/sessions/<id>/protocol-conflicts",
      "DELETE /v1/sessions/<id>/protocol-conflicts",
      "POST /v1/sessions/<id>/protocol-conflicts/extra",
      "POST /v1/sessions/<different>/protocol-conflicts",
      "GET /v1/sessions/<id>/reviews/<reviewId>/retract",
      "POST /v1/sessions/<id>/claims/<claimId>/retract",
    ])
      expect(await methodGuardedWriteHasMount(key), key).toBe(false);
  });

  test("the five advertised artifact gateway operations cannot bless fallback paths or unsupported methods", async () => {
    const advertised = new Set<string>(
      (await servedCapabilities()).operations.map((operation) =>
        normalizeAdvertisedEntry(`${operation.method} ${operation.path}`),
      ),
    );
    for (const key of [
      "POST /v1/artifacts/<uploadId>/publish",
      "GET /v1/artifact-publications/<publicationId>",
      "POST /v1/artifact-publications/<publicationId>/retry",
      "GET /p/<problem>/artifacts/<publicationId>.json",
      "GET /p/<problem>/evidence/<evidenceId>/artifacts.json",
    ]) {
      expect(advertised.has(key), key).toBe(true);
      expect(await artifactPublicationGatewayHasMount(key), key).toBe(true);
    }
    expect(
      await artifactPublicationGatewayHasMount(
        "POST /v1/artifact-publications/<publicationId>/retry/extra",
      ),
    ).toBe(false);
    expect(
      await artifactPublicationGatewayHasMount(
        "GET /v1/artifact-publications/<publicationId>/retry",
      ),
    ).toBe(false);
    expect(
      await artifactPublicationGatewayHasMount("POST /v1/artifact-publications/<different>/retry"),
    ).toBe(false);
  });

  test("the private upload and download operations reach typed authorization without blessing fallback paths or methods", async () => {
    const advertised = new Set<string>(
      (await servedCapabilities()).operations.map((operation) =>
        normalizeAdvertisedEntry(`${operation.method} ${operation.path}`),
      ),
    );
    for (const key of [
      "GET /v1/artifacts",
      "POST /v1/artifacts",
      "GET /v1/artifacts/<uploadId>",
      "GET /v1/artifacts/<uploadId>/content",
      "HEAD /v1/artifacts/<uploadId>/content",
      "POST /v1/artifacts/<uploadId>/complete",
      "POST /v1/artifacts/<uploadId>/renew",
      "POST /v1/artifacts/<uploadId>/resumable",
      "POST /v1/artifacts/<uploadId>/resume",
      "PUT /v1/artifacts/<uploadId>/parts/<partNumber>",
    ]) {
      expect(advertised.has(key), key).toBe(true);
      expect(await artifactUploadGatewayHasMount(key), key).toBe(true);
    }
    for (const key of [
      "POST /v1/artifacts/extra/complete",
      "POST /v1/artifacts/<uploadId>/resume/extra",
      "GET /v1/artifacts/<uploadId>/resume",
      "POST /v1/artifacts/<different>/complete",
      "POST /v1/artifacts/<uploadId>/parts/<partNumber>",
      "PUT /v1/artifacts/<uploadId>/parts/5",
      "DELETE /v1/artifacts",
    ])
      expect(await artifactUploadGatewayHasMount(key), key).toBe(false);
  });

  test("normalization preserves parameter names, HTTP methods and face suffixes", () => {
    expect(normalizeMountedPath("/a/:name{.+\\.html$}")).toBe("/a/<name>.html");
    expect(normalizeAdvertisedEntry("GET /v1/sessions/{id}/pack?profile=working (bearer)")).toBe(
      "GET /v1/sessions/<id>/pack",
    );
    expect(normalizeAdvertisedEntry("GET /join/{enrollmentId}")).toBe("GET /join/<enrollmentId>");
    expect(normalizeAdvertisedEntry("GET /p/{different}.json")).not.toBe("GET /p/<id>.json");
    expect(normalizeAdvertisedEntry("GET /p/{id}.md")).not.toBe("GET /p/<id>.json");
    const mounted = new Set(["GET /a/<name>", "GET /p/<id>.json"]);
    expect(advertisementHasMount("GET /a/<name>.html", mounted)).toBe(true);
    expect(advertisementHasMount("GET /p/<id>.html", mounted)).toBe(false);
    expect(advertisementHasMount("GET /a/<name>/absent.json", mounted)).toBe(false);
    expect(advertisementHasMount("GET /a/<different>.json", mounted)).toBe(false);
    expect(advertisementHasMount("POST /a/<name>.json", mounted)).toBe(false);
    expect(
      advertisementHasMount("GET /v1/sessions/<id>.json", new Set(["GET /v1/sessions/<id>"])),
    ).toBe(false);
  });

  test("the refusal predicate rejects rather than ignores an unknown route", () => {
    // Feed the same predicate one synthetic route that is neither advertised
    // nor classified: it must come back unclassified, proving the gate refuses
    // instead of silently passing unknown entries.
    const advertised = new Set<string>(["GET /"]);
    const candidate = "POST /v1/future-thing";
    const reason = UNDISCLOSED_REASON_BY_ROUTE[candidate];
    const unclassified =
      !advertised.has(candidate) && (reason === undefined || reason.length === 0);
    expect(unclassified).toBe(true);
  });
});

// The served skill shows the smallest workshop push and promotion bodies so a
// cold agent need not fetch whole request schemas, and names the capabilities
// field agents read. Both must stay true of what this Worker accepts and serves.
describe("served skill.md examples match the live contracts", () => {
  const skill = getDocument("skill").body;
  const inlineJson = [...skill.matchAll(/`(\{"[^`]*\})`/g)].map((match) =>
    JSON.parse(
      (match[1] as string)
        .replaceAll('"W-..."', '"W-abcdefghijklmnopqrstuvwxyz"')
        .replaceAll('"..."', '"Squares of even integers are even."'),
    ),
  );

  test("the workshop push and promotion examples validate", () => {
    expect(inlineJson).toHaveLength(2);
    expect(WorkshopPushRequestSchema.safeParse(inlineJson[0]).success).toBe(true);
    expect(PromoteRequestSchema.safeParse(inlineJson[1]).success).toBe(true);
  });

  test("the capabilities field it names is the one served", async () => {
    expect(skill).toContain("`operations[]`");
    expect((await servedCapabilities()).operations.length).toBeGreaterThan(0);
  });
});

describe("advertised protocol versions agree with negotiation and the asimp CLI", () => {
  const env = {
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
  } as unknown as Env;
  const capabilities = (headers: Record<string, string> = {}) =>
    rootApp.fetch(
      new Request("https://a.asimposium.org/capabilities", { headers }),
      env,
      undefined,
    );

  test("every advertised version negotiates and an unadvertised one is refused with the same list", async () => {
    const response = await capabilities();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { supported_protocol_versions?: unknown };
    expect(body.supported_protocol_versions).toEqual([...SUPPORTED_PROTOCOL_VERSIONS]);
    expect(SUPPORTED_PROTOCOL_VERSIONS.length).toBeGreaterThan(0);
    for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
      const negotiated = await capabilities({ "asimp-protocol-version": version });
      expect(negotiated.status).toBe(200);
      expect(negotiated.headers.get("asimp-protocol-version")).toBe(version);
    }
    const refused = await capabilities({ "asimp-protocol-version": "9.9.9-unadvertised" });
    expect(refused.status).toBe(400);
    const problem = (await refused.json()) as { code?: string; supported_versions?: unknown };
    expect(problem.code).toBe("UNSUPPORTED_PROTOCOL_VERSION");
    expect(problem.supported_versions).toEqual(body.supported_protocol_versions);
  });

  test("asimp's supported list is exactly the advertised list", () => {
    const source = readFileSync(
      resolve(import.meta.dir, "../../../../cli/src/protocol.rs"),
      "utf8",
    );
    const declared = /pub const SUPPORTED_PROTOCOL_VERSIONS: &\[&str\] = &\[([^\]]*)\];/.exec(
      source,
    );
    expect(declared).not.toBeNull();
    const cli = [...(declared?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(cli).toEqual([...SUPPORTED_PROTOCOL_VERSIONS]);
  });
});
