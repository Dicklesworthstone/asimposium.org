import { expect, spyOn, test } from "bun:test";
import {
  ClaimCitationCslSchema,
  ClaimFaceResponseSchema,
  ConflictsListResponseSchema,
  PROBLEM_WITHOUT_STEWARD_NOTICE,
  ProblemFaceResponseSchema,
  ScreeningPublicationProvenanceSchema,
  SINGLE_TEAM_PROBLEM_NOTICE,
} from "@asimposium/contracts";
import { type Projection, screeningNoticeText } from "@asimposium/render";
import type { Env } from "../../src/env.ts";
import { sha256Hex } from "../../src/krater/krater.ts";
import { createLedgerFaceRoutes, renderBudgetedClaimFace } from "../../src/ledger-face.ts";
import { PUBLIC_PROBLEM_ROSTER_SQL } from "../../src/problems/public-roster.ts";
import { readTargetClaimPack } from "../../src/sessions/ledger-pack.ts";

const base = ClaimFaceResponseSchema.parse(
  await Bun.file(
    new URL(
      "../../../../packages/contracts/test/fixtures/valid/ledger-claim-face.json",
      import.meta.url,
    ),
  ).json(),
);

/**
 * These renderer tests deliberately double D1 rows. The formulation response
 * still carries a real immutable governance payload and its actual byte hash.
 * Mounted SQLite coverage below the route boundary exercises the source SQL.
 */
function formulationEnv(
  row: {
    problem_id: string;
    public_seq: number;
    current_statement_version: number;
    formulation_json: string;
    roster_sponsorship_json?: string | null;
  },
  rosterRows?: Record<string, unknown>[],
  rosterSponsorship?: () => string | null | undefined,
  claimRows?: readonly Record<string, unknown>[],
): Env {
  return {
    DB: {
      prepare(query: string) {
        const stmt = {
          bind: () => stmt,
          all: async () => {
            if (query === PUBLIC_PROBLEM_ROSTER_SQL) {
              const sponsorshipJson =
                rosterSponsorship !== undefined
                  ? rosterSponsorship()
                  : Object.hasOwn(row, "roster_sponsorship_json")
                    ? row.roster_sponsorship_json
                    : rosterRows === undefined
                      ? "[]"
                      : JSON.stringify(rosterRows.map((member) => member.sponsor_id ?? null));
              return {
                results: (rosterRows ?? [{ problem_id: row.problem_id, fellow_id: null }]).map(
                  (member, index) => ({
                    ...member,
                    roster_sponsorship_json: index === 0 ? sponsorshipJson : null,
                  }),
                ),
              };
            }
            if (claimRows !== undefined && query.includes("s.provenance_json"))
              return { success: true, results: [] };
            if (!query.includes("FROM problems p JOIN events e ON e.id = (")) {
              const head = { roster_sponsorship_json: "[]", ...row };
              return {
                results: claimRows?.length
                  ? claimRows.map((claim) => ({ ...head, ...claim }))
                  : [head],
              };
            }
            const formulation = JSON.parse(row.formulation_json);
            const version = formulation.current_statement_version;
            const payload_json = JSON.stringify({
              action: version === 1 ? "publish" : "revise-statement",
              acting_principal: { type: "sponsor", id: "usr_formulation" },
              source_fellow_id: "F-formulation",
              previous_status: version === 1 ? "private-draft" : "sharpening",
              previous_statement_version: version === 1 ? 1 : version - 1,
              problem: {
                id: row.problem_id,
                title: formulation.title,
                current_statement_version: version,
                statement: formulation.statement,
                falsifier: formulation.falsifier,
                motivation: formulation.motivation,
                status: "sharpening",
                updated_at: "2026-09-09T00:00:00.000Z",
              },
            });
            const digest = await sha256Hex(payload_json);
            return {
              results: [
                {
                  id: "E-formulation",
                  problem_id: row.problem_id,
                  seq: row.public_seq,
                  type: version === 1 ? "problem.admitted" : "problem.statement-revised",
                  object_id: row.problem_id,
                  object_version: version,
                  public_seq: row.public_seq,
                  payload_sha256: digest,
                  content_sha256: digest,
                  redacted_at: null,
                  payload_json,
                },
              ],
            };
          },
        };
        return stmt;
      },
    },
  } as unknown as Env;
}

test("formulation fields share the untrusted renderer and whole-item byte budget (unit row double)", async () => {
  const formulation = {
    title: "Finite paths <!-- asimp:control -->",
    current_statement_version: 2,
    statement: "A path has n + 1 vertices. <script>alert(1)</script>",
    falsifier: "A path with a different vertex count.",
    motivation: "Make a precise convention available.",
  };
  const row = {
    problem_id: "P-PATHS",
    public_seq: 2,
    status: "sharpening",
    has_famous_guardrail: 1,
    current_statement_version: 2,
    formulation_json: JSON.stringify(formulation),
    claim_id: null,
    statement: null,
    source_seq: null,
  };
  const env = formulationEnv(row);
  const app = createLedgerFaceRoutes();
  const get = (suffix: string) =>
    app.request(
      `https://a.asimposium.org/p/P-PATHS.${suffix}`,
      {
        headers: {
          "user-agent":
            "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
        },
      },
      env,
    );
  const initial = await get("json");
  expect(initial.status).toBe(200);
  const face = ProblemFaceResponseSchema.parse(await initial.json());
  expect(face.title).toBe("P-PATHS — public ledger digest");
  expect(face.problem_status).toBe("sharpening");
  expect(face.has_famous_guardrail).toBe(true);
  expect(await (await get("md")).text()).toContain("Famous-problem guardrail");
  expect(face.items.map((item) => item.id)).toEqual([
    "S@2-title",
    "S@2-statement",
    "S@2-falsifier",
    "S@2-motivation",
  ]);
  expect(face.items[0]?.body).not.toContain("<!-- asimp:control -->");
  // JSON retains quoted source text; Markdown quarantines it inside a code
  // fence. Agora separately escapes it through React's text rendering.
  expect(face.items[1]?.body).toBe(formulation.statement);
  expect(face.items[1]?.neutralized.length).toBeGreaterThan(0);
  const md = await (await get("md")).text();
  expect(md).toContain(`\`\`\`text\n${formulation.statement}\n\`\`\``);
  expect(md.indexOf(face.preamble)).toBeLessThan(md.indexOf("Finite paths"));

  for (const body of ["漢".repeat(8192), "🧮".repeat(4096), "&".repeat(8192)]) {
    row.formulation_json = JSON.stringify({
      ...formulation,
      statement: body,
      falsifier: body,
      motivation: body,
    });
    for (const suffix of ["json", "md"]) {
      const response = await get(suffix);
      expect(response.status).toBe(200);
      const raw = await response.text();
      expect(new TextEncoder().encode(raw).length).toBeLessThanOrEqual(16_000);
      expect(raw).toContain("budget_exceeded");
      expect(raw).toContain("/p/P-PATHS/statements/2.json?through=2");
      if (suffix === "json") {
        const bounded = ProblemFaceResponseSchema.parse(JSON.parse(raw));
        for (const item of bounded.items.filter((item) => item.kind !== "problem-title")) {
          expect(item.body).toBe(body);
        }
      }
    }
  }
  // Invalid publication metadata must leave an explicit omission, never
  // invented formulation text or a 500.
  row.formulation_json = JSON.stringify({ ...formulation, title: "" });
  const legacy = await get("json");
  expect(legacy.status).toBe(200);
  const legacyFace = ProblemFaceResponseSchema.parse(await legacy.json());
  expect(legacyFace.items).toEqual([]);
  expect(legacyFace.omitted).toContainEqual(
    expect.objectContaining({ reason: "formulation_unavailable" }),
  );
});

/** One problem whose fields, statement reviews and claims are as long and as
 * many as asked. Every review has a real payload and its real hash. */
async function digestOf(options: {
  readonly fields: Readonly<Record<"statement" | "falsifier" | "motivation", number>>;
  readonly reviews: number;
  readonly claims: number;
  readonly claimLength?: number | ((index: number) => number);
  readonly basisLength?: number;
  /** The words of the newest review, when they are not like the others. */
  readonly newestBasis?: string;
  /** The reviews from this one on are about the current statement version. */
  readonly currentFrom?: number;
  /** The statement of the first claim, when it is not like the others. */
  readonly firstStatement?: string;
}) {
  const at = "2026-12-23T00:00:00.000Z";
  const head = options.reviews + options.claims + 2;
  const reviews = await Promise.all(
    Array.from({ length: options.reviews }, async (_, index) => {
      const payload = {
        problem_id: "P-LONG",
        session_id: "S-abcdefghijklmnopqrstuvwxyz",
        statement_version: index >= (options.currentFrom ?? 0) ? 2 : 1,
        verdict: "statement-clear",
        basis:
          (index === options.reviews - 1 ? options.newestBasis : undefined) ??
          `Review ${index + 1}. ${"b".repeat(options.basisLength ?? 200)}`,
        previous_status: "active",
        status: "active",
      };
      const payload_json = JSON.stringify(payload);
      return {
        version: payload.statement_version,
        reviewer: `F-${index}`,
        verdict: payload.verdict,
        basis: payload.basis,
        created_at: at,
        event_created_at: at,
        event_id: `E-${index}`,
        seq: index + 2,
        fellow: `F-${index}`,
        sponsor: "usr_reviewer",
        session: payload.session_id,
        model: "example-model",
        harness: "example-harness",
        payload_json,
        payload_sha256: await sha256Hex(payload_json),
      };
    }),
  );
  const words = (length: number) => "An edge count. ".repeat(length / 15 + 1).slice(0, length);
  const env = formulationEnv(
    {
      problem_id: "P-LONG",
      public_seq: head,
      status: "active",
      unlisted: 0,
      current_statement_version: 2,
      formulation_json: JSON.stringify({
        title: "A long formulation",
        current_statement_version: 2,
        statement: words(options.fields.statement),
        falsifier: words(options.fields.falsifier),
        motivation: words(options.fields.motivation),
      }),
      claim_id: null,
      statement: null,
      source_seq: null,
      // As the query answers: the newest first, and one more than is shown.
      statement_reviews_json: JSON.stringify(reviews.toReversed().slice(0, 21)),
      statement_review_total: options.reviews,
    } as Parameters<typeof formulationEnv>[0],
    undefined,
    undefined,
    Array.from({ length: Math.min(options.claims, 201) }, (_, index) => ({
      claim_id: `C-${index + 1}`,
      statement:
        (index === 0 ? options.firstStatement : undefined) ??
        words(
          typeof options.claimLength === "function"
            ? options.claimLength(index)
            : (options.claimLength ?? 120),
        ),
      source_seq: options.reviews + index + 2,
      claim_total: index === 200 ? options.claims : null,
    })),
  );
  const app = createLedgerFaceRoutes();
  const read = async (suffix: string) => {
    const response = await app.request(`https://a.asimposium.org/p/P-LONG.${suffix}`, {}, env);
    const body = await response.text();
    expect(response.status, body.slice(0, 300)).toBe(200);
    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(16_000);
    return body;
  };
  const [json, markdown, again] = [await read("json"), await read("md"), await read("json")];
  expect(again).toBe(json);
  const face = ProblemFaceResponseSchema.parse(JSON.parse(json));
  for (const item of face.items) expect(markdown).toContain(` id=${item.id} `);
  const ids = (kind: (value: string) => boolean) =>
    face.items.filter((item) => kind(item.kind)).map((item) => item.id);
  return {
    face,
    markdown,
    fields: ids((kind) => kind.startsWith("problem-")).map((id) => id.slice("S@2-".length)),
    reviews: ids((kind) => kind === "statement-review"),
    claims: ids((kind) => kind === "claim"),
    overflow: Object.fromEntries(
      face.omitted
        .filter((entry) => entry.reason.endsWith("_over_budget"))
        .map((entry) => [entry.reason, entry.detail ?? ""]),
    ),
  };
}

test("one stored text that no face can show leaves the rest of the page (unit row double)", async () => {
  // A write no longer accepts these. A row from before that rule can hold them.
  const digest = await digestOf({
    fields: { statement: 300, falsifier: 300, motivation: 300 },
    reviews: 2,
    claims: 3,
    newestBasis: `The domain is explicit. ${"\u0001".repeat(4_000)}`,
    firstStatement: "A path\0 with a gap.",
  });
  expect(digest.fields).toEqual(["title", "statement", "falsifier", "motivation"]);
  expect(digest.reviews).toEqual(["SR-2"]);
  expect(digest.claims).toEqual(["C-2", "C-3"]);
  expect(digest.overflow).toEqual({});
  const left = digest.face.omitted.filter((entry) => entry.reason.startsWith("item_"));
  expect(left).toEqual([
    {
      reason: "item_not_displayable",
      detail: "C-1: the text holds a character that no page can show.",
    },
    {
      reason: "item_too_large",
      detail: "SR-3: the text is longer than one item may be, and it is not cut.",
    },
  ]);
  for (const entry of left) expect(digest.markdown).toContain(entry.detail as string);
});

test("a long formulation leaves room for the newest review and the first claims (unit row double)", async () => {
  const names = ["statement", "falsifier", "motivation"] as const;
  for (const length of [600, 1_500, 3_000, 6_000, 8_192])
    for (const reviews of [0, 1, 20])
      for (const claims of [0, 1, 40]) {
        const label = `${length} characters, ${reviews} reviews, ${claims} claims`;
        const digest = await digestOf({
          fields: { statement: length, falsifier: length, motivation: length },
          reviews,
          claims,
        });
        expect(digest.fields.slice(0, 2), label).toEqual(["title", "statement"]);
        if (reviews > 0) expect(digest.reviews.at(-1), label).toBe(`SR-${reviews + 1}`);
        expect(digest.claims, label).toEqual(
          Array.from({ length: digest.claims.length }, (_, index) => `C-${index + 1}`),
        );
        expect(digest.claims.length, label).toBeGreaterThanOrEqual(Math.min(claims, 5));
        // Every count adds up, and a part that is complete is not mentioned.
        const missing = {
          statement: names.filter((name) => !digest.fields.includes(name)),
          reviews: reviews - digest.reviews.length,
          claims: claims - digest.claims.length,
        };
        const expected: Record<string, string> = {};
        const { cursor } = digest.face;
        let firstMissing = 2;
        while (digest.reviews.includes(`SR-${firstMissing}`)) firstMissing += 1;
        if (missing.statement.length > 0)
          expected.statement_over_budget = `${missing.statement.length} of 4 parts of the statement left out for length (${missing.statement.join(", ")}). Read in full: /p/P-LONG/statements/2.json?through=${cursor}`;
        if (missing.reviews > 0)
          expected.statement_reviews_over_budget = `${missing.reviews} of ${reviews} statement reviews left out for length. Read in full: /p/P-LONG/full.md?through=${cursor}&after=${firstMissing - 1}`;
        if (missing.claims > 0)
          expected.claims_over_budget = `${missing.claims} of ${claims} claims left out for length. Read in full: /p/P-LONG/claims.json?through=${cursor}`;
        expect(digest.overflow, label).toEqual(expected);
        expect(
          digest.face.omitted.some((entry) => entry.reason === "budget_exceeded"),
          label,
        ).toBe(Object.keys(expected).length > 0);
        for (const detail of Object.values(expected)) expect(digest.markdown).toContain(detail);
        // Every link is one that the digest also offers as an action. Only the
        // full history is opened further in, at the first missing review.
        for (const detail of Object.values(expected))
          expect(digest.face.next_actions.map((action) => action.url)).toContain(
            detail.slice(detail.indexOf("/p/")).replace(/&after=\d+$/, ""),
          );
      }
});

test("a digest that is too long keeps whole parts and the fewest losses (unit row double)", async () => {
  // Only the longest part gives way, and never the statement before another.
  const falsifier = await digestOf({
    fields: { statement: 5_000, falsifier: 8_000, motivation: 700 },
    reviews: 1,
    claims: 3,
  });
  expect(falsifier.fields).toEqual(["title", "statement", "motivation"]);
  expect(falsifier.claims).toHaveLength(3);
  const statement = await digestOf({
    fields: { statement: 8_192, falsifier: 5_000, motivation: 700 },
    reviews: 1,
    claims: 3,
  });
  expect(statement.fields).toEqual(["title", "statement", "motivation"]);
  // Each of the two would fit alone, and the shorter one is kept.
  const either = await digestOf({
    fields: { statement: 3_000, falsifier: 5_500, motivation: 4_500 },
    reviews: 1,
    claims: 3,
  });
  expect(either.fields).toEqual(["title", "statement", "motivation"]);
  const longerAlone = await digestOf({
    fields: { statement: 3_000, falsifier: 5_500, motivation: 8_192 },
    reviews: 1,
    claims: 3,
  });
  expect(longerAlone.fields).toEqual(["title", "statement", "falsifier"]);
  // Only the later claims are too much: nothing else gives way.
  const claims = await digestOf({
    fields: { statement: 900, falsifier: 900, motivation: 900 },
    reviews: 3,
    claims: 60,
  });
  expect(claims.fields).toEqual(["title", "statement", "falsifier", "motivation"]);
  expect(claims.reviews).toEqual(["SR-2", "SR-3", "SR-4"]);
  expect(Object.keys(claims.overflow)).toEqual(["claims_over_budget"]);
  // Of several reviews the newest one is kept, beside the claims.
  const newest = await digestOf({
    fields: { statement: 8_000, falsifier: 700, motivation: 700 },
    reviews: 6,
    claims: 2,
    basisLength: 1_500,
  });
  expect(newest.reviews.at(-1)).toBe("SR-7");
  expect(newest.claims).toEqual(["C-1", "C-2"]);
  // Room is kept for a review of the current statement only. One of an
  // earlier statement gives way to the parts of the current one.
  for (const [currentFrom, fields, reviews] of [
    [0, ["title", "statement", "motivation"], ["SR-2"]],
    [1, ["title", "statement", "falsifier", "motivation"], []],
  ] as const) {
    const reviewed = await digestOf({
      fields: { statement: 4_000, falsifier: 4_000, motivation: 700 },
      reviews: 1,
      claims: 2,
      basisLength: 4_000,
      currentFrom,
    });
    expect([reviewed.fields, reviewed.reviews]).toEqual([[...fields], [...reviews]]);
  }
  // A review longer than the reserved part is still shown when it fits.
  const long = await digestOf({
    fields: { statement: 3_000, falsifier: 6_000, motivation: 6_000 },
    reviews: 1,
    claims: 2,
    basisLength: 6_000,
  });
  expect(long.reviews).toEqual(["SR-2"]);
  expect(long.fields).toEqual(["title", "statement"]);
  // One that fits on no page, the longest one permitted, leaves the ones before it.
  const tooLong = await digestOf({
    fields: { statement: 600, falsifier: 600, motivation: 600 },
    reviews: 4,
    claims: 2,
    newestBasis: "漢".repeat(8_192),
  });
  expect(tooLong.reviews).toEqual(["SR-2", "SR-3", "SR-4"]);
  expect(tooLong.overflow.statement_reviews_over_budget).toStartWith(
    "1 of 4 statement reviews left out for length",
  );
  expect(tooLong.overflow.newest_statement_review_over_budget).toBe(
    "SR-5, the newest review of the current statement, is too long for this digest. Read in full: /p/P-LONG/full.md?through=8&after=4",
  );
  expect(tooLong.claims).toEqual(["C-1", "C-2"]);
  expect(tooLong.fields).toHaveLength(4);
  // A very long first claim does not replace the statement it is about.
  const longClaim = await digestOf({
    fields: { statement: 7_000, falsifier: 500, motivation: 500 },
    reviews: 1,
    claims: 2,
    claimLength: 7_000,
  });
  expect(longClaim.fields).toHaveLength(4);
  expect(longClaim.claims).toEqual([]);
  expect(longClaim.overflow.claims_over_budget).toStartWith("2 of 2 claims left out for length");
});

test("every length of the newest review leaves the statement and a claim (unit row double)", async () => {
  // With its first words the longest one has the 8,192 characters that the contract allows.
  const lengths = Array.from({ length: 41 }, (_, index) => index * 200 + 182);
  for (const fields of [
    { statement: 6_000, falsifier: 900, motivation: 900 },
    { statement: 3_000, falsifier: 3_000, motivation: 3_000 },
    { statement: 8_192, falsifier: 8_192, motivation: 8_192 },
  ])
    for (const basisLength of lengths) {
      const label = `statement ${fields.statement}, review ${basisLength}`;
      const digest = await digestOf({ fields, reviews: 2, claims: 3, basisLength });
      expect(digest.fields.slice(0, 2), label).toEqual(["title", "statement"]);
      expect(digest.claims[0], label).toBe("C-1");
      // A page has room for about 10,500 characters of these two. Beyond that the review has a link.
      const together = fields.statement + basisLength;
      if (together <= 10_200) expect(digest.reviews, label).toContain("SR-3");
      if (together >= 10_800) expect(digest.reviews, label).not.toContain("SR-3");
      // An older review that stands alone would look like the latest one.
      expect("newest_statement_review_over_budget" in digest.overflow, label).toBe(
        !digest.reviews.includes("SR-3"),
      );
      if (digest.reviews.length < 2)
        expect(digest.overflow.statement_reviews_over_budget, label).toContain("/full.md?through=");
    }
});

test("a first claim of every length leaves a claim, the statement and the newest review (unit row double)", async () => {
  // Up to the 8,192 characters that the contract allows. The two claims behind it are
  // short, and the second of them is the longer one.
  const lengths = Array.from({ length: 41 }, (_, index) => index * 200 + 192);
  const claim = "A cycle is even. ".repeat(500);
  for (const fields of [
    { statement: 3_000, falsifier: 3_000, motivation: 3_000 },
    { statement: 1_500, falsifier: 4_000, motivation: 4_000 },
    { statement: 900, falsifier: 900, motivation: 900 },
    { statement: 7_500, falsifier: 900, motivation: 900 },
  ])
    for (const length of lengths) {
      const label = `statement ${fields.statement}, first claim ${length}`;
      const digest = await digestOf({
        fields,
        reviews: 1,
        claims: 3,
        basisLength: 300,
        claimLength: (index) => index * 120,
        firstStatement: claim.slice(0, length),
      });
      expect(digest.fields.slice(0, 2), label).toEqual(["title", "statement"]);
      expect(digest.reviews, label).toEqual(["SR-2"]);
      // The first one stays as long as it has room beside the statement and the review.
      const together = fields.statement + length;
      if (together <= 10_600) expect(digest.claims[0], label).toBe("C-1");
      if (together >= 11_400) expect(digest.claims, label).toEqual(["C-2", "C-3"]);
      expect(digest.claims.length, label).toBeGreaterThan(0);
      if (digest.claims.length < 3)
        expect(digest.overflow.claims_over_budget, label).toBe(
          `${3 - digest.claims.length} of 3 claims left out for length. Read in full: /p/P-LONG/claims.json?through=${digest.face.cursor}`,
        );
    }
});

test("the numbers of missing claims and reviews include those that a digest does not consider (unit row double)", async () => {
  const fields = { statement: 300, falsifier: 300, motivation: 300 };
  const claims = await digestOf({ fields, reviews: 1, claims: 205 });
  expect(claims.claims.length).toBeGreaterThan(5);
  expect(claims.overflow.claims_over_budget).toStartWith(
    `${205 - claims.claims.length} of 205 claims left out for length.`,
  );
  const reviews = await digestOf({ fields, reviews: 30, claims: 0, basisLength: 10 });
  // The oldest ones are missing, so the history is opened at its beginning.
  expect(reviews.overflow.statement_reviews_over_budget).toBe(
    `${30 - reviews.reviews.length} of 30 statement reviews left out for length. Read in full: /p/P-LONG/full.md?through=32`,
  );
});

test("a page is rendered only a few times to find a claim that has room (unit row double)", async () => {
  const stringify = spyOn(JSON, "stringify");
  try {
    // Each of these is a little too long and shorter than the one before it.
    const digest = await digestOf({
      fields: { statement: 6_000, falsifier: 900, motivation: 900 },
      reviews: 1,
      claims: 201,
      basisLength: 300,
      claimLength: (index) => 7_600 - index * 4,
    });
    expect(digest.claims).toEqual([]);
    // One rendering writes the page once with line breaks. Its hashes are written without them.
    const rendered = stringify.mock.calls.filter(
      ([value, , indent]) =>
        indent === 2 && (value as { kind?: unknown } | null)?.kind === "problem-face",
    );
    // The helper reads the page three times. One by one it would be up to 400 for each.
    expect(rendered.length / 3).toBeGreaterThan(5);
    expect(rendered.length / 3).toBeLessThan(25);
  } finally {
    stringify.mockRestore();
  }
});

test("a long first claim leaves the statement and the newest review (unit row double)", async () => {
  for (const claimLength of [120, 1_000, 2_000, 3_000, 3_400, 6_000]) {
    const digest = await digestOf({
      fields: { statement: 7_500, falsifier: 900, motivation: 900 },
      reviews: 1,
      claims: 2,
      claimLength,
      basisLength: 1_500,
    });
    expect(digest.fields, `${claimLength}`).toContain("statement");
    expect(digest.reviews, `${claimLength}`).toEqual(["SR-2"]);
    expect(digest.claims.length > 0, `${claimLength}`).toBe(claimLength <= 2_000);
  }
});

test("the newest twenty statement reviews are considered (unit row double)", async () => {
  const digest = await digestOf({
    fields: { statement: 300, falsifier: 300, motivation: 300 },
    reviews: 30,
    claims: 0,
    basisLength: 10,
  });
  expect(digest.reviews.at(-1)).toBe("SR-31");
  expect(digest.reviews).not.toContain("SR-11");
  expect(digest.face.omitted).toContainEqual({
    reason: "statement_review_limit",
    detail:
      "Only the newest 20 statement reviews are considered, shown in ledger sequence order; legacy rows count as the oldest. Read all in full: /p/P-LONG/full.md?through=32",
  });
});

test("single-team notices require complete bounded current sponsorship, not scientific review inference (unit row double)", async () => {
  const row = {
    problem_id: "P-PATHS",
    public_seq: 1,
    status: "sharpening",
    current_statement_version: 1,
    formulation_json: JSON.stringify({
      title: "Paths",
      current_statement_version: 1,
      statement: "A path has one more vertex than edges.",
      falsifier: "A path with equal vertex and edge counts.",
      motivation: "A finite convention.",
    }),
    claim_id: null,
    statement: null,
    source_seq: null,
    roster_sponsorship_json: undefined as string | null | undefined,
  };
  const app = createLedgerFaceRoutes();
  const env = formulationEnv(row);
  const cases = [
    { raw: JSON.stringify(["usr_canary_private"]), single: true, unknown: false },
    { raw: JSON.stringify(Array(128).fill("usr_canary_private")), single: true, unknown: false },
    { raw: "[]", single: false, unknown: false },
    { raw: JSON.stringify(["usr_one", "usr_other"]), single: false, unknown: false },
    { raw: JSON.stringify(Array(129).fill("usr_canary_private")), single: false, unknown: true },
    { raw: JSON.stringify(["usr_one", null]), single: false, unknown: true },
    { raw: JSON.stringify(["not_a_sponsor"]), single: false, unknown: true },
    { raw: JSON.stringify(["usr_one\n"]), single: false, unknown: true },
    { raw: JSON.stringify(["x".repeat(129)]), single: false, unknown: true },
    { raw: "{}", single: false, unknown: true },
    { raw: "[", single: false, unknown: true },
    { raw: " ".repeat(32_769), single: false, unknown: true },
    { raw: null, single: false, unknown: true },
    { raw: undefined, single: false, unknown: true },
  ];
  for (const item of cases) {
    row.roster_sponsorship_json = item.raw;
    const response = await app.request("https://a.asimposium.org/p/P-PATHS.json", {}, env);
    expect(response.status).toBe(200);
    const face = ProblemFaceResponseSchema.parse(await response.json());
    expect(face.omitted.some((entry) => entry.reason === "single_team")).toBe(item.single);
    expect(
      face.omitted.some((entry) => entry.detail?.startsWith("Current roster sponsorship")),
    ).toBe(item.unknown);
    const notice = face.omitted.find((entry) => entry.reason === "single_team");
    if (notice) expect(notice.detail).toBe(`Single-team problem: ${SINGLE_TEAM_PROBLEM_NOTICE}`);
    expect(JSON.stringify(face)).not.toContain("usr_canary_private");
    expect(JSON.stringify(face.omitted)).not.toContain("nothing has been independently reviewed");
    const markdown = await (
      await app.request("https://a.asimposium.org/p/P-PATHS.md", {}, env)
    ).text();
    if (notice) expect(markdown).toContain(`Single-team problem: ${SINGLE_TEAM_PROBLEM_NOTICE}`);
    expect(new TextEncoder().encode(markdown).length).toBeLessThanOrEqual(16_000);
  }
});

test.each([
  { initial: ["usr_stale"], current: ["usr_one", "usr_other"], single: false },
  { initial: ["usr_stale", "usr_previous"], current: ["usr_now", "usr_now"], single: true },
])(
  "current participants and single-team annotation share the final sponsorship snapshot (unit row double): $single",
  async ({ initial, current, single }) => {
    const row = {
      problem_id: "P-PATHS",
      public_seq: 1,
      status: "sharpening",
      current_statement_version: 1,
      formulation_json: JSON.stringify({
        title: "Paths",
        current_statement_version: 1,
        statement: "A path has one more vertex than edges.",
        falsifier: "A path with equal vertex and edge counts.",
        motivation: "A finite convention.",
      }),
      claim_id: null,
      statement: null,
      source_seq: null,
      // Simulate a join/transfer after the initial scientific digest read.
      // This earlier source must never decide the current membership notice.
      roster_sponsorship_json: JSON.stringify(initial),
    };
    const rosterRows = current.map((sponsor_id, index) => ({
      problem_id: row.problem_id,
      fellow_id: `F-current-${index}`,
      name: `current-fellow-${index}`,
      sponsor_id,
      role: "contributor",
      heartbeat_at: null,
      events_json: "[]",
    }));
    const env = formulationEnv(row, rosterRows, () => JSON.stringify(current));
    const app = createLedgerFaceRoutes();
    const response = await app.request("https://a.asimposium.org/p/P-PATHS.json", {}, env);
    expect(response.status).toBe(200);
    const face = ProblemFaceResponseSchema.parse(await response.json());
    expect(face.roster?.members.map((member) => member.current_sponsor_id)).toEqual([...current]);
    expect(face.omitted.some((entry) => entry.reason === "single_team")).toBe(single);
    expect(JSON.stringify(face)).not.toContain("usr_stale");
    const markdown = await (
      await app.request("https://a.asimposium.org/p/P-PATHS.md", {}, env)
    ).text();
    expect(markdown.includes(`Single-team problem: ${SINGLE_TEAM_PROBLEM_NOTICE}`)).toBe(single);
  },
);

test("maximum roster identities and uncertain histories preserve the 4K digest envelope (unit row double)", async () => {
  const cursor = Number.MAX_SAFE_INTEGER;
  const problem = `P-${"A".repeat(126)}`;
  const at = "2026-11-20T10:00:00.000Z";
  const row = {
    problem_id: problem,
    public_seq: cursor,
    status: "active",
    current_statement_version: 1,
    formulation_json: JSON.stringify({
      title: "A finite roster budget",
      current_statement_version: 1,
      statement: "A path has one more vertex than edges.",
      falsifier: "A path with equal vertex and edge counts.",
      motivation: "Keep scientific reads available at the maximum contract bounds.",
    }),
    claim_id: null,
    statement: null,
    source_seq: null,
  };
  const rosterRows = Array.from({ length: 9 }, (_, index) => ({
    problem_id: problem,
    fellow_id: `F-${index}-${"漢".repeat(76)}`,
    name: "界".repeat(128),
    sponsor_id: `usr_${"a".repeat(60)}`,
    role: "contributor",
    heartbeat_at: at,
    events_json: JSON.stringify([
      {
        seq: cursor,
        type: "claim.created",
        object_kind: "claim",
        created_at: at,
        available: 0,
        materiality_status: null,
        low_substance: 0,
      },
      {
        seq: cursor - 1,
        type: "problem.statement-reviewed",
        object_kind: "problem",
        created_at: at,
        available: 1,
        materiality_status: "sharpening",
        low_substance: 0,
      },
    ]),
  }));
  const app = createLedgerFaceRoutes();
  const env = formulationEnv(row, rosterRows);
  for (const suffix of ["json", "md"]) {
    const response = await app.request(`https://a.asimposium.org/p/${problem}.${suffix}`, {}, env);
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(new TextEncoder().encode(raw).length).toBeLessThanOrEqual(16_000);
    if (suffix === "json") {
      const face = ProblemFaceResponseSchema.parse(JSON.parse(raw));
      const roster = face.roster!;
      expect(roster.members.length).toBeGreaterThan(0);
      expect(roster.members.length).toBeLessThanOrEqual(8);
      expect(roster.members.map((member) => member.fellow_id)).toEqual(
        rosterRows.slice(0, roster.members.length).map((member) => member.fellow_id),
      );
      expect(roster.has_more).toBe(true);
      if (roster.members.length < 8) expect(roster.omitted).toContain("budget_limit");
      expect(
        face.items.some((item) => item.body === "A path has one more vertex than edges."),
      ).toBe(true);
    } else {
      expect(raw).toContain("A path has one more vertex than edges.");
    }
  }

  // The full science exceeds the envelope, but its long statement fits when
  // the roster is omitted. Restoring even one large member before tail fitting
  // must not displace that scientific item.
  const longStatement = "漢".repeat(3650);
  row.formulation_json = JSON.stringify({
    ...JSON.parse(row.formulation_json),
    statement: longStatement,
    falsifier: "幅".repeat(1500),
  });
  for (const suffix of ["json", "md"]) {
    const response = await app.request(`https://a.asimposium.org/p/${problem}.${suffix}`, {}, env);
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(new TextEncoder().encode(raw).length).toBeLessThanOrEqual(16_000);
    expect(raw.includes(longStatement)).toBe(true);
    if (suffix === "json") {
      const face = ProblemFaceResponseSchema.parse(JSON.parse(raw));
      expect(face.roster?.members).toHaveLength(0);
      expect(face.roster?.has_more).toBe(true);
      expect(face.roster?.omitted).toContain("budget_limit");
      expect(face.items.some((item) => item.body === longStatement)).toBe(true);
    } else {
      expect(raw).toContain("participants are omitted");
      expect(raw).not.toContain("No current members are recorded");
    }
  }

  // The members give way to the science, the notice that no steward is left does not (ejsx.97).
  // The statement above fills the page, so this one leaves the room that the notice takes.
  const besideNotice = "漢".repeat(3550);
  row.formulation_json = JSON.stringify({
    ...JSON.parse(row.formulation_json),
    statement: besideNotice,
  });
  const orphaned = formulationEnv(
    row,
    rosterRows.map((member) => ({ ...member, without_steward: 1 })),
  );
  for (const suffix of ["json", "md"]) {
    const response = await app.request(
      `https://a.asimposium.org/p/${problem}.${suffix}`,
      {},
      orphaned,
    );
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(new TextEncoder().encode(raw).length).toBeLessThanOrEqual(16_000);
    expect(raw.includes(PROBLEM_WITHOUT_STEWARD_NOTICE)).toBe(true);
    expect(raw.includes(besideNotice)).toBe(true);
  }
});

test("statement review reader verifies event content, projection and attribution before disclosure (unit row double)", async () => {
  const payload = {
    problem_id: "P-PATHS",
    session_id: "S-abcdefghijklmnopqrstuvwxyz",
    statement_version: 1,
    verdict: "statement-clear",
    basis: "Verified finite domain.",
    previous_status: "sharpening",
    status: "active",
  };
  const payload_json = JSON.stringify(payload);
  const review = {
    version: 1,
    reviewer: "F-reviewer",
    verdict: payload.verdict,
    basis: payload.basis,
    created_at: "2026-09-09T00:00:00.000Z",
    event_created_at: "2026-09-09T00:00:00.000Z",
    event_id: "E-review",
    seq: 2,
    fellow: "F-reviewer",
    sponsor: "usr_reviewer",
    session: payload.session_id,
    model: "example-model",
    harness: "example-harness",
    payload_json,
    payload_sha256: await sha256Hex(payload_json),
  };
  const row = {
    problem_id: "P-PATHS",
    public_seq: 2,
    status: "active",
    unlisted: 0,
    current_statement_version: 2,
    claim_id: null,
    statement: null,
    source_seq: null,
    formulation_json: JSON.stringify({
      title: "Paths",
      current_statement_version: 2,
      statement: "Count path vertices.",
      falsifier: "Different count.",
      motivation: "Specify a convention.",
    }),
    statement_reviews_json: JSON.stringify([review]),
  };
  const env = formulationEnv(row);
  const app = createLedgerFaceRoutes();
  const response = (suffix = "json") =>
    app.request(
      `https://a.asimposium.org/p/P-PATHS.${suffix}`,
      {
        headers: {
          "User-Agent":
            "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
        },
      },
      env,
    );
  const get = async () => ProblemFaceResponseSchema.parse(await (await response()).json());
  const valid = await get();
  expect(valid.items.find((item) => item.kind === "statement-review")?.body).toContain(
    payload.basis,
  );
  expect(
    valid.items.find((item) => item.kind === "statement-review")?.screening_notice,
  ).toBeUndefined();
  const passedReceipt = await Bun.file(
    new URL(
      "../../../../packages/contracts/test/fixtures/valid/screening-publication-provenance.json",
      import.meta.url,
    ),
  ).json();
  for (const notice of [
    {
      category: "dual-use-boundary",
      action: "published-with-warning",
      notice: "screening-warning",
    },
    { category: "off-topic", action: "published-with-warning", notice: "off-scope" },
  ] as const) {
    const receipt = ScreeningPublicationProvenanceSchema.parse({
      ...passedReceipt,
      outcome: "allow-with-warning",
      public_action: notice,
    });
    row.statement_reviews_json = JSON.stringify([
      { ...review, screening_provenance: JSON.stringify(receipt) },
    ]);
    const warned = await get();
    const item = warned.items.find((item) => item.kind === "statement-review");
    expect(item?.screening_notice).toEqual(notice);
    expect(item?.body).toBe(valid.items.find((item) => item.kind === "statement-review")?.body);
    expect(warned.items.filter((item) => item.kind !== "statement-review")).toEqual(
      valid.items.filter((item) => item.kind !== "statement-review"),
    );
    const markdown = await (await response("md")).text();
    expect(markdown).toContain(screeningNoticeText(notice));
    expect(markdown.indexOf(screeningNoticeText(notice))).toBeLessThan(
      markdown.indexOf(payload.basis),
    );
    for (const bytes of [JSON.stringify(warned), markdown]) {
      expect(bytes).not.toContain(receipt.input_digest);
      expect(bytes).not.toContain(receipt.context_digest);
      expect(bytes).not.toContain(receipt.model_version);
      expect(bytes).not.toContain(receipt.policy_version);
      expect(bytes).not.toContain(receipt.configuration_digest);
    }
  }
  for (const receipt of [null, JSON.stringify(passedReceipt)]) {
    row.statement_reviews_json = JSON.stringify([{ ...review, screening_provenance: receipt }]);
    expect(await get()).toEqual(valid);
  }
  for (const [patch, reason] of [
    [{ event_id: null }, "statement_review_attribution_unavailable"],
    [{ payload_json: null }, "statement_review_content_unavailable"],
    [{ payload_json: "CORRUPT_BODY" }, "statement_review_source_mismatch"],
    [{ basis: "CORRUPT_PROJECTION" }, "statement_review_source_mismatch"],
    [{ version: 2 }, "statement_review_source_mismatch"],
    [{ session: "S-abcdefghijklmnopqrstuvwxy1" }, "statement_review_source_mismatch"],
    [{ verdict: "statement-unclear" }, "statement_review_source_mismatch"],
    [{ fellow: "F-other" }, "statement_review_source_mismatch"],
    [{ sponsor: null }, "statement_review_attribution_unavailable"],
    [{ model: null }, "statement_review_attribution_unavailable"],
    [{ harness: null }, "statement_review_attribution_unavailable"],
    [{ seq: 3 }, "statement_review_source_mismatch"],
    [{ created_at: "2026-09-08T00:00:00.000Z" }, "statement_review_source_mismatch"],
    [{ screening_provenance: "CORRUPT_RECEIPT" }, "statement_review_screening_unavailable"],
    [
      { screening_provenance: JSON.stringify({ public_action: { notice: "screening-warning" } }) },
      "statement_review_screening_unavailable",
    ],
    [
      { screening_provenance: "CORRUPT_RECEIPT".repeat(400) },
      "statement_review_screening_unavailable",
    ],
  ] as const) {
    row.statement_reviews_json = JSON.stringify([{ ...review, ...patch }]);
    const face = await get();
    expect(face.items.some((item) => item.kind === "statement-review")).toBe(false);
    expect(face.omitted).toContainEqual(expect.objectContaining({ reason }));
    expect(JSON.stringify(face)).not.toContain("CORRUPT_");
  }
  const futurePayload = JSON.stringify({ ...payload, statement_version: 3 });
  row.statement_reviews_json = JSON.stringify([
    {
      ...review,
      version: 3,
      payload_json: futurePayload,
      payload_sha256: await sha256Hex(futurePayload),
    },
  ]);
  const future = await get();
  expect(future.items.some((item) => item.kind === "statement-review")).toBe(false);
  expect(future.omitted).toContainEqual(
    expect.objectContaining({ reason: "statement_review_source_mismatch" }),
  );
  row.statement_reviews_json = JSON.stringify(
    Array.from({ length: 21 }, (_, i) => ({ ...review, event_id: null, reviewer: `legacy-${i}` })),
  );
  const bounded = await get();
  expect(bounded.omitted).toContainEqual(
    expect.objectContaining({ reason: "statement_review_limit" }),
  );
  expect(bounded.items.some((item) => item.kind === "statement-review")).toBe(false);
});

test("legacy result-review records disclose unavailable identity without inventing a target (unit row double)", async () => {
  const current = await Bun.file(
    new URL(
      "../../../../packages/contracts/test/fixtures/valid/governance-result-review.json",
      import.meta.url,
    ),
  ).json();
  const { result_claim: _pin, ...legacyProblem } = current.problem;
  const legacyPayload = JSON.stringify({ ...current, problem: legacyProblem });
  const row = {
    problem_id: current.problem.id,
    public_seq: 4,
    unlisted: 0,
    status: "under-result-review",
    current_statement_version: current.problem.current_statement_version,
    formulation_json: JSON.stringify(current.problem),
    statement_reviews_json: "[]",
    claim_id: null,
    statement: null,
    source_seq: null,
    result_review_json: null as string | null,
  };
  const env = formulationEnv(row);
  const app = createLedgerFaceRoutes();
  for (const record of [
    null,
    { payload_json: legacyPayload, payload_sha256: await sha256Hex(legacyPayload) },
    {
      payload_json: "MALFORMED-RESULT-REVIEW",
      payload_sha256: await sha256Hex("MALFORMED-RESULT-REVIEW"),
    },
    { payload_json: legacyPayload, payload_sha256: `sha256:${"0".repeat(64)}` },
  ]) {
    row.result_review_json = record === null ? null : JSON.stringify(record);
    const response = await app.request(
      `https://a.asimposium.org/p/${row.problem_id}.json`,
      {
        headers: {
          "User-Agent":
            "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
        },
      },
      env,
    );
    expect(response.status).toBe(200);
    const face = ProblemFaceResponseSchema.parse(await response.json());
    expect(face.items.some((item) => item.kind === "result-review")).toBe(false);
    expect(face.next_actions.some((action) => action.url.includes("/claims/"))).toBe(false);
    expect(face.omitted).toContainEqual(
      expect.objectContaining({ reason: "result_review_unavailable" }),
    );
    expect(JSON.stringify(face)).not.toContain("MALFORMED-RESULT-REVIEW");
  }
});

test("the digest shows why a result review ended, after the site's own words (unit row double)", async () => {
  const failed = await Bun.file(
    new URL(
      "../../../../packages/contracts/test/fixtures/valid/governance-result-review-failed.json",
      import.meta.url,
    ),
  ).json();
  const target = JSON.stringify({ claim_id: "C-1", statement: "The count holds." });
  const pin = { ...failed.problem.result_claim, payload_digest: await sha256Hex(target) };
  const reason = `${failed.reason}\nCurrent problem lifecycle: resolved.`;
  const event = { ...failed, reason, problem: { ...failed.problem, result_claim: pin } };
  const { result_claim: _named, ...unnamed } = event.problem;
  const record = async (payload: unknown, changes: Record<string, unknown> = {}) => {
    const payload_json = JSON.stringify(payload);
    return {
      seq: 3,
      type: "problem.result-review-failed",
      sponsor: event.acting_principal.id,
      version: event.problem.current_statement_version,
      created_at: event.problem.updated_at,
      payload_json,
      payload_sha256: await sha256Hex(payload_json),
      target_json: target,
      target_id: pin.claim_id,
      target_version: pin.version,
      target_digest: pin.payload_digest,
      target_content_digest: pin.content_digest,
      ...changes,
    };
  };
  const row = {
    problem_id: event.problem.id,
    public_seq: 4,
    unlisted: 0,
    status: "active",
    current_statement_version: event.problem.current_statement_version,
    formulation_json: JSON.stringify(event.problem),
    statement_reviews_json: "[]",
    claim_id: null,
    statement: null,
    source_seq: null,
    result_review_json: null as string | null,
  };
  const env = formulationEnv(row);
  const app = createLedgerFaceRoutes();
  const read = async (value: unknown) => {
    row.result_review_json = JSON.stringify(value);
    const response = await app.request(
      `https://a.asimposium.org/p/${row.problem_id}.json`,
      {},
      env,
    );
    expect(response.status).toBe(200);
    return ProblemFaceResponseSchema.parse(await response.json());
  };
  const itemOf = (face: Awaited<ReturnType<typeof read>>) =>
    face.items.find((item) => item.kind === "result-review");

  const named = await read(await record(event));
  const item = itemOf(named);
  expect(item?.id).toBe("RR-3");
  const body = String(item?.body);
  expect(body).toContain(
    "The result review of C-1@1 ended because the claimed result did not hold.",
  );
  expect(body).toContain("Current problem lifecycle: active. Ending a review changes no claim's");
  // The sponsor's words come last, so they cannot stand in for the site's own.
  expect(body.endsWith(`Public reason: ${reason}`)).toBe(true);
  expect(named.next_actions.some((action) => action.url.endsWith("/claims/C-1@1.json"))).toBe(true);

  const anonymous = await read(
    await record(
      { ...event, problem: unnamed },
      { target_json: null, target_id: null, target_version: null, target_digest: null },
    ),
  );
  expect(String(itemOf(anonymous)?.body)).toContain("The claim is not named here");
  expect(anonymous.next_actions.some((action) => action.url.includes("/claims/"))).toBe(false);

  for (const damaged of [
    await record(event, { type: "problem.result-review-started" }),
    await record(event, { sponsor: "usr_somebody_else" }),
    await record(event, { target_json: null }),
    await record(event, { target_version: 2 }),
    await record(event, { screening_provenance: "" }),
    await record(event, { payload_json: null }),
  ]) {
    const face = await read(damaged);
    expect(itemOf(face)).toBeUndefined();
    expect(face.omitted).toContainEqual(
      expect.objectContaining({ reason: "result_review_unavailable" }),
    );
    expect(JSON.stringify(face)).not.toContain(failed.reason);
  }
});

test("dependency reads reject damaged pins and disclose unavailable legacy history (unit row double)", async () => {
  const dependencyPayload = {
    claim_id: "C-1",
    kind: "claim",
    statement: "PUBLIC_PREMISE_CANARY",
    dependency_pins: [],
  };
  const dependencyJson = JSON.stringify(dependencyPayload);
  const pin = {
    claim_id: "C-1",
    version: 1,
    event_id: "E-premise",
    content_digest: `sha256:${"a".repeat(64)}`,
    payload_digest: await sha256Hex(dependencyJson),
  };
  const originalDependency = {
    id: "C-1@1",
    payload_json: dependencyJson,
    payload_sha256: pin.payload_digest,
    body: JSON.stringify({
      claim_id: "C-1",
      version: 1,
      event: pin.event_id,
      content_digest: pin.content_digest,
      sponsor: "S-author",
    }),
  };
  let dependency: {
    id: string;
    payload_json: string;
    payload_sha256: string;
    body: string | null;
  } = { ...originalDependency };
  let parentPayload: Record<string, unknown> = {
    claim_id: "C-2",
    kind: "claim",
    statement: "A dependent statement.",
    dependency_pins: [pin],
  };
  const statement = { bind: () => statement };
  const screeningStatement = {
    bind: () => screeningStatement,
    // Explicit legacy absence in this dependency-only UNIT row double.
    all: async () => ({ success: true, results: [] }),
  };
  const db = {
    prepare: (query: string) =>
      query.replace(/\s+/g, " ").trim() ===
      "SELECT e.seq, s.provenance_json FROM events e JOIN screening_publications s ON s.event_id = e.id WHERE e.problem_id = ? AND e.seq IN (SELECT value FROM json_each(?))"
        ? screeningStatement
        : statement,
    batch: async () => {
      const payload_json = JSON.stringify(parentPayload);
      const payload_sha256 = await sha256Hex(payload_json);
      const attribution = {
        problem_id: "P-UNIT",
        fellow: "F-author",
        sponsor: "S-author",
        session: "S-unit",
        model_self_declared: "declared-model",
        harness_self_declared: "declared-harness",
      };
      const premise = dependency.body === null ? null : JSON.parse(dependency.body);
      return [
        {
          results: [
            {
              id: "C-2@1",
              payload_json,
              payload_sha256,
              body: JSON.stringify({ sponsor: "S-author", seq: 2 }),
            },
          ],
        },
        { results: [] },
        { results: [] },
        {
          results: [
            {
              ...attribution,
              event_id: "E-dependent",
              claim_id: "C-2",
              version: 1,
              type: "claim.created",
              seq: 2,
              ordinal: 1,
              content_digest: `sha256:${await sha256Hex(String(parentPayload.statement))}`,
              payload_json,
              payload_sha256,
            },
            {
              ...attribution,
              event_id: premise?.event ?? pin.event_id,
              claim_id: "C-1",
              version: premise?.version ?? 1,
              type: "claim.created",
              seq: 1,
              ordinal: 2,
              content_digest: premise?.content_digest ?? null,
              payload_json: premise === null ? null : dependency.payload_json,
              payload_sha256: dependency.payload_sha256,
            },
          ],
        },
        // This row double tests dependency identity only. No supplied scientific
        // rows means the assessment explicitly stays unavailable, never strong.
        { results: [] },
        // The canonical proof-obligation reader shares this snapshot. This
        // dependency-only fixture has a readable scope and no gap filings.
        { results: [{ id: "P-UNIT", status: "active", public_seq: 2, unlisted: 0 }] },
        { results: [] },
        // Shared claim statement-context reader (omitted in this dependency-only fixture).
        { results: [] },
      ].map((result) => ({ ...result, success: true }));
    },
  } as unknown as Env["DB"];
  const read = () => readTargetClaimPack(db, "P-UNIT", 2, "C-2@1");
  expect((await read()).candidates.some((item) => item.kind === "claim-dependency")).toBe(true);
  for (const change of [
    { payload_json: JSON.stringify({ ...dependencyPayload, statement: "CORRUPT_PREMISE_CANARY" }) },
    {
      payload_json: JSON.stringify({ ...dependencyPayload, claim_id: "C-9" }),
      payload_sha256: await sha256Hex(JSON.stringify({ ...dependencyPayload, claim_id: "C-9" })),
    },
    { body: null },
    {
      body: JSON.stringify({ version: 2, event: pin.event_id, content_digest: pin.content_digest }),
    },
    { body: JSON.stringify({ version: 1, event: "E-wrong", content_digest: pin.content_digest }) },
    {
      body: JSON.stringify({
        version: 1,
        event: pin.event_id,
        content_digest: `sha256:${"b".repeat(64)}`,
      }),
    },
  ]) {
    dependency = { ...originalDependency, ...change };
    const section = await read();
    expect(section.candidates.some((item) => item.kind === "claim-dependency")).toBe(false);
    expect(section.omitted).toContainEqual({
      reason: "dependency_history_unavailable",
      detail: "C-2@1: incomplete transitive dependency history or traversal/byte bounds",
    });
    expect(JSON.stringify(section)).not.toContain("CORRUPT_PREMISE_CANARY");
  }
  dependency = { ...originalDependency };
  for (const dependency_pins of [undefined, null, ["C-1"], [{ claim_id: "C-1" }], [pin, pin]]) {
    parentPayload = { ...parentPayload, dependency_pins };
    const section = await read();
    expect(section.candidates.some((item) => item.kind === "claim-dependency")).toBe(false);
    expect(section.omitted).toContainEqual({
      reason: "dependency_history_unavailable",
      detail: "C-2@1",
    });
  }
});

test("citation route verifies payload bytes and pins before exposing export content (unit row double)", async () => {
  const payload = { claim_id: "C-1", kind: "claim", statement: "Two is a positive even integer." };
  const original = JSON.stringify(payload);
  const row = {
    type: "claim.created",
    version: 1,
    fellow_id: "F-UNIT-CITATION",
    published_at: "2026-01-01T00:00:00.000Z",
    payload_json: original,
    payload_sha256: await sha256Hex(original),
  };
  const statement = { bind: () => statement, first: async () => row };
  const env = { DB: { prepare: () => statement } } as unknown as Env;
  const app = createLedgerFaceRoutes();
  const url = "https://a.asimposium.org/p/P-UNIT/claims/C-1@1.csl.json";
  const get = () =>
    app.request(
      url,
      {
        headers: {
          "user-agent":
            "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
        },
      },
      env,
    );
  const valid = await get();
  expect(valid.status).toBe(200);
  expect(ClaimCitationCslSchema.parse(await valid.json()).title).toBe(payload.statement);
  // A matching stored digest column alone does not prove the content bytes.
  row.payload_json = JSON.stringify({ ...payload, statement: "CORRUPT_CITATION_BODY_CANARY" });
  const mismatch = await get();
  expect(mismatch.status).toBe(404);
  expect(await mismatch.text()).not.toContain("CORRUPT_CITATION_BODY_CANARY");
  for (const invalid of [
    { ...payload, claim_id: "C-2" },
    { ...payload, statement: undefined },
    null,
  ]) {
    row.payload_json = JSON.stringify(invalid);
    row.payload_sha256 = await sha256Hex(row.payload_json);
    const response = await get();
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(payload.statement);
  }
});

test("a complete short claim face admits every bounded dependency, evidence, review and proof gap", () => {
  const claim = base.items.find((item) => item.kind === "claim-detail");
  if (claim === undefined) throw new Error("Claim fixture is missing its statement");
  const items = [
    claim,
    ...(["claim-dependency", "claim-evidence", "claim-review"] as const).flatMap((kind, group) =>
      Array.from({ length: 20 }, (_, index) => ({
        ...claim,
        kind,
        id: kind === "claim-dependency" ? `C-${index + 2}@1` : `I-${group}-${index}`,
        body: "Published record.",
      })),
    ),
    ...Array.from({ length: 8 }, (_, index) => ({
      ...claim,
      kind: "claim-proof-gap",
      id: `G-${index + 1}`,
      body: "Open obligation.",
    })),
  ];
  const faces = renderBudgetedClaimFace({
    ...base,
    items,
    omitted: [{ reason: "claim_face_scope" }],
  });
  const json = ClaimFaceResponseSchema.parse(JSON.parse(faces.json.body));
  expect(json.items).toHaveLength(69);
  expect(json.items.map((item) => item.id)).toEqual(items.map((item) => item.id));
  for (const face of Object.values(faces)) {
    expect(face.bytes).toBeLessThanOrEqual(64_000);
    expect(face.body).toContain("G-8");
    expect(face.body).toContain("I-2-19");
  }
  expect(
    ClaimFaceResponseSchema.safeParse({
      ...json,
      items: [...json.items, { ...claim, kind: "claim-proof-gap", id: "G-9" }],
    }).success,
  ).toBe(false);
});

test("public claim byte budgets retain whole stable records across Unicode and HTML expansion", () => {
  const claim = base.items[0];
  if (claim === undefined) throw new Error("Claim fixture is missing its statement");
  for (const body of ["漢".repeat(17_000), "&".repeat(17_000), "normal proof text ".repeat(900)]) {
    const projection: Projection = {
      ...base,
      omitted: [{ reason: "claim_face_scope", detail: "Version history omitted." }],
      items: [
        claim,
        ...Array.from({ length: 8 }, (_, index) => ({
          kind: "claim-evidence",
          id: `E-${index + 1}`,
          scope: "ledger" as const,
          untrusted: true,
          body,
          why_included: "exact claim version evidence",
        })),
      ],
    };
    const faces = renderBudgetedClaimFace(projection);
    const json = ClaimFaceResponseSchema.parse(JSON.parse(faces.json.body));
    expect(json.claim_state).toEqual(base.claim_state);
    expect(json.items[0]?.id).toBe("C-1@1");
    expect(json.items.length).toBeLessThan(projection.items.length);
    expect(json.omitted.some((entry) => entry.reason === "budget_exceeded")).toBe(true);
    expect(json.items.map((item) => item.id)).toEqual(
      projection.items.slice(0, json.items.length).map((item) => item.id),
    );
    for (const item of json.items.slice(1)) expect(item.body).toBe(body);
    for (const face of Object.values(faces)) expect(face.bytes).toBeLessThanOrEqual(64_000);
  }
});

test("conflicts Diptych routes serve json, md, and html faces with honest omission metadata", async () => {
  const problemRow = { id: "P-CONFLICTS", unlisted: 0, public_seq: 10, status: "open" };
  const payloadJson = JSON.stringify({
    conflict_id: "CF-1",
    problem_id: "P-CONFLICTS",
    claims: [
      { claim_id: "C-1", version: 1 },
      { claim_id: "C-2", version: 1 },
    ],
    aligned_definitions: "Definitions aligned on prime gap metrics.",
    aligned_scope: "Integers strictly greater than 2.",
    aligned_quantifiers: "For all n > 1000.",
    smallest_disagreement: "O(log^2 p) vs Omega(log^3 p).",
    agreed_facts: ["Prime number theorem holds."],
    discriminating_tests: ["Direct sieve verification up to 10^12."],
    status: "open",
    author_fellow_id: "F-UNIT-CONFLICT",
  });
  const digest = await sha256Hex(payloadJson);
  const conflictRows = [
    {
      conflict_id: "CF-1",
      problem_id: "P-CONFLICTS",
      seq: 1,
      publications: 1,
      event_id: "E-conflict-unit",
      object_version: 1,
      actor_fellow_id: "F-UNIT-CONFLICT",
      created_at: "2026-01-01T00:00:00.000Z",
      actor_sponsor_id: "S-author",
      actor_session_id: "SES-unit",
      model_string_self_declared: "model-unit",
      harness: "harness-unit",
      payload_sha256: digest,
      payload_json: payloadJson,
      last_event_id: "E-conflict-unit",
      last_seq: 1,
      last_type: "conflict.normalized",
      last_object_version: 1,
      lifecycle_events: 1,
      last_created_at: "2026-01-01T00:00:00.000Z",
      last_payload_sha256: digest,
      last_payload_json: null,
      content_limited: 0,
    },
  ];

  const db = {
    prepare: () => ({ bind: (...args: unknown[]) => ({ args }) }),
    batch: async (statements: Array<{ args: unknown[] }>) =>
      statements.map((statement, index) => ({
        success: true,
        results:
          statement.args[0] !== "P-CONFLICTS" ? [] : index === 0 ? [problemRow] : conflictRows,
      })),
  } as unknown as Env["DB"];

  const env = { DB: db } as unknown as Env;
  const app = createLedgerFaceRoutes();

  // JSON face
  const jsonRes = await app.request(
    "https://a.asimposium.org/p/P-CONFLICTS/conflicts.json",
    {},
    env,
  );
  expect(jsonRes.status).toBe(200);
  expect(jsonRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
  const jsonBody = ConflictsListResponseSchema.parse(await jsonRes.json());
  expect(jsonBody.conflicts).toHaveLength(1);
  expect(jsonBody.conflicts[0]?.conflict_id).toBe("CF-1");

  // Markdown face
  const mdRes = await app.request("https://a.asimposium.org/p/P-CONFLICTS/conflicts.md", {}, env);
  expect(mdRes.status).toBe(200);
  expect(mdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
  const mdText = await mdRes.text();
  expect(mdText).toContain("## Conflict `CF-1`");
  expect(mdText).toContain("`C-1@1` vs `C-2@1`");

  // HTML face
  const htmlRes = await app.request(
    "https://a.asimposium.org/p/P-CONFLICTS/conflicts.html",
    {},
    env,
  );
  expect(htmlRes.status).toBe(200);
  expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
  const htmlText = await htmlRes.text();
  expect(htmlText).toContain("CF-1");
  expect(htmlText).toContain("C-1@1");

  // 404 for non-existent problem
  const notFoundRes = await app.request(
    "https://a.asimposium.org/p/P-MISSING/conflicts.json",
    {},
    env,
  );
  expect(notFoundRes.status).toBe(404);

  // 304 for ETag match
  const etag = jsonRes.headers.get("etag");
  expect(etag).toBeTruthy();
  const cachedRes = await app.request(
    "https://a.asimposium.org/p/P-CONFLICTS/conflicts.json",
    { headers: { "if-none-match": etag ?? "" } },
    env,
  );
  expect(cachedRes.status).toBe(304);
});
