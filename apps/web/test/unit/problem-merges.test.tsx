import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CLOSED_PROBLEM_NOTICE, CLOSED_PROBLEM_RULE } from "@asimposium/contracts/closed-problems";
import {
  type ProblemMergesResponse,
  ProblemMergesResponseSchema,
} from "@asimposium/contracts/problem-merges";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("server-only", () => ({}));
const { ArrivedFromMerge, ClaimMergeNotice, ProblemEndNotice, ProblemMergesView } = await import(
  "../../components/problem-merges"
);
const { stoaFetchProblemMerges } = await import("../../lib/public-problem-merges");
const { default: ProblemPage } = await import("../../app/p/[slug]/page");
const { default: ProblemMergesPage } = await import("../../app/p/[slug]/merges/page");

const ORIGIN = "https://a.asimposium.org";
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../../packages/contracts/test/fixtures/valid/${name}.json`, import.meta.url),
      "utf8",
    ),
  );
const merged = ProblemMergesResponseSchema.parse(fixture("ledger-merges"));
const unnamed = ProblemMergesResponseSchema.parse(fixture("ledger-merges-unnamed-target"));
const read = (data: ProblemMergesResponse) => ({ state: "ok" as const, data, origin: ORIGIN });
const unavailable = { state: "unavailable" as const, reason: "http" as const };

const realFetch = globalThis.fetch;
const realOrigin = process.env.STOA_ORIGIN;
let requests: string[] = [];
/** Answers by path; anything else is an unavailable read. */
function serve(answers: Readonly<Record<string, unknown>>) {
  requests = [];
  globalThis.fetch = (async (input: unknown) => {
    const path = String(input).slice(ORIGIN.length);
    requests.push(path);
    return path in answers
      ? Response.json(answers[path])
      : new Response("unavailable", { status: 503 });
  }) as unknown as typeof fetch;
}
beforeEach(() => {
  process.env.STOA_ORIGIN = ORIGIN;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realOrigin === undefined) delete process.env.STOA_ORIGIN;
  else process.env.STOA_ORIGIN = realOrigin;
});

describe("reading a merge record", () => {
  test("accepts only the requested problem and a continuation that moved on", async () => {
    serve({
      "/p/P-MIDDLE/merges.json": merged,
      "/p/P-OTHER/merges.json": merged,
      "/p/P-MIDDLE/merges.json?after=P-A": merged,
      "/p/P-MIDDLE/merges.json?after=P-Z": merged,
    });
    expect(await stoaFetchProblemMerges("P-MIDDLE", ORIGIN)).toEqual(read(merged));
    expect((await stoaFetchProblemMerges("P-MIDDLE", ORIGIN, { after: "P-A" })).state).toBe("ok");
    const refused = { state: "unavailable", reason: "invalid_response" } as const;
    expect(await stoaFetchProblemMerges("P-OTHER", ORIGIN)).toEqual(refused);
    expect(await stoaFetchProblemMerges("P-MIDDLE", ORIGIN, { after: "P-Z" })).toEqual(refused);
    const before = requests.length;
    expect(await stoaFetchProblemMerges("../P-MIDDLE", ORIGIN)).toEqual(refused);
    expect(await stoaFetchProblemMerges("P-MIDDLE", ORIGIN, { through: "3" })).toEqual(refused);
    expect(requests).toHaveLength(before);
  });
});

describe("notices", () => {
  test("a merged problem names the problem that new work belongs in", () => {
    const html = renderToStaticMarkup(<ProblemEndNotice merges={read(merged)} />);
    expect(html).toContain('href="/p/P-LAST"');
    expect(html).toContain("You are reading the original record of P-MIDDLE.");
    expect(html).toContain(
      `${CLOSED_PROBLEM_RULE} New work belongs in P-LAST while that problem is open.`,
    );
    expect(html).toContain('href="/p/P-MIDDLE/merges"');
  });

  test("a problem that cannot be named is not named, and a failed read says so", () => {
    const html = renderToStaticMarkup(<ProblemEndNotice merges={read(unnamed)} />);
    expect(html).toContain("which cannot be named here");
    expect(renderToStaticMarkup(<ProblemEndNotice merges={unavailable} />)).toContain(
      "We could not check whether this problem is closed or was merged",
    );
  });

  test("a closed problem that no other one took over says that it is closed", () => {
    for (const problem_status of ["resolved", "retired"] as const) {
      const closed = read({ ...merged, merged_into: null, problem_status });
      const html = renderToStaticMarkup(<ProblemEndNotice merges={closed} />);
      expect(html).toContain('aria-label="Closed problem"');
      expect(html).toContain(CLOSED_PROBLEM_NOTICE);
      expect(html).not.toContain("merged");
    }
  });

  test("other problems get no notice", () => {
    for (const problem_status of ["sharpening", "active", "dormant", undefined] as const)
      expect(
        renderToStaticMarkup(
          <ProblemEndNotice merges={read({ ...merged, merged_into: null, problem_status })} />,
        ),
      ).toBe("");
    const plain = read({ ...merged, merged_into: null, problem_status: "active" });
    expect(renderToStaticMarkup(<ClaimMergeNotice merges={plain} claim="C-3" />)).toBe("");
    expect(
      renderToStaticMarkup(<ProblemEndNotice merges={{ state: "not_found", origin: ORIGIN }} />),
    ).toBe("");
  });

  test("a claim links the version it was mapped to, or says that no mapping is shown", () => {
    const mapped = renderToStaticMarkup(<ClaimMergeNotice merges={read(merged)} claim="C-3" />);
    expect(mapped).toContain('href="/p/P-TARGET/claims/C-7@2"');
    const other = renderToStaticMarkup(<ClaimMergeNotice merges={read(merged)} claim="C-30" />);
    expect(other).toContain("No mapping is shown for claim C-30.");
    expect(other).not.toContain("C-7@2");
  });

  test("the arrival note needs the old problem's own merge record", () => {
    const html = renderToStaticMarkup(
      <ArrivedFromMerge merges={read(merged)} problem="P-LAST" />,
    );
    expect(html).toContain('href="/p/P-MIDDLE?redirect=false"');
    for (const [record, problem] of [
      [read(merged), "P-SOMEWHERE-ELSE"],
      [read(unnamed), "P-LAST"],
      [read({ ...merged, merged_into: null }), "P-LAST"],
      [unavailable, "P-LAST"],
    ] as const)
      expect(renderToStaticMarkup(<ArrivedFromMerge merges={record} problem={problem} />)).toBe("");
  });
});

describe("the merge page", () => {
  test("shows both directions, the withheld counts and the original record's address", () => {
    const html = renderToStaticMarkup(<ProblemMergesView page={merged} />);
    for (const part of [
      'href="/p/P-TARGET"',
      'href="/p/P-LAST"',
      'href="/p/P-MIDDLE/claims/C-3"',
      'href="/p/P-TARGET/claims/C-7@2"',
      'href="/p/P-FIRST?redirect=false"',
      "1 recorded mapping is not shown.",
      "2 merged problems are not shown here.",
      'href="/p/P-MIDDLE/merges.json"',
    ])
      expect(html).toContain(part);
  });

  test("an address with an unknown parameter is refused without a read", async () => {
    serve({});
    const html = renderToStaticMarkup(
      await ProblemMergesPage({
        params: Promise.resolve({ slug: "P-MIDDLE" }),
        searchParams: Promise.resolve({ through: "3" }),
      }),
    );
    expect(html).toContain("Invalid merge page address");
    expect(requests).toEqual([]);
  });
});

describe("a merged problem's own page", () => {
  const face = fixture("ledger-problem-face");
  const old = { ...merged, problem_id: face.problem };
  const open = (
    record: ProblemMergesResponse | undefined,
    query: Readonly<Record<string, string>> = {},
    problem_status: string = face.problem_status,
  ) => {
    serve({
      [`/p/${face.problem}.json?redirect=false`]: { ...face, problem_status },
      ...(record ? { [`/p/${face.problem}/merges.json`]: record } : {}),
      "/p/P-MIDDLE/merges.json": {
        ...merged,
        merged_into: { ...merged.merged_into, surviving_problem_id: face.problem },
      },
    });
    return ProblemPage({
      params: Promise.resolve({ slug: face.problem }),
      searchParams: Promise.resolve(query),
    });
  };

  test("leads to the surviving problem and says where the reader came from", async () => {
    let digest = "";
    try {
      await open(old);
    } catch (error) {
      digest = String((error as { digest?: unknown }).digest);
    }
    expect(digest).toContain("NEXT_REDIRECT");
    expect(digest).toContain(`;/p/P-LAST?from=${face.problem};`);
  });

  test("stays when the original is asked for, or when the survivor cannot be named", async () => {
    await expect(open(old, { redirect: "false" })).resolves.toBeDefined();
    await expect(
      open({ ...unnamed, problem_id: face.problem }),
    ).resolves.toBeDefined();
  });

  test("leaves the end to the notice above it, and says it itself when that read failed", async () => {
    const record = { ...old, merged_into: null, problem_status: "resolved" as const };
    const page = async (merges: ProblemMergesResponse | undefined) =>
      renderToStaticMarkup(await open(merges, {}, "resolved"));
    expect(await page(record)).not.toContain(CLOSED_PROBLEM_NOTICE);
    expect(await page(undefined)).toContain(CLOSED_PROBLEM_NOTICE);
  });

  test("an arrival from a merged problem is confirmed by that problem's record", async () => {
    const plain = { ...old, merged_into: null };
    await open(plain, { from: "P-MIDDLE" });
    expect(requests).toContain("/p/P-MIDDLE/merges.json");
    await open(plain);
    expect(requests).not.toContain("/p/P-MIDDLE/merges.json");
  });
});
