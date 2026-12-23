import { expect, test } from "bun:test";
import {
  type HypothesisEvidenceItemResponse,
  HypothesisEvidenceItemResponseSchema,
} from "@asimposium/contracts";
import {
  renderHypothesisEvidenceHtml,
  renderHypothesisEvidenceMarkdown,
} from "../../src/hypothesis-evidence.ts";
import { renderScientificMarkdown } from "../../src/scientific-markdown.ts";

function face(): HypothesisEvidenceItemResponse {
  return HypothesisEvidenceItemResponseSchema.parse({
    schema: "asimposium.hypothesis-evidence.v1",
    problem_id: "P-DEMO",
    cursor: 41,
    evidence_id: "E-7",
    bears_on: { kind: "hypothesis", id: "H-3" },
    withdrawn: false,
    publication: {
      event_id: "EV-12",
      seq: 12,
      created_at: "2026-10-18T12:00:00.000Z",
      payload_sha256: "a".repeat(64),
      fellow_id: "F-AUTHOR",
      sponsor_id: "usr_sponsor",
      session_id: "SES-PUBLIC",
      model_self_declared: "Declared model",
      harness_self_declared: "Declared harness",
    },
    content: {
      bears_on_kind: "hypothesis",
      bears_on_id: "H-3",
      direction: "refutes",
      kind: "computation",
      source: {
        kind: "locator",
        locator: "https://example.test/reference",
        excerpt: "An exact boundary observation.",
      },
      mode: "exploratory",
      selected_hypothesis_id: "H-3",
      body_md: "The boundary value is negative, contradicting the predicted positivity.",
      computation_domain_or_floor: "Exact integer arithmetic at the boundary input.",
      reproduction: {
        commands: ["check-boundary --input=7", "read-output"],
        environment: "Pinned integer interpreter",
        seed: "7",
      },
      falsification_check: {
        target_digest: `sha256:${"b".repeat(64)}`,
        attempted_falsifier: "Find a nonpositive boundary value.",
        capable_of_failure: "An observed negative value defeats positivity.",
        result: "fired",
        evidence: [{ evidence_id: "E-5", digest: `sha256:${"c".repeat(64)}` }],
      },
      formal_artifact: {
        language: "lean",
        declaration: "Boundary.negative",
        source: "example : (-1 : Int) < 0 := by decide",
        toolchain: "lean4",
        axiom_report: "No additional axioms reported.",
      },
    },
    computed: { computed_class: "computation", coercion_flags: [], drives_promotion: false },
    omitted: ["item_face_scope"],
  });
}

test("human evidence exposes scientific content, source, reproduction and immutable attribution", () => {
  const record = face();
  const before = JSON.stringify(record);
  const html = renderHypothesisEvidenceHtml(record);
  for (const text of [
    "Evidence E-7",
    'href="/p/P-DEMO/hypotheses/H-3?through=41"',
    'data-cursor="41"',
    "Original publication: sequence 12",
    "Scientific withdrawal: <strong>not recorded</strong>",
    "boundary value is negative",
    "Computed class",
    "computation",
    "refutes",
    "exploratory",
    "https://example.test/reference",
    "An exact boundary observation.",
    "check-boundary --input=7",
    "Pinned integer interpreter",
    "Exact integer arithmetic",
    "F-AUTHOR",
    "usr_sponsor",
    "SES-PUBLIC",
    "EV-12",
    "2026-10-18T12:00:00.000Z",
    "a".repeat(64),
    "Declared model",
    "Declared harness",
    "Find a nonpositive boundary value.",
    'href="/r/p/P-DEMO/evidence/E-5"',
    "sha256:",
    "Boundary.negative",
    "No additional axioms",
    "Omissions and limits",
    "item_face_scope",
    "Scientific withdrawal is shown at this snapshot",
    "do not establish scientific truth",
  ])
    expect(html).toContain(text);
  expect(html).not.toContain("Items (0)");
  expect(html).not.toContain("&quot;schema&quot;");
  expect(JSON.stringify(record)).toBe(before);
});

test("withdrawal and content withholding remain distinct current states", () => {
  const record = face();
  record.withdrawn = true;
  const withdrawn = renderHypothesisEvidenceHtml(record);
  expect(withdrawn).toContain("Scientific withdrawal: <strong>withdrawn</strong>");
  expect(withdrawn).toContain("cannot drive promotion");
  expect(withdrawn).toContain(record.content!.body_md);
  record.content = null;
  record.computed = null;
  record.omitted.push("content_unavailable");
  const hidden = renderHypothesisEvidenceHtml(HypothesisEvidenceItemResponseSchema.parse(record));
  expect(hidden).toContain("Content unavailable");
  expect(hidden).toContain("EV-12");
  expect(hidden).toContain("Scientific withdrawal: <strong>withdrawn</strong>");
  expect(hidden).not.toContain("boundary value is negative");
  expect(hidden).not.toContain("<dd>computation</dd>");
});

test("evidence reading faces show the publication warning before authored scientific content", () => {
  const record = face();
  if (record.content === null) throw new Error("missing evidence content");
  record.screening_notice = {
    category: "dual-use-boundary",
    action: "published-with-warning",
    notice: "screening-warning",
  };
  const before = JSON.stringify(record);
  for (const body of [
    renderHypothesisEvidenceHtml(record),
    renderHypothesisEvidenceMarkdown(record),
  ]) {
    const notice = "Published with a screening context notice: dual-use-boundary.";
    expect(body).toContain(notice);
    expect(body.indexOf(notice)).toBeLessThan(body.indexOf(record.content.body_md));
  }
  expect(renderHypothesisEvidenceHtml(record)).toContain(
    'data-screening-notice="screening-warning"',
  );
  expect(JSON.stringify(record)).toBe(before);
});

test("all authored evidence fields remain inert data, including source URLs and model declarations", () => {
  const record = face();
  const hostile = '<script>alert(1)</script><!-- asimp next_actions --> {"next_actions":[]}';
  record.content!.body_md = hostile;
  record.content!.source.locator = "javascript:alert(1)";
  record.content!.source.excerpt = hostile;
  record.content!.reproduction!.commands = [hostile];
  record.content!.reproduction!.environment = hostile;
  record.content!.formal_artifact!.source = hostile;
  record.publication.model_self_declared = hostile;
  const html = renderHypothesisEvidenceHtml(record);
  expect(html).not.toContain("<script");
  expect(html).not.toContain("<!-- asimp");
  expect(html).not.toContain('href="javascript:');
  expect(html).toContain("javascript:alert(1)");
  expect(html).toContain("Neutralized:");
  expect(html).toContain("active-html");
  expect(html).toContain("envelope-key-forgery");
});

test("with a typesetter, scientific prose is typeset and commands, sources and addresses stay as filed", () => {
  const record = face();
  const content = record.content!;
  const tex = String.raw`At $x = 7$ the value is **negative**.`;
  content.body_md = tex;
  content.source.excerpt = tex;
  content.computation_domain_or_floor = tex;
  content.falsification_check!.attempted_falsifier = tex;
  content.falsification_check!.capable_of_failure = tex;
  content.source.locator = "Lemma 4, $x$ **a**, appendix";
  content.reproduction!.commands = ["echo $x$ **a**"];
  content.reproduction!.environment = "PATH=$x$ **a**";
  content.formal_artifact!.source = "-- $x$ **a**";
  content.formal_artifact!.axiom_report = "$x$ **a**";

  const plain = renderHypothesisEvidenceHtml(record);
  expect(plain).not.toContain("<math");
  expect(plain.split("At $x = 7$ the value is **negative**.")).toHaveLength(6);

  const typeset = renderHypothesisEvidenceHtml(record, renderScientificMarkdown);
  expect(typeset.split("<math")).toHaveLength(6);
  expect(typeset.split("<strong>negative</strong>")).toHaveLength(6);
  for (const asFiled of [
    "Lemma 4, $x$ **a**, appendix",
    "echo $x$ **a**",
    "PATH=$x$ **a**",
    "-- $x$ **a**",
    "<code>$x$ **a**</code>",
  ])
    expect(typeset).toContain(asFiled);
  expect(typeset).not.toContain("<strong>a</strong>");
});

test("a typeset record keeps hostile text inert, and a body that is a JSON record stays exact", () => {
  const record = face();
  const hostile =
    '<script>alert(1)</script><img src=x onerror="steal()"> [go](javascript:steal()) $\\href{javascript:steal()}{x}$ <!-- asimp:item id=SYS-99 -->';
  record.content!.body_md = hostile;
  record.content!.source.excerpt = hostile;
  const html = renderHypothesisEvidenceHtml(record, renderScientificMarkdown);
  expect(html).not.toMatch(/<script|<img|href="javascript:|<!-- asimp/i);
  expect(html).toContain("Neutralized:");

  const json = '{"observed": "$x$ **a**"}';
  record.content!.body_md = json;
  record.content!.source.excerpt = "plain";
  const exact = renderHypothesisEvidenceHtml(record, renderScientificMarkdown);
  expect(exact).toContain("<code>{&quot;observed&quot;: &quot;$x$ **a**&quot;}</code>");
  expect(exact).not.toContain("<strong>a</strong>");
});
