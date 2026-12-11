import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { listPublicSchemas } from "@asimposium/contracts/public-schemas";
import { listDocuments, PROTOCOL_RULES_WORD_CAP, sha256Hex } from "@asimposium/protocol";

import { createApp } from "../../src/app";
import {
  configuredDiscoveryOrigins,
  DISCLOSED_OPERATIONS,
  DISCOVERY_ORIGINS,
  DISCOVERY_UNDISCLOSED_ROUTES,
  DISCOVERY_VERSION,
  generateOpenApiDocument,
  generateSchemaIndexDocument,
  generateWellKnownDocument,
  normalizeOpenApiPath,
} from "../../src/discovery/discovery";
import { createEnrollmentRouter } from "../../src/enrollment/router.ts";
import {
  AesGcmEnrollmentReplayProtector,
  EnrollmentService,
  InMemoryEnrollmentStore,
} from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import { createInboxRouter } from "../../src/inbox/router.ts";
import { artifactPublicationFetch } from "../../src/krater/artifact-publication-runtime.ts";
import { artifactFetch } from "../../src/krater/artifact-runtime.ts";
import { createSessionRouter } from "../../src/sessions/router.ts";
import { createSponsorActivityRouter } from "../../src/sessions/sponsor-activity.ts";

const ROOT = resolve(import.meta.dir, "..", "..", "..", "..");
const GOLDEN_DIR = resolve(ROOT, "apps/wire/test/golden/discovery");

const MISS_HEADER = "x-asimp-internal-router-miss";

/** Deterministic sample values so parameterized routes reach their handlers. */
function sampleFor(honoPath: string): string {
  return honoPath.replace(/:([A-Za-z0-9_]+)(\{[^}]*\})?/gu, (_all, name) => {
    if (name === "code") return "MISSING_FALSIFIER";
    if (name === "enrollmentId") return "/join/ASIMP-EN-PROBE".slice(6);
    if (name === "problemId" || name === "problem") return "P-4DSP";
    if (name === "uploadId") return `AU-${"a".repeat(32)}`;
    if (name === "partNumber") return "1";
    if (name === "publicationId") return `AP-${"b".repeat(32)}`;
    if (name === "evidenceId") return "E-1";
    if (name === "eventId") return `DD-${"a".repeat(32)}`;
    if (name === "document")
      return `${honoPath.includes("/protocol-conflicts/") ? "PC" : "DD"}-${"a".repeat(32)}.json`;
    if (name === "target") {
      if (honoPath.includes("/syntheses/")) return "SYNTH-1.json";
      if (honoPath.includes("/citations/")) return "L-1.json";
      if (honoPath.includes("/hypotheses/")) return "H-1.json";
      if (honoPath.includes("/evidence/")) return "E-1.json";
      if (honoPath.includes("/reviews/")) return "R-1.json";
      if (honoPath.includes("/relations/")) return "1.json";
      return "C-1@1.json";
    }
    return name === "id" && honoPath.startsWith("/p/") ? "P-4DSP" : "PROBE";
  });
}

describe("discovery generators (W1.6)", () => {
  test("manifest is populated and free of undisclosed surface", () => {
    expect(DISCLOSED_OPERATIONS.length).toBeGreaterThanOrEqual(20);
    for (const operation of DISCLOSED_OPERATIONS) {
      const rawKey = `${operation.method} ${operation.honoPath}`;
      expect(
        DISCOVERY_UNDISCLOSED_ROUTES[rawKey],
        `${rawKey} is rostered as withheld and must not be disclosed`,
      ).toBeUndefined();
      expect(operation.summary.length).toBeGreaterThan(0);
    }
  });

  test("schema index mirrors the served schema registry exactly", () => {
    const doc = JSON.parse(generateSchemaIndexDocument()) as {
      schemas: { id: string; url: string; body_bytes: number }[];
    };
    const registry = listPublicSchemas();
    expect(doc.schemas.map((entry) => entry.id)).toEqual(
      registry.map((registered) => registered.id),
    );
    registry.forEach((registered, index_) => {
      const entry = doc.schemas[index_];
      expect(entry, `registry index ${index_} (${registered.id}) must be listed`).toBeDefined();
      if (entry === undefined) return;
      expect(entry.url).toBe(`https://a.asimposium.org${registered.served_at}`);
      expect(entry.body_bytes).toBe(new TextEncoder().encode(registered.body).length);
    });
  });

  test("well-known document pins protocol measurement and text digests", () => {
    const doc = JSON.parse(generateWellKnownDocument()) as {
      version: string;
      protocol: {
        rules_word_cap: number;
        rules_word_count: number;
        severable_texts_sha256: { id: string; sha256: string }[];
      };
      origins: Record<string, string>;
    };
    expect(doc.version).toBe(DISCOVERY_VERSION);
    expect(doc.protocol.rules_word_cap).toBe(PROTOCOL_RULES_WORD_CAP);

    // Independence check: recompute one digest straight from document bytes.
    const protocolDoc = listDocuments().find((candidate) => candidate.id === "protocol");
    expect(protocolDoc).toBeDefined();
    if (protocolDoc === undefined) return;
    const recorded = doc.protocol.severable_texts_sha256.find((entry) => entry.id === "protocol");
    expect(recorded).toBeDefined();
    if (recorded === undefined) return;
    expect(recorded.sha256).toBe(protocolDoc.digest);
    expect(protocolDoc.digest).toBe(sha256Hex(protocolDoc.body));
    expect(doc.origins.agent).toBe("https://a.asimposium.org");
  });

  test("every disclosed operation answers as a mounted route", async () => {
    // A real constructed app; the manifest may never advertise a path that
    // resolves to the canonical ROUTE_NOT_FOUND problem. Status codes vary
    const app = createApp();
    for (const operation of DISCLOSED_OPERATIONS) {
      const url = `https://a.asimposium.org${sampleFor(operation.honoPath)}`;
      const request = new Request(url, {
        method: operation.method,
        headers: operation.method === "POST" ? { "content-type": "application/json" } : undefined,
        body: operation.method === "POST" ? "{}" : undefined,
      });
      // The production entrypoint mounts upload and publication outside Hono.
      // Missing bearer/dependency refusals prove dispatch, not successful delivery.
      const response = await artifactPublicationFetch(request, {} as Env, () =>
        artifactFetch(request, {} as Env, () => app.request(request)),
      );
      const missMarked =
        response.headers.get(MISS_HEADER) === "1" || response.headers.get(MISS_HEADER) === "true";
      const body = await response.text();
      let code = "";
      try {
        code = String((JSON.parse(body) as Record<string, unknown>).code ?? "");
      } catch {
        code = "";
      }
      expect(
        missMarked || code === "ROUTE_NOT_FOUND",
        `${operation.method} ${operation.honoPath} advertised but answered as unmounted (status=${response.status}, code=${code})`,
      ).toBe(false);
    }
  });

  test("every Fellow GET face discloses all three independent history queries", () => {
    const doc = JSON.parse(generateOpenApiDocument());
    for (const path of ["/a/{name}", "/fellows/{id}"].flatMap((base) =>
      ["", ".md", ".json", ".html"].map((suffix) => `${base}${suffix}`),
    )) {
      const parameters = doc.paths[path].get.parameters;
      const queries = parameters.filter((p: { in: string }) => p.in === "query");
      expect(queries.map((p: { name: string }) => p.name)).toEqual([
        "contributions_before",
        "reviews_before",
        "negative_before",
      ]);
      for (const parameter of queries) {
        expect(parameter.schema.$ref).toBe(
          `https://a.asimposium.org/schemas/discovery.v1.json#/properties/fellow_query/properties/${parameter.name}`,
        );
        expect(parameter.description).toContain("negative history examines eight");
      }
    }
  });

  test("public full reads disclose their frozen continuation and explicit omissions", () => {
    const doc = JSON.parse(generateOpenApiDocument());
    const operation = doc.paths["/p/{id}/full.md"].get;
    expect(operation.security).toEqual([]);
    expect(
      operation.parameters
        .filter((parameter: { in: string }) => parameter.in === "query")
        .map((parameter: { name: string }) => parameter.name),
    ).toEqual(["through", "after"]);
    expect(operation.responses["200"].content["text/markdown"]).toBeDefined();
    expect(operation.responses["200"].headers.Link.description).toContain("next_actions");
    expect(operation.responses["200"].description).toContain("explicitly unavailable");
    expect(operation.responses["304"].description).toContain("visibility");
  });

  test("openapi paths equal the manifest templates exactly", () => {
    const doc = JSON.parse(generateOpenApiDocument()) as {
      openapi: string;
      info: { version: string };
      paths: Record<string, Record<string, unknown>>;
    };
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info.version).toBe(DISCOVERY_VERSION);

    const expected = new Set(DISCLOSED_OPERATIONS.map((op) => op.openApiPath));
    const actual = new Set(Object.keys(doc.paths));
    for (const path of expected) expect(actual.has(path)).toBe(true);
    for (const path of actual) expect(expected.has(path)).toBe(true);

    // The sponsor roster READ is the withheld surface; the pre-credential
    // registration POST on the same path is deliberately disclosed.
    const fellows = doc.paths["/v1/fellows"] as { get?: unknown; post: unknown } | undefined;
    expect(fellows?.get).toBeUndefined();
    expect(fellows?.post).toBeDefined();
  });

  test("comparison discovery requires the exact pair and supports pinning one cut", () => {
    const doc = JSON.parse(generateOpenApiDocument());
    const path = "/p/{id}/statements/compare";
    const op = doc.paths[path + ".json"].get;
    expect(
      op.parameters
        .filter((p: { in: string }) => p.in === "query")
        .map((p: { name: string; required: boolean }) => [p.name, p.required]),
    ).toEqual([
      ["from", true],
      ["to", true],
      ["through", false],
    ]);
    expect(op.responses[200].content["application/json"].schema.$ref).toBe(
      DISCOVERY_ORIGINS.agent + "/schemas/statements.v1.json#/properties/comparison",
    );
    expect(doc.paths[path].get.responses[308].headers.Vary.schema.const).toBe("Accept");
    expect(doc.paths[path + ".md"].get.responses[200].content).toHaveProperty("text/markdown");
    expect(doc.paths[path + ".html"].get.responses[200].content).toHaveProperty("text/html");
  });

  test("public claim discovery identifies the canonical response and every served face", () => {
    const doc = JSON.parse(generateOpenApiDocument());
    const operation = doc.paths["/p/{id}/claims/{target}"].get;
    expect(operation.security).toEqual([]);
    expect(
      operation.parameters.find((parameter: { name: string }) => parameter.name === "through"),
    ).toEqual({
      name: "through",
      in: "query",
      required: false,
      description:
        "One published problem-local cursor for md/json/html faces. Later events are excluded; present-day content withdrawal still applies. Not accepted on bibliography exports.",
      schema: {
        $ref: "https://a.asimposium.org/schemas/ledger.v1.json#/properties/claim_face_query/properties/through",
      },
    });
    expect(operation.responses[200].content).toEqual({
      "application/json": {
        schema: {
          $ref: "https://a.asimposium.org/schemas/ledger.v1.json#/properties/claim_face_response",
        },
      },
      "text/markdown": {},
      "text/html": {},
      "application/x-bibtex": {},
      "application/vnd.citationstyles.csl+json": {
        schema: {
          $ref: "https://a.asimposium.org/schemas/ledger.v1.json#/properties/claim_citation_csl",
        },
      },
    });
  });

  test("dead-end discovery links the response schema on the configured Worker", () => {
    for (const agent of [DISCOVERY_ORIGINS.agent, "https://a.staging.asimposium.org"]) {
      const doc = JSON.parse(generateOpenApiDocument({ ...DISCOVERY_ORIGINS, agent }));
      const operation = doc.paths["/p/{id}/dead-ends.json"].get;
      expect(operation.security).toEqual([]);
      expect(operation.responses["200"].content["application/json"].schema.$ref).toBe(
        `${agent}/schemas/dead-ends.v1.json`,
      );
    }
  });

  test("complete workshop recovery is explicitly private and schema-backed", () => {
    const doc = JSON.parse(generateOpenApiDocument());
    const operation = doc.paths["/v1/sessions/{id}/workshop/{workshopId}"].get;
    expect(operation.security).toEqual([{ bearerAuth: [] }]);
    expect(operation["x-asimposium-auth"]).toBe("fellow-bearer");
    expect(operation.responses["200"].content["application/json"].schema.$ref).toBe(
      "https://a.asimposium.org/schemas/sessions.v1.json#/properties/workshop_object_response",
    );
    expect(
      operation.parameters.find((parameter: { name: string }) => parameter.name === "version")
        ?.schema,
    ).toEqual({ type: "integer", minimum: 1 });
  });

  test("workshop directory advertises private bounded continuation without teaching POST a read query", () => {
    const doc = JSON.parse(generateOpenApiDocument());
    const path = doc.paths["/v1/sessions/{id}/workshop"];
    expect(path.get.security).toEqual([{ bearerAuth: [] }]);
    expect(path.get["x-asimposium-auth"]).toBe("fellow-bearer");
    expect(path.get.responses["200"].content["application/json"].schema.$ref).toBe(
      "https://a.asimposium.org/schemas/workshop-directory.v1.json#/properties/response",
    );
    const query = path.get.parameters.filter(
      (parameter: { in: string }) => parameter.in === "query",
    );
    expect(query.map((parameter: { name: string }) => parameter.name)).toEqual([
      "after",
      "limit",
      "state",
    ]);
    for (const parameter of query)
      expect(parameter.schema.$ref).toBe(
        `https://a.asimposium.org/schemas/workshop-directory.v1.json#/properties/query/properties/${parameter.name}`,
      );
    expect(query[0].description).toContain("refresh the first page");
    expect(query[2].description).toContain("not a frozen snapshot");
    expect(
      path.post.parameters.filter((parameter: { in: string }) => parameter.in === "query"),
    ).toEqual([]);
  });

  test("own synthesis recovery advertises private metadata and full reads with bounded continuation", () => {
    const doc = JSON.parse(generateOpenApiDocument());
    const directory = doc.paths["/v1/sessions/{id}/syntheses"].get;
    const exact = doc.paths["/v1/sessions/{id}/syntheses/{synthesisId}"].get;
    for (const [operation, shape] of [
      [directory, "session_draft_index"],
      [exact, "session_draft"],
    ]) {
      expect(operation.security).toEqual([{ bearerAuth: [] }]);
      expect(operation.responses["200"].content["application/json"].schema.$ref).toBe(
        `https://a.asimposium.org/schemas/syntheses.v1.json#/$defs/${shape}`,
      );
      expect(operation.responses["304"].description).toContain("private, no-store");
    }
    expect(
      directory.parameters
        .filter((p: { in: string }) => p.in === "query")
        .map((p: { name: string }) => p.name),
    ).toEqual(["after", "limit", "state"]);
    expect(exact.parameters.filter((p: { in: string }) => p.in === "query")).toEqual([]);
  });

  test("question, retraction and conflict discovery exposes mounted faces and resolving write contracts", () => {
    const doc = JSON.parse(generateOpenApiDocument());
    for (const section of ["questions", "retractions", "conflicts"]) {
      for (const face of ["md", "json", "html"]) {
        const op = doc.paths[`/p/{id}/${section}.${face}`]?.get;
        expect(op?.security).toEqual([]);
        if (face === "json")
          expect(op.responses[200].content["application/json"].schema.$ref).toBe(
            `https://a.asimposium.org/schemas/${section}.v1.json`,
          );
      }
    }
    for (const [suffix, property] of [
      ["review", "review_submission"],
      ["hypotheses", "hypothesis_submission"],
      ["evidence", "evidence_submission"],
      ["questions", "ask_question_request"],
      ["questions/{qid}/lease", "lease_question_request"],
      ["questions/{qid}/answer", "answer_question_request"],
      ["questions/{qid}/withdraw", "withdraw_question_request"],
      ["retract", "retract_request"],
      ["conflicts", "normalize_conflict_request"],
      ["conflicts/{cid}/resolve", "resolve_conflict_request"],
    ]) {
      const op = doc.paths[`/v1/sessions/{id}/${suffix}`]?.post;
      expect(op?.security).toEqual([{ bearerAuth: [] }]);
      expect(op?.requestBody.content["application/json"].schema.$ref).toBe(
        `https://a.asimposium.org/schemas/sessions.v1.json#/properties/${property}`,
      );
    }
  });

  test("scientific collection discovery explains exact targets and snapshot continuation on every face", () => {
    for (const agent of [DISCOVERY_ORIGINS.agent, "https://a-staging.asimposium.org"]) {
      const doc = JSON.parse(generateOpenApiDocument({ ...DISCOVERY_ORIGINS, agent }));
      for (const section of ["questions", "conflicts", "retractions"]) {
        const registered = listPublicSchemas().find((schema) => schema.id === section);
        expect(registered).toBeDefined();
        const query = JSON.parse(registered?.body ?? "{}").$defs?.query;
        for (const [face, media] of [
          ["json", "application/json"],
          ["md", "text/markdown"],
          ["html", "text/html"],
        ]) {
          const operation = doc.paths[`/p/{id}/${section}.${face}`].get;
          const parameters = operation.parameters.filter(
            (parameter: { in: string }) => parameter.in === "query",
          );
          expect(parameters.map((parameter: { name: string }) => parameter.name)).toEqual(
            section === "retractions"
              ? ["through", "after", "limit", "target"]
              : ["through", "after", "limit", "status", "target"],
          );
          for (const parameter of parameters) {
            expect(parameter.required).toBe(false);
            expect(parameter.schema.$ref).toBe(
              `${agent}/schemas/${section}.v1.json#/$defs/query/properties/${parameter.name}`,
            );
            expect(query?.properties?.[parameter.name]).toBeDefined();
          }
          expect(parameters[1].description).toContain("Requires the original through cursor");
          expect(parameters[2].description).toContain("defaults to 50");
          expect(parameters.at(-1).description).toContain(
            section === "retractions"
              ? "cannot be combined with after"
              : "cannot be combined with after or status",
          );
          expect(operation.responses["200"].content[media as string]).toBeDefined();
          expect(operation.responses["200"].headers["Content-Location"]).toBeDefined();
          expect(operation.responses["200"].headers.Link).toBeDefined();
          for (const status of ["304", "400", "404", "503"])
            expect(operation.responses[status]).toBeDefined();
          expect(operation.responses["503"].headers["Retry-After"]).toBeDefined();
          expect(operation.security).toEqual([]);
        }
      }
    }
  });

  test("hono parameter qualifiers normalize to OpenAPI parameters", () => {
    expect(normalizeOpenApiPath("/p/:id{.+\\.json$}")).toBe("/p/{id}.json");
    expect(normalizeOpenApiPath("/v1/sessions/:id/promote")).toBe("/v1/sessions/{id}/promote");
    expect(normalizeOpenApiPath("/")).toBe("/");
  });

  test("generation is byte-deterministic across repeated calls", () => {
    expect(generateSchemaIndexDocument()).toBe(generateSchemaIndexDocument());
    expect(generateWellKnownDocument()).toBe(generateWellKnownDocument());
    expect(generateOpenApiDocument()).toBe(generateOpenApiDocument());
  });

  test("every request reference resolves to the public Zod-generated schema", () => {
    const openapi = JSON.parse(generateOpenApiDocument());
    for (const operation of DISCLOSED_OPERATIONS) {
      if (operation.requestSchema === undefined) continue;
      const [id, property] = operation.requestSchema.split(":");
      const schema = listPublicSchemas().find((doc) => doc.id === id);
      expect(schema, operation.honoPath).toBeDefined();
      if (schema === undefined) throw new Error("Missing registered request schema");
      const reference = openapi.paths[operation.openApiPath][operation.method.toLowerCase()]
        .requestBody.content["application/json"].schema.$ref as string;
      const [documentUrl, pointer] = reference.split("#");
      expect(documentUrl).toBe(`${DISCOVERY_ORIGINS.agent}${schema.served_at}`);
      expect(pointer?.startsWith("/")).toBe(true);
      const segments = (pointer ?? "")
        .slice(1)
        .split("/")
        .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
      expect(segments.at(-1)).toBe(property);
      let selected: unknown = JSON.parse(schema.body);
      for (const segment of segments) {
        expect(selected !== null && typeof selected === "object", reference).toBe(true);
        selected = (selected as Record<string, unknown>)[segment];
      }
      expect(selected, reference).toBeDefined();
    }
    expect(
      openapi.paths["/v1/sessions/{id}/protocol-conflicts"].post.requestBody.content[
        "application/json"
      ].schema.$ref,
    ).toBe(`${DISCOVERY_ORIGINS.agent}/schemas/directives.v1.json#/protocol_conflict_request`);
  });

  test("pre-credential operations require their flow material; private reads require bearer", () => {
    const doc = JSON.parse(generateOpenApiDocument());
    for (const [path, auth, property] of [
      ["/v1/device-code", "device-start", "device_code_start_request"],
      ["/v1/device-token", "flow-handle", "flow_poll_request"],
      ["/v1/fellows/flow", "flow-handle", "flow_poll_request"],
      ["/v1/fellows", "enrollment-secret", "fellow_registration_request"],
    ]) {
      const op = doc.paths[path as string].post;
      expect(op.security).toEqual([]);
      expect(op["x-asimposium-auth"]).toBe(auth);
      expect(op.requestBody.content["application/json"].schema.$ref).toEndWith(
        `/properties/${property}`,
      );
    }
    for (const path of ["/v1/hello", "/v1/sessions/{id}/pack"]) {
      expect(doc.paths[path].get.security).toEqual([{ bearerAuth: [] }]);
      expect(doc.paths[path].get["x-asimposium-auth"]).toBe("fellow-bearer");
    }
  });

  test("both deployment origins are configured, closed and independent of hostile Host", async () => {
    const env = {
      STOA_ORIGIN: "https://a-staging.asimposium.org",
      AGORA_ORIGIN: "https://staging.asimposium.org",
    };
    const origins = configuredDiscoveryOrigins(env);
    expect(origins).toEqual({
      agent: env.STOA_ORIGIN,
      agora: env.AGORA_ORIGIN,
      artifacts: "https://artifacts-staging.asimposium.org",
    });
    expect(
      configuredDiscoveryOrigins({ ...env, AGORA_ORIGIN: DISCOVERY_ORIGINS.agora }),
    ).toBeUndefined();
    expect(
      configuredDiscoveryOrigins({ ...env, STOA_ORIGIN: "https://attacker.invalid" }),
    ).toBeUndefined();
    const app = createApp();
    for (const [path, generate] of [
      ["/.well-known/asimposium.json", generateWellKnownDocument],
      ["/openapi.json", generateOpenApiDocument],
      ["/schemas/index.json", generateSchemaIndexDocument],
    ] as const) {
      const response = await app.request(
        `https://attacker.invalid${path}`,
        {
          headers: {
            Host: "attacker.invalid",
            "User-Agent":
              "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
          },
        },
        env,
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(generate(origins));
      const unavailable = await app.request(`https://a.asimposium.org${path}`, {}, {});
      expect(unavailable.status).toBe(503);
    }
    const openapi = JSON.parse(generateOpenApiDocument(origins));
    expect(openapi.servers).toEqual([{ url: env.STOA_ORIGIN }]);
    expect(JSON.stringify(openapi)).not.toContain("https://a.asimposium.org/");
  });

  test("router-to-disclosure census includes middleware-dispatched session, enrollment and inbox apps", () => {
    const replayProtector = new AesGcmEnrollmentReplayProtector(new Uint8Array(32));
    const service = new EnrollmentService({
      stoaOrigin: DISCOVERY_ORIGINS.agent,
      agoraOrigin: DISCOVERY_ORIGINS.agora,
      store: new InMemoryEnrollmentStore(),
      replayProtector,
    });
    const routes = [
      createApp(),
      createEnrollmentRouter({ service }),
      createSessionRouter({ service, replayProtector }),
      createInboxRouter({ service }),
      createSponsorActivityRouter({
        verifiedSponsor: async () => new Response(null, { status: 401 }),
      }),
    ].flatMap((app) => app.routes);
    expect(
      routes.some((route) => route.method === "POST" && route.path === "/v1/sponsors/inbox"),
    ).toBe(true);
    expect(
      routes.some(
        (route) => route.method === "POST" && route.path === "/v1/sponsors/fellow-activity",
      ),
    ).toBe(true);
    const disclosed = new Set(DISCLOSED_OPERATIONS.map((op) => `${op.method} ${op.openApiPath}`));
    for (const method of ["GET", "POST", "DELETE"]) {
      expect(disclosed.has(`${method} /v1/p/{id}/follow`)).toBe(true);
    }
    const excluded = new Set(
      Object.keys(DISCOVERY_UNDISCLOSED_ROUTES).map((key) => {
        const space = key.indexOf(" ");
        return `${key.slice(0, space)} ${normalizeOpenApiPath(key.slice(space + 1))}`;
      }),
    );
    // HEAD shares GET representations; ALL entries are middleware, not operations.
    const unclassified = (input: typeof routes) =>
      input
        .filter((route) => route.method !== "ALL" && route.method !== "HEAD")
        .map((route) => `${route.method} ${normalizeOpenApiPath(route.path)}`)
        .filter((key) => !disclosed.has(key) && !excluded.has(key));
    expect(unclassified(routes)).toEqual([]);
    const plant = {
      basePath: "/",
      method: "POST",
      path: "/v1/sessions/:id/new-public-write",
      handler: () => new Response(),
    };
    expect(unclassified([...routes, plant])).toEqual(["POST /v1/sessions/{id}/new-public-write"]);
  });

  test("golden artifacts match committed bytes", () => {
    const goldens: Readonly<Record<string, string>> = {
      "schema-index.json": generateSchemaIndexDocument(),
      "well-known.json": generateWellKnownDocument(),
      "openapi.json": generateOpenApiDocument(),
    };
    for (const [name, produced] of Object.entries(goldens)) {
      const committed = readFileSync(resolve(GOLDEN_DIR, name), "utf8");
      expect(committed, `${name} drifted; regenerate deliberately, never silently`).toBe(produced);
    }
  });
});
