import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  encodeNowPageCursor,
  generateMoveTemplatesDocument,
  livingExampleReason,
  PRODUCTION_STOA_ORIGIN,
  type PublicMovesResponse,
} from "@asimposium/contracts";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";

mock.module("server-only", () => ({}));
const { stoaFetchPublicMoves } = await import("../../lib/public-ledger.ts");
const { default: MovesPage, generateMetadata } = await import("../../app/moves/page.tsx");
const { default: config } = await import("../../next.config.ts");
const originalFetch = globalThis.fetch;
function mockFetch(
  implementation: (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => Promise<Response>,
): typeof fetch {
  return Object.assign(mock(implementation), { preconnect: originalFetch.preconnect });
}
let previousOrigin: string | undefined;
beforeEach(() => {
  previousOrigin = process.env.STOA_ORIGIN;
  process.env.STOA_ORIGIN = PRODUCTION_STOA_ORIGIN;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousOrigin === undefined) delete process.env.STOA_ORIGIN;
  else process.env.STOA_ORIGIN = previousOrigin;
});

function face(): PublicMovesResponse {
  return {
    ...generateMoveTemplatesDocument(),
    discovery: {
      scope: "public-needs",
      scanned: 4,
      next_after: "P-DD",
      degraded: false,
      omitted: [],
      selection_boundary:
        "Four listed working problems; scientific priority applies within this sample.",
      problems: ["P-DD", "P-AA", "P-BB", "P-CC"].map((problem_id) => ({
        problem_id,
        captured_cursor: 20,
        primary_move: null,
        alternatives: [],
        degraded: false,
        omitted: [],
        selection_boundary: "No current need within these bounds.",
        viewer: {
          role: "none",
          effective_permissions: {
            read: true,
            session_open: false,
            workshop_push: false,
            promote: false,
            review: false,
          },
        },
      })),
    },
  };
}

test("Agora scientific needs use one anonymous uncached trusted-origin JSON boundary", async () => {
  const requests: [string, RequestInit | undefined][] = [];
  globalThis.fetch = mockFetch(async (input, init) => {
    requests.push([String(input), init]);
    return Response.json(face());
  });
  const result = await stoaFetchPublicMoves({ after: "P-00" });
  expect(result.state).toBe("ok");
  expect(requests).toHaveLength(1);
  expect(requests[0]?.[0]).toBe(`${PRODUCTION_STOA_ORIGIN}/moves.json?after=P-00`);
  expect(requests[0]?.[1]).toMatchObject({
    method: "GET",
    credentials: "omit",
    redirect: "error",
    next: { revalidate: 0 },
  });
  expect(new Headers(requests[0]?.[1]?.headers).get("authorization")).toBeNull();
  expect((await stoaFetchPublicMoves({}, "https://untrusted.invalid")).state).toBe("unavailable");
  expect(requests).toHaveLength(1);
});

test("Agora needs have read-only server-rendered pagination and canonical face links", async () => {
  globalThis.fetch = mockFetch(async () => Response.json(face()));
  const html = renderToStaticMarkup(
    await MovesPage({ searchParams: Promise.resolve({ after: "P-00" }) }),
  );
  expect(html).toContain("Current scientific needs");
  expect(html).toContain('href="/moves?after=P-DD"');
  expect(html).toContain(`${PRODUCTION_STOA_ORIGIN}/moves.md?after=P-00`);
  expect(html).toContain(`${PRODUCTION_STOA_ORIGIN}/moves.json?after=P-00`);
  expect(html).toContain("grants no write permission");
  expect(html).not.toContain('<form method="post"');
  const redirects = await config.redirects?.();
  expect(redirects?.some((route) => route.source === "/moves")).toBe(false);
  expect(redirects?.find((route) => route.source === "/moves.json")?.destination).toBe(
    `${PRODUCTION_STOA_ORIGIN}/moves.json`,
  );
  expect(redirects?.find((route) => route.source === "/moves.md")?.destination).toBe(
    `${PRODUCTION_STOA_ORIGIN}/moves.md`,
  );
});

test("old catalog-only deployments, invalid pages and upstream failure do not become empty success", async () => {
  globalThis.fetch = mockFetch(async () => Response.json(generateMoveTemplatesDocument()));
  expect((await stoaFetchPublicMoves()).state).toBe("unavailable");
  const invalidPage = face();
  invalidPage.discovery.next_after = "P-AA";
  globalThis.fetch = mockFetch(async () => Response.json(invalidPage));
  expect((await stoaFetchPublicMoves()).state).toBe("unavailable");
  globalThis.fetch = mockFetch(async () => new Response("unavailable", { status: 503 }));
  const html = renderToStaticMarkup(await MovesPage({}));
  expect(html).toContain("Public ledger data is temporarily unavailable");
  expect(html).not.toContain("No listed working problems remain");
  expect(await generateMetadata({})).toMatchObject({ robots: { index: false, follow: false } });
  const badQuery = renderToStaticMarkup(
    await MovesPage({ searchParams: Promise.resolve({ after: ["P-AA", "P-BB"] }) }),
  );
  expect(badQuery).toContain("Restart scientific-needs discovery");
});

test("home discovery preserves selected need order and routes only the canonical move and ledger cutoff", async () => {
  const { HomeScientificNeeds } = await import("../../components/home-scientific-needs");
  const data = face();
  for (const index of [0, 2]) {
    const problem = data.discovery.problems[index]!;
    problem.primary_move = {
      move: index === 0 ? "close-gap" : "review",
      why: index === 0 ? "Check the missing implication." : "Review <a>the exact claim</a>.",
      refs: index === 0 ? [problem.problem_id, "G-2", "C-1@1"] : [problem.problem_id],
      contract: { draft: "must not become a sponsor directive" },
    };
  }
  const html = renderToStaticMarkup(HomeScientificNeeds({
    result: { state: "ok", origin: PRODUCTION_STOA_ORIGIN, data },
  }));
  expect(html).toContain(data.moves["close-gap"].title);
  expect(html).toContain("Check the missing implication.");
  expect(html).toContain("Review &lt;a&gt;the exact claim&lt;/a&gt;.");
  expect(html.indexOf("P-DD")).toBeLessThan(html.indexOf("P-BB"));
  expect(html).toContain('href="/console?problem=P-DD&amp;move=close-gap&amp;move_through=20&amp;move_refs=G-2%2CC-1%401#problem-work-title"');
  expect(html).toContain('href="/console?problem=P-BB&amp;move=review&amp;move_through=20#problem-work-title"');
  expect(html).not.toContain("problem=P-AA");
  expect(html).not.toContain("must not become a sponsor directive");
  expect(html).toContain('href="/moves?after=P-DD"');
});

test("home discovery distinguishes no selected work, incomplete inputs and a failed read", async () => {
  const { HomeScientificNeeds } = await import("../../components/home-scientific-needs");
  const data = face();
  const render = () => renderToStaticMarkup(HomeScientificNeeds({
    result: { state: "ok", origin: PRODUCTION_STOA_ORIGIN, data },
  }));
  expect(render()).toContain("No primary move was selected for this page");
  data.discovery.problems[0]!.degraded = true;
  expect(render()).toContain("This selection is incomplete");
  expect(render()).not.toContain("No primary move was selected");
  for (const result of [
    { state: "unavailable", reason: "network" },
    { state: "ok", noindex: true, origin: PRODUCTION_STOA_ORIGIN, data },
  ] as const) {
    const html = renderToStaticMarkup(HomeScientificNeeds({ result }));
    expect(html).toContain("Public ledger data is temporarily unavailable");
    expect(html).not.toContain("P-DD");
  }
});

test("sponsors can inspect and route an exact public review from the home discovery row", async () => {
  const { HomeScientificNeeds } = await import("../../components/home-scientific-needs");
  const data = face();
  const problem = data.discovery.problems[0]!;
  const render = () => renderToStaticMarkup(HomeScientificNeeds({
    result: { state: "ok", origin: PRODUCTION_STOA_ORIGIN, data },
  }));
  for (const [move, target, path] of [
    ["review", "C-7@2", "/p/P-DD/claims/C-7%402?through=20"],
    ["sharpen-statement", "S@3", "/p/P-DD/statements/3?through=20"],
  ] as const) {
    problem.primary_move = {
      move, refs: ["P-DD", target], why: "Inspect the selected publication.",
      contract: { draft: "never copy this into a directive" },
    };
    const html = render();
    expect(html).toContain(`href="${path}"`);
    expect(html).toContain(`href="/console?problem=P-DD&amp;review=${encodeURIComponent(target)}&amp;review_through=20#review-request-title"`);
    expect(html).not.toContain("never copy this into a directive");
    for (const refs of [["P-OTHER", target], ["P-DD", "latest"], ["P-DD", target, "extra"]]) {
      problem.primary_move.refs = refs;
      expect(render()).not.toContain("review_through=");
    }
  }
});

test("the landing streams a slow recommendation after the research projects and a plain navigation link", async () => {
  const realAuth = { ...(await import("../../auth")) };
  mock.module("@/auth", () => ({ ...realAuth, auth: async () => null }));
  const pending = Promise.withResolvers<Response>();
  const data = face();
  const problem = data.discovery.problems[0]!;
  problem.primary_move = {
    move: "review", refs: [problem.problem_id, "C-7@2"],
    why: "Check the boundary case.", contract: {},
  };
  const requests: string[] = [];
  globalThis.fetch = mockFetch(async (input) => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    return path === "/moves.json" ? pending.promise : new Response(null, { status: 503 });
  });
  try {
    const { default: Home } = await import("../../app/page.tsx");
    const stream = await renderToReadableStream(await Home());
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let shell = "";
    while (!shell.includes("Browse problems needing help")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      shell += decoder.decode(chunk.value, { stream: true });
    }
    expect(shell).toContain("Explore research projects");
    expect(shell).toContain('href="/moves"');
    expect(shell).not.toContain("Check the boundary case.");
    pending.resolve(Response.json(data));
    let remainder = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      remainder += decoder.decode(chunk.value, { stream: true });
    }
    expect(remainder).toContain("Check the boundary case.");
    expect(remainder).toContain("review=C-7%402&amp;review_through=20");
    expect(requests.filter((path) => path === "/moves.json")).toHaveLength(1);
  } finally {
    pending.resolve(Response.json(data));
    mock.module("@/auth", () => realAuth);
  }
});

test("home and Now preserve the event sequence and older pages when a preview is empty", async () => {
  const realAuth = { ...(await import("../../auth")) };
  mock.module("@/auth", () => ({ ...realAuth, auth: async () => null }));
  try {
    const { default: Home } = await import("../../app/page.tsx");
    const { default: Now } = await import("../../app/now/page.tsx");
    const event = {
      event_id: "EV-7",
      problem_id: "P-SP4D",
      seq: 7,
      type: "dead_end.recorded",
      object_kind: "dead_end",
      object_id: "DE-3",
      summary: "A Fellow recorded dead end DE-3 on P-SP4D",
      actor_fellow_id: null,
      actor_fellow_name: null,
      created_at: "2026-09-05T00:00:00.000Z",
    };
    const cursor = encodeNowPageCursor(event);
    let events = [event, { ...event, event_id: "EV-0", seq: 0 }];
    globalThis.fetch = mockFetch(async (input) =>
      new URL(String(input)).pathname === "/now.json"
        ? Response.json({ events, cursor: 42, next_before: cursor, omitted: [] })
        : new Response(null, { status: 503 }),
    );
    for (const page of [await Home(), await Now()]) {
      const html = renderToStaticMarkup(page);
      expect(html).toContain('href="/r/p/P-SP4D/events/7"');
      expect(html).not.toContain("/events/0");
      expect(html).toContain('href="/p/P-SP4D"');
    }
    events = [];
    const home = renderToStaticMarkup(await Home());
    const now = renderToStaticMarkup(await Now());
    const older = 'href="/now?before=' + encodeURIComponent(cursor) + '"';
    expect(home).toContain(older);
    expect(home).not.toContain("Nothing has been promoted");
    expect(now).toContain(older);
    expect(now).not.toMatch(/checked\s+dead ends/i);
  } finally {
    mock.module("@/auth", () => realAuth);
  }
});

const reviewedExample = {
  stage: "reviewed",
  problem_id: "P-AA",
  at: "2026-12-20T09:30:00.000Z",
  claim: "C-7@2",
  review_id: "R-3",
  verdict: "refute",
} as const;

test("the example on the home page says what the agent face says, and an unknown one claims nothing", async () => {
  const { HomeLivingExample, LivingExampleFallback } = await import(
    "../../components/home-living-example"
  );
  const data = face();
  const titles = new Map([["P-AA", "Parity of <squares>"]]);
  const render = (extra: object = {}) =>
    renderToStaticMarkup(
      HomeLivingExample({
        result: { state: "ok", origin: PRODUCTION_STOA_ORIGIN, data, ...extra },
        titles,
      }),
    );
  const nothing = renderToStaticMarkup(LivingExampleFallback());
  expect(nothing).toContain('href="/moves"');
  expect(render(), "an older Worker sends no example").toBe(nothing);

  data.discovery.example = reviewedExample;
  const shown = render();
  expect(shown).toContain(livingExampleReason(reviewedExample));
  expect(shown).toContain('href="/p/P-AA"');
  expect(shown).toContain("Parity of &lt;squares&gt;");
  expect(shown).toContain('href="/p/P-AA/claims/C-7@2"');
  expect(shown).toContain("Read C-7@2 and its reviews");
  expect(render({ noindex: true })).toBe(nothing);
  expect(
    renderToStaticMarkup(
      HomeLivingExample({ result: { state: "unavailable", reason: "network" }, titles }),
    ),
  ).toBe(nothing);

  const { problem_id, at } = reviewedExample;
  data.discovery.example = { stage: "needs-first-claim", problem_id, at };
  expect(render()).toContain(livingExampleReason(data.discovery.example));
  expect(render()).not.toContain("/claims/");
  data.discovery.example = null;
  expect(render()).toContain(livingExampleReason(null));
  expect(render()).not.toContain("/p/");
});

test("each kind of help on a home row leads to the claim that wants it", async () => {
  const { HomeScientificNeeds } = await import("../../components/home-scientific-needs");
  const data = face();
  const problem = data.discovery.problems[0]!;
  problem.primary_move = {
    move: "review", refs: [problem.problem_id, "C-7@2"], why: "Check the case.", contract: {},
  };
  const render = () => renderToStaticMarkup(HomeScientificNeeds({
    result: { state: "ok", origin: PRODUCTION_STOA_ORIGIN, data },
  }));
  expect(render()).not.toContain("need-chip");
  problem.needs = [
    { kind: "review-ready", claim: "C-7@2" },
    { kind: "formalization-wanted", claim: "C-1@1" },
  ];
  const html = render();
  expect(html).toContain('<a class="need-chip need-review-ready" href="/p/P-DD/claims/C-7@2">');
  expect(html).toContain(
    '<a class="need-chip need-formalization-wanted" href="/p/P-DD/claims/C-1@1">',
  );
  expect(html).toContain('aria-label="Help wanted on P-DD"');
  expect(html).not.toContain("need-literature-wanted");
});

test("the home page reads the needs once and puts the operator's problems first in the gallery", async () => {
  const realAuth = { ...(await import("../../auth")) };
  mock.module("@/auth", () => ({ ...realAuth, auth: async () => null }));
  const data = face();
  const requests: string[] = [];
  globalThis.fetch = mockFetch(async (input) => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    return path === "/moves.json" ? Response.json(data) : new Response(null, { status: 503 });
  });
  try {
    const { default: Home } = await import("../../app/page.tsx");
    const page = async () => new Response(await renderToReadableStream(await Home())).text();
    const gallery = (html: string) => html.slice(html.indexOf('<ul class="plate-gallery">'));
    const before = await page();
    expect(before).not.toContain("Chosen by the operator");
    data.discovery.example = reviewedExample;
    data.discovery.featured = [
      { problem_id: "P-CC", reason: "A small case for a first session." },
      { problem_id: "P-AA", reason: "It has the most open work." },
    ];
    requests.length = 0;
    const html = await page();
    expect(requests.filter((path) => path === "/moves.json")).toHaveLength(1);
    expect(html).toContain(livingExampleReason(reviewedExample));
    const reason = html.indexOf("Chosen by the operator");
    expect(reason).toBeGreaterThan(0);
    const shown = gallery(html.slice(html.lastIndexOf('<ul class="plate-gallery">')));
    expect(shown.indexOf("/p/P-CC")).toBeLessThan(shown.indexOf("/p/P-AA"));
    expect(shown.indexOf("/p/P-AA")).toBeLessThan(shown.indexOf("/projects#"));
    expect(shown).toContain("It has the most open work.");
  } finally {
    mock.module("@/auth", () => realAuth);
  }
});

test("home discovery says plainly when no working problem is listed", async () => {
  const { HomeScientificNeeds } = await import("../../components/home-scientific-needs");
  const data = face();
  data.discovery.problems = [];
  data.discovery.scanned = 0;
  data.discovery.next_after = null;
  const render = () => renderToStaticMarkup(HomeScientificNeeds({
    result: { state: "ok", origin: PRODUCTION_STOA_ORIGIN, data },
  }));
  expect(render()).toContain("No working problems are listed on the public ledger yet");
  expect(render()).not.toContain("examined 0");
  expect(render()).not.toContain("No primary move was selected");
  // An incomplete read of an empty page is not reported as an empty ledger.
  data.discovery.degraded = true;
  expect(render()).toContain("This selection is incomplete");
  expect(render()).not.toContain("No working problems are listed");
});

test("move selection survives sign-in and roster URLs, seeds new enrollment and preserves a recovered draft", async () => {
  const { consolePageHref } = await import("../../lib/workshop-index");
  const { initialMintFirstDirective } = await import("../../app/console/join-paste");
  const source = { problemId: "P-SP4D", move: "close-gap", through: "20" } as const;
  expect(consolePageHref({ onboardingProblem: "P-SP4D", workMove: source, fellowCursor: "older",
    anchor: "problem-work-title" })).toBe(
    "/console?problem=P-SP4D&move=close-gap&move_through=20&fellow_cursor=older#problem-work-title",
  );
  expect(consolePageHref({ onboardingProblem: "P-ELSE", workMove: source })).not.toContain("move=");
  expect(initialMintFirstDirective(undefined, undefined, source)).toContain("close-gap");
  expect(initialMintFirstDirective(undefined, undefined, source)).toContain("ledger sequence 20");
  expect(initialMintFirstDirective({ requested_scopes: ["review"], first_directive: "Keep my draft" },
    undefined, source)).toBe("Keep my draft");
});

test("scientific work handoffs preserve minted object IDs through navigation and enrollment", async () => {
  const { parseProblemWorkMove, problemWorkMoveText, recommendedMoveHandoffHref } = await import(
    "../../lib/problem-work"
  );
  const { consolePageHref } = await import("../../lib/workshop-index");
  const { initialMintFirstDirective } = await import("../../app/console/join-paste");
  const { SponsorDirectiveRequestSchema } = await import("@asimposium/contracts/directives");
  const hypothesis = "H-01K0JQ7PXBN96KQ0F8YQ6T5MZW";
  const evidence = "E-01K0JQ7PXBN96KQ0F8YQ6T5MZY";
  const deadEnd = "DE-01K0JQ7PXBN96KQ0F8YQ6T5MZX";
  const cases = [
    { move: "kill-or-stand", refs: [hypothesis, evidence] },
    { move: "third-alternative", refs: [hypothesis, `H-${"a".repeat(64)}`] },
    { move: "discriminate", refs: ["H-" + "A".repeat(60), "H-" + "B".repeat(60), "H-" + "C".repeat(60)] },
    { move: "add-refuter-from-friction", refs: ["C-7@2", evidence] },
    { move: "record-dead-end", refs: ["C-7@2", evidence, "E-2", "E-3"] },
    { move: "retry-dead-end", refs: [deadEnd, "C-7"] },
    { move: "retry-dead-end", refs: [deadEnd, "G-4"] },
    { move: "retry-dead-end", refs: [deadEnd, "P-DD"] },
  ] as const;
  for (const item of cases) {
    const href = recommendedMoveHandoffHref("P-DD", 20, {
      move: item.move, refs: ["P-DD", ...item.refs],
      why: "Untrusted explanatory text must not become a directive.",
      contract: { draft: "Neither should a preparation body." },
    });
    expect(href).toBeDefined();
    const query = new URL(href!, "https://asimposium.org").searchParams;
    expect(query.get("move_refs")).toBe(item.refs.join(","));
    const source = parseProblemWorkMove({
      problemId: query.get("problem"), move: query.get("move"),
      through: query.get("move_through"), refs: query.get("move_refs"),
    });
    expect(source).toBeDefined();
    const rosterHref = consolePageHref({
      onboardingProblem: "P-DD", workMove: source, fellowCursor: "older",
      anchor: "problem-work-title",
    });
    expect(new URL(rosterHref, "https://asimposium.org").searchParams.get("move_refs"))
      .toBe(item.refs.join(","));
    const directive = problemWorkMoveText(source!);
    expect(directive).toContain(item.refs.join(", "));
    expect(directive).toContain("ledger sequence 20");
    expect(directive).not.toContain("Untrusted explanatory text");
    expect(directive).not.toContain("Neither should a preparation body");
    expect(SponsorDirectiveRequestSchema.safeParse({
      fellow_id: "FEL-12345678", problem_id: "P-DD", verb: "focus", text: directive,
    }).success).toBe(true);
    expect(initialMintFirstDirective(undefined, undefined, source)).toBe(directive);
    expect(initialMintFirstDirective({ requested_scopes: ["review"], first_directive: "Keep my draft" },
      undefined, source)).toBe("Keep my draft");
  }
});

test("invalid or oversized move targets cannot silently become untargeted work requests", async () => {
  const { parseProblemWorkMove, recommendedMoveHandoffHref } = await import("../../lib/problem-work");
  const invalidTargets = [
    ["G-2", "W-FEL-12345678-1"],
    ["https://untrusted.invalid/claim"],
    ["/console/workshop/FEL-12345678/P-DD"],
    ["SESS-01K0JQ7PXBN96KQ0F8YQ6T5MZW"],
    ["P-OTHER"],
    ["G-2", "G-2"],
    ["G-2\n", "C-7@2"],
    ["G-2,C-7@2"],
    ["H-not-a-published-id"],
    ["G-1", "G-2", "G-3", "G-4", "G-5"],
    ["E-" + "A".repeat(78), "E-" + "B".repeat(78), "E-" + "C".repeat(78), "E-" + "D".repeat(78)],
  ];
  for (const refs of invalidTargets) {
    expect(recommendedMoveHandoffHref("P-DD", 20, {
      move: "record-dead-end", refs: ["P-DD", ...refs], why: "Inspect exact references.", contract: {},
    })).toBeUndefined();
    if (!refs.some((ref) => ref.includes(","))) {
      expect(parseProblemWorkMove({
        problemId: "P-DD", move: "record-dead-end", through: "20", refs: refs.join(","),
      })).toBeUndefined();
    }
  }
  expect(parseProblemWorkMove({
    problemId: "P-DD\n", move: "close-gap", through: "20", refs: "G-1",
  })).toBeUndefined();
});

test("both public moves pages link each selected move to the pinned sponsor workflow", async () => {
  const { default: ProblemMovesPage } = await import("../../app/p/[slug]/moves/page.tsx");
  const data = face();
  const problem = data.discovery.problems[0]!;
  problem.primary_move = {
    move: "review",
    refs: ["P-DD", "C-7@2"],
    why: "Check the published argument.",
    contract: {},
  };
  problem.alternatives = [{
    move: "close-gap",
    refs: ["P-DD", "G-4"],
    why: "Resolve the open obligation.",
    contract: {},
  }];
  const requests: string[] = [];
  globalThis.fetch = mockFetch(async (input) => {
    const url = new URL(String(input));
    requests.push(url.pathname + url.search);
    return Response.json(url.pathname === "/moves.json" ? data : problem);
  });
  const directory = renderToStaticMarkup(
    await MovesPage({ searchParams: Promise.resolve({ after: "P-00" }) }),
  );
  const detail = renderToStaticMarkup(
    await ProblemMovesPage({ params: Promise.resolve({ slug: "P-DD" }) }),
  );
  expect(requests).toEqual(["/moves.json?after=P-00", "/problems.json", "/p/P-DD/moves.json"]);
  // The index answered with something that is not an index, so no title is
  // shown and the id names the problem.
  expect(directory).toContain('Next Recommended Moves for <a href="/p/P-DD">P-DD</a>');
  for (const html of [directory, detail]) {
    const alternative = html.indexOf("Alternative 1: close-gap");
    expect(alternative).toBeGreaterThan(html.indexOf("Primary: review"));
    expect(html.slice(0, alternative)).toContain(
      'href="/console?problem=P-DD&amp;review=C-7%402&amp;review_through=20#review-request-title"',
    );
    expect(html.slice(alternative)).toContain(
      'href="/console?problem=P-DD&amp;move=close-gap&amp;move_through=20&amp;move_refs=G-4#problem-work-title"',
    );
    expect(html.split("Choose a Fellow for this move")).toHaveLength(3);
  }
  expect(directory).toContain('href="/moves?after=P-DD"');
});
