/**
 * Surface-Parity Matrix contract gate (Rule A1 / Diptych, Fable §13.2).
 *
 * Verifies every entry in `PUBLIC_RESOURCE_REGISTRY` against:
 * 1. `apps/web/next.config.ts` 308 redirects (every registered agent face suffix
 *    redirects to the configured Stoa origin).
 * 2. `apps/web/app/` (every registered human route key resolves to a real
 *    App Router `page.tsx` file, and no human HTML page is shadowed by a redirect).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { PUBLIC_RESOURCE_REGISTRY } from "@asimposium/contracts";
import { OPERATOR_ACTIONS } from "../../lib/operator-actions";
import nextConfig from "../../next.config";

const PACKAGE_DIR = dirname(dirname(import.meta.dir));
const APP_DIR = join(PACKAGE_DIR, "app");

/** Normalize parameterized route segments (`:id`, `:slug`, `[slug]`, `[...path]`) to a shared token. */
function normalizeRouteShape(route: string): string {
  const withoutQuery = route.split("?")[0] ?? route;
  return withoutQuery
    .replace(/@:[A-Za-z0-9_]+/g, "")
    .replace(/:\w+(?=\.|\/|$)/g, ":param")
    .replace(/\[\.\.\.[A-Za-z0-9_]+\]/g, ":catchall")
    .replace(/\[[A-Za-z0-9_]+\]/g, ":param");
}

/**
 * Stoa's disclosed GET surface, from the OpenAPI golden the Worker's discovery
 * test regenerates from its real route manifest (apps/wire discovery-generation).
 */
const STOA_OPENAPI_GOLDEN = join(
  PACKAGE_DIR,
  "..",
  "wire",
  "test",
  "golden",
  "discovery",
  "openapi.json",
);

function stoaGetShapes(openapi: {
  readonly paths: Record<string, Record<string, unknown>>;
}): Set<string> {
  return new Set(
    Object.entries(openapi.paths)
      .filter(([, operations]) => "get" in operations)
      .map(([path]) => normalizeRouteShape(path.replace(/\{([A-Za-z0-9_]+)\}/g, ":$1"))),
  );
}

/**
 * Faces Stoa serves but deliberately leaves out of OpenAPI: TOON is an opt-in
 * representation (ADR-5), rostered in DISCOVERY_UNDISCLOSED_ROUTES
 * (apps/wire/src/discovery/discovery.ts) and served at ledger-face.ts
 * (`/problems.toon`) and app.ts (`events.toon`). Exact paths, never patterns.
 */
const STOA_SERVED_UNDISCLOSED: ReadonlySet<string> = new Set([
  "/problems.toon",
  "/p/:id/events.toon",
]);

/** Every registered face Agora 308-redirects to Stoa that Stoa does not serve. */
function missingStoaFaces(
  registry: typeof PUBLIC_RESOURCE_REGISTRY,
  stoaShapes: ReadonlySet<string>,
): string[] {
  const missing: string[] = [];
  for (const entry of registry) {
    const basePath = entry.agent_markdown_url.split("?")[0]!.replace(/\.md$/, "");
    for (const suffix of entry.allowed_suffixes) {
      // A bare human route is Agora's own page, not a redirected Stoa face.
      if (suffix === ".html" && entry.html_url && !entry.html_url.endsWith(".html")) continue;
      const path = `${basePath}${suffix}`;
      if (STOA_SERVED_UNDISCLOSED.has(path)) continue;
      const shape = normalizeRouteShape(path);
      // Object faces are mounted as one parameter that carries its own
      // extension (`/p/{id}/claims/{target}` serves `C-1@1.json`), so a final
      // `:param<suffix>` segment matches a whole-segment `:param` route.
      const segmentParam = shape.replace(/\/:param\.[a-z.]+$/, "/:param");
      if (!stoaShapes.has(shape) && !(segmentParam !== shape && stoaShapes.has(segmentParam)))
        missing.push(`${entry.kind} ${path}`);
    }
  }
  return missing;
}

function collectAppRoutes(dir: string, prefix = ""): string[] {
  const routes: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      routes.push(...collectAppRoutes(full, `${prefix}/${entry}`));
    } else if (entry === "page.tsx") {
      routes.push(prefix === "" ? "/" : prefix);
    }
  }
  return routes;
}

function appRouteExists(humanRouteKey: string, appRoutes: readonly string[]): boolean {
  const normalizedTarget = normalizeRouteShape(humanRouteKey);
  const targetSegments = normalizedTarget.split("/").filter(Boolean);
  return appRoutes.some((route) => {
    const routeSegments = normalizeRouteShape(route).split("/").filter(Boolean);
    for (let i = 0; i < routeSegments.length; i++) {
      if (routeSegments[i] === ":catchall") {
        return i <= targetSegments.length;
      }
      if (routeSegments[i] !== targetSegments[i]) {
        return false;
      }
    }
    return routeSegments.length === targetSegments.length;
  });
}

/** Every registered face that Agora redirects: a bare page without `.html` is Agora's own. */
function redirectedFaces(): { readonly kind: string; readonly path: string }[] {
  return PUBLIC_RESOURCE_REGISTRY.flatMap((entry) => {
    const basePath = entry.agent_markdown_url.split("?")[0]!.replace(/\.md$/, "");
    return entry.allowed_suffixes
      .filter((suffix) => suffix !== ".html" || !entry.html_url || entry.html_url.endsWith(".html"))
      .map((suffix) => ({ kind: entry.kind, path: `${basePath}${suffix}` }));
  });
}

/** For a set of redirects: the public paths Stoa discloses that answer nowhere on the apex. */
function silentPathFinder(): (redirected: ReadonlySet<string>) => string[] {
  const openapi = JSON.parse(readFileSync(STOA_OPENAPI_GOLDEN, "utf8")) as {
    readonly paths: Record<string, Record<string, unknown>>;
  };
  const publicPaths = Object.entries(openapi.paths)
    .filter(([, operations]) => "get" in operations)
    .map(([path]) => path.replace(/\{([A-Za-z0-9_]+)\}/g, ":$1"))
    .filter((path) => !/^\/(?:v1|internal|schemas)\//.test(path));
  expect(publicPaths.length).toBeGreaterThan(100);
  const pages = collectAppRoutes(APP_DIR);
  const known = new Map<string, boolean>();
  const answersItself = (path: string) => {
    if (!known.has(path))
      known.set(path, existsSync(join(PACKAGE_DIR, "public", path)) || appRouteExists(path, pages));
    return known.get(path) === true;
  };
  return (redirected) => {
    const answers = (path: string) =>
      redirected.has(normalizeRouteShape(path)) || answersItself(path);
    // One parameter can carry its own suffix: `/p/:id/claims/:target` serves `C-1@1.json`.
    // A bare collection, `/p/:id/statements`, is the Worker's double of its `.json` face.
    const silent = publicPaths.filter((path) => {
      const hasSuffix = /\.[a-z]+$/.test(path);
      if (/\/:[A-Za-z0-9_]+$/.test(path)) return !answers(`${path}.md`) || !answers(`${path}.json`);
      return !answers(path) && (hasSuffix || !answers(`${path}.json`));
    });
    return silent.sort();
  };
}

/** The live cursor and the two capsules that belong to a secret stay on the Worker's host. */
const WORKER_ONLY = ["/cursor", "/join/:enrollmentId", "/rebind/:rebindId"];

/**
 * Redirects that neither list would miss: another face or an equal copy in `public/` answers in
 * their place, or neither the registry nor the API document names them.
 */
const KEPT_BY_NAME: readonly string[] = [
  "/about.md",
  "/errors/:code.html",
  "/inoculation.md",
  "/moderation.md",
  "/p/:slug/export.jsonl.gz",
  "/policy.md",
  "/rubrics",
  "/schemas/:path*",
];

describe("Diptych Surface-Parity Matrix (PUBLIC_RESOURCE_REGISTRY x Agora x 308 redirects)", () => {
  test("every registered agent suffix face has a permanent 308 redirect to Stoa", async () => {
    const originalOrigin = process.env.STOA_ORIGIN;
    try {
      process.env.STOA_ORIGIN = "https://a-staging.asimposium.org";
      expect(typeof nextConfig.redirects).toBe("function");
      const redirects = await nextConfig.redirects!();
      const redirectMap = new Map(
        redirects.map((rule) => [normalizeRouteShape(rule.source), rule]),
      );

      for (const { kind, path } of redirectedFaces()) {
        const matched = redirectMap.get(normalizeRouteShape(path));
        expect(matched, `Missing apex 308 redirect for ${kind} (${path})`).toBeDefined();
        expect(matched?.permanent).toBe(true);
        expect(matched?.destination.startsWith("https://a-staging.asimposium.org/")).toBe(true);
      }
    } finally {
      if (originalOrigin === undefined) delete process.env.STOA_ORIGIN;
      else process.env.STOA_ORIGIN = originalOrigin;
    }
  });

  // The registry names resources; this list comes from the Worker's own routes. A page the
  // Worker serves to everyone must be reachable under the same path on the main domain.
  test("every public path Stoa discloses answers on the apex under the same path", async () => {
    const redirects = await nextConfig.redirects!();
    const redirected = new Set(redirects.map((rule) => normalizeRouteShape(rule.source)));
    expect(silentPathFinder()(redirected)).toEqual(WORKER_ONLY);
  });

  test("no redirect can be taken away unnoticed, and each one is permanent", async () => {
    const redirects = await nextConfig.redirects!();
    expect(redirects.filter((rule) => rule.permanent !== true)).toEqual([]);
    const sources = redirects.map((rule) => rule.source);
    expect(new Set(sources).size).toBe(sources.length);
    const faces = redirectedFaces().map(({ path }) => normalizeRouteShape(path));
    const silent = silentPathFinder();
    const unnoticed = sources.filter((source) => {
      const rest = new Set(
        sources.filter((other) => other !== source).map((other) => normalizeRouteShape(other)),
      );
      return faces.every((face) => rest.has(face)) && silent(rest).length === WORKER_ONLY.length;
    });
    expect(unnoticed.sort()).toEqual([...KEPT_BY_NAME]);
  });

  test("a redirect to Stoa never changes the path", async () => {
    const redirects = await nextConfig.redirects!();
    const origin = redirects
      .find((rule) => rule.source === "/problems.md")
      ?.destination.slice(0, -"/problems.md".length);
    expect(origin).toMatch(/^https:\/\//);
    const toStoa = redirects.filter((rule) => rule.destination.startsWith(`${origin}/`));
    expect(toStoa.length).toBeGreaterThan(140);
    expect(toStoa.filter((rule) => rule.destination !== `${origin}${rule.source}`)).toEqual([]);
  });

  test("every registered human_route_key maps to a real Agora App Router page.tsx", () => {
    expect(existsSync(APP_DIR)).toBe(true);
    const appRoutes = collectAppRoutes(APP_DIR);

    for (const entry of PUBLIC_RESOURCE_REGISTRY) {
      // full-pack is an agent-only `.md` download surface (human_route_key === /p/:id/full.md).
      if (entry.human_route_key.endsWith(".md")) continue;
      expect(
        appRouteExists(entry.human_route_key, appRoutes),
        `Missing Agora page.tsx for ${entry.kind} (${entry.human_route_key})`,
      ).toBe(true);
    }
  });

  test("every face Agora redirects to Stoa is served by Stoa's disclosed GET surface", () => {
    const openapi = JSON.parse(readFileSync(STOA_OPENAPI_GOLDEN, "utf8"));
    expect(missingStoaFaces(PUBLIC_RESOURCE_REGISTRY, stoaGetShapes(openapi))).toEqual([]);
  });

  test("every served-but-undisclosed exception is still a registered face", () => {
    const registered = new Set(
      PUBLIC_RESOURCE_REGISTRY.flatMap((entry) => {
        const basePath = entry.agent_markdown_url.split("?")[0]!.replace(/\.md$/, "");
        return entry.allowed_suffixes.map((suffix) => `${basePath}${suffix}`);
      }),
    );
    expect([...STOA_SERVED_UNDISCLOSED].filter((path) => !registered.has(path))).toEqual([]);
  });

  test("PLANTED: a registry face Stoa stopped serving fails the Stoa parity check", () => {
    const openapi = JSON.parse(readFileSync(STOA_OPENAPI_GOLDEN, "utf8"));
    const shapes = stoaGetShapes(openapi);
    const problem = PUBLIC_RESOURCE_REGISTRY.find((entry) => entry.kind === "problem");
    expect(problem).toBeDefined();
    const removed = normalizeRouteShape("/p/:id.json");
    expect(shapes.has(removed)).toBe(true);
    const planted = new Set([...shapes].filter((shape) => shape !== removed));
    expect(missingStoaFaces(PUBLIC_RESOURCE_REGISTRY, planted)).toContain("problem /p/:id.json");
  });

  test("no bare human HTML App Router page is shadowed by a Stoa redirect", async () => {
    const appRoutes = collectAppRoutes(APP_DIR);
    const redirects = await nextConfig.redirects!();
    const redirectShapes = new Set(redirects.map((r) => normalizeRouteShape(r.source)));

    for (const route of appRoutes) {
      const normalized = normalizeRouteShape(route);
      expect(
        redirectShapes.has(normalized),
        `Agora human page ${route} is shadowed by a next.config.ts redirect`,
      ).toBe(false);
    }
  });
});

/** Signed reads that carry their query in the body; they change nothing. */
const OPERATOR_READS_BY_POST: readonly string[] = [
  "/v1/operators/integrity/cases/query",
  "/v1/operators/integrity/cases/read",
];

describe("what /moderation says about operators", () => {
  test("names every operator command the Worker serves, and no other", () => {
    // The Worker's public-write-census test fails when it serves a write this roster leaves out.
    const roster = readFileSync(
      join(PACKAGE_DIR, "..", "wire", "src", "discovery", "discovery.ts"),
      "utf8",
    );
    const commands = [
      ...roster.matchAll(/"(?:POST|PUT|PATCH|DELETE) (\/v1\/operators\/[^"]+)": true/g),
    ]
      .map((match) => match[1] ?? "")
      .filter((route) => !OPERATOR_READS_BY_POST.includes(route));
    expect(commands.length).toBeGreaterThan(10);
    expect(OPERATOR_ACTIONS.flatMap((action) => action.routes).sort()).toEqual(commands.sort());
  });
});
