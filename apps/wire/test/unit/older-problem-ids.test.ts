import { describe, expect, test } from "bun:test";
import {
  ProblemDocumentSchema,
  ProblemIdSchema,
  ProblemLifecycleActionRequestSchema,
  ProposeProblemRequestSchema,
  SaveProblemBriefRequestSchema,
} from "@asimposium/contracts";
import { createApp } from "../../src/app.ts";
import type { Env } from "../../src/env.ts";
import { ensureProblem } from "../../src/krater/krater.ts";
import { problemTitleOrId } from "../../src/krater/public-content.ts";
import { fixture } from "../support/session-routes.ts";

// Unit proof only: the same old id on local Workerd and D1 is in claims-list-real-bindings.mjs,
// and the nightly archive in backup-scheduler-real-bindings.mjs.
const OLDER = "s2-older-problem";
const NEWER = "P-NEWER";
const LISTS = [
  "citations",
  "conflicts",
  "dead-ends",
  "formal",
  "gaps",
  "literature",
  "questions",
  "retractions",
  "syntheses",
].flatMap((page) => ["json", "md", "html"].map((format) => `${page}.${format}`));
const ONLY_FOR_SESSION_IDS = [
  ...LISTS,
  "moves",
  "moves.json",
  "moves.md",
  "export.jsonl.gz",
  "citations/L-1.json",
  "syntheses/SYNTH-1.md",
];

async function publicPages() {
  const f = await fixture({});
  for (const id of [OLDER, NEWER])
    await ensureProblem(f.db as unknown as Env["DB"], id, "2026-08-18T12:00:00.000Z");
  const env = {
    ...f.env,
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
  } as Env;
  const app = createApp();
  const get = (path: string, method = "GET", bindings = env) =>
    app.fetch(new Request(`https://a.asimposium.org${path}`, { method }), bindings, {
      waitUntil() {},
      passThroughOnException() {},
    } as never);
  return { app, env, get };
}

describe("a problem whose id no session accepts", () => {
  test("says which page to read instead, whether or not such a problem exists", async () => {
    const { get } = await publicPages();
    expect(ProblemIdSchema.safeParse(OLDER).success).toBe(false);
    for (const id of [OLDER, "never-existed.1"]) {
      for (const page of ONLY_FOR_SESSION_IDS) {
        const response = await get(`/p/${id}/${page}`);
        const text = await response.text();
        expect([page, response.status], text).toEqual([page, 404]);
        const refusal = ProblemDocumentSchema.parse(JSON.parse(text));
        expect(refusal).toMatchObject({
          code: "PROBLEM_NOT_FOUND",
          rule: "A5",
          title: "No such page for this problem id",
          example: { method: "GET", path: `/p/${id}.json` },
        });
        expect(refusal.fix_hint).toContain(`/p/${id}.json`);
      }
      const head = await get(`/p/${id}/dead-ends.json`, "HEAD");
      expect([head.status, await head.text()]).toEqual([404, ""]);
    }
    // The page the refusal names is there.
    expect((await get(`/p/${OLDER}.json`)).status).toBe(200);
  });

  test("none of its public pages fails", async () => {
    const { app, get } = await publicPages();
    const pages = [
      ...new Set(
        app.routes
          .filter(({ method, path }) => method === "GET" && /^\/p\/:id[/.][^:*]+$/.test(path))
          .map(({ path }) => path.slice("/p/:id".length)),
      ),
    ];
    // Read from the routes themselves, so a page added later is asked too.
    expect(pages).toEqual(expect.arrayContaining([...LISTS.map((page) => `/${page}`)]));
    expect(pages).toEqual(expect.arrayContaining(["/events.json", "/checkpoints.json"]));
    const failing = async (id: string) => {
      const failed: string[] = [];
      for (const page of [...pages, ".json", ".md"])
        if ((await get(`/p/${id}${page}`)).status >= 500) failed.push(page);
      return failed;
    };
    // The commentary needs an enrollment service, which this fixture does not configure.
    const unconfigured = pages.filter((page) => page.startsWith("/commentary"));
    expect(await failing(NEWER)).toEqual(unconfigured);
    expect(await failing(OLDER)).toEqual(unconfigured);
    // These two work for it in full.
    for (const page of ["checkpoints.json", "events.json"])
      expect([page, (await get(`/p/${OLDER}/${page}`)).status]).toEqual([page, 200]);
  });

  test("a failing database is still a failure on the pages of a P- problem", async () => {
    const { env, get } = await publicPages();
    const broken = {
      ...env,
      DB: {
        prepare() {
          throw new Error("D1_ERROR: internal error");
        },
      },
    } as unknown as Env;
    for (const page of LISTS)
      expect([page, (await get(`/p/${NEWER}/${page}`, "GET", broken)).status >= 500]).toEqual([
        page,
        true,
      ]);
  });
});

describe("a problem title", () => {
  test("nobody can write one of only spaces", () => {
    const words = {
      statement: "Every simple path with n edges has n + 1 vertices.",
      falsifier: "A simple path with a different vertex count.",
      motivation: "Fix the path convention before independent review.",
    };
    for (const [schema, body] of [
      [ProposeProblemRequestSchema, { ...words, areas: ["combinatorics"] }],
      [SaveProblemBriefRequestSchema, { ...words, areas: ["combinatorics"] }],
      [ProblemLifecycleActionRequestSchema, { action: "fork" }],
    ] as const) {
      expect(schema.safeParse({ ...body, title: "Finite paths" }).success).toBe(true);
      for (const title of ["", " ", " \t\n "])
        expect(schema.safeParse({ ...body, title }).success).toBe(false);
    }
  });

  test("an old empty one is replaced by the id, any other stays as it is", () => {
    for (const title of [null, "", "  ", "\t\n"])
      expect(problemTitleOrId({ id: OLDER, title })).toBe(OLDER);
    expect(problemTitleOrId({ id: OLDER, title: " Paths " })).toBe(" Paths ");
  });
});
