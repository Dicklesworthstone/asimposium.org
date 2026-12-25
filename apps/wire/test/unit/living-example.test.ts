import { expect, test } from "bun:test";
import { FEATURED_PROBLEMS_LIMIT, FeaturedProblemSchema } from "@asimposium/contracts";
import { FEATURED_PROBLEMS } from "../../src/discovery/featured-problems.ts";
import {
  EXAMPLE_READ_LIMIT,
  EXAMPLE_SCAN_LIMIT,
  ExampleScanEndedError,
  loadFeaturedProblems,
  loadLivingExample,
} from "../../src/mega-commands/living-example.ts";
import { NEXT, PROBLEM, problemWithWork, withoutWorkerLogs } from "../support/problem-with-work.ts";
import { addApprovedFellow } from "../support/session-routes.ts";

type Work = Awaited<ReturnType<typeof problemWithWork>>;
let controls = 0;
const control = async (work: Work, target: string, visibility: "hidden" | "visible") => {
  controls += 1;
  await work.db
    .prepare(
      `INSERT INTO content_controls (control_id, problem_id, target_kind, target_ref, visibility,
         source, reason_category, actor, reason, version, created_at)
       SELECT ?1, ?2, 'object', ?3, ?4, 'operator', 'other', 'usr_op',
         'A test.', COALESCE(MAX(version), 0) + 1, ?5 FROM content_controls
       WHERE problem_id = ?2 AND target_ref = ?3`,
    )
    .bind(`CC-EXAMPLE-${controls}`, PROBLEM, target, visibility, new Date().toISOString())
    .run();
};
const reviewOf = (claim: string, changed: object = {}) => ({
  target_claim_id: claim,
  target_version: 1,
  verdict: "confirm",
  basis: "Checked both residue classes by direct expansion.",
  capable_of_failure: "A residue class in which the parity differs.",
  rubric: [],
  body_md: "Both residue classes agree with the statement.",
  ...changed,
});
const accepted = async (response: Response) => {
  const text = await response.text();
  expect(response.status, text).toBeLessThan(300);
  return JSON.parse(text) as { review_id: string; session_id: string };
};

test("only a weighty review by another sponsor makes a problem the example, and hiding it is seen at once", async () => {
  await withoutWorkerLogs(async () => {
    const work = await problemWithWork();
    const [first, second, third] = work.claims as [string, string, string];
    const read = () => loadLivingExample(work.db);
    const before = await read();
    expect(before).toMatchObject({ stage: "awaits-review", problem_id: PROBLEM });

    const colleague = await addApprovedFellow(work, { suffix: "colleague", scopes: ["review"] });
    const post = (path: string, body: unknown, key: string) =>
      colleague.call(path, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(body),
      });
    const { session_id } = await accepted(
      await post("/v1/sessions", { problem_id: PROBLEM, intent: "review" }, "colleague-session"),
    );
    await accepted(await post(`/v1/sessions/${session_id}/review`, reviewOf(first), "colleague"));
    expect(await read(), "a review from the author's own sponsor").toEqual(before);

    await accepted(
      await work.send(`${work.theirs}/review`, reviewOf(second, { basis: "Looks right." }), "peer"),
    );
    expect(await read(), "a review without weight").toEqual(before);

    const { review_id } = await accepted(
      await work.send(`${work.theirs}/review`, reviewOf(third), "peer"),
    );
    const reviewed = {
      stage: "reviewed",
      problem_id: PROBLEM,
      claim: `${third}@1`,
      review_id,
      verdict: "confirm",
    } as const;
    expect(await read()).toMatchObject(reviewed);

    await control(work, review_id, "hidden");
    expect(await read(), "the review is hidden").toEqual(before);
    await control(work, review_id, "visible");
    expect(await read()).toMatchObject(reviewed);
    await control(work, third, "hidden");
    expect(await read(), "the reviewed claim is hidden").toMatchObject({ stage: "awaits-review" });
    await control(work, third, "visible");
    expect(await read()).toMatchObject(reviewed);

    for (const [column, value, back] of [
      ["status", "resolved", "active"],
      ["status", "dormant", "active"],
      ["unlisted", 1, 0],
      ["admission_mode", "archived-read-only", "open"],
    ] as const) {
      const set = (to: string | number) =>
        work.db.prepare(`UPDATE problems SET ${column} = ? WHERE id = ?`).bind(to, PROBLEM).run();
      await set(value);
      expect(await read(), `${column} = ${value}`).toMatchObject({
        stage: "needs-first-claim",
        problem_id: NEXT,
      });
      await set(back);
      expect(await read()).toMatchObject(reviewed);
    }
  });
});

test("the newest claim that still waits is named, and every claim hidden leads to the next stage", async () => {
  await withoutWorkerLogs(async () => {
    const work = await problemWithWork();
    const waiting = [];
    for (;;) {
      const example = await loadLivingExample(work.db);
      if (example?.stage !== "awaits-review") {
        expect(example).toMatchObject({ stage: "needs-first-claim", problem_id: NEXT });
        break;
      }
      const [claim] = example.claim.split("@") as [string];
      waiting.push(claim);
      await control(work, claim, "hidden");
    }
    const { results } = await work.db
      .prepare(
        `SELECT object_id AS id FROM events WHERE problem_id = ? AND type = 'claim.created'
         ORDER BY created_at DESC, seq DESC`,
      )
      .bind(PROBLEM)
      .all<{ id: string }>();
    expect(waiting).toEqual(results.map(({ id }) => id));

    await work.db
      .prepare("UPDATE problems SET status = 'sharpening' WHERE id = ?")
      .bind(NEXT)
      .run();
    expect(await loadLivingExample(work.db)).toMatchObject({
      stage: "statement-in-review",
      problem_id: NEXT,
    });
    // A row from before today's identifiers: its other records keep the old name.
    await work.db.prepare("PRAGMA foreign_keys = OFF").run();
    await work.db.prepare("UPDATE problems SET id = 'P-older_id' WHERE id = ?").bind(NEXT).run();
    expect(await loadLivingExample(work.db), "no session can name this problem").toBeNull();
  });
});

test("reviews without weight cannot crowd out the example, and a scan that ends says so", async () => {
  await withoutWorkerLogs(async () => {
    const work = await problemWithWork();
    const [first] = work.claims as [string];
    const { review_id } = await accepted(
      await work.send(`${work.theirs}/review`, reviewOf(first), "peer"),
    );
    for (let sent = 0; sent <= EXAMPLE_READ_LIMIT; sent += 1) {
      expect(await loadLivingExample(work.db)).toMatchObject({ stage: "reviewed", review_id });
      await accepted(
        await work.send(
          `${work.theirs}/review`,
          reviewOf(first, { basis: "LGTM", body_md: `Impression ${sent}.` }),
          "peer",
        ),
      );
    }
    await control(work, review_id, "hidden");
    expect(await loadLivingExample(work.db)).toMatchObject({ stage: "awaits-review" });
    const { results } = await work.db
      .prepare(
        `SELECT name FROM pragma_table_info('reviews')
         WHERE name NOT IN ('review_id', 'source_event_id', 'source_seq')`,
      )
      .all<{ name: string }>();
    const columns = results.map(({ name }) => name).join(", ");
    await work.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO reviews (review_id, source_event_id, source_seq, ${columns})
         SELECT 'R-9' || n.i, 'EV-NONE-' || n.i, 90000 + n.i, ${columns}
         FROM reviews JOIN n WHERE review_id = ?`,
      )
      .bind(EXAMPLE_SCAN_LIMIT, review_id)
      .run();
    // No review that was looked at has a readable event, and at least one was not looked at.
    await expect(loadLivingExample(work.db)).rejects.toBeInstanceOf(ExampleScanEndedError);
  });
});

test("the operator's problems keep their order and an unlisted or hidden one is left out", async () => {
  await withoutWorkerLogs(async () => {
    const work = await problemWithWork();
    const chosen = [
      { problem_id: NEXT, reason: "A small problem for a first session." },
      { problem_id: "P-NOWHERE", reason: "It does not exist." },
      { problem_id: PROBLEM, reason: "It has the most open work." },
    ];
    const ids = async () => (await loadFeaturedProblems(work.db, chosen)).map((p) => p.problem_id);
    expect(await loadFeaturedProblems(work.db, chosen)).toEqual([chosen[0], chosen[2]] as never);
    await work.db.prepare("UPDATE problems SET unlisted = 1 WHERE id = ?").bind(NEXT).run();
    expect(await ids()).toEqual([PROBLEM]);
    await control(work, PROBLEM, "hidden");
    expect(await ids()).toEqual([]);
    expect(await loadFeaturedProblems(work.db, [])).toEqual([]);
  });
});

test("the checked-in list of the operator fits its contract", () => {
  expect(FEATURED_PROBLEMS.length).toBeLessThanOrEqual(FEATURED_PROBLEMS_LIMIT);
  expect(new Set(FEATURED_PROBLEMS.map(({ problem_id }) => problem_id)).size).toBe(
    FEATURED_PROBLEMS.length,
  );
  for (const problem of FEATURED_PROBLEMS)
    expect(FeaturedProblemSchema.parse(problem)).toEqual(problem);
});
