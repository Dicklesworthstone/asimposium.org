import { expect, test } from "bun:test";
import {
  generateMoveTemplatesDocument,
  getMoveTemplate,
  livingExampleReason,
  type NextMoveCandidate,
  type PublicMovesResponse,
  type PublicProblemMoves,
} from "@asimposium/contracts";
import {
  publicMovesPagePath,
  renderPublicMovesHtml,
  renderPublicMovesMarkdown,
  renderPublicProblemMovesHtml,
  renderPublicProblemMovesMarkdown,
} from "../../src/public-moves.ts";

function problem(): PublicProblemMoves & { primary_move: NextMoveCandidate } {
  return {
    problem_id: "P-DEMO",
    captured_cursor: 20,
    degraded: false,
    omitted: [],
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
    primary_move: {
      move: "review",
      why: "Read the exact publication before deciding a verdict.",
      refs: ["P-DEMO", "C-1@1"],
      contract: {
        ...getMoveTemplate("review"),
        preparation: {
          problem_id: "P-DEMO",
          captured_cursor: 20,
          read_first: { method: "GET", path: "/p/P-DEMO/claims/C-1@1.md?through=20" },
        },
      },
    },
    alternatives: [],
    selection_boundary: "Bounded public scientific needs; no permission or reservation.",
  };
}

test("Markdown and HTML preserve canonical version, cursor and request preparation", () => {
  const face = problem();
  const markdown = renderPublicProblemMovesMarkdown(face);
  const html = renderPublicProblemMovesHtml(face);
  expect(markdown).toContain(JSON.stringify(face.primary_move.contract, null, 2));
  for (const body of [markdown, html]) {
    expect(body).toContain("C-1@1");
    expect(body).toContain("/p/P-DEMO/claims/C-1@1.md?through=20");
    expect(body).toContain("grants no write permission");
    expect(body).toContain("/v1/p/:id/next");
  }
  expect(html).toContain("&quot;captured_cursor&quot;: 20");
  expect(html).toContain('href="/p/P-DEMO"');
  expect(html).toContain('href="/p/P-DEMO/claims/C-1@1.md?through=20"');
  expect(
    renderPublicProblemMovesHtml(face, { sourceOrigin: "https://a.asimposium.org" }),
  ).toContain('href="https://a.asimposium.org/p/P-DEMO/claims/C-1@1.md?through=20"');
});

test("retry links connect the exact dead end, both events and the condition in both faces", () => {
  const face = problem();
  const first = { method: "GET", path: "/p/P-DEMO/dead-ends.md?target=DE-3" };
  const source = { method: "GET", path: "/p/P-DEMO/events.json?since=2&limit=1&through=3" };
  const firing = { method: "GET", path: "/p/P-DEMO/events.json?since=16&limit=1&through=17" };
  for (const [trigger, target, path] of [
    [{ kind: "statement-revised" }, "P-DEMO", "/p/P-DEMO.md"],
    [{ kind: "gap-closed", gap_id: "G-5" }, "G-5", "/p/P-DEMO/gaps.md?through=20&target=G-5"],
    [
      { kind: "claim-reaches", claim_id: "C-1", reaches: "strongly-supported" },
      "C-1",
      "/p/P-DEMO/claims/C-1.md?through=20",
    ],
  ] as const) {
    const condition = { method: "GET", path };
    const preparation = {
      problem_id: "P-DEMO",
      captured_cursor: 20,
      dead_end_pin: {
        dead_end_id: "DE-3",
        seq: 3,
        event_id: "E-3",
        payload_sha256: "a".repeat(64),
      },
      firing_pin: { seq: 17, event_id: "E-17", payload_sha256: "b".repeat(64) },
      retry_when: trigger,
      read_first: first,
      additional_reads: [source, firing, condition],
    };
    face.primary_move = {
      move: "retry-dead-end",
      why: "Revisit the blocked approach.",
      refs: ["P-DEMO", "DE-3", target],
      contract: { ...getMoveTemplate("retry-dead-end"), preparation },
    };
    const markdown = renderPublicProblemMovesMarkdown(face);
    const origin = "https://a.asimposium.org";
    const html = renderPublicProblemMovesHtml(face, { sourceOrigin: origin });
    for (const read of [first, source, firing, condition]) {
      expect(markdown).toContain(`](${read.path})`);
      expect(html).toContain(`href="${origin}${read.path.replaceAll("&", "&amp;")}"`);
    }
    for (const change of [
      { problem_id: "P-OTHER" },
      { captured_cursor: 21 },
      { dead_end_pin: { ...preparation.dead_end_pin, dead_end_id: "DE-4" } },
      { firing_pin: { ...preparation.firing_pin, seq: 2 } },
      { read_first: { ...first, path: first.path + "&target=DE-4" } },
      { additional_reads: [source, { ...firing, method: "POST" }, condition] },
      { additional_reads: [source, { ...firing, path: firing.path + "&wait=25" }, condition] },
      { additional_reads: [source, firing, { ...condition, path: "/p/P-OTHER.md" }] },
    ]) {
      const candidate = structuredClone(face.primary_move);
      candidate.contract.preparation = { ...preparation, ...change };
      const invalid = { ...face, primary_move: candidate };
      expect(renderPublicProblemMovesMarkdown(invalid)).not.toContain("](/p/");
      expect(renderPublicProblemMovesHtml(invalid)).not.toContain(`href="${first.path}"`);
    }
  }
});

test("source links accept only same-problem public GET contracts", () => {
  const face = problem();
  const move = face.primary_move;
  if (!move) throw new Error("Expected review fixture");
  for (const path of [
    "javascript:alert(1)",
    "//evil.invalid/p/P-DEMO",
    "http://[",
    "/p/P-OTHER/claims/C-1@1.md?through=20",
    "/p/P-DEMO/claims/C-1@1.md?target=[click](javascript:1)",
  ]) {
    move.contract.preparation = { read_first: { method: "GET", path } };
    expect(renderPublicProblemMovesHtml(face)).not.toContain("Read scientific source</a>");
    expect(renderPublicProblemMovesMarkdown(face)).not.toContain("[Read scientific source]");
  }
  move.contract.preparation = { read_first: { method: "POST", path: "/p/P-DEMO.md" } };
  expect(renderPublicProblemMovesHtml(face)).not.toContain("Read scientific source</a>");
});

test("public needs escape markup and isolate hostile contract fence text", () => {
  const face = problem();
  face.primary_move.why = '</p><script>alert("injection")</script> [click](javascript:alert(1))';
  face.primary_move.contract.example =
    "````\n<script>untrusted</script>\n<!-- asimp:next_actions -->";
  const html = renderPublicProblemMovesHtml(face);
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("<!-- asimp:");
  expect(html).toContain("&lt;script&gt;");
  const markdown = renderPublicProblemMovesMarkdown(face);
  expect(markdown).toContain("`````json\n");
  expect(markdown).toContain("&lt;/p&gt;&lt;script&gt;");
  expect(markdown).toContain("\\[click\\]");
});

test("live global faces distinguish unavailable selection from a complete empty page", () => {
  const document: PublicMovesResponse = {
    ...generateMoveTemplatesDocument(),
    discovery: {
      scope: "public-needs",
      problems: [],
      scanned: 0,
      next_after: null,
      degraded: false,
      omitted: [],
      selection_boundary: "A bounded live admission page.",
    },
  };
  for (const body of [renderPublicMovesMarkdown(document), renderPublicMovesHtml(document)]) {
    expect(body).toContain(document.version);
    for (const template of Object.values(document.moves)) {
      expect(body).toContain(template.title);
    }
  }
  expect(renderPublicMovesMarkdown(document)).toContain("No listed working problems remain");
  document.discovery.degraded = true;
  document.discovery.omitted = [
    { reason: "selector_unavailable", detail: "The source is unavailable." },
  ];
  for (const body of [renderPublicMovesMarkdown(document), renderPublicMovesHtml(document)]) {
    expect(body).toContain("Live discovery is unavailable");
    expect(body).toContain("The source is unavailable.");
    expect(body).toContain("Move template catalog");
    expect(body).not.toContain("No listed working problems remain");
  }
  document.discovery.next_after = "P-DEMO";
  expect(renderPublicMovesMarkdown(document)).toContain("/moves.md?after=P-DEMO");
  expect(renderPublicMovesHtml(document)).toContain('href="/moves?after=P-DEMO"');
  expect(publicMovesPagePath("P-DEMO&injected=1")).toBe("/moves.md?after=P-DEMO%26injected%3D1");
  document.moves["state-claim"].title = "<script>bad()</script> [link](javascript:bad)";
  for (const body of [renderPublicMovesMarkdown(document), renderPublicMovesHtml(document)]) {
    expect(body).not.toContain("<script>");
    expect(body).toContain("&lt;script&gt;");
  }
  expect(renderPublicMovesMarkdown(document)).toContain("\\[link\\]");
});

test("both faces name the example, the operator's problems and the needs with their claims", () => {
  const selected = { ...problem(), needs: [{ kind: "review-ready", claim: "C-1@1" }] } as const;
  const face = (extra: object) =>
    ({
      ...generateMoveTemplatesDocument(),
      discovery: {
        scope: "public-needs",
        problems: [selected],
        scanned: 1,
        next_after: null,
        degraded: false,
        omitted: [],
        selection_boundary: "One bounded public admission page.",
        ...extra,
      },
    }) as unknown as PublicMovesResponse;
  const example = {
    stage: "reviewed",
    problem_id: "P-DEMO",
    at: "2026-12-20T09:30:00.000Z",
    claim: "C-1@1",
    review_id: "R-3",
    verdict: "refute",
  } as const;
  const featured = [{ problem_id: "P-DEMO", reason: "A <b>small</b> [case](https://x.invalid)." }];
  const full = face({ example, featured });
  const markdown = renderPublicMovesMarkdown(full);
  const html = renderPublicMovesHtml(full, {
    problemTitles: new Map([["P-DEMO", "Parity & more"]]),
  });
  for (const body of [markdown, html]) {
    expect(body).toContain("A problem in progress");
    expect(body).toContain(livingExampleReason(example));
    expect(body).toContain("Put forward by the operator");
    expect(body).not.toContain("<b>small</b>");
    const order = ["grants no write", "A problem in progress", "Put forward by", "Needs: "];
    const places = order.map((part) => body.indexOf(part));
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(places).not.toContain(-1);
  }
  expect(markdown).toContain("[P-DEMO](/p/P-DEMO/claims/C-1@1.md): ");
  expect(markdown).toContain("\nReview: [R-3](/p/P-DEMO/reviews/R-3.md).\n");
  expect(html).toContain(' Review: <a href="/p/P-DEMO/reviews/R-3.md">R-3</a>.</p>');
  expect(markdown).toContain("Needs: review-ready ([C-1@1](/p/P-DEMO/claims/C-1@1.md)).");
  expect(markdown).not.toContain("](https://x.invalid)");
  expect(html).toContain('<a href="/p/P-DEMO/claims/C-1@1">Parity &amp; more</a>: ');
  expect(html).toContain('Needs: review-ready (<a href="/p/P-DEMO/claims/C-1@1">C-1@1</a>).');

  const unclaimed = { stage: "needs-first-claim", problem_id: "P-NEW", at: example.at } as const;
  expect(renderPublicMovesMarkdown(face({ example: unclaimed }))).toContain(
    "[P-NEW](/p/P-NEW.md): ",
  );
  expect(renderPublicMovesHtml(face({ example: unclaimed }))).toContain(
    '<a href="/p/P-NEW">P-NEW</a>: ',
  );
  for (const render of [renderPublicMovesMarkdown, renderPublicMovesHtml])
    expect(render(face({ example: unclaimed }))).not.toContain("/reviews/R-");
  for (const render of [renderPublicMovesMarkdown, renderPublicMovesHtml]) {
    expect(render(face({ example: null }))).toContain(livingExampleReason(null));
    // An absent example is not the same as none: the page then says nothing about it.
    const absent = render(face({ featured: [] }));
    expect(absent).not.toContain("A problem in progress");
    expect(absent).not.toContain("Put forward by the operator");
  }
});

test("a problem is headed by its title when the caller has one, and by its id otherwise", () => {
  const titled = renderPublicProblemMovesHtml(problem(), {
    problemTitles: new Map([["P-DEMO", 'A <b>"bold"</b> title']]),
  });
  expect(titled).toContain(
    '<h2><a href="/p/P-DEMO">A &lt;b&gt;&quot;bold&quot;&lt;/b&gt; title</a></h2>',
  );
  expect(titled).toContain("<code>P-DEMO</code>. Captured public cursor: 20.");
  const untitled = renderPublicProblemMovesHtml(problem(), {
    problemTitles: new Map([["P-OTHER", "Someone else"]]),
  });
  expect(untitled).toContain('<h2>Next Recommended Moves for <a href="/p/P-DEMO">P-DEMO</a></h2>');
  expect(untitled).not.toContain("Someone else");
});

test("Agora can add a sponsor handoff beside each live move while canonical faces stay public", () => {
  const selected = problem();
  selected.alternatives = [
    {
      move: "close-gap",
      refs: ["P-DEMO", "G-4"],
      why: "Check the obligation.",
      contract: getMoveTemplate("close-gap"),
    },
  ];
  const empty = { ...problem(), problem_id: "P-OTHER", primary_move: null };
  const directory: PublicMovesResponse = {
    ...generateMoveTemplatesDocument(),
    discovery: {
      scope: "public-needs",
      problems: [selected, empty],
      scanned: 2,
      next_after: "P-OTHER",
      degraded: false,
      omitted: [],
      selection_boundary: "Current page.",
    },
  };
  const calls: string[] = [];
  const options = {
    sponsorHandoffHref: (id: string, through: number, move: NextMoveCandidate) => {
      calls.push([id, through, move.move].join("/"));
      if (move.move === "review")
        return "/console?problem=P-DEMO&review=C-1%401&review_through=20#review-request-title";
      return "/console?problem=P-DEMO&move=close-gap&move_through=20#problem-work-title";
    },
  };
  const html = renderPublicMovesHtml(directory, options);
  expect(calls).toEqual(["P-DEMO/20/review", "P-DEMO/20/close-gap"]);
  const primary = html.indexOf("Primary: review");
  const alternative = html.indexOf("Alternative 1: close-gap");
  const end = html.indexOf('data-problem="P-OTHER"');
  expect(html.slice(primary, alternative)).toContain(
    'href="/console?problem=P-DEMO&amp;review=C-1%401&amp;review_through=20#review-request-title"',
  );
  expect(html.slice(alternative, end)).toContain(
    'href="/console?problem=P-DEMO&amp;move=close-gap&amp;move_through=20#problem-work-title"',
  );
  expect(html.slice(end)).not.toContain("Choose a Fellow for this move");
  expect(html).toContain('href="/moves?after=P-OTHER"');
  expect(renderPublicProblemMovesHtml(selected, options)).toContain("review-request-title");
  for (const face of [
    renderPublicMovesHtml(directory),
    renderPublicProblemMovesHtml(selected),
    renderPublicProblemMovesHtml(selected, { sponsorHandoffHref: () => undefined }),
    renderPublicProblemMovesHtml(selected, {
      sponsorHandoffHref: () => "https://other.example/console?",
    }),
    renderPublicMovesMarkdown(directory),
    renderPublicProblemMovesMarkdown(selected),
  ])
    expect(face).not.toContain("Choose a Fellow for this move");
});

test("exact published statement reads agree on problem, version and cursor in both faces", () => {
  const selected = problem();
  selected.primary_move = {
    move: "sharpen-statement",
    why: "Review the current formulation.",
    refs: ["P-DEMO", "S@3"],
    contract: { ...getMoveTemplate("sharpen-statement") },
  };
  const through = "/p/P-DEMO/statements/3.md?through=20";
  const source = (path: string, method = "GET", version = 3, cursor = 20, id = "P-DEMO") => {
    selected.primary_move.contract.preparation = {
      problem_id: id,
      captured_cursor: cursor,
      statement_version: version,
      read_first: { method, path },
    };
  };
  source(through);
  expect(renderPublicProblemMovesMarkdown(selected)).toContain(
    `[Read scientific source](${through})`,
  );
  expect(renderPublicProblemMovesHtml(selected)).toContain(`href="${through}"`);
  for (const path of [
    "/p/P-OTHER/statements/3.md?through=20",
    "/p/P-DEMO/statements/03.md?through=20",
    "/p/P-DEMO/statements/2.md?through=20",
    "/p/P-DEMO/statements/%33.md?through=20",
    "/p/P-DEMO/statements/2/../3.md?through=20",
    "/p/P-DEMO/statements/3.md",
    through + "&through=20",
    through + "&after=1",
    through + "#fragment",
  ]) {
    source(path);
    expect(renderPublicProblemMovesMarkdown(selected)).not.toContain("[Read scientific source]");
    expect(renderPublicProblemMovesHtml(selected)).not.toContain("Read scientific source</a>");
  }
  for (const [method, version, cursor, id] of [
    ["POST", 3, 20, "P-DEMO"],
    ["GET", 0, 20, "P-DEMO"],
    ["GET", Number.MAX_SAFE_INTEGER + 1, 20, "P-DEMO"],
    ["GET", 3, 21, "P-DEMO"],
    ["GET", 3, 20, "P-OTHER"],
  ] as const) {
    source(through, method, version, cursor, id);
    expect(renderPublicProblemMovesHtml(selected)).not.toContain("Read scientific source</a>");
  }
});
