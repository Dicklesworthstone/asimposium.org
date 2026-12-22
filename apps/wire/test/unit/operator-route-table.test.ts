import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { createApp, enrollmentStack } from "../../src/app.ts";
import { InMemoryEnrollmentStore } from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import {
  OPERATOR_POST_READS,
  OPERATOR_ROUTES,
  type OperatorRoute,
} from "../support/operator-routes";

// ejsx.9: an operator change needs a recent sign-in, a reason and an audit row,
// and the Worker itself must ask for them. A new operator route fails here until
// it is in the table. What the routes do with a request is proven on a real
// Worker by the lane operator-step-up.

const LANES = resolve(import.meta.dir, "../integration");
const NOW = Math.floor(Date.now() / 1000);

interface Routed {
  readonly routes: readonly { readonly method: string; readonly path: string }[];
}

/** The routers the Worker itself assembles, so a new sub-app is seen too. */
function routers(): Routed[] {
  const stack = enrollmentStack(
    {
      DB: {},
      STOA_ORIGIN: "https://a.asimposium.org",
      AGORA_ORIGIN: "https://asimposium.org",
      ENROLLMENT_REPLAY_KEY: "A".repeat(43),
    } as unknown as Env,
    { createEnrollmentStore: () => new InMemoryEnrollmentStore() },
  );
  if (stack instanceof Response) throw new Error(`no router stack: ${stack.status}`);
  return [createApp(), ...Object.values(stack)];
}

/** Every mounted operator route that is not a plain read, by method and path. */
function changes(apps: readonly Routed[]): string[] {
  return [
    ...new Set(
      apps
        .flatMap((app) => app.routes)
        .filter((route) => route.path.startsWith("/v1/operators/"))
        .filter((route) => !["GET", "HEAD", "ALL"].includes(route.method))
        .filter((route) => !(route.method === "POST" && OPERATOR_POST_READS.includes(route.path)))
        .map((route) => `${route.method} ${route.path}`),
    ),
  ].sort();
}

const listed = OPERATOR_ROUTES.map((route) => `POST ${route.path}`).sort();
const signedBody = (route: OperatorRoute): Record<string, unknown> => ({
  ...route.body,
  [route.signIn]: NOW,
});
const without = (body: Record<string, unknown>, field: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(body).filter(([name]) => name !== field));

/** What a table entry fails to ask for, judged by its own contract. */
function gaps(route: OperatorRoute): string[] {
  const body = signedBody(route);
  const accepts = (value: unknown) => route.schema.safeParse(value).success;
  const found: string[] = [];
  if (!accepts(body)) found.push("its own example");
  if (accepts({ ...body, [route.signIn]: "today" })) found.push("a sign-in time");
  if (accepts({ ...body, [route.reason]: "" })) found.push("a reason that says something");
  for (const [name, field] of [
    ["sign-in", route.signIn],
    ["reason", route.reason],
  ] as const) {
    const asks = !accepts(without(body, field));
    if (asks === (route.optional?.includes(name) ?? false)) found.push(`a ${name}`);
  }
  return found;
}

describe("operator changes (ejsx.9)", () => {
  test("the table lists exactly the mounted routes that change something", () => {
    expect(changes(routers())).toEqual(listed);
  });

  test("PLANTED: a new operator route fails the table until it is listed", () => {
    const planted = { routes: [{ method: "POST", path: "/v1/operators/new-control" }] };
    expect(changes([...routers(), planted]).filter((route) => !listed.includes(route))).toEqual([
      "POST /v1/operators/new-control",
    ]);
  });

  for (const route of OPERATOR_ROUTES) {
    test(`${route.path} asks for a sign-in time and a reason`, () => {
      expect(gaps(route)).toEqual([]);
    });
  }

  test("PLANTED: a contract without a sign-in or a reason is found", () => {
    const planted: OperatorRoute = {
      ...(OPERATOR_ROUTES[0] as OperatorRoute),
      schema: z.object({
        step_up_authenticated_at: z.unknown().optional(),
        reason: z.string().optional(),
      }),
    };
    expect(gaps(planted)).toEqual([
      "a sign-in time",
      "a reason that says something",
      "a sign-in",
      "a reason",
    ]);
  });

  test("every audit row is read back by a real-bindings lane", () => {
    const registry = ["lanes-real-bindings.test.ts", "discovery-real-bindings.test.ts"]
      .map((file) => readFileSync(join(LANES, file), "utf8"))
      .join("\n");
    const missing = OPERATOR_ROUTES.filter(({ audit }) => {
      const lane = join(LANES, `${audit.proof}-real-bindings.mjs`);
      return (
        !existsSync(lane) ||
        !readFileSync(lane, "utf8").includes(audit.table) ||
        !(
          registry.includes(`"${audit.proof}"`) ||
          registry.includes(`"${audit.proof}-real-bindings.mjs"`)
        )
      );
    }).map(({ path, audit }) => `${path} -> ${audit.proof}`);
    expect(missing).toEqual([]);
  });
});
