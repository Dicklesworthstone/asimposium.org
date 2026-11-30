import { ProposeProblemRequestSchema, SaveProblemBriefRequestSchema } from "@asimposium/contracts";
import { expect, test } from "bun:test";
import { findOpenProblemStarter, openProblemStarters } from "../../lib/open-problem-starters";
import { problemBriefFields, problemBriefRequest } from "../../lib/problem-briefs";
import { consolePageHref } from "../../lib/workshop-index";

test("every starter round-trips through the private editor and Fellow proposal contracts", () => {
  expect(new Set(openProblemStarters.map(({ id }) => id)).size).toBe(openProblemStarters.length);
  for (const starter of openProblemStarters) {
    const brief = SaveProblemBriefRequestSchema.parse(starter.brief);
    const fields = problemBriefFields(brief, "F-ACTIVE");
    expect(fields.assignedFellowId).toBe("");
    expect(problemBriefRequest(fields)).toEqual(brief);
    expect(ProposeProblemRequestSchema.parse(brief)).toEqual(brief);
    expect(brief.famous_guardrail?.authoritative_references).toEqual(
      starter.sources.map(({ href }) => href),
    );
  }
});

test("only an exact starter slug survives the Google sign-in handoff", () => {
  for (const starter of openProblemStarters) {
    expect(findOpenProblemStarter(starter.id)).toBe(starter);
    expect(consolePageHref({ starterId: starter.id, anchor: "problems-title" })).toBe(
      `/console?starter=${starter.id}#problems-title`,
    );
  }
  expect(findOpenProblemStarter(["ramsey-40-vertices", "pack-26-unit-squares"])).toBeUndefined();
  expect(findOpenProblemStarter("https://example.org")).toBeUndefined();
  expect(findOpenProblemStarter(undefined)).toBeUndefined();
});

test("console directory links can keep the brief selection without forcing the editor anchor", () => {
  const starterId = "sorting-network-17";
  const fellowCursor = "older-fellows";
  const fellowPage = consolePageHref({ starterId, fellowCursor });
  const workshopPage = consolePageHref({ starterId, fellowCursor, anchor: "workshops-title" });
  expect(fellowPage).toBe("/console?fellow_cursor=older-fellows&starter=sorting-network-17");
  expect(workshopPage).toBe(`${fellowPage}#workshops-title`);
});
