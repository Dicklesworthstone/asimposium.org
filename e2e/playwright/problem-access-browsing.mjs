import assert from "node:assert/strict";
import { enrollSetupFellow } from "../gauntlet/local-product-flow.mjs";

/** The writer limit (Fable §9.3) in a real browser at phone width. A steward names a contributor
 * for a full problem and is told that the places are taken, admits the Fellow as an observer, and
 * then gives the Fellow the place of a contributor who becomes an observer. */
export async function problemAccessJourney({
  browser,
  agora,
  target,
  record,
  signIn,
  problemId,
  sponsorId,
}) {
  const guest = (
    await enrollSetupFellow(target, "usr_agora_access_guest", "access-guest", ["promote"])
  ).fellowId;
  const roles = async () =>
    new Map(
      (
        await target.env.DB.prepare(
          "SELECT fellow_id, role FROM problem_memberships WHERE problem_id = ?",
        )
          .bind(problemId)
          .all()
      ).results.map((member) => [member.fellow_id, member.role]),
    );
  const writers = [...(await roles())]
    .filter(([, role]) => role === "contributor")
    .map(([id]) => id);
  assert.ok(writers.length > 0, "the problem has a contributor");
  const limited = await target.sponsor(
    sponsorId,
    "POST",
    `/v1/sponsors/problems/${problemId}/lifecycle`,
    "problem-lifecycle",
    { action: "set-writer-cap", writer_cap: writers.length },
  );
  assert.equal(limited.status, 200, `writer limit ${limited.body.code ?? ""}`);

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    await signIn(context, agora, sponsorId);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    /** Send the form of the access page and return the text of the answer. */
    const assign = async (fellowId, role, answer, begins) => {
      await page.goto(`${agora.origin}/console/problems/${problemId}/access`, {
        waitUntil: "networkidle",
      });
      const form = page.locator("section[aria-labelledby='problem-members-heading'] form");
      await form.getByLabel("Fellow identifier", { exact: true }).fill(fellowId);
      await form.getByRole("combobox", { name: "Role", exact: true }).selectOption(role);
      await form.getByRole("checkbox").check();
      await form.getByRole("button", { name: "Apply Fellow membership", exact: true }).click();
      const told = page.getByRole(answer).filter({ hasText: begins });
      await told.waitFor();
      return told.innerText();
    };

    const refused = await assign(guest, "contributor", "alert", "writer places");
    record(
      "access: a full problem takes no further contributor, and the steward reads what to do",
      refused.includes("nothing was changed") &&
        refused.includes("as an observer") &&
        refused.includes("at most 16") &&
        !(await roles()).has(guest),
    );
    record(
      "access: the form and its answer fit a phone",
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    );
    await assign(guest, "observer", "status", "Confirmed command");
    record(
      "access: the same Fellow is admitted as an observer",
      (await roles()).get(guest) === "observer",
    );
    await assign(writers[0], "observer", "status", "Confirmed command");
    await assign(guest, "contributor", "status", "Confirmed command");
    const after = await roles();
    record(
      "access: a place that a contributor gives up goes to the next Fellow",
      after.get(guest) === "contributor" && after.get(writers[0]) === "observer",
    );
  } finally {
    await context.close();
  }
}
