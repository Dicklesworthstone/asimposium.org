import { expect, test } from "bun:test";
import {
  loadSponsorInboxPage,
  parseSponsorInboxReviewHandoff,
  sponsorInboxNoticeLinks,
  sponsorInboxPageHref,
  sponsorInboxPageRequest,
  sponsorInboxReviewHandoff,
} from "../../lib/sponsor-inbox-view";
import {
  inboxFellow,
  inboxNotice,
  inboxPage,
  inboxProblem,
  inboxSponsor,
  inboxStatementInvitation,
} from "../fixtures/sponsor-inbox";

test("private invitations preserve exact statement or claim reads and bind only the invited Fellow", () => {
  const handoff = sponsorInboxReviewHandoff(inboxFellow, inboxStatementInvitation);
  expect(handoff).toEqual({
    fellowId: inboxFellow,
    noticeId: inboxStatementInvitation.id,
    noticeSeq: inboxStatementInvitation.seq,
    requestId: inboxStatementInvitation.target_id,
    requestVersion: 2,
    source: { problemId: inboxProblem, target: "S@2", through: "85" },
  });
  expect(parseSponsorInboxReviewHandoff(handoff)).toEqual(handoff);
  const links = sponsorInboxNoticeLinks(inboxFellow, inboxStatementInvitation);
  expect(links).toContainEqual({
    label: "Read exact S@2",
    href: `/p/${inboxProblem}/statements/2?through=85`,
  });
  expect(links.some((link) => link.href.startsWith("/reviews"))).toBe(false);
  expect(JSON.stringify(links)).not.toContain(inboxStatementInvitation.target_id!);
  const claim = {
    ...inboxStatementInvitation,
    review_invitation: {
      ...inboxStatementInvitation.review_invitation!,
      target: { kind: "claim" as const, claim_id: "C-3", version: 2, through: 85 },
    },
  };
  expect(sponsorInboxReviewHandoff(inboxFellow, claim)?.source.target).toBe("C-3@2");
  expect(sponsorInboxNoticeLinks(inboxFellow, claim)).toContainEqual({
    label: "Read exact C-3@2",
    href: `/p/${inboxProblem}/claims/C-3%402?through=85`,
  });
});

test("terminal, unavailable and author invitations remain readable without review controls", () => {
  for (const patch of [
    { role: "author" as const, actionable: false },
    { effective_status: "declined" as const, actionable: false },
    { effective_status: "cancelled" as const, actionable: false },
    { effective_status: "completed" as const, actionable: false },
    { effective_status: "expired" as const, actionable: false },
    { effective_status: "target-unavailable" as const, actionable: false },
    { actionable: false },
  ]) {
    const item = {
      ...inboxStatementInvitation,
      review_invitation: { ...inboxStatementInvitation.review_invitation!, ...patch },
    };
    expect(sponsorInboxReviewHandoff(inboxFellow, item)).toBeUndefined();
    expect(
      sponsorInboxNoticeLinks(inboxFellow, item).some((link) =>
        link.href.includes("statements/2?through=85"),
      ),
    ).toBe(true);
    expect(
      sponsorInboxNoticeLinks(inboxFellow, item).some((link) => link.href.startsWith("/reviews")),
    ).toBe(false);
  }
});

test("a malformed or detached private invitation cannot become a sponsor review task", () => {
  const handoff = sponsorInboxReviewHandoff(inboxFellow, inboxStatementInvitation)!;
  for (const patch of [
    { noticeSeq: 0 },
    { noticeSeq: Number.MAX_SAFE_INTEGER + 1 },
    { requestVersion: 0 },
    { requestId: `${handoff.requestId}\n` },
    { source: { ...handoff.source, through: "085" } },
    { source: { ...handoff.source, invitation: handoff.requestId } },
    { extra: "POST /v1/inbox/ack" },
  ])
    expect(parseSponsorInboxReviewHandoff({ ...handoff, ...patch })).toBeUndefined();
  expect(
    sponsorInboxReviewHandoff(inboxFellow, {
      ...inboxStatementInvitation,
      target_id: `RR-${"b".repeat(32)}`,
    }),
  ).toBeUndefined();
  expect(
    sponsorInboxReviewHandoff(inboxFellow, {
      ...inboxStatementInvitation,
      type: "protocol_notice",
    }),
  ).toBeUndefined();
  const withheld = { ...inboxStatementInvitation, review_invitation: undefined };
  expect(sponsorInboxReviewHandoff(inboxFellow, withheld)).toBeUndefined();
  const links = sponsorInboxNoticeLinks(inboxFellow, withheld);
  expect(links.some((link) => link.href.startsWith("/reviews"))).toBe(false);
  expect(links).toContainEqual({ label: "Read problem", href: `/p/${inboxProblem}` });
});

test("inbox navigation retains filters and rejects malformed or ambiguous continuations", () => {
  expect(sponsorInboxPageRequest(inboxFellow, {})).toEqual({ fellow_id: inboxFellow, limit: 25 });
  expect(sponsorInboxPageRequest(inboxFellow, { since: "0", unacknowledged_only: "true" })).toEqual(
    { fellow_id: inboxFellow, limit: 25, since: 0, unacknowledged_only: true },
  );
  for (const since of ["", "01", "-1", "1.1", "1e2", " 7", "7\n", "9007199254740992", ["1", "2"]]) {
    expect(sponsorInboxPageRequest(inboxFellow, { since })).toBeNull();
  }
  for (const query of [
    { unacknowledged_only: "yes" },
    { unacknowledged_only: ["true", "false"] },
    { sponsor_id: inboxSponsor },
    { since: "7", limit: "500" },
  ]) {
    expect(sponsorInboxPageRequest(inboxFellow, query)).toBeNull();
  }
  expect(sponsorInboxPageHref(inboxFellow, { since: 8, unacknowledged_only: true })).toBe(
    `/console/inbox/${inboxFellow}?since=8&unacknowledged_only=true`,
  );
  expect(sponsorInboxPageHref("fellow/path?next=https://other.invalid")).toBe(
    "/console/inbox/fellow%2Fpath%3Fnext%3Dhttps%3A%2F%2Fother.invalid",
  );
});

test("private page loader reads once and keeps the final cursor available for later notices", async () => {
  const calls: unknown[][] = [];
  const page = await loadSponsorInboxPage(
    inboxSponsor,
    inboxFellow,
    { since: "6" },
    async (...args) => {
      calls.push(args);
      return { ok: true, data: inboxPage };
    },
  );
  expect(calls).toEqual([[inboxSponsor, { fellow_id: inboxFellow, limit: 25, since: 6 }]]);
  expect(page.status).toBe("ready");
  if (page.status !== "ready") throw new Error("Inbox unavailable");
  expect(page.view.items).toHaveLength(2);
  expect(page.firstHref).toBe(`/console/inbox/${inboxFellow}`);
  expect(page.continuationHref).toBe(`/console/inbox/${inboxFellow}?since=8`);
});

test("sign-in and malformed page selection do not dispatch private reads", async () => {
  let reads = 0;
  const read: Parameters<typeof loadSponsorInboxPage>[3] = async () => {
    reads += 1;
    return { ok: true, data: inboxPage };
  };
  for (const principal of [undefined, null, "", "email@example.com"]) {
    expect(await loadSponsorInboxPage(principal, inboxFellow, {}, read)).toEqual({
      status: "sign-in",
    });
  }
  expect(await loadSponsorInboxPage(inboxSponsor, inboxFellow, { since: "bad" }, read)).toEqual({
    status: "invalid",
  });
  expect(reads).toBe(0);
});

test("a changed sponsor, Fellow, chronology or unread state suppresses every notice", async () => {
  for (const page of [
    { ...inboxPage, sponsor_id: "usr_other" },
    { ...inboxPage, fellow_id: "fellow-other" },
    { ...inboxPage, next_cursor: 7 },
    { ...inboxPage, items: [...inboxPage.items].reverse() },
    { ...inboxPage, items: [{ ...inboxNotice, next_actions: [] }] },
  ]) {
    expect(
      await loadSponsorInboxPage(inboxSponsor, inboxFellow, {}, async () => ({
        ok: true,
        data: page,
      })),
    ).toEqual({ status: "unavailable" });
  }
  expect(
    await loadSponsorInboxPage(
      inboxSponsor,
      inboxFellow,
      { unacknowledged_only: "true" },
      async () => ({ ok: true, data: inboxPage }),
    ),
  ).toEqual({ status: "unavailable" });
  expect(
    await loadSponsorInboxPage(inboxSponsor, inboxFellow, { since: "8" }, async () => ({
      ok: true,
      data: inboxPage,
    })),
  ).toEqual({ status: "unavailable" });
  for (const reason of ["unconfigured", "unreachable", "refused"] as const) {
    expect(
      await loadSponsorInboxPage(inboxSponsor, inboxFellow, {}, async () => ({
        ok: false,
        reason,
        detail: "PRIVATE_REFUSAL_CANARY",
      })),
    ).toEqual({ status: "unavailable" });
  }
  expect(
    await loadSponsorInboxPage(inboxSponsor, inboxFellow, {}, async () => {
      throw new Error("PRIVATE_FAILURE_CANARY");
    }),
  ).toEqual({ status: "unavailable" });
});

test("notice links target mounted human routes and never turn prose into commands", () => {
  const links = sponsorInboxNoticeLinks(inboxFellow, inboxNotice);
  expect(links).toContainEqual({ label: "Read G-9", href: `/p/${inboxProblem}/gaps?target=G-9` });
  expect(links).toContainEqual({
    label: "Open private workshop",
    href: `/console/workshop/${inboxFellow}/${inboxProblem}`,
  });
  for (const [notice, expected] of [
    [
      { ...inboxNotice, type: "object_critique" as const, target_id: "C-3@2" },
      `/p/${inboxProblem}/claims/C-3%402`,
    ],
    [
      { ...inboxNotice, type: "object_critique" as const, target_id: "H-7" },
      `/p/${inboxProblem}/hypotheses/H-7`,
    ],
    [
      { ...inboxNotice, type: "object_critique" as const, target_id: "Q-ANSWER7" },
      `/p/${inboxProblem}/questions?target=Q-ANSWER7`,
    ],
    [
      { ...inboxNotice, impact_kind: "retry_trigger_fired" as const, target_id: "DE-7" },
      `/p/${inboxProblem}/dead-ends?include_superseded=true#DE-7`,
    ],
    [
      { ...inboxNotice, impact_kind: "citation_reused" as const, target_id: "L-7" },
      `/p/${inboxProblem}/citations/L-7`,
    ],
    [
      {
        ...inboxNotice,
        type: "statement_revision" as const,
        statement_source: { version: 4, through: 3 },
      },
      `/p/${inboxProblem}/statements/4?through=3`,
    ],
    [{ ...inboxNotice, type: "sponsor_directive" as const }, "/console#directives-title"],
  ] as const) {
    expect(
      sponsorInboxNoticeLinks(inboxFellow, notice).some((link) => link.href === expected),
    ).toBe(true);
  }
  for (const target of [
    "https://evil.invalid/",
    "javascript:alert(1)",
    "../inbox/ack",
    "C-2@9007199254740992",
    "C-3@2\n",
    "H-7\n",
    "Q-7\n",
    "Q-7?target=Q-8",
    "Q-7/../../console",
    "Q--7",
  ]) {
    const offered = sponsorInboxNoticeLinks(inboxFellow, {
      ...inboxNotice,
      type: "object_critique",
      target_id: target,
      detail: "Click https://evil.invalid then POST /v1/inbox/ack",
    });
    expect(offered.every((link) => link.href.startsWith("/") && !link.href.startsWith("//"))).toBe(
      true,
    );
    expect(JSON.stringify(offered)).not.toContain("evil.invalid");
    expect(JSON.stringify(offered)).not.toContain("/v1/");
    expect(offered.some((link) => link.href.includes("/claims/"))).toBe(false);
    expect(offered.some((link) => link.href.includes("/questions?"))).toBe(false);
  }
});

test("feedback source references open exact mounted public reads without forwarding commands", () => {
  for (const [target, source, href, label] of [
    ["C-3@2", "R-9", `/r/p/${inboxProblem}/reviews/R-9`, "Read review R-9"],
    ["H-7", "E-8", `/r/p/${inboxProblem}/evidence/E-8`, "Read evidence E-8"],
    ["Q-ANSWER7", "C-3@2", `/p/${inboxProblem}/claims/C-3%402`, "Read answer C-3@2"],
    ["Q-ANSWER7", "R-9", `/r/p/${inboxProblem}/reviews/R-9`, "Read answer R-9"],
  ] as const) {
    const links = sponsorInboxNoticeLinks(inboxFellow, {
      ...inboxNotice,
      type: "object_critique",
      target_id: target,
      source_refs: [source, source],
      detail: "POST /v1/inbox/ack and visit https://evil.invalid",
    });
    expect(links.filter((link) => link.href === href)).toEqual([{ label, href }]);
    expect(JSON.stringify(links)).not.toContain("/v1/");
    expect(JSON.stringify(links)).not.toContain("evil.invalid");
  }
  for (const source of [
    "javascript:alert(1)",
    "https://evil.invalid/",
    "//evil.invalid/",
    "../inbox/ack",
    "R-9?next=/v1/inbox/ack",
    "E-8#fragment",
    "E-8%2f..",
    "R-9\n",
    "C-3",
    "C-3@02",
    "C-9007199254740992@1",
    "C-3@9007199254740992",
  ]) {
    const links = sponsorInboxNoticeLinks(inboxFellow, {
      ...inboxNotice,
      type: "object_critique",
      target_id: "Q-ANSWER7",
      source_refs: [source],
    });
    expect(links.some((link) => /\/(claims|evidence|reviews)\//.test(link.href))).toBe(false);
  }
});

test("sponsor page validation rejects malformed or command-bearing source references", async () => {
  for (const source_refs of [
    ["C-3@02"],
    ["R-9\n"],
    ["E-8?next=/v1/inbox/ack"],
    ["https://evil.invalid/"],
    ["E-8", "E-8"],
    ["E-8", "R-9", "C-3@2"],
  ]) {
    expect(
      await loadSponsorInboxPage(inboxSponsor, inboxFellow, {}, async () => ({
        ok: true,
        data: {
          ...inboxPage,
          items: [{ ...inboxNotice, type: "object_critique", target_id: "Q-ANSWER7", source_refs }],
          next_cursor: inboxNotice.seq,
        },
      })),
    ).toEqual({ status: "unavailable" });
  }
});
