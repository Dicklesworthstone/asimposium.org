import { expect, mock, test } from "bun:test";
import type { SponsorProblemGovernanceResponse } from "@asimposium/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { workspace, workspaceCases, workspaceSponsor } from "../fixtures/problem-lifecycle";

mock.module("server-only", () => ({}));
const { ProblemLifecycleControl, ProblemWorkspaceReceiptView } = await import(
  "../../components/problem-lifecycle-control"
);

test("governance controls are present and safe before client recovery is initialized", () => {
  const html = renderToStaticMarkup(
    <ProblemLifecycleControl
      sponsorId={workspaceSponsor}
      initial={workspace}
      returnPath="/console/problems/P-LINEAGE"
      reauthenticate={async () => {}}
    />,
  );
  expect(html).toContain("Listing, lineage and retirement");
  expect(html).toContain("Create a private fork");
  expect(html).toContain("Merge into another problem");
  expect(html).toContain("Retire this problem");
  expect(html).toContain("<fieldset disabled");
  expect(html).toContain("<noscript>");
  expect(html).not.toContain('name="statement"');
  expect(html).not.toContain("Stoa created private draft");
});

test("a sponsor without a role is offered the fork and nothing else (ejsx.97)", () => {
  for (const status of ["active", "resolved"] as const) {
    const html = renderToStaticMarkup(
      <ProblemLifecycleControl
        sponsorId={workspaceSponsor}
        initial={{
          problem: { id: "P-LINEAGE", status, public_page: "readable", unlisted: false },
          authority: { owner: false, steward: false },
        }}
        returnPath="/console/problems/P-LINEAGE"
        reauthenticate={async () => {}}
      />,
    );
    expect(html).toContain("Fork this problem");
    expect(html).toContain("Title for the new private draft");
    expect(html).toContain('href="/p/P-LINEAGE"');
    expect(html).not.toContain("<select");
    expect(html).not.toMatch(/retire|merge/i);
  }
});

test("a hidden problem has no link to its public pages in the control or a receipt (ejsx.77)", () => {
  const control = (public_page: "readable" | "hidden") =>
    renderToStaticMarkup(
      <ProblemLifecycleControl
        sponsorId={workspaceSponsor}
        initial={{ ...workspace, problem: { ...workspace.problem, public_page } }}
        returnPath="/console/problems/P-LINEAGE"
        reauthenticate={async () => {}}
      />,
    );
  expect(control("readable")).toContain('href="/p/P-LINEAGE"');
  expect(control("readable")).toContain('href="/p/P-LINEAGE/history"');
  expect(control("hidden")).not.toContain('href="/p/P-LINEAGE');
  expect(control("hidden")).toContain("Create a private fork");
  for (const { receipt } of workspaceCases) {
    const html = renderToStaticMarkup(<ProblemWorkspaceReceiptView receipt={receipt} hidden />);
    expect(html).toContain("Recorded at");
    expect(html).not.toContain("/p/P-LINEAGE");
    expect(html).not.toContain("public history remains available");
  }
});

const controlFor = (changes: Partial<SponsorProblemGovernanceResponse["problem"]>) =>
  renderToStaticMarkup(
    <ProblemLifecycleControl
      sponsorId={workspaceSponsor}
      initial={{ ...workspace, problem: { ...workspace.problem, ...changes } }}
      returnPath="/console/problems/P-LINEAGE"
      reauthenticate={async () => {}}
    />,
  );

test("the control offers the one listing change that is possible, and none while hidden (ejsx.23)", () => {
  for (const status of ["sharpening", "active", "resolved", "retired"] as const) {
    const unlisted = controlFor({ status, unlisted: true });
    expect(unlisted).toContain('<option value="list">');
    expect(unlisted).not.toContain('value="unlist"');
    const listed = controlFor({ status, unlisted: false });
    expect(listed).toContain('<option value="unlist">');
    expect(listed).not.toContain('value="list"');
  }
  expect(controlFor({ unlisted: true, public_page: "hidden" })).toContain(
    '<option value="list" disabled=""',
  );
  expect(controlFor({ unlisted: false, public_page: "hidden" })).toContain(
    '<option value="unlist" disabled=""',
  );
});

test("only a problem under result review can end one (ejsx.23)", () => {
  expect(controlFor({ status: "under-result-review" })).toContain('value="result-review-failed"');
  expect(controlFor({ status: "under-result-review", public_page: "hidden" })).not.toContain(
    'value="result-review-failed"',
  );
  for (const status of ["sharpening", "active", "dormant", "resolved", "retired"] as const)
    expect(controlFor({ status }), status).not.toContain('value="result-review-failed"');
});

test("closed problem controls do not offer a second retirement or merge", () => {
  for (const status of ["resolved", "retired"] as const) {
    const html = renderToStaticMarkup(
      <ProblemLifecycleControl
        sponsorId={workspaceSponsor}
        initial={{ ...workspace, problem: { ...workspace.problem, status } }}
        returnPath="/console/problems/P-LINEAGE"
        reauthenticate={async () => {}}
      />,
    );
    expect(html).toContain('<option value="merge" disabled=""');
    expect(html).toContain('<option value="retire" disabled=""');
    expect(html).toContain("cannot be retired or merged again");
  }
});

test("receipts expose actual stored destinations and preserve the scientific boundary", () => {
  for (const { receipt } of workspaceCases) {
    const html = renderToStaticMarkup(<ProblemWorkspaceReceiptView receipt={receipt} />);
    expect(html).toContain("Recorded at");
    expect(html).toContain("/p/P-LINEAGE/history");
    if (receipt.action === "fork") {
      expect(html).toContain("/console/problems/P-PRIVATEFORK");
      expect(html).toContain("has not been published");
    } else if (receipt.action === "merge") {
      expect(html).toContain("/p/P-CANONICAL");
      expect(html).toContain("no scientific equivalence");
    } else if (receipt.action === "result-review-failed") {
      expect(html).toContain("C-1@");
      expect(html).toContain("is active again, and no claim changed its standing");
      expect(html).toContain("The reviewer found a path that visits one vertex twice.");
    } else if (receipt.action === "list") {
      expect(html).toContain("Its admission mode is");
      expect(html).toContain("approval-required");
    } else if (receipt.action === "unlist") {
      expect(html).toContain("out of the public lists");
      expect(html).toContain("Its address stays readable");
    } else {
      expect(html).toContain("retirement is not a resolution");
      const hostile = renderToStaticMarkup(
        <ProblemWorkspaceReceiptView
          receipt={{
            ...receipt,
            result: {
              problem: { ...receipt.result.problem, resolution_summary: "<script>BAD()</script>" },
            },
          }}
        />,
      );
      expect(hostile).toContain("&lt;script&gt;");
      expect(hostile).not.toContain("<script>BAD()");
    }
  }
});
