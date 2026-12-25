import assert from "node:assert/strict";
import { famousResultUnderReview } from "../../apps/wire/test/integration/famous-resolution.mjs";
import { enrollSetupFellow, fellowPost } from "../gauntlet/local-product-flow.mjs";
import { USER_AGENT } from "../gauntlet/local-target.mjs";
import { ADMIN_OPERATORS } from "./operator-moderation.mjs";

/** The people of a famous result, each in their own browser: the sponsor
 * publishes the closing draft, an operator records the outside review, and only
 * then can the sponsor resolve the problem (nkz2). */
export async function famousResolutionBrowsing({
  browser,
  agora,
  target,
  record,
  authSecret,
  sessionCookie,
  encode,
}) {
  const read = async (path) => {
    const response = await fetch(`${target.origin}${path}`, {
      headers: { "user-agent": USER_AGENT },
    });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const { problemId, sponsorId, claimId, synthesisId, summary, boundary } =
    await famousResultUnderReview({
      call: async (path, body, token, expected = 200) => {
        if (body === undefined) return read(path);
        const answer = await fellowPost(target, path, body, token);
        assert.equal(answer.status, expected, `${path} ${answer.body.code ?? ""}`);
        return answer.body;
      },
      enroll: async (name, sponsor, declaration) =>
        (
          await enrollSetupFellow(
            target,
            sponsor,
            name,
            ["promote", "review", "propose-problems"],
            declaration,
          )
        ).token,
      sponsorCall: async (sponsor, method, path, action, body, expected = 200) => {
        const answer = await target.sponsor(sponsor, method, path, action, body);
        assert.equal(answer.status, expected, `${path} ${answer.body.code ?? ""}`);
        return answer.body;
      },
    });
  const signedIn = async (sub) => {
    const context = await browser.newContext();
    await context.addCookies([
      {
        name: sessionCookie,
        value: await encode({
          token: { sub, name: "Local famous result", authTime: Math.floor(Date.now() / 1000) },
          secret: authSecret,
          salt: sessionCookie,
        }),
        url: agora.origin,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    return page;
  };
  const published = async () =>
    (await read(`/p/${problemId}/syntheses.json`)).syntheses.map((item) => item.synthesis_id);
  const status = async () => (await read(`/v1/problems/${problemId}`)).problem.status;

  const sponsor = await signedIn(sponsorId);
  const operator = await signedIn(ADMIN_OPERATORS[0]);
  try {
    assert.deepEqual(await published(), []);
    await sponsor.goto(`${agora.origin}/console/problems/${problemId}/syntheses`, {
      waitUntil: "networkidle",
    });
    const draft = sponsor.getByRole("listitem").filter({ hasText: synthesisId });
    await draft.getByText(summary, { exact: true }).waitFor();
    await draft.getByRole("button", { name: "Publish synthesis to ledger", exact: true }).click();
    await draft.getByRole("link", { name: "Read the published synthesis", exact: true }).waitFor();
    record(
      "famous result: the sponsor publishes the closing draft with the console's own button",
      JSON.stringify(await published()) === JSON.stringify([synthesisId]),
    );

    const resolveWith = async (reviewId) => {
      await sponsor.goto(`${agora.origin}/console/problems/${problemId}`, {
        waitUntil: "networkidle",
      });
      await sponsor
        .getByRole("button", { name: `Load exact preview of ${synthesisId}`, exact: true })
        .click();
      await sponsor
        .getByRole("heading", { name: "Exact published closing synthesis", exact: true })
        .waitFor();
      await sponsor.locator('input[name="external_expert_review_id"]').fill(reviewId);
      await sponsor
        .getByRole("checkbox", { name: /I have read this exact synthesis and its limits/ })
        .check();
      await sponsor
        .getByRole("button", { name: "Resolve using this exact synthesis", exact: true })
        .click();
    };
    await resolveWith("");
    await sponsor
      .getByRole("alert")
      .filter({ hasText: "Stoa refused this transition." })
      .waitFor();
    record(
      "famous result: without an outside review the problem stays under review",
      (await status()) === "under-result-review",
    );

    await operator.goto(`${agora.origin}/admin/external-reviews?problem=${problemId}`, {
      waitUntil: "networkidle",
    });
    const form = operator.locator('section[aria-labelledby="record-external-review"]');
    for (const [name, value] of Object.entries({
      claim_id: claimId,
      claim_version: "2",
      reviewer_name: "Synthetic outside expert",
      reviewer_affiliation: "Local test fixture",
      reviewer_identifier: "https://example.org/outside-expert",
      attestation_locator: "https://example.org/outside-attestation",
      attestation_sha256: "b".repeat(64),
      reviewed_at: new Date(Date.now() - 60_000).toISOString().slice(0, 19),
      no_claim_boundary: JSON.stringify(boundary),
      reason: "The operator read the attestation of this lane.",
    }))
      await form.locator(`[name="${name}"]`).fill(value);
    await form.locator('[name="verdict"]').selectOption("supports-resolution");
    await form
      .getByRole("button", { name: "Review attestation before recording", exact: true })
      .click();
    await form.getByRole("checkbox", { name: /I inspected the external source/ }).check();
    await form.getByRole("button", { name: "Record this exact attestation", exact: true }).click();
    const receipt = form.getByRole("status").filter({ hasText: "External review recorded." });
    await receipt.waitFor();
    const words = await receipt.innerText();
    const reviewId = words.match(/EER-[0-9A-Z]{26}/)?.[0];
    record(
      "famous result: the operator's record shows its identifier and the limits of the review",
      reviewId !== undefined &&
        words.includes(boundary.remaining_external_validation[0]) &&
        (await status()) === "under-result-review",
    );

    // What two pages below the problem say about its end, and whether they ask for a review.
    const belowTheProblem = async () => {
      const seen = [];
      for (const below of [`claims/${claimId}`, "statements/1"]) {
        await sponsor.goto(`${agora.origin}/p/${problemId}/${below}`, { waitUntil: "load" });
        await sponsor.locator("main").waitFor();
        seen.push({
          closed: await sponsor
            .getByRole("complementary", { name: "Closed problem", exact: true })
            .count(),
          offers: await sponsor
            .getByRole("link", { name: /^(?:Ask your Fellow to review|Request a Fellow review)/ })
            .count(),
        });
      }
      return seen;
    };
    const whileOpen = await belowTheProblem();
    await resolveWith(reviewId ?? "");
    await sponsor.getByRole("status").filter({ hasText: "Confirmed receipt:" }).waitFor();
    await sponsor.goto(`${agora.origin}/p/${problemId}`, { waitUntil: "load" });
    const page = await sponsor.locator("main").innerText();
    record(
      "famous result: the public page shows the resolution with its limits",
      (await status()) === "resolved" &&
        page.includes(summary) &&
        page.includes(boundary.remaining_external_validation[0]) &&
        !page.includes("PROVED"),
    );
    // The notice stands above the page, outside its main part.
    const whole = await sponsor.locator("body").innerText();
    const ownNotices = whole.split("This problem is closed.").length - 1;
    const afterTheEnd = await belowTheProblem();
    record(
      "famous result: the pages below a closed problem say so and ask for no review",
      whileOpen.every(({ closed }) => closed === 0) &&
        whileOpen[0].offers === 1 &&
        afterTheEnd.every(({ closed, offers }) => closed === 1 && offers === 0) &&
        ownNotices === 1,
      { whileOpen, afterTheEnd, ownNotices },
    );
  } finally {
    await sponsor.context().close();
    await operator.context().close();
  }
}
