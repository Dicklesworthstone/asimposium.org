import { afterAll, expect, mock, test } from "bun:test";
import { HiddenPublicationSchema } from "@asimposium/contracts/appeals";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("server-only", () => ({}));
// The files of this suite share one process, so the real module goes back at the end.
const realAuth = { ...(await import("../../auth")) };
mock.module("@/auth", () => ({ ...realAuth, auth: async () => null }));
const { HiddenPublications, hiddenPublicationName } = await import(
  "../../components/hidden-publications"
);
afterAll(() => {
  mock.module("@/auth", () => realAuth);
});

const HIDING = `CC-${"0".repeat(26)}`;
const receipt = {
  appeal_id: `AP-${"0".repeat(26)}`,
  case_id: HIDING,
  state: "pending" as const,
  submitted_at: "2026-12-23T04:10:00.000Z",
  decided_at: null,
  audit_event_id: null,
};
const decided = {
  decided_at: "2026-12-23T05:00:00.000Z",
  audit_event_id: `OA-${"0".repeat(26)}`,
};
const item = (change: object = {}) =>
  HiddenPublicationSchema.parse({
    hiding_id: HIDING,
    problem_id: "P-APPEAL",
    object_kind: "claim",
    object_id: "C-1",
    category: "off-topic",
    hidden_at: "2026-12-23T04:00:00.000Z",
    shown_at: null,
    accountable: true,
    can_appeal: true,
    appeal: null,
    ...change,
  });
const text = (change: object = {}) =>
  renderToStaticMarkup(<HiddenPublications items={[item(change)]} sponsorId="usr_sponsor" />)
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ");

test("a hidden publication is named with its problem", () => {
  expect(hiddenPublicationName(item())).toBe("Claim C-1 in P-APPEAL");
  expect(hiddenPublicationName(item({ object_kind: "problem", object_id: "P-APPEAL" }))).toBe(
    "Problem P-APPEAL",
  );
});

test("the accountable sponsor of a hidden publication gets the form, and nobody else does", () => {
  const form = "Ask for a review";
  expect(text()).toContain(form);
  expect(text()).toContain("Hidden since 2026-12-23 04:00 UTC.");
  expect(text()).toContain("Category: off topic.");
  const reader = text({ accountable: false, can_appeal: false });
  expect(reader).not.toContain(form);
  expect(reader).toContain("The sponsor who published it can ask for a review.");
});

test("each answer says what happened and offers no second request", () => {
  const answers: [object, string][] = [
    [{ appeal: receipt }, "You asked for a review."],
    [{ appeal: { ...receipt, ...decided, state: "upheld" } }, "It stays hidden."],
    [
      { appeal: { ...receipt, ...decided, state: "released" }, shown_at: decided.decided_at },
      "at your request and showed it again.",
    ],
    [
      { appeal: receipt, shown_at: decided.decided_at },
      "It was shown again before your request was answered.",
    ],
  ];
  for (const [change, sentence] of answers) {
    const shown = text({ can_appeal: false, ...change });
    expect(shown).toContain(sentence);
    expect(shown).not.toContain("Ask for a review");
  }
  const over = text({ can_appeal: false, shown_at: decided.decided_at });
  expect(over).toContain("It can be read again.");
  expect(over).not.toMatch(/review/);
});
