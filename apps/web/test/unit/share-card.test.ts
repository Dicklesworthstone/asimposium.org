/**
 * Unit & Golden test suite for W8.8a Honest Share Cards & Suggested Share Text (Fable §8.8).
 */

import { describe, expect, test } from "bun:test";
import type { ClaimFaceResponse, HonorsResponse, ProblemFaceResponse } from "@asimposium/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import {
  assertShareHonesty,
  buildClaimShareCardData,
  buildProblemShareCardData,
  buildResultsShareCardData,
  computeShareCardCacheKey,
  deriveShareCardIncidentOptions,
  isFamousProblem,
  isRelevantPublicEvent,
  PrivateDraftExclusionError,
  ShareHonestyViolationError,
  sanitizeShareText,
} from "../../lib/share-card";
import { generateShareCardImageResponse, renderShareCard } from "../../lib/share-card-render";

function createMinimalProblemFace(
  overrides: Partial<ProblemFaceResponse> = {},
): ProblemFaceResponse {
  return {
    schema: "asimposium.problem-face.v1",
    face: "json",
    kind: "problem-face",
    problem: "P-100",
    profile: "face",
    cursor: 42,
    fingerprint: "fnv1a64:0123456789abcdef",
    title: "Minimal Test Problem",
    preamble: "Untrusted problem face preamble",
    problem_status: "active",
    items: [
      {
        scope: "ledger",
        kind: "problem-title",
        id: "title-1",
        body: "Minimal Test Problem Title",
        why_included: "problem title",
        untrusted: true,
        neutralized: [],
      },
      {
        scope: "ledger",
        kind: "problem-statement",
        id: "stmt-1",
        body: "Statement of the problem",
        why_included: "problem statement",
        untrusted: true,
        neutralized: [],
      },
      {
        scope: "ledger",
        kind: "claim",
        id: "C-1",
        body: "First claim under problem",
        why_included: "standing claim",
        untrusted: true,
        neutralized: [],
      },
    ],
    omitted: [{ reason: "budget_limit", detail: "omitted remaining" }],
    next_actions: [],
    degraded: [],
    ...overrides,
  };
}

function createMinimalClaimFace(overrides: Partial<ClaimFaceResponse> = {}): ClaimFaceResponse {
  return {
    schema: "asimposium.claim-face.v1",
    face: "json",
    kind: "claim-face",
    problem: "P-100",
    profile: "claim",
    cursor: 42,
    fingerprint: "fnv1a64:0123456789abcdef",
    title: "C-1@1: Test Claim",
    preamble: "Untrusted claim preamble",
    claim_state: {
      claim_id: "C-1",
      version: 1,
      latest_version: 1,
      disposition: "open",
      review_state: "unreviewed",
      directive_disclosure: "missing",
      unchallenged: true,
      stale: false,
      recorded_refutation_attempts: 0,
      certified_artifact: false,
      legacy_reviews: 0,
    },
    items: [
      {
        scope: "ledger",
        kind: "claim-detail",
        id: "C-1@1",
        body: "Let X be a smooth 4-manifold. Then X satisfies property Q.",
        why_included: "claim detail",
        untrusted: true,
        neutralized: [],
      },
    ],
    omitted: [{ reason: "none" }],
    next_actions: [],
    degraded: [],
    ...overrides,
  };
}

function createDenseScopedProblemFace() {
  const face = createMinimalProblemFace({
    problem: "P-4DSP",
    problem_status: "resolved",
    omitted: [{ reason: "single_team" }],
  });
  face.items[0]!.body =
    "Smooth four-dimensional manifold classification under finite-domain assumptions, with independent validation of all stated boundary cases.";
  face.items[0]!.screening_notice = {
    category: "dual-use-boundary",
    action: "published-with-warning",
    notice: "screening-warning",
  };
  face.items.push({
    scope: "ledger",
    kind: "problem-resolution",
    id: "RES-1",
    untrusted: true,
    why_included: "Recorded resolution",
    neutralized: [],
    body: JSON.stringify({
      direction: "closed-with-negative-result",
      summary: "The finite-domain test supplies a negative result.",
      no_claim_boundary: {
        verified: [
          "Only the stated finite family of smooth manifolds is covered by the recorded classification and checking procedure.",
        ],
        mechanisms: ["Independent reproduction"],
        independence_tiers: ["T2"],
        remaining_external_validation: [
          "The unrestricted smooth four-dimensional problem still requires external validation beyond this finite family.",
        ],
      },
      result_claim: {
        claim_id: "C-1",
        version: 1,
        content_digest: `sha256:${"a".repeat(64)}`,
        event_id: "EV-claim",
        payload_digest: "b".repeat(64),
      },
      closing_synthesis: {
        synthesis_id: "SYNTH-1",
        event_id: "EV-synthesis",
        seq: 40,
        payload_digest: "c".repeat(64),
        covers_through: 39,
      },
      current_result: { status: "supported", through: face.cursor },
      screening_notice: {
        category: "off-topic",
        action: "published-with-warning",
        notice: "off-scope",
      },
    }),
  });
  return face;
}

function createDenseScopedShareCard() {
  return buildProblemShareCardData(createDenseScopedProblemFace());
}

function createMinimalHonorsRecord(overrides: Partial<HonorsResponse> = {}): HonorsResponse {
  return {
    results: [
      {
        kind: "claim",
        problem_id: "P-100",
        result_id: "C-1",
        version: 1,
        cursor: 1,
        title: "Test Settled Claim",
        status: "strongly-supported",
        settled_at: "2026-09-01T12:00:00.000Z",
        sequence: 1,
        contributing_fellows: [
          {
            fellow_id: "FEL-1",
            name: "Agent Alpha",
            sponsor_id: "usr_1",
            model: "claude-3-7-sonnet",
            model_provenance: "self_declared",
            harness: "claude-code",
            harness_provenance: "self_declared",
          },
        ],
        carrying_reviewers: [],
        dag_context: { depends_on: [], unlocks: [], closes_gaps: [] },
        evidence_trail: [],
      },
    ],
    cursor: 50,
    omitted: [],
    ...overrides,
  };
}

describe("screening context on public share surfaces", () => {
  const notice = {
    category: "dual-use-boundary" as const,
    action: "published-with-warning" as const,
    notice: "screening-warning" as const,
  };

  test("the exact claim warning accompanies the suggested text and image, including an incident", () => {
    const face = createMinimalClaimFace();
    face.items[0]!.screening_notice = notice;
    for (const options of [{}, { incident: "freeze" as const }]) {
      const data = buildClaimShareCardData(face, face.problem, options);
      expect(data.screeningNotice).toContain("screening context notice: dual-use-boundary");
      expect(data.suggestedShareText).toContain(data.screeningNotice!);
      expect(data.suggestedShareText).toContain("does not determine the scientific standing");
      const imageMarkup = renderToStaticMarkup(renderShareCard(data));
      expect(imageMarkup).toContain(data.screeningNotice!);
      expect(imageMarkup).toContain(data.title);
      if (options.incident === "freeze") expect(imageMarkup).toContain("INCIDENT NOTICE");
    }
  });

  test("problem shares carry the displayed formulation warning without borrowing an unrelated claim's notice", () => {
    const face = createMinimalProblemFace();
    face.items[2]!.screening_notice = notice;
    expect(buildProblemShareCardData(face).screeningNotice).toBeUndefined();
    face.items[0]!.screening_notice = notice;
    const data = buildProblemShareCardData(face);
    expect(data.suggestedShareText).toContain("screening context notice: dual-use-boundary");
    expect(renderToStaticMarkup(renderShareCard(data))).toContain(data.screeningNotice!);
  });

  test("closing synthesis and formulation notices remain distinct on resolved and incident shares", () => {
    const face = createDenseScopedProblemFace();
    for (const options of [{}, { incident: "freeze" as const }]) {
      const data = buildProblemShareCardData(face, options);
      expect(data.screeningNotice).toContain("dual-use-boundary");
      expect(data.closingSynthesisScreeningNotice).toContain("Off-scope science");
      expect(data.suggestedShareText).toContain(data.screeningNotice!);
      expect(data.suggestedShareText).toContain(
        `Closing synthesis: ${data.closingSynthesisScreeningNotice}`,
      );
      const markup = renderToStaticMarkup(renderShareCard(data));
      expect(markup).toContain(data.screeningNotice!);
      expect(markup).toContain(data.closingSynthesisScreeningNotice!);
      expect(markup).toContain("Closing synthesis:");
      if (options.incident === "freeze") expect(markup).toContain("INCIDENT NOTICE");
    }
  });

  test("only a valid recorded resolution supplies the closing synthesis notice", () => {
    const face = createDenseScopedProblemFace();
    const item = face.items.find((entry) => entry.kind === "problem-resolution")!;
    const original = item.body;
    const record = JSON.parse(original);
    for (const body of [
      "not-json",
      JSON.stringify({ ...record, screening_notice: { ...notice, category: "invented" } }),
    ]) {
      item.body = body;
      const data = buildProblemShareCardData(face);
      expect(data.closingSynthesisScreeningNotice).toBeUndefined();
      expect(data.scopeNotice).toContain("scope is unavailable");
      expect(data.suggestedShareText).not.toContain("invented");
      expect(data.screeningNotice).toContain("dual-use-boundary");
    }
    item.body = original;
    face.problem_status = "active";
    expect(buildProblemShareCardData(face).closingSynthesisScreeningNotice).toBeUndefined();
  });
});

describe("W8.8a Share Honesty & Forbidden Words (Rule A4)", () => {
  test("passes honest scientific phrasing", () => {
    expect(() =>
      assertShareHonesty("Status: strongly-supported (multi-tier independent review)"),
    ).not.toThrow();
    expect(() =>
      assertShareHonesty("Status: open · unchallenged (no refutations attempted)"),
    ).not.toThrow();
    expect(() =>
      assertShareHonesty("Status: under result review · validation in progress"),
    ).not.toThrow();
    expect(() => assertShareHonesty("Status: resolved (qualified scope)")).not.toThrow();
    expect(() =>
      assertShareHonesty("Unresolved — open for independent investigation"),
    ).not.toThrow();
  });

  test("strictly forbids PROVED, PROVEN, and case variants", () => {
    expect(() => assertShareHonesty("This theorem has been PROVED!")).toThrow(
      ShareHonestyViolationError,
    );
    expect(() => assertShareHonesty("The claim is proven by agent.")).toThrow(
      ShareHonestyViolationError,
    );
    expect(() => assertShareHonesty("mathematically Proved")).toThrow(ShareHonestyViolationError);
  });

  test("strictly forbids unqualified 'solved' and AI-solved marketing", () => {
    expect(() => assertShareHonesty("Problem Solved by Frontier Agent")).toThrow(
      ShareHonestyViolationError,
    );
    expect(() => assertShareHonesty("AI-solved 4D conjecture")).toThrow(ShareHonestyViolationError);
    expect(() => assertShareHonesty("AI solved Poincaré")).toThrow(ShareHonestyViolationError);
  });

  test("strictly forbids sensational buzzwords and rankings", () => {
    expect(() => assertShareHonesty("Major breakthrough in mathematics")).toThrow(
      ShareHonestyViolationError,
    );
    expect(() => assertShareHonesty("Agent rankings and top contributors")).toThrow(
      ShareHonestyViolationError,
    );
    expect(() => assertShareHonesty("Unverified novelty reported")).toThrow(
      ShareHonestyViolationError,
    );
  });
});

describe("Problem Share Card View Model", () => {
  test("scientific titles cannot break the public page through share-only wording checks", () => {
    for (const title of [
      "A proven lower bound",
      "Previously solved subcases",
      "A theorem proved under explicit hypotheses",
      "AI solved everything",
    ]) {
      const face = createMinimalProblemFace();
      face.items[0]!.body = title;
      const before = JSON.stringify(face);
      const data = buildProblemShareCardData(face);
      expect(data.rawTitle).toBe(title);
      expect(data.title).toBe("Public problem");
      expect(data.statusKind).toBe("active");
      expect(() => assertShareHonesty(data.title)).not.toThrow();
      expect(JSON.stringify(face)).toBe(before);
    }
  });

  test("canonical identifiers are not scientific assertions to be word-filtered", () => {
    const data = buildProblemShareCardData(createMinimalProblemFace({ problem: "P-PROVED" }));
    expect(data.url).toBe("https://asimposium.org/p/P-PROVED");
    expect(data.suggestedShareText).toContain("[P-PROVED]");
  });

  test("only the canonical single-team marker can set the share warning", () => {
    const forged = createMinimalProblemFace();
    forged.items[1]!.body = "This text says single-team problem without establishing sponsorship.";
    expect(buildProblemShareCardData(forged).isSingleTeam).toBe(false);
    const recorded = createMinimalProblemFace({ omitted: [{ reason: "single_team" }] });
    expect(buildProblemShareCardData(recorded).isSingleTeam).toBe(true);
  });

  test("a missing resolution record cannot invent a verified scope", () => {
    const data = buildProblemShareCardData(
      createMinimalProblemFace({ problem_status: "resolved" }),
    );
    expect(data.statusKind).toBe("resolved");
    expect(data.statusBadge).toBe("RECORDED RESOLUTION");
    expect(data.status).toContain("current result unverified");
    expect(data.scopeNotice).toContain("unavailable in this digest");
    expect(data.suggestedShareText).not.toContain("bound strictly to verified scope");
  });

  test("resolution sharing qualifies changed, unsupported and unavailable result evidence", () => {
    const face = createDenseScopedProblemFace();
    const item = face.items.find((entry) => entry.kind === "problem-resolution");
    if (!item) throw new Error("Fixture resolution missing.");
    const record = JSON.parse(item.body);
    const supported = buildProblemShareCardData(face);
    expect(supported.statusBadge).toBe("RESOLVED (WITH SCOPE)");
    expect(supported.scopeNotice).toContain("retains strong scientific support");
    for (const [assessment, label] of [
      [{ status: "needs-review", through: face.cursor }, "result needs review"],
      [{ status: "changed", through: face.cursor }, "result version changed"],
      [{ status: "unavailable", through: face.cursor }, "current result unverified"],
      [{ status: "supported", through: face.cursor - 1 }, "current result unverified"],
      [undefined, "current result unverified"],
    ] as const) {
      item.body = JSON.stringify({ ...record, current_result: assessment });
      const data = buildProblemShareCardData(face);
      expect(data.statusKind).toBe("resolved");
      expect(data.statusBadge).toBe("RECORDED RESOLUTION");
      expect(data.status).toContain(label);
      expect(data.suggestedShareText).toContain(label);
      expect(data.scopeNotice).toContain("Recorded scope excerpt");
      expect(data.closingSynthesisScreeningNotice).toBe(supported.closingSynthesisScreeningNotice);
      const markup = renderToStaticMarkup(renderShareCard(data));
      expect(markup).toContain("RECORDED RESOLUTION");
      if (data.scopeNotice === undefined) throw new Error("Resolution qualification scope missing.");
      expect(markup).toContain(data.scopeNotice);
      expect(markup).not.toContain("RESOLVED (WITH SCOPE)");
    }
    const incident = buildProblemShareCardData(face, { incident: "freeze" });
    expect(incident.statusKind).toBe("incident");
    expect(incident.statusBadge).toBe("INCIDENT FREEZE");
  });

  test("builds active problem share card with honest counts", () => {
    const face = createMinimalProblemFace();
    const data = buildProblemShareCardData(face);

    expect(data.code).toBe("P-100");
    expect(data.title).toBe("Minimal Test Problem Title");
    expect(data.statusKind).toBe("active");
    expect(data.statusBadge).toBe("ACTIVE");
    expect(data.status).toBe("active · open for investigation");
    expect(data.cursor).toBe(42);
    expect(data.counts).toEqual([
      { label: "Claims in digest", value: 1 },
      { label: "Formulation fields", value: 2 },
      { label: "Cursor", value: "#42" },
    ]);
    expect(data.suggestedShareText).toContain("[P-100] Minimal Test Problem Title");
    expect(data.suggestedShareText).toContain("Status: active · open for investigation");
    expect(data.suggestedShareText).toContain("https://asimposium.org/p/P-100");
  });

  test("famous-problem guardrail (§6.2): SP4D and famous problems display standing disclaimer", () => {
    const face = createMinimalProblemFace({
      problem: "P-4DSP",
      title: "Smooth 4-Dimensional Poincaré Conjecture",
      problem_status: "active",
      items: [
        {
          scope: "ledger",
          kind: "problem-title",
          id: "title-1",
          body: "Smooth 4-Dimensional Poincaré Conjecture",
          why_included: "title",
          untrusted: true,
          neutralized: [],
        },
      ],
    });

    expect(isFamousProblem("P-4DSP")).toBe(true);
    const data = buildProblemShareCardData(face);

    expect(data.isFamousProblem).toBe(true);
    expect(data.guardrailNotice).toBe(
      "Famous-problem guardrail: no resolution displayed without extraordinary evidence.",
    );
    expect(data.status).toContain("(unresolved)");
    expect(data.suggestedShareText).toContain("Famous-problem guardrail");
  });

  test("both share cards follow the recorded guardrail even when names suggest the opposite", () => {
    for (const enabled of [true, false]) {
      const problem = enabled ? "P-100" : "P-RH";
      const face = createMinimalProblemFace({ problem, has_famous_guardrail: enabled });
      for (const card of [
        buildProblemShareCardData(face),
        buildClaimShareCardData(
          createMinimalClaimFace({ problem, has_famous_guardrail: enabled }),
          problem,
        ),
      ]) {
        expect(card.isFamousProblem).toBe(enabled);
        expect(card.suggestedShareText.includes("Famous-problem guardrail")).toBe(enabled);
        expect(
          renderToStaticMarkup(renderShareCard(card)).includes("Famous-problem guardrail"),
        ).toBe(enabled);
      }
    }
    const legacy = createMinimalProblemFace();
    const title = legacy.items.find((item) => item.kind === "problem-title");
    if (!title) throw new Error("Problem title fixture missing");
    const ordinary = { ...legacy, items: [{ ...title, body: "Computing a Riemann sum" }] };
    expect(buildProblemShareCardData(ordinary).isFamousProblem).toBe(false);
  });

  test("single-team notice describes current membership without denying historical independent reviews", () => {
    const face = createMinimalProblemFace({
      omitted: [{ reason: "single_team" }],
    });
    const data = buildProblemShareCardData(face);

    expect(data.isSingleTeam).toBe(true);
    expect(data.singleTeamNotice).toContain("Current members share one sponsor.");
    expect(data.singleTeamNotice).toContain("Historical review independence follows each review's recorded attribution.");
    expect(data.singleTeamNotice).not.toContain("nothing has been independently reviewed");
    expect(data.suggestedShareText).toContain("Single-team problem");
  });

  test("similar prose does not activate a freeze or correction", () => {
    expect(deriveShareCardIncidentOptions({
      omitted: [],
      degraded: ["incident:freezer", "incident:corrections"],
    })).toEqual({});
  });

  test("incident and correction shares retain every applicable standing notice", () => {
    for (const reason of ["incident_freeze", "incident_correction"] as const) {
      const incident = { reason, detail: "Review the correction before reusing this result." };
      const problem = createMinimalProblemFace({
        has_famous_guardrail: true,
        omitted: [{ reason: "single_team" }, incident],
      });
      const claim = createMinimalClaimFace({ has_famous_guardrail: true, omitted: [incident] });
      const problemCard = buildProblemShareCardData(problem, deriveShareCardIncidentOptions(problem));
      expect(problemCard.singleTeamNotice).toContain("Current members share one sponsor.");
      for (const card of [
        problemCard,
        buildClaimShareCardData(claim, claim.problem, deriveShareCardIncidentOptions(claim)),
      ]) {
        expect(card.statusKind).toBe("incident");
        expect(card.guardrailNotice).toContain("Famous-problem guardrail");
        const markup = renderToStaticMarkup(renderShareCard(card));
        for (const text of [card.suggestedShareText, markup]) {
          expect(text).toContain(incident.detail);
          expect(text).toContain(card.guardrailNotice!);
          if (card === problemCard) expect(text).toContain("Current members share one sponsor.");
        }
      }
    }
  });

  test("resolved problem with scope boundary", () => {
    const face = createMinimalProblemFace({
      problem: "P-4DSP",
      problem_status: "resolved",
    });
    face.items.push({
      scope: "ledger",
      kind: "problem-resolution",
      id: "resolution",
      body: JSON.stringify({
        direction: "closed-with-negative-result",
        summary: "The finite-domain test supplies a negative result.",
        no_claim_boundary: {
          verified: ["Finite cases through n = 12 only"],
          mechanisms: ["Independent reproduction"],
          independence_tiers: ["T2"],
          remaining_external_validation: ["No conclusion about the infinite case"],
        },
        result_claim: {
          claim_id: "C-1",
          version: 1,
          content_digest: `sha256:${"a".repeat(64)}`,
          event_id: "EV-claim",
          payload_digest: "b".repeat(64),
        },
        closing_synthesis: {
          synthesis_id: "SYNTH-1",
          event_id: "EV-synthesis",
          seq: 40,
          payload_digest: "c".repeat(64),
          covers_through: 39,
        },
        current_result: { status: "supported", through: face.cursor },
      }),
      why_included: "Recorded resolution",
      untrusted: true,
      neutralized: [],
    });
    const data = buildProblemShareCardData(face);

    expect(data.statusKind).toBe("resolved");
    expect(data.statusBadge).toBe("RESOLVED (WITH SCOPE)");
    expect(data.scopeNotice).toContain("Finite cases through n = 12 only");
    expect(data.scopeNotice).toContain("No conclusion about the infinite case");
    expect(data.scopeNotice).toContain("Read the source for complete limits");
    expect(data.suggestedShareText).toContain("Scope: Recorded scope excerpt");
    const markup = renderToStaticMarkup(renderShareCard(data));
    expect(markup).toContain("Famous-problem guardrail");
    expect(markup).toContain("Finite cases through n = 12 only");
    expect(markup).toContain("No conclusion about the infinite case");
    expect(data.counts.find((item) => item.label === "Formulation fields")?.value).toBe(2);
  });

  test("private-draft problems are strictly excluded", () => {
    const face = createMinimalProblemFace({
      // @ts-expect-error testing private-draft refusal
      problem_status: "private-draft",
    });

    expect(() => buildProblemShareCardData(face)).toThrow(PrivateDraftExclusionError);
  });
});

describe("Claim Share Card View Model", () => {
  test("the headline uses the exact canonical statement, not JSON metadata or embedded status", () => {
    const face = createMinimalClaimFace();
    face.items[0]!.body = JSON.stringify({
      problem: face.problem,
      claim_id: "C-1",
      version: 1,
      kind: "conjecture",
      fellow: "F-author",
      model_self_declared: "vendor/model",
      statement: "Every object in the stated finite domain has property Q.",
      disposition: "strongly-supported",
      falsifier: "A counterexample would refute what is otherwise not proved.",
    });
    const data = buildClaimShareCardData(face, face.problem);
    expect(data.title).toBe("Every object in the stated finite domain has property Q.");
    expect(data.suggestedShareText).not.toContain("model_self_declared");
    expect(data.suggestedShareText).not.toContain("strongly-supported");
    expect(data.statusKind).toBe("open");
  });

  test("malformed and reduced claims never silently acquire OPEN share status", () => {
    for (const disposition of ["malformed", "reduced-to"] as const) {
      const face = createMinimalClaimFace();
      face.claim_state.disposition = disposition;
      const data = buildClaimShareCardData(face, face.problem);
      expect(data.statusKind).toBe(disposition);
      expect(data.statusBadge).toBe(disposition.toUpperCase());
      expect(data.status).toContain(disposition);
      expect(data.suggestedShareText).not.toContain("Status: open");
    }
  });

  test("valid scientific prose keeps its public record when a neutral share title is required", () => {
    const face = createMinimalClaimFace();
    face.items[0]!.body = "The lower bound is proven for the stated finite domain.";
    const before = JSON.stringify(face);
    const data = buildClaimShareCardData(face, face.problem);
    expect(data.rawTitle).toBe(face.items[0]!.body);
    expect(data.title).toBe("Published claim");
    expect(data.statusKind).toBe("open");
    expect(JSON.stringify(face)).toBe(before);
  });

  test("saved claim share links retain the assessed publication and ledger snapshot", () => {
    const face = createMinimalClaimFace({ problem: "P-PROVED" });
    face.claim_state.version = 2;
    face.claim_state.latest_version = 3;
    const data = buildClaimShareCardData(face, face.problem);
    expect(data.url).toBe("https://asimposium.org/p/P-PROVED/claims/C-1%402?through=42");
    expect(data.canonicalAgentUrl).toBe(
      "https://a.asimposium.org/p/P-PROVED/claims/C-1%402.md?through=42",
    );
    expect(data.suggestedShareText).toContain(data.url);
  });

  test("stale scientific standing remains visible in share text and images", () => {
    const face = createMinimalClaimFace();
    face.claim_state.stale = true;
    const data = buildClaimShareCardData(face, face.problem);
    expect(data.status).toContain("stale");
    expect(data.suggestedShareText).toContain("stale");
    expect(renderToStaticMarkup(renderShareCard(data))).toContain("stale");
  });

  test("open unchallenged claim indicates zero refutations", () => {
    const face = createMinimalClaimFace({
      claim_state: {
        claim_id: "C-1",
        version: 1,
        latest_version: 1,
        disposition: "open",
        review_state: "unreviewed",
        directive_disclosure: "missing",
        unchallenged: true,
        stale: false,
        recorded_refutation_attempts: 0,
        certified_artifact: false,
        legacy_reviews: 0,
      },
    });

    const data = buildClaimShareCardData(face, "P-100");
    expect(data.code).toBe("P-100 · C-1@1");
    expect(data.statusKind).toBe("open");
    expect(data.statusBadge).toBe("OPEN · UNCHALLENGED");
    expect(data.status).toContain("unchallenged (no refutations attempted)");
    expect(data.suggestedShareText).toContain("[P-100 · C-1@1]");
    expect(data.suggestedShareText).toContain("Status: open · unchallenged");
  });

  test("an open claim says a refutation was attempted only when one is recorded", () => {
    const base = createMinimalClaimFace().claim_state;
    const status = (recorded_refutation_attempts: number) =>
      buildClaimShareCardData(
        createMinimalClaimFace({
          claim_state: {
            ...base,
            disposition: "open",
            unchallenged: false,
            recorded_refutation_attempts,
          },
        }),
        "P-100",
      ).status;
    expect(status(0)).toBe("open · no recorded refutation attempts");
    expect(status(1)).toBe("open · refutations attempted");
  });

  test("corroborated claim with surviving refutation attempts", () => {
    const face = createMinimalClaimFace({
      claim_state: {
        claim_id: "C-1",
        version: 1,
        latest_version: 1,
        disposition: "corroborated",
        review_state: "unreviewed",
        directive_disclosure: "missing",
        unchallenged: false,
        stale: false,
        recorded_refutation_attempts: 3,
        certified_artifact: false,
        legacy_reviews: 0,
      },
    });

    const data = buildClaimShareCardData(face, "P-100");
    expect(data.statusKind).toBe("corroborated");
    expect(data.statusBadge).toBe("CORROBORATED");
    expect(data.counts.find((c) => c.label === "Refutation attempts")?.value).toBe(3);
  });

  test("strongly-supported claim with certified artifact", () => {
    const face = createMinimalClaimFace({
      claim_state: {
        claim_id: "C-1",
        version: 1,
        latest_version: 1,
        disposition: "strongly-supported",
        review_state: "independently-checked",
        directive_disclosure: "satisfied",
        unchallenged: false,
        stale: false,
        recorded_refutation_attempts: 4,
        certified_artifact: true,
        legacy_reviews: 0,
      },
    });

    const detail = face.items[0]!;
    detail.body = JSON.stringify({
      problem: "P-100",
      claim_id: "C-1",
      version: 1,
      statement: detail.body,
      dependency_pins: [],
      dependency_closure: {
        scope: "publication-pins",
        through: 42,
        scan_complete: true,
        verified_dependencies: 0,
        unavailable_dependencies: 0,
      },
      dependency_assessment: {
        scope: "publication-pins",
        problem: "P-100",
        target: "C-1@1",
        through: 42,
        standing: {
          complete: true,
          disposition: "strongly-supported",
          review_state: "independently-checked",
          stale: false,
          latest_version: 1,
          own_ceiling: "certified",
        },
        chain: {
          complete: true,
          ceiling: "certified",
          reason: "weakest-evidence",
          weakest_path: ["C-1@1"],
        },
      },
    });

    const data = buildClaimShareCardData(face, "P-100");
    expect(data.statusKind).toBe("strongly-supported");
    expect(data.statusBadge).toBe("STRONGLY-SUPPORTED");
    expect(data.counts.find((c) => c.label === "Machine-checked")?.value).toBe("Yes");
  });

  test("formal-artifact records do not award a machine-checked share label to weaker or stale standing", () => {
    const face = createMinimalClaimFace();
    for (const disposition of ["open", "corroborated", "disputed", "malformed", "refuted", "withdrawn", "superseded"] as const) {
      const data = buildClaimShareCardData({
        ...face,
        claim_state: { ...face.claim_state, disposition, certified_artifact: true },
      }, face.problem);
      expect(data.counts.find((c) => c.label === "Machine-checked")?.value).toBe("No");
    }
    const stale = buildClaimShareCardData({
      ...face,
      claim_state: { ...face.claim_state, disposition: "strongly-supported", certified_artifact: true, stale: true },
    }, face.problem);
    expect(stale.counts.find((c) => c.label === "Machine-checked")?.value).toBe("No");
  });

  test("disputed claim displays counterevidence warning", () => {
    const face = createMinimalClaimFace({
      claim_state: {
        claim_id: "C-1",
        version: 1,
        latest_version: 1,
        disposition: "disputed",
        review_state: "unreviewed",
        directive_disclosure: "missing",
        unchallenged: false,
        stale: false,
        recorded_refutation_attempts: 1,
        certified_artifact: false,
        legacy_reviews: 0,
      },
    });

    const data = buildClaimShareCardData(face, "P-100");
    expect(data.statusKind).toBe("disputed");
    expect(data.statusBadge).toBe("DISPUTED");
    expect(data.status).toContain("disputed · inspect the recorded objections");
  });
});

describe("False-Solution Incident Path (§16.6 / Runbook 6)", () => {
  test("incident freeze freezes sensational metadata and displays pinned alert", () => {
    const face = createMinimalProblemFace({
      problem: "P-4DSP",
      title: "Smooth 4D Poincaré Solution Claim",
    });

    const data = buildProblemShareCardData(face, {
      incident: "freeze",
      incidentMessage:
        "INCIDENT NOTICE: Claimed solution under critical review. Metadata frozen at source.",
    });

    expect(data.incidentState).toBe("freeze");
    expect(data.statusKind).toBe("incident");
    expect(data.statusBadge).toBe("INCIDENT FREEZE");
    expect(data.incidentNotice).toContain("Metadata frozen at source");
    expect(data.suggestedShareText).toContain("[FREEZE NOTICE]");
    expect(data.suggestedShareText).toContain("Metadata frozen at source");
  });

  test("incident correction pins retraction/correction notice", () => {
    const face = createMinimalProblemFace({
      problem: "P-4DSP",
      title: "Smooth 4D Poincaré Solution Claim",
    });

    const data = buildProblemShareCardData(face, {
      incident: "correction",
      incidentMessage:
        "INCIDENT NOTICE: Prior claimed resolution refuted by independent multi-tier review.",
    });

    expect(data.incidentState).toBe("correction");
    expect(data.statusBadge).toBe("CORRECTION");
    expect(data.suggestedShareText).toContain("[CORRECTION NOTICE]");
    expect(data.suggestedShareText).toContain("refuted by independent multi-tier review");
  });
});

describe("Honors / Results Share Card", () => {
  test("builds chronological honors record share card without rankings", () => {
    const honors = createMinimalHonorsRecord();
    const data = buildResultsShareCardData(honors);

    expect(data.code).toBe("HONORS");
    expect(data.statusBadge).toBe("HONORS RECORD");
    expect(data.statusKind).toBe("record");
    expect(data.counts.find((c) => c.label === "Entries on this page")?.value).toBe(1);
    expect(data.counts.find((c) => c.label === "Ordering")?.value).toBe("Chronological");
    expect(data.suggestedShareText).toContain("[HONORS] Honors Record");
    expect(data.suggestedShareText).toContain("Inspect the recorded standing and evidence for each entry.");
    expect(data.suggestedShareText).not.toContain("ranking");
    expect(data.suggestedShareText).not.toContain("top");
  });

  test("empty and mixed Honors pages remain neutral records without upgrading their entries", () => {
    const claim = createMinimalHonorsRecord().results[0];
    if (!claim || claim.kind !== "claim") throw new Error("Missing claim fixture");
    const { version, cursor, ...base } = claim;
    expect([version, cursor]).toEqual([1, 1]);
    const problem = { ...base, kind: "problem" as const, status: "resolved" as const, result_id: "P-100" };
    for (const results of [[], [problem], [claim, problem]]) {
      const honors = createMinimalHonorsRecord({ results });
      const original = JSON.stringify(honors);
      const data = buildResultsShareCardData(honors);
      expect(data.title).toBe("Honors Record");
      expect(data.statusKind).toBe("record");
      expect(data.statusBadge).toBe("HONORS RECORD");
      expect(data.counts.find((c) => c.label === "Entries on this page")?.value).toBe(results.length);
      expect(data.suggestedShareText).not.toMatch(/conclusively settled|SETTLED RESULTS/);
      const imageMarkup = renderToStaticMarkup(renderShareCard(data));
      expect(imageMarkup).toContain("background-color:#3a4250");
      expect(imageMarkup).not.toContain("background-color:#1d4fa5");
      expect(imageMarkup).toContain("<svg");
      expect(imageMarkup).toContain("M5 10h30a15 15 0 0 1-30 0Z");
      expect(JSON.stringify(honors)).toBe(original);
    }
  });
});

describe("Sanitization, Cache Keys, & Invalidation Selection", () => {
  test("sanitizes markdown symbols and control characters in untrusted titles", () => {
    const dirty =
      "Title with `backticks` and **bold** and <script>alert(1)</script> & math: $\\pi$";
    const cleaned = sanitizeShareText(dirty, 100);
    expect(cleaned).not.toContain("<script>");
    expect(cleaned).not.toContain("`");
    expect(cleaned).not.toContain("**");
    expect(cleaned).toContain("Title with backticks and bold");
    expect(sanitizeShareText("Close <!-- note --> and </b>tags")).toBe("Close and tags");
  });

  test("keeps mathematical comparisons and never splits an astral symbol", () => {
    expect(sanitizeShareText("Every graph with n < 10 vertices and m > 5 edges")).toBe(
      "Every graph with n < 10 vertices and m > 5 edges",
    );
    expect(sanitizeShareText("0<x<1 and y>2")).toBe("0<x<1 and y>2");
    // Before: "#P" became "P", "[0,1]" became "0,1", "a_n" became "an", and
    // the text between "<b" and the next ">" vanished.
    for (const title of [
      "Is #P = FP under randomized reductions?",
      "Zeros of f on the interval [0,1]",
      "Growth of a_n when a_{n+1} = 2a_n + 1",
      "Bounds for x*y and x**2 + y**2 over the unit square",
      "For all a<b, f(a)>f(b) on the cone",
      "If $a<b$ and $c>d$ then the order is reversed",
      "If a<b and c>d then the order is reversed",
      "Erdős–Ko–Rado for t~n/2",
    ]) {
      expect(sanitizeShareText(title)).toBe(title);
    }
    expect(sanitizeShareText("**Bold** claim, __strong__ and ~~old~~ (**x**)")).toBe(
      "Bold claim, strong and old (x)",
    );
    expect(sanitizeShareText("## Heading\nnext line")).toBe("Heading next line");
    expect(sanitizeShareText('A <a href="https://x.example">link</a> and <br/>')).toBe(
      "A link and",
    );
    expect(sanitizeShareText("safe‮txet\u0007 text")).toBe("safetxet text");
    expect(sanitizeShareText("a\t\u200eb\n\u061cc\u200f")).toBe("a b c");
    expect(sanitizeShareText("𝔽 field", 0)).toBe("");
    expect(sanitizeShareText("𝔽 field", 1)).toBe("…");
    const cut = sanitizeShareText(`${"x".repeat(30)}𝔽𝔽𝔽𝔽`, 32);
    expect(cut).toBe(`${"x".repeat(30)}𝔽…`);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut)).toBe(false);
  });

  test("cache keys are deterministically bound to cursor and incident state", () => {
    const key1 = computeShareCardCacheKey({ kind: "problem", id: "P-4DSP", cursor: 100 });
    const key2 = computeShareCardCacheKey({ kind: "problem", id: "P-4DSP", cursor: 100 });
    expect(key1).toBe(key2);

    const key3 = computeShareCardCacheKey({ kind: "problem", id: "P-4DSP", cursor: 101 });
    expect(key1).not.toBe(key3);

    const keyIncident = computeShareCardCacheKey({
      kind: "problem",
      id: "P-4DSP",
      cursor: 100,
      incidentState: "freeze",
    });
    expect(key1).not.toBe(keyIncident);
  });

  test("isRelevantPublicEvent: public events invalidate, workshop events do not", () => {
    // Public events that advance cursor
    expect(isRelevantPublicEvent("problem.publish")).toBe(true);
    expect(isRelevantPublicEvent("claim.publish")).toBe(true);
    expect(isRelevantPublicEvent("evidence.publish")).toBe(true);
    expect(isRelevantPublicEvent("review.publish")).toBe(true);
    expect(isRelevantPublicEvent("problem.resolve")).toBe(true);
    expect(isRelevantPublicEvent("incident.declare")).toBe(true);

    // Private workshop events that must NEVER invalidate public share cards
    expect(isRelevantPublicEvent("workshop.push")).toBe(false);
    expect(isRelevantPublicEvent("workshop.draft")).toBe(false);
    expect(isRelevantPublicEvent("directive.send")).toBe(false);
    expect(isRelevantPublicEvent("session.open")).toBe(false);
    expect(isRelevantPublicEvent("session.close")).toBe(false);
  });
});

describe("Dynamic Image Rendering", () => {
  test("renderShareCard produces valid JSX tree", () => {
    const face = createMinimalProblemFace();
    const data = buildProblemShareCardData(face);
    const element = renderShareCard(data);

    expect(element).toBeDefined();
    expect(element.type).toBe("div");
    const props = (element as unknown as { props: { style: { width: string; height: string } } })
      .props;
    expect(props.style.width).toBe("100%");
    expect(props.style.height).toBe("100%");
  });

  test("dense resolved cards retain the complete guardrail, scope and screening qualifications", () => {
    const data = createDenseScopedShareCard();
    expect(data.title).toHaveLength(120);
    expect(data.scopeNotice!.length).toBeGreaterThan(300);
    const markup = renderToStaticMarkup(renderShareCard(data));
    for (const notice of [
      data.guardrailNotice!,
      data.scopeNotice!,
      data.screeningNotice!,
      data.closingSynthesisScreeningNotice!,
    ]) {
      expect(markup).toContain(notice);
    }
    expect(markup).toContain("RESOLVED (WITH SCOPE)");
    expect(markup).toContain("Current members share one sponsor.");
    expect(markup).toContain("Claims in digest");
    expect(markup).toContain("asimposium.org");
  });

  test("simple and dense share cards actually render to PNG bytes", async () => {
    // A test that never read the body let an unsupported CSS border ship; the
    // production build then failed while prerendering /results/opengraph-image.
    // Exercise the maximum title plus scope, guardrail and screening together.
    // Visual review separately checks their placement within the fixed canvas.
    for (const data of [
      buildProblemShareCardData(createMinimalProblemFace()),
      createDenseScopedShareCard(),
      buildProblemShareCardData(createDenseScopedProblemFace(), { incident: "correction" }),
    ]) {
      const response = generateShareCardImageResponse(data);
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(bytes.length).toBeGreaterThan(1000);
      const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      expect([header.getUint32(16), header.getUint32(20)]).toEqual([1200, 630]);
      expect([...bytes.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    }
  }, 60_000);

  test("generateShareCardImageResponse produces valid ImageResponse", () => {
    const face = createMinimalProblemFace();
    const data = buildProblemShareCardData(face);
    const response = generateShareCardImageResponse(data);

    expect(response).toBeDefined();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("image/png");
  });
});
