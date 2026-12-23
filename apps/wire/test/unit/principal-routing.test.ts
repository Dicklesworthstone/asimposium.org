import { describe, expect, test } from "bun:test";
import type { D1Database } from "@cloudflare/workers-types";

import {
  type CredentialSource,
  consultedCredentials,
  type PlaneHost,
  type PresentedCredentials,
  type RouteClass,
  routePrincipal,
} from "../../src/auth/principal";
import { createProtocolConflictRouter } from "../../src/directives/protocol-conflict-router.ts";
import { createTransactionalEmailApp } from "../../src/email/router.ts";
import type { EnrollmentPrincipal, EnrollmentService } from "../../src/enrollment/service.ts";
import { createInboxRouter } from "../../src/inbox/router.ts";
import { createMegaCommandsRouter } from "../../src/mega-commands/router.ts";
import { createScreeningAppealsApp } from "../../src/moderation/appeals-http.ts";
import { createSynthesisDraftsAndExternalReviewsApp } from "../../src/problems/nkz2-router.ts";
import { createProblemRouter } from "../../src/problems/router.ts";
import { SESSION } from "./protocol-conflict-fixture.ts";

/**
 * S-6 principal routing (asimposiumorg-vw3, Fable §7.9 and §14.1).
 *
 * The two-plane seam has exactly one correct credential per route, and the
 * interesting cases are the confusions: a Fellow bearer reaching for sponsor
 * authority, and a browser session turning up on the agent host.
 */

const none: PresentedCredentials = { bearer: false, envelope: false };
const with_ = (partial: Partial<PresentedCredentials>): PresentedCredentials => ({
  ...none,
  ...partial,
});

describe("cookies are never consulted on the agent plane", () => {
  test.each<RouteClass>(["public", "agent-write", "sponsor-write", "service-envelope-worker"])(
    "the agent host lists only the route's real credential source for %s",
    (routeClass) => {
      const expected: CredentialSource[] =
        routeClass === "public"
          ? []
          : routeClass === "service-envelope-worker"
            ? ["envelope"]
            : ["bearer"];
      expect(consultedCredentials("agent", routeClass)).toEqual(expected);
    },
  );

  test("routing has no cookie field to inspect", () => {
    const classes: RouteClass[] = [
      "public",
      "agent-write",
      "sponsor-write",
      "service-envelope-worker",
    ];
    const presentations: PresentedCredentials[] = [
      none,
      with_({ bearer: true }),
      with_({ envelope: true }),
    ];
    for (const routeClass of classes) {
      for (const presented of presentations) {
        const decision = routePrincipal({ host: "agent", routeClass, presented });
        expect(
          decision.consulted.every((source) => source === "bearer" || source === "envelope"),
        ).toBe(true);
      }
    }
  });

  test("a bearer authenticates without any cookie-derived routing input", () => {
    const decision = routePrincipal({
      host: "agent",
      routeClass: "agent-write",
      presented: with_({ bearer: true }),
    });
    expect(decision).toMatchObject({ ok: true, authenticateWith: "bearer" });
  });

  test("cookie material cannot be supplied to the router at all", () => {
    // There is no field through which Cookie presence or bytes could arrive,
    // so agent-host Cookie requests are necessarily classified as no credential
    // by the HTTP adapter without a Cookie read.
    expect(Object.keys(none).sort()).toEqual(["bearer", "envelope"]);
  });
});

describe("WRONG_PRINCIPAL, both directions", () => {
  test("a bearer on a sponsor route is refused", () => {
    // A Fellow reaching for its sponsor's authority.
    const decision = routePrincipal({
      host: "apex",
      routeClass: "sponsor-write",
      presented: with_({ bearer: true, envelope: true }),
    });
    expect(decision).toMatchObject({
      ok: false,
      code: "WRONG_PRINCIPAL",
      reason: "bearer_on_sponsor_route",
    });
  });

  test("no credential on the agent plane is refused without a cookie classification", () => {
    const decision = routePrincipal({
      host: "agent",
      routeClass: "agent-write",
      presented: none,
    });
    expect(decision).toMatchObject({
      ok: false,
      code: "WRONG_PRINCIPAL",
      reason: "no_credential",
    });
  });

  test("an envelope on an agent route is refused", () => {
    // An envelope authorises a human; the agent plane authenticates Fellows.
    const decision = routePrincipal({
      host: "agent",
      routeClass: "agent-write",
      presented: with_({ envelope: true }),
    });
    expect(decision).toMatchObject({
      ok: false,
      code: "WRONG_PRINCIPAL",
      reason: "envelope_on_agent_route",
    });
  });

  test("a sponsor route answering off the apex is refused", () => {
    const decision = routePrincipal({
      host: "agent",
      routeClass: "sponsor-write",
      presented: with_({ envelope: true }),
    });
    expect(decision).toMatchObject({ ok: false, reason: "sponsor_route_off_apex" });
  });

  test("an agent write route answering off the agent host is refused", () => {
    const decision = routePrincipal({
      host: "apex",
      routeClass: "agent-write",
      presented: with_({ bearer: true }),
    });
    expect(decision).toMatchObject({ ok: false, reason: "agent_route_off_agent_host" });
  });

  test("the Worker service-envelope ingress accepts only an envelope on the agent host", () => {
    expect(
      routePrincipal({
        host: "agent",
        routeClass: "service-envelope-worker",
        presented: with_({ envelope: true }),
      }),
    ).toMatchObject({ ok: true, authenticateWith: "envelope" });
    expect(
      routePrincipal({
        host: "agent",
        routeClass: "service-envelope-worker",
        presented: with_({ bearer: true, envelope: true }),
      }),
    ).toMatchObject({ ok: false, reason: "bearer_on_service_envelope_route" });
    expect(
      routePrincipal({
        host: "apex",
        routeClass: "service-envelope-worker",
        presented: with_({ envelope: true }),
      }),
    ).toMatchObject({ ok: false, reason: "service_envelope_route_off_agent_host" });
  });

  test("no credential at all is refused on either write class", () => {
    expect(
      routePrincipal({ host: "apex", routeClass: "sponsor-write", presented: none }),
    ).toMatchObject({ ok: false, reason: "no_credential" });
    expect(
      routePrincipal({ host: "agent", routeClass: "agent-write", presented: none }),
    ).toMatchObject({ ok: false, reason: "no_credential" });
  });
});

describe("the happy paths", () => {
  test("a sponsor write authenticates with the envelope", () => {
    expect(
      routePrincipal({
        host: "apex",
        routeClass: "sponsor-write",
        presented: with_({ envelope: true }),
      }),
    ).toMatchObject({ ok: true, authenticateWith: "envelope" });
  });

  test("public reads are free and consult nothing", () => {
    for (const host of ["apex", "agent"] as PlaneHost[]) {
      const decision = routePrincipal({
        host,
        routeClass: "public",
        presented: with_({ bearer: true }),
      });
      expect(decision).toMatchObject({ ok: true, authenticateWith: "none" });
      expect(decision.consulted).toEqual([]);
    }
  });
});

describe("the decision surface never carries credential material", () => {
  test("every refusal is a code plus an enumerated reason and nothing else", () => {
    const decision = routePrincipal({
      host: "apex",
      routeClass: "sponsor-write",
      presented: with_({ bearer: true }),
    });
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(Object.keys(decision).sort()).toEqual(["code", "consulted", "ok", "reason"]);
    // Reasons are identifiers, never sentences assembled from input.
    expect(decision.reason).toMatch(/^[a-z_]+$/);
  });

  test("the presented type is booleans, so a token cannot be passed in at all", () => {
    // Structural: there is no field on PresentedCredentials that could hold a
    // bearer token, cookie value, or signature.
    const presented: PresentedCredentials = with_({ bearer: true });
    for (const value of Object.values(presented)) {
      expect(typeof value).toBe("boolean");
    }
  });
});

describe("the full matrix is total", () => {
  test("every host × class × presentation combination decides without throwing", () => {
    const hosts: PlaneHost[] = ["apex", "agent"];
    const classes: RouteClass[] = [
      "public",
      "agent-write",
      "sponsor-write",
      "service-envelope-worker",
    ];
    let decided = 0;
    for (const host of hosts) {
      for (const routeClass of classes) {
        for (let bits = 0; bits < 4; bits += 1) {
          const presented: PresentedCredentials = {
            bearer: (bits & 1) !== 0,
            envelope: (bits & 2) !== 0,
          };
          const decision = routePrincipal({ host, routeClass, presented });
          expect(typeof decision.ok).toBe("boolean");
          decided += 1;
        }
      }
    }
    expect(decided).toBe(32);
  });
});

test("an envelope route without a credential names what is missing", () => {
  for (const routeClass of ["service-envelope-worker", "agent-write"] as const)
    expect(routePrincipal({ host: "agent", routeClass, presented: none })).toMatchObject({
      ok: false,
      code: "WRONG_PRINCIPAL",
      reason: "no_credential",
    });
});

describe("routes ask who calls even when the step before let the caller through", () => {
  /** Stands for storage or a credential lookup that must not be reached. */
  const untouched = <T>(what: string) =>
    new Proxy(
      {},
      {
        get: (_, member) => {
          throw new Error(`${what}.${String(member)} was reached`);
        },
      },
    ) as T;
  const db = untouched<D1Database>("db");
  const service = untouched<EnrollmentService>("service");
  const rawBody = new TextEncoder().encode("{}");
  const sponsor = { type: "sponsor", sponsorId: "usr_route-sponsor" } as const;
  const operator = {
    type: "operator",
    operatorId: "usr_route-operator",
    serviceEnvelopeKid: "agora-1",
  } as const;
  const signed = (principal: EnrollmentPrincipal, body: unknown = rawBody) => {
    const verified = async () => ({ principal, rawBody: body as Uint8Array });
    return { db, verifiedSponsor: verified, verifiedOperator: verified };
  };
  const ask = (
    app: { fetch(request: Request): Response | Promise<Response> },
    method: string,
    path: string,
    headers: Record<string, string> = {},
  ) =>
    app.fetch(
      new Request(`https://a.asimposium.org${path}`, {
        method,
        headers: {
          ...(method === "POST"
            ? { "content-type": "application/json", "idempotency-key": "route-principal" }
            : {}),
          ...headers,
        },
        ...(method === "POST" ? { body: "{}" } : {}),
      }),
    );

  test.each([
    ["GET", "/v1/sponsors/email-preferences", createTransactionalEmailApp, operator],
    ["POST", "/v1/sponsors/email-preferences", createTransactionalEmailApp, operator],
    ["GET", "/v1/operators/email-outbox/health", createTransactionalEmailApp, sponsor],
    [
      "GET",
      "/v1/sponsors/problems/P-1/syntheses/drafts",
      createSynthesisDraftsAndExternalReviewsApp,
      operator,
    ],
    [
      "POST",
      "/v1/sponsors/problems/P-1/syntheses/SYNTH-1/publish",
      createSynthesisDraftsAndExternalReviewsApp,
      operator,
    ],
    [
      "GET",
      "/v1/operators/problems/P-1/external-expert-reviews",
      createSynthesisDraftsAndExternalReviewsApp,
      sponsor,
    ],
    [
      "POST",
      "/v1/operators/problems/P-1/external-expert-reviews",
      createSynthesisDraftsAndExternalReviewsApp,
      sponsor,
    ],
    [
      "POST",
      "/v1/operators/problems/P-1/external-expert-reviews/revoke",
      createSynthesisDraftsAndExternalReviewsApp,
      sponsor,
    ],
    ["GET", "/v1/sponsors/screening-cases", createScreeningAppealsApp, operator],
    ["GET", "/v1/sponsors/screening-cases/CASE-1", createScreeningAppealsApp, operator],
    ["POST", "/v1/sponsors/screening-appeals", createScreeningAppealsApp, operator],
    ["GET", "/v1/operators/screening-appeals", createScreeningAppealsApp, sponsor],
    ["GET", "/v1/operators/screening-appeals/APPEAL-1", createScreeningAppealsApp, sponsor],
    ["POST", "/v1/operators/screening-appeals/decision", createScreeningAppealsApp, sponsor],
  ] as const)("%s %s refuses the other human role", async (method, path, create, wrong) => {
    const response = await ask(create(signed(wrong)), method, path);
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({ code: "WRONG_PRINCIPAL" });
  });

  test("a sponsor id of another form reads and changes no mail settings", async () => {
    for (const method of ["GET", "POST"]) {
      const app = createTransactionalEmailApp(signed({ type: "sponsor", sponsorId: "someone" }));
      const response = await ask(app, method, "/v1/sponsors/email-preferences");
      expect(response.status, method).toBe(403);
      expect(await response.json(), method).toMatchObject({ code: "WRONG_PRINCIPAL" });
    }
  });

  test("a verifier that hands back no signed bytes authorizes no write", async () => {
    for (const [app, path] of [
      [
        createScreeningAppealsApp(signed(operator, null)),
        "/v1/operators/screening-appeals/decision",
      ],
      [createScreeningAppealsApp(signed(sponsor, "{}")), "/v1/sponsors/screening-appeals"],
      [
        createSynthesisDraftsAndExternalReviewsApp(signed(operator, "{}")),
        "/v1/operators/problems/P-1/external-expert-reviews",
      ],
    ] as const) {
      const response = await ask(app, "POST", path);
      expect(response.status, path).toBe(403);
      expect(await response.json(), path).toMatchObject({ code: "WRONG_PRINCIPAL" });
    }
  });

  test("a Fellow route without a bearer token says so and looks nobody up", async () => {
    const verifiedSponsor = async () => ({ principal: sponsor, rawBody });
    for (const [app, method, path] of [
      [createInboxRouter({ service, db }), "GET", "/v1/inbox"],
      [createInboxRouter({ service, db }), "POST", "/v1/inbox/ack"],
      [createMegaCommandsRouter({ service, db }), "GET", "/v1/triage"],
      [createMegaCommandsRouter({ service, db }), "GET", "/v1/p/P-1/next"],
      [createProblemRouter({ service, verifiedSponsor }), "POST", "/v1/problems"],
    ] as const)
      for (const authorization of [undefined, "", "Bearer", "Basic dXNlcjpwYXNz"]) {
        const response = await ask(
          app,
          method,
          path,
          authorization === undefined ? {} : { authorization },
        );
        expect(response.status, `${path} ${authorization}`).toBe(401);
        const body = (await response.json()) as { code: string; title: string; detail: string };
        expect(body.code, path).toBe("FELLOW_TOKEN_INVALID");
        expect(`${body.title} ${body.detail}`, path).toMatch(/No bearer token|token required/);
      }
  });

  test("a signed envelope beside a bearer token records no protocol conflict", async () => {
    const response = await ask(
      createProtocolConflictRouter({ service, replayProtector: untouched("replayProtector") }),
      "POST",
      `/v1/sessions/${SESSION}/protocol-conflicts`,
      { authorization: "Bearer some-token", "asimp-service-envelope": "signed" },
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "UNAUTHORIZED" });
  });
});
