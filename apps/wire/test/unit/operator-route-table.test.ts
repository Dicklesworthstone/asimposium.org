import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { createApp, enrollmentStack } from "../../src/app.ts";
import { DISCLOSED_OPERATIONS } from "../../src/discovery/discovery.ts";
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
const RUNBOOKS = resolve(import.meta.dir, "../../../../docs/runbooks");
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
    if (accepts(without(body, field))) found.push(`a ${name}`);
  }
  return found;
}

/** `:problemId`, `<problem>` and `:id` are the same place in a path. */
const shape = (path: string): string => path.replace(/:[A-Za-z_]+|<[^>]+>/g, ":");
const operatorRoute = (path: string): OperatorRoute | undefined =>
  OPERATOR_ROUTES.find((route) => route.path === path);
/** The heading a link like INDEX.md#hide-or-restore leads to. */
const anchor = (heading: string): string => heading.toLowerCase().replaceAll(" ", "-");

/** What an operator who follows this text would find wrong. */
function wrongInstructions(name: string, text: string, index: string): string[] {
  const found: string[] = [];
  // Artifact routes are matched by hand, so only the manifest lists them. The
  // retractions of evidence and reviews are mounted for every method.
  const mounted = new Set([
    ...routers()
      .flatMap((app) => app.routes)
      .map((route) => `${route.method} ${shape(route.path)}`),
    ...DISCLOSED_OPERATIONS.map((route) => `${route.method} ${shape(route.honoPath)}`),
  ]);
  for (const [, method, path] of text.matchAll(
    /`(GET|POST|PUT|DELETE) (\/(?:v1|internal)\/[^`?]+)[^`]*`/g,
  ))
    if (![method, "ALL"].some((verb) => mounted.has(`${verb} ${shape(path as string)}`)))
      found.push(`${name}: no route ${method} ${path}`);

  // Each complete body belongs to the last operator command named before it.
  for (const block of text.matchAll(/```json\n([\s\S]*?)```/g)) {
    if (!block[1]?.includes("step_up_authenticated_at")) continue;
    const path = [...text.slice(0, block.index).matchAll(/`POST (\/v1\/operators\/[^`]+)`/g)].at(
      -1,
    );
    const route = operatorRoute(path?.[1] ?? "");
    if (route?.schema.safeParse(JSON.parse(block[1])).success !== true)
      found.push(`${name}: a body that ${path?.[1]} refuses`);
  }

  // INDEX.md holds the bodies. Everywhere else a command links to its own body.
  if (text === index) return found;
  const sections = new Map(
    index
      .split("\n### ")
      .slice(1)
      .map((section) => [anchor(section.slice(0, section.indexOf("\n"))), section]),
  );
  for (const [, open, path, target] of text.matchAll(
    /(\[)?`POST (\/v1\/operators\/[^`]+)`(?:\]\(INDEX\.md#([a-z-]+)\))?/g,
  ))
    if (open === undefined || !sections.get(target ?? "")?.includes(`\`POST ${path}\``))
      found.push(`${name}: no way from ${path} to its body`);
  return found;
}

describe("operator commands in the runbooks (ejsx.30)", () => {
  const index = readFileSync(join(RUNBOOKS, "INDEX.md"), "utf8");

  test("every route exists, every body is accepted and every command leads to its body", () => {
    const files = readdirSync(RUNBOOKS).filter((file) => file.endsWith(".md"));
    expect(files.length).toBeGreaterThan(12);
    expect(
      files.flatMap((file) =>
        wrongInstructions(file, readFileSync(join(RUNBOOKS, file), "utf8"), index),
      ),
    ).toEqual([]);
  });

  test("PLANTED: a missing route, a refused body and a command without its body are found", () => {
    const command = "POST /v1/operators/content-control";
    const linked = `[\`${command}\`](INDEX.md#hide-or-restore)`;
    const body = (fields: object) => `${linked}\n\`\`\`json\n${JSON.stringify(fields)}\n\`\`\``;
    const complete = {
      target_id: "P-4DSP",
      target_kind: "problem",
      action: "hide",
      reason: "The text names a private person.",
      step_up_authenticated_at: NOW,
    };
    for (const [text, expected] of [
      [body(complete), []],
      [
        body(without(complete, "target_kind")),
        ["x: a body that /v1/operators/content-control refuses"],
      ],
      [
        "`POST /v1/fellows/:fellowId/lifecycle`",
        ["x: no route POST /v1/fellows/:fellowId/lifecycle"],
      ],
      [`\`${command}\``, ["x: no way from /v1/operators/content-control to its body"]],
      [
        `[\`${command}\`](INDEX.md#resolve-a-report)`,
        ["x: no way from /v1/operators/content-control to its body"],
      ],
    ] as const)
      expect(wrongInstructions("x", text, index)).toEqual([...expected]);
  });
});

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
