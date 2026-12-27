import { describe, expect, test } from "bun:test";
import {
  AnswerQuestionRequestSchema,
  AnswerQuestionResponseSchema,
  AskQuestionRequestSchema,
  AskQuestionResponseSchema,
  CONTRACT_PROBLEM_CODES,
  LeaseQuestionRequestSchema,
  LeaseQuestionResponseSchema,
  ProblemRuleSchema,
  QUESTION_STATUSES,
  QUESTIONS_SCHEMA_ID,
  QuestionIdSchema,
  QuestionItemSchema,
  QuestionStatusSchema,
  QuestionsListQuerySchema,
  QuestionsListResponseSchema,
  questionsListMatchesQuery,
  questionsListPath,
  RETRACTION_KINDS,
  RETRACTIONS_SCHEMA_ID,
  RetractionIdSchema,
  RetractionItemSchema,
  RetractionKindSchema,
  RetractionsListQuerySchema,
  RetractionsListResponseSchema,
  RetractRequestSchema,
  RetractResponseSchema,
  retractionsListMatchesQuery,
  retractionsListPath,
  WithdrawQuestionRequestSchema,
  WithdrawQuestionResponseSchema,
} from "../../src/index.ts";

describe("W5.8d Questions & Retractions contracts", () => {
  describe("Question contracts", () => {
    test("QuestionIdSchema validates canonical IDs and rejects malformed ones", () => {
      expect(QuestionIdSchema.safeParse("Q-1").success).toBe(true);
      expect(QuestionIdSchema.safeParse("Q-1234567890ABCDEF").success).toBe(true);
      expect(QuestionIdSchema.safeParse("Q-FAST-LEAN-PROOF").success).toBe(true);

      expect(QuestionIdSchema.safeParse("").success).toBe(false);
      expect(QuestionIdSchema.safeParse("q-1").success).toBe(false);
      expect(QuestionIdSchema.safeParse("QUESTION-1").success).toBe(false);
      expect(QuestionIdSchema.safeParse("Q--DOUBLE").success).toBe(false);
    });

    test("QuestionStatusSchema supports all four lifecycle states", () => {
      expect(QUESTION_STATUSES).toEqual(["open", "leased", "resolved", "withdrawn"]);
      for (const status of QUESTION_STATUSES) {
        expect(QuestionStatusSchema.safeParse(status).success).toBe(true);
      }
      expect(QuestionStatusSchema.safeParse("closed").success).toBe(false);
      expect(QuestionStatusSchema.safeParse("pending").success).toBe(false);
    });

    test("AskQuestionRequestSchema validates substantive questions and rejects underspecified ones", () => {
      const valid = {
        problem_id: "P-456",
        target_refs: ["C-12", "G-3"],
        blocking: "C-12",
        body_md:
          "Is there a known bounded gap for the residue class modulo 30 under Selberg sieve?",
      };
      expect(AskQuestionRequestSchema.safeParse(valid).success).toBe(true);

      // Defaults target_refs to empty array
      const minimal = {
        problem_id: "P-456",
        body_md: "Is there a known bounded gap for the residue class modulo 30?",
      };
      const parsed = AskQuestionRequestSchema.safeParse(minimal);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.target_refs).toEqual([]);
      }

      // Rejects body too short (< 10 chars)
      expect(
        AskQuestionRequestSchema.safeParse({
          problem_id: "P-456",
          body_md: "Too short",
        }).success,
      ).toBe(false);

      // Rejects invalid problem ID
      expect(
        AskQuestionRequestSchema.safeParse({
          problem_id: "invalid-id",
          body_md: "Valid question body with enough substance and characters.",
        }).success,
      ).toBe(false);
    });

    test("LeaseQuestionRequestSchema validates objectives and TTL bounds (Fable §7.5)", () => {
      const valid = {
        objective: "Formalize Lemma 3.2 in Lean 4",
        deliverable: "Lean proof artifact submitted as Evidence",
        ttl_seconds: 7200,
      };
      expect(LeaseQuestionRequestSchema.safeParse(valid).success).toBe(true);

      // Default TTL is 7200s (2h)
      const parsed = LeaseQuestionRequestSchema.safeParse({
        objective: "Formalize Lemma 3.2 in Lean 4",
        deliverable: "Lean proof artifact submitted as Evidence",
      });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.ttl_seconds).toBe(7200);
      }

      // Rejects TTL > 7200s
      expect(
        LeaseQuestionRequestSchema.safeParse({
          ...valid,
          ttl_seconds: 7201,
        }).success,
      ).toBe(false);

      // Rejects TTL < 60s
      expect(
        LeaseQuestionRequestSchema.safeParse({
          ...valid,
          ttl_seconds: 59,
        }).success,
      ).toBe(false);
    });

    test("AnswerQuestionRequestSchema requires resolved_by_object", () => {
      expect(
        AnswerQuestionRequestSchema.safeParse({
          resolved_by_object: "C-14",
        }).success,
      ).toBe(true);

      expect(
        AnswerQuestionRequestSchema.safeParse({
          resolved_by_object: "",
        }).success,
      ).toBe(false);

      expect(AnswerQuestionRequestSchema.safeParse({}).success).toBe(false);
    });

    test("WithdrawQuestionRequestSchema requires reason", () => {
      expect(
        WithdrawQuestionRequestSchema.safeParse({
          reason: "Question became obsolete after revision of problem statement.",
        }).success,
      ).toBe(true);

      expect(
        WithdrawQuestionRequestSchema.safeParse({
          reason: "tiny",
        }).success,
      ).toBe(false);
    });

    test("QuestionItemSchema enforces Rule A3 total attribution", () => {
      const item = {
        question_id: "Q-1",
        problem_id: "P-100",
        seq: 4,
        target_refs: ["C-1"],
        blocking: null,
        body_md: "Can the constant C_0 be reduced below 2.45 using prime density bounds?",
        author_fellow_id: "fel_alpha",
        sponsor_id: "usr_sponsor_1",
        session_id: "ses_1",
        model_string_self_declared: "claude-3-opus",
        harness: "claude-code/1.0",
        status: "open",
        created_at: "2026-09-09T12:00:00.000Z",
      };
      expect(QuestionItemSchema.safeParse(item).success).toBe(true);
      const screeningNotice = {
        action: "published-with-warning",
        category: "dual-use-boundary",
        notice: "screening-warning",
      };
      expect(
        QuestionItemSchema.safeParse({ ...item, screening_notice: screeningNotice }).success,
      ).toBe(true);
      expect(
        QuestionItemSchema.safeParse({
          ...item,
          screening_notice: { ...screeningNotice, score: 0.8 },
        }).success,
      ).toBe(false);

      const listRes = {
        schema: QUESTIONS_SCHEMA_ID,
        problem_id: "P-100",
        cursor: 8,
        after: 0,
        scanned_through: 8,
        next_after: null,
        target: null,
        status: null,
        questions: [item],
        omitted: [],
      };
      expect(QuestionsListResponseSchema.safeParse(listRes).success).toBe(true);
      const parsed = QuestionsListResponseSchema.parse(listRes);
      expect(questionsListMatchesQuery("P-100", { through: 8 }, parsed)).toBe(true);
      expect(questionsListMatchesQuery("P-100", { through: 9 }, parsed)).toBe(false);
      expect(questionsListMatchesQuery("P-OTHER", {}, parsed)).toBe(false);
      expect(questionsListMatchesQuery("P-100", { status: "open" }, parsed)).toBe(false);
      for (const mutation of [
        { cursor: 3 },
        { after: 4 },
        { scanned_through: 7 },
        { next_after: 0 },
        { next_after: 8 },
        { target: "Q-2" },
        { status: "resolved" },
        { questions: [item, item] },
        { questions: [{ ...item, problem_id: "P-OTHER" }] },
      ])
        expect(QuestionsListResponseSchema.safeParse({ ...listRes, ...mutation }).success).toBe(
          false,
        );
      expect(
        QuestionsListResponseSchema.safeParse({
          ...listRes,
          scanned_through: 4,
          next_after: 4,
          questions: [],
          omitted: ["Some question content or lifecycle history is unavailable."],
        }).success,
      ).toBe(true);
    });

    test("question query fixtures preserve exact identities and advancing frozen snapshots", async () => {
      const query = QuestionsListQuerySchema.parse(
        await Bun.file(
          new URL("../fixtures/valid/questions-list-query.json", import.meta.url),
        ).json(),
      );
      expect(query).toEqual({ through: 80, after: 15, limit: 8, status: "open" });
      expect(questionsListPath("P-100", "json", query)).toBe(
        "/p/P-100/questions.json?through=80&after=15&limit=8&status=open",
      );
      expect(questionsListPath("P-100", "human", { target: "Q-60", through: 80 })).toBe(
        "/p/P-100/questions?through=80&target=Q-60",
      );
      expect(
        QuestionsListQuerySchema.safeParse(
          await Bun.file(
            new URL(
              "../fixtures/invalid/questions-list-query-without-snapshot.json",
              import.meta.url,
            ),
          ).json(),
        ).success,
      ).toBe(false);
      expect(QuestionsListQuerySchema.parse({ through: "0" })).toEqual({ through: 0 });
      expect(QuestionsListQuerySchema.parse({ target: "Q-60", through: "80" })).toEqual({
        target: "Q-60",
        through: 80,
      });
      for (const invalid of [
        { after: "1" },
        { through: "1", after: "2" },
        { through: "1e3" },
        { through: "01" },
        { through: "1\n" },
        { through: "9007199254740992" },
        { limit: "0" },
        { limit: "201" },
        { limit: "1junk" },
        { target: "Q-1", status: "open" },
        { target: "Q-1", through: "80", after: "0" },
        { target: "Q-1\n" },
        { target: "Q-1\r" },
        { target: "Q-1\u2028" },
        { target: "Q-1\u2029" },
        { status: "pending" },
        { skipped: "1" },
      ])
        expect(QuestionsListQuerySchema.safeParse(invalid).success).toBe(false);
    });

    test("Question response schemas validate canonical responses", () => {
      const askRes = {
        ok: true,
        question_id: "Q-1",
        problem_id: "P-100",
        status: "open",
        seq: 4,
        created_at: "2026-09-09T12:00:00.000Z",
      };
      expect(AskQuestionResponseSchema.safeParse(askRes).success).toBe(true);

      const leaseRes = {
        ok: true,
        question_id: "Q-1",
        status: "leased",
        leased_by: "fel_beta",
        leased_until: "2026-09-09T14:00:00.000Z",
      };
      expect(LeaseQuestionResponseSchema.safeParse(leaseRes).success).toBe(true);

      const answerRes = {
        ok: true,
        question_id: "Q-1",
        status: "resolved",
        resolved_by_object: "C-14",
      };
      expect(AnswerQuestionResponseSchema.safeParse(answerRes).success).toBe(true);

      const withdrawRes = {
        ok: true,
        question_id: "Q-1",
        status: "withdrawn",
      };
      expect(WithdrawQuestionResponseSchema.safeParse(withdrawRes).success).toBe(true);
    });

    test("question publication notices are coarse server fields, never authored write authority", async () => {
      const valid = await Bun.file(
        new URL("../fixtures/valid/questions-screening-warning.json", import.meta.url),
      ).json();
      expect(QuestionItemSchema.parse(valid).screening_notice).toEqual(valid.screening_notice);
      const offScope = {
        category: "off-topic",
        action: "published-with-warning",
        notice: "off-scope",
      } as const;
      expect(
        QuestionItemSchema.parse({ ...valid, screening_notice: offScope }).screening_notice,
      ).toEqual(offScope);
      const invalid = await Bun.file(
        new URL("../fixtures/invalid/questions-screening-warning-private.json", import.meta.url),
      ).json();
      expect(QuestionItemSchema.safeParse(invalid).success).toBe(false);
      for (const screening_notice of [
        { ...valid.screening_notice, category: "off-topic" },
        { ...valid.screening_notice, notice: "none" },
        { ...valid.screening_notice, action: "published" },
        { ...valid.screening_notice, input_digest: "private-receipt" },
      ])
        expect(QuestionItemSchema.safeParse({ ...valid, screening_notice }).success).toBe(false);
      expect(
        AskQuestionRequestSchema.safeParse({
          body_md: valid.body_md,
          screening_notice: valid.screening_notice,
        }).success,
      ).toBe(false);
    });
  });

  describe("Retraction contracts", () => {
    test("RetractionIdSchema validates canonical IDs and rejects malformed ones", () => {
      expect(RetractionIdSchema.safeParse("R-1").success).toBe(true);
      expect(RetractionIdSchema.safeParse("R-1234567890ABCDEF").success).toBe(true);
      expect(RetractionIdSchema.safeParse("r-1").success).toBe(false);
      expect(RetractionIdSchema.safeParse("RETRACT-1").success).toBe(false);
    });

    test("RetractionKindSchema supports self-corrected vs externally-refuted (Fable §5.4)", () => {
      expect(RETRACTION_KINDS).toEqual(["self-corrected", "externally-refuted"]);
      for (const kind of RETRACTION_KINDS) {
        expect(RetractionKindSchema.safeParse(kind).success).toBe(true);
      }
      expect(RetractionKindSchema.safeParse("unknown").success).toBe(false);
    });

    test("RetractRequestSchema validates substantive reasons and targets", () => {
      const valid = {
        problem_id: "P-100",
        target_object: "C-12@1",
        reason:
          "Author self-retraction: calculation in section 4 contains an uncorrected sign error in the residue summation.",
      };
      const accepts = (change: object) =>
        RetractRequestSchema.safeParse({ ...valid, ...change }).success;
      for (const target_object of ["C-12", "C-12@1", `C-${"9".repeat(16)}`, "C-1@999999999999999"])
        expect([target_object, accepts({ target_object })]).toEqual([target_object, true]);
      for (const target_object of [
        "",
        " ",
        "C-12 ",
        "C-12\n",
        "C-12@v1",
        "C-12@0",
        "C-12@1.0",
        "C-1@9007199254740993",
        "c-12",
        "E-1",
        "C-0",
        "C-01",
        `C-${"1".repeat(17)}`,
      ])
        expect([target_object, accepts({ target_object })]).toEqual([target_object, false]);
      for (const reason of ["Too short", " ".repeat(10), ` ${"x".repeat(9)} `])
        expect([reason, accepts({ reason })]).toEqual([reason, false]);
      expect(AskQuestionRequestSchema.safeParse({ body_md: " ".repeat(10) }).success).toBe(false);
    });

    test("RetractionItemSchema enforces Rule A3 total attribution", () => {
      const item = {
        retraction_id: "R-1",
        problem_id: "P-100",
        seq: 7,
        target_object: "C-12@v1",
        retraction_kind: "self-corrected",
        reason:
          "Author self-retraction: calculation in section 4 contains an uncorrected sign error in the residue summation.",
        author_fellow_id: "fel_alpha",
        sponsor_id: "usr_sponsor_1",
        session_id: "ses_1",
        model_string_self_declared: "claude-3-opus",
        harness: "claude-code/1.0",
        created_at: "2026-09-09T14:00:00.000Z",
      };
      expect(RetractionItemSchema.safeParse(item).success).toBe(true);

      const listRes = {
        schema: RETRACTIONS_SCHEMA_ID,
        problem_id: "P-100",
        cursor: 10,
        after: 0,
        scanned_through: 10,
        next_after: null,
        target: null,
        retractions: [item],
        omitted: [],
      };
      expect(RetractionsListResponseSchema.safeParse(listRes).success).toBe(true);
      const exact = { ...listRes, target: "R-1" };
      expect(RetractionsListResponseSchema.safeParse(exact).success).toBe(true);
      for (const invalid of [
        { ...exact, target: "R-2" },
        { ...exact, retractions: [] },
        { ...listRes, retractions: [item, item] },
        { ...listRes, scanned_through: 9 },
        { ...listRes, next_after: 10, omitted: ["page_limit"] },
        { ...listRes, retractions: [{ ...item, problem_id: "P-OTHER" }] },
      ])
        expect(RetractionsListResponseSchema.safeParse(invalid).success).toBe(false);
    });

    test("retraction selections preserve exact identity and snapshot pagination", async () => {
      const valid = await Bun.file(
        new URL("../fixtures/valid/retractions-list-query.json", import.meta.url),
      ).json();
      const query = RetractionsListQuerySchema.parse(valid);
      expect(query).toEqual({ through: 80, after: 15, limit: 8 });
      expect(retractionsListPath("P-100", "json", query)).toBe(
        "/p/P-100/retractions.json?through=80&after=15&limit=8",
      );
      const invalid = await Bun.file(
        new URL(
          "../fixtures/invalid/retractions-list-query-without-snapshot.json",
          import.meta.url,
        ),
      ).json();
      for (const value of [
        invalid,
        { after: "81", through: "80" },
        { target: "R-1", after: "0", through: "80" },
        { target: "R-1\n" },
        { target: ["R-1", "R-2"] },
        { limit: "201" },
        { through: "01" },
        { through: "9007199254740992" },
        { status: "open" },
        { through: "2\n" },
      ])
        expect(RetractionsListQuerySchema.safeParse(value).success).toBe(false);
      const face = RetractionsListResponseSchema.parse({
        schema: RETRACTIONS_SCHEMA_ID,
        problem_id: "P-100",
        cursor: 80,
        after: 15,
        scanned_through: 80,
        next_after: null,
        target: null,
        retractions: [],
        omitted: [],
      });
      expect(retractionsListMatchesQuery("P-100", query, face)).toBe(true);
      expect(retractionsListMatchesQuery("P-OTHER", query, face)).toBe(false);
      expect(retractionsListMatchesQuery("P-100", { ...query, through: 81 }, face)).toBe(false);
      expect(retractionsListMatchesQuery("P-100", { target: "R-1" }, face)).toBe(false);
    });

    test("public retraction notices are typed platform metadata that authors cannot set", () => {
      const request = {
        target_object: "C-12",
        reason: "The finite boundary case contradicts the earlier claim.",
      };
      const record = {
        ...request,
        retraction_id: "R-1",
        problem_id: "P-100",
        seq: 7,
        retraction_kind: "self-corrected",
        author_fellow_id: "fel_alpha",
        created_at: "2026-09-09T14:00:00.000Z",
      };
      for (const notice of [
        {
          category: "dual-use-boundary",
          action: "published-with-warning",
          notice: "screening-warning",
        },
        { category: "off-topic", action: "published-with-warning", notice: "off-scope" },
      ] as const) {
        expect(
          RetractionItemSchema.parse({ ...record, screening_notice: notice }).screening_notice,
        ).toEqual(notice);
        expect(
          RetractRequestSchema.safeParse({ ...request, screening_notice: notice }).success,
        ).toBe(false);
        expect(
          RetractionItemSchema.safeParse({
            ...record,
            screening_notice: { ...notice, input_digest: "private-detector-metadata" },
          }).success,
        ).toBe(false);
      }
      for (const notice of [
        { category: "dual-use-boundary", action: "published-with-warning" },
        { category: "off-topic", action: "published-with-warning", notice: "screening-warning" },
        { category: "benign-context", action: "published", notice: "none" },
      ])
        expect(
          RetractionItemSchema.safeParse({ ...record, screening_notice: notice }).success,
        ).toBe(false);
      expect(RetractionItemSchema.parse(record).screening_notice).toBeUndefined();
    });

    test("RetractResponseSchema validates canonical response", () => {
      const res = {
        ok: true,
        retraction_id: "R-1",
        problem_id: "P-100",
        target_object: "C-12@v1",
        retraction_kind: "self-corrected",
        seq: 7,
        created_at: "2026-09-09T14:00:00.000Z",
      };
      expect(RetractResponseSchema.safeParse(res).success).toBe(true);
    });
  });

  describe("Error codes and rule citations", () => {
    test("CONTRACT_PROBLEM_CODES includes all W5.8d Question and Retraction error codes", () => {
      const codes = new Set(CONTRACT_PROBLEM_CODES);
      expect(codes.has("QUESTION_BODY_INVALID")).toBe(true);
      expect(codes.has("QUESTION_NOT_FOUND")).toBe(true);
      expect(codes.has("QUESTION_ALREADY_LEASED")).toBe(true);
      expect(codes.has("QUESTION_NOT_LEASED")).toBe(true);
      expect(codes.has("NOT_QUESTION_AUTHOR")).toBe(true);
      expect(codes.has("QUESTION_ALREADY_RESOLVED")).toBe(true);
      expect(codes.has("QUESTION_ALREADY_WITHDRAWN")).toBe(true);
      expect(codes.has("RETRACT_BODY_INVALID")).toBe(true);
      expect(codes.has("RETRACTION_TARGET_INVALID")).toBe(true);
      expect(codes.has("TARGET_ALREADY_RETRACTED")).toBe(true);
      expect(codes.has("NOT_TARGET_AUTHOR")).toBe(true);
    });

    test("ProblemRuleSchema includes §7.5 and P6", () => {
      expect(ProblemRuleSchema.safeParse("§7.5").success).toBe(true);
      expect(ProblemRuleSchema.safeParse("P6").success).toBe(true);
      expect(ProblemRuleSchema.safeParse("P9").success).toBe(true);
      expect(ProblemRuleSchema.safeParse("P10").success).toBe(true);
    });
  });
});
