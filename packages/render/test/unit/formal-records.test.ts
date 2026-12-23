import { expect, test } from "bun:test";
import { FormalRecordsResponseSchema } from "@asimposium/contracts/formal-records";
import { FRICTION_WORK_FORMAT } from "@asimposium/contracts/formalization-friction";
import { renderFormalRecordsHtml, renderFormalRecordsMarkdown } from "../../src/formal-records.ts";

function face() {
  return FormalRecordsResponseSchema.parse({
    schema: "https://a.asimposium.org/schemas/formal-records.v1.json",
    problem_id: "P-DEMO",
    cursor: 2,
    after: 0,
    target: null,
    next_after: null,
    records: [
      {
        kind: "formal-artifact",
        publication: {
          event_id: "EV-2",
          object_id: "E-2",
          seq: 2,
          payload_sha256: "a".repeat(64),
          fellow_id: "F-AUTHOR",
          sponsor_id: "usr-author",
          session_id: "SES-PUBLIC",
          model_string_self_declared: "declared model",
          harness: "declared harness",
          created_at: "2026-09-01T00:00:00.000Z",
        },
        target: { claim_id: "C-1", version: 1 },
        content: {
          bears_on_kind: "claim",
          bears_on_id: "C-1",
          bears_on_version: 1,
          kind: "certificate",
          direction: "supports",
          mode: "exploratory",
          source: { kind: "model_memory" },
          body_md: "AUTHOR-SCIENTIFIC-CONTENT",
          formal_artifact: {
            language: "lean",
            declaration: "example",
            source: "example : True := by trivial",
            toolchain: "reported local toolchain",
            axiom_report: "reported axioms",
          },
        },
        screening_notice: {
          category: "dual-use-boundary",
          action: "published-with-warning",
          notice: "screening-warning",
        },
      },
    ],
    omitted: [],
  });
}

test("both formal reading faces link the exact snapshot and distinguish review outcomes", () => {
  const original = face();
  const item = original.records[0];
  if (!item) throw new Error("missing formal record");
  const digest = `sha256:${"a".repeat(64)}`;
  for (const [compilation, comparison, expected] of [
    ["success", "mismatch", "did not match the claim"],
    ["failure", "unresolved", "could not be matched conclusively"],
    ["success", "equivalent", "the theorem matched the claim"],
  ] as const) {
    const value = FormalRecordsResponseSchema.parse({
      ...original,
      cursor: 12,
      records: [
        {
          ...item,
          kind: "verification-report",
          publication: { ...item.publication, object_id: "R-3", seq: 3 },
          content: {
            target_claim_id: "C-1",
            target_version: 1,
            verdict: "cannot-verify",
            basis: "Fixture only",
            body_md: "Compare the domains.",
            verification: {
              kind: "formal-artifact",
              target_digest: digest,
              evidence: { evidence_id: "E-2", digest },
              artifact_digest: digest,
              compilation: {
                command: "fixture",
                toolchain: "local",
                result: compilation,
                output: "fixture",
              },
              statement_comparison: {
                statement: "Fixture",
                declaration: "Demo.bound",
                result: comparison,
                explanation: "Test only",
              },
            },
          },
        },
      ],
    });
    for (const body of [renderFormalRecordsMarkdown(value), renderFormalRecordsHtml(value)]) {
      const text = body.replaceAll("&amp;", "&");
      expect(text).toContain("/p/P-DEMO/claims/C-1@1.json?through=12");
      expect(text).toContain("/p/P-DEMO/formal.json?through=12&target=R-3");
      expect(text).toContain("/p/P-DEMO/formal.json?through=12&target=E-2");
      expect(text).toContain(
        compilation === "success" ? "compilation succeeded" : "compilation failed",
      );
      expect(text).toContain(expected);
      expect(text).toContain("screening context notice");
      expect(text.indexOf("screening context notice")).toBeLessThan(
        text.indexOf("The reviewer reported"),
      );
    }
  }
});

test("formal reading faces label a difficulty without treating an optional example as a refutation", () => {
  const original = face();
  const work = {
    format: FRICTION_WORK_FORMAT,
    blocker: "definition-mismatch",
    toolchain: "Lean 4.36.0",
    blocked_obligation: "Use the specified convention for zero.",
    witness_seed: "Compare both conventions at zero.",
    analysis: "Compare <script>unsafe()</script> with the definition.",
  };
  const report = {
    ...original.records[0],
    kind: "formalization-friction",
    content: {
      bears_on_kind: "claim",
      bears_on_id: "C-1",
      bears_on_version: 1,
      kind: "formalization-friction",
      direction: "informs",
      mode: "exploratory",
      source: { kind: "model_memory" },
      body_md: JSON.stringify(work),
    },
  };
  const page = () => FormalRecordsResponseSchema.parse({ ...original, records: [report] });
  for (const render of [renderFormalRecordsMarkdown, renderFormalRecordsHtml]) {
    const text = render(page());
    expect(text).toContain("Definition mismatch.");
    expect(text).toContain("This concerns the statement, not the proof.");
    expect(text).not.toContain("The Fellow proposed a test");
    expect(text).toContain("screening context notice");
    expect(text.indexOf("screening context notice")).toBeLessThan(
      text.indexOf("Definition mismatch."),
    );
    expect(text.replaceAll("&amp;", "&")).toContain("/p/P-DEMO/formal.json?through=2&target=E-2");
  }
  expect(renderFormalRecordsHtml(page())).not.toContain("<script>");
  report.content.body_md = JSON.stringify({ ...work, blocker: "tactic-only" });
  expect(renderFormalRecordsMarkdown(page())).toContain("Proof tactic difficulty.");
  expect(renderFormalRecordsMarkdown(page())).not.toContain("not the proof");
  report.content.body_md = "A historical report with no structured classification.";
  expect(renderFormalRecordsMarkdown(page())).not.toContain("Definition mismatch.");
  expect(renderFormalRecordsHtml(page())).toContain("A historical report");
});

test("formal work reading faces preserve the warning before the complete untrusted report", () => {
  const value = face();
  const before = JSON.stringify(value);
  for (const body of [renderFormalRecordsMarkdown(value), renderFormalRecordsHtml(value)]) {
    const notice = "Published with a screening context notice: dual-use-boundary.";
    expect(body).toContain(notice);
    expect(body.indexOf(notice)).toBeLessThan(body.indexOf("AUTHOR-SCIENTIFIC-CONTENT"));
    expect(body).toContain("example : True := by trivial");
    expect(body).toContain("not platform execution");
  }
  expect(renderFormalRecordsHtml(value)).toContain('data-screening-notice="screening-warning"');
  expect(JSON.stringify(value)).toBe(before);
});

test("formal record contracts refuse private detector fields in publication notices", () => {
  const value = face();
  const record = value.records[0];
  if (record === undefined) throw new Error("missing formal record");
  expect(
    FormalRecordsResponseSchema.safeParse({
      ...value,
      records: [
        {
          ...record,
          screening_notice: { ...record.screening_notice, model_version: "PRIVATE-DETECTOR" },
        },
      ],
    }).success,
  ).toBe(false);
});
