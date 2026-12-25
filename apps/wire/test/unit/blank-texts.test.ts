import { expect, test } from "bun:test";
import { problemProposalFixture } from "../support/problem-proposal.ts";
import { PROBLEM, problemWithWork, withoutWorkerLogs } from "../support/problem-with-work.ts";

// A text that a request needs must say something (ejsx.110). A falsifier of three spaces used to
// become a published problem without one. The contracts test names every such field; here each
// write route gets its valid body with one sentence blanked. SQLite adapter, not native D1.
const BLANK = "\u00a0 \n\t ".repeat(4);

/** A sentence that may be missing altogether may also say nothing. */
const OPTIONAL = new Set(["expected_evidence"]);

/** Copies of a body, each with another sentence blanked, and the name of that field. */
function blanked(value: unknown, name = ""): [string, unknown][] {
  if (typeof value === "string")
    return /\s/.test(value) && !OPTIONAL.has(name) ? [[name, BLANK]] : [];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, part]) =>
    blanked(part, Array.isArray(value) ? name : key).map(([field, copy]): [string, unknown] => [
      field,
      Array.isArray(value)
        ? value.map((one, index) => (String(index) === key ? copy : one))
        : { ...value, [key]: copy },
    ]),
  );
}

test(
  "no write route accepts a sentence that is only white space",
  () =>
    withoutWorkerLogs(async () => {
      const work = await problemWithWork();
      const stored = async () => {
        const count = (table: string) => `(SELECT count(*) FROM ${table}) AS ${table}`;
        const tables = ["events", "leases", "synthesis_drafts", "workshop_objects", "sessions"];
        return work.db.prepare(`SELECT ${tables.map(count).join(", ")}`).first();
      };
      const before = await stored();
      const accepted: string[] = [];
      const asked = new Set<string>();
      for (const { path, body, by, kind } of [...work.newWork, ...work.stays])
        for (const [field, copy] of blanked(body)) {
          const response = await work.send(path, copy, by);
          const problem = (await response.json()) as { code?: string; fix_hint?: string };
          if (response.status !== 422 || !problem.fix_hint)
            accepted.push(`${kind} ${field}: ${response.status} ${problem.code}`);
          asked.add(`${kind} ${field}`);
        }
      expect(accepted).toEqual([]);
      expect(await stored()).toEqual(before);
      for (const wanted of [
        "evidence body_md",
        "hypothesis body_md",
        "lease deliverable",
        "lease objective",
        "question-withdrawal reason",
        "review body_md",
        "synthesis selection_policy",
        "workshop-note body_md",
      ])
        expect([...asked]).toContain(wanted);
    }),
  60_000,
);

test("a problem is not proposed without a statement, a falsifier or a motivation", async () => {
  const f = await problemProposalFixture();
  const proposal = {
    title: "Edges of a finite tree",
    statement: "Every finite nonempty tree has one fewer edge than vertices.",
    falsifier: "A finite nonempty tree with a different edge count.",
    motivation: "Establish the invariant for a later graph argument.",
    areas: ["combinatorics"],
  };
  try {
    const problems = () => f.sql.query("SELECT count(*) AS n FROM problems").get();
    const before = problems();
    for (const [field, copy] of blanked(proposal)) {
      const response = await f.propose(copy as object);
      const text = await response.text();
      expect(response.status, `${field} ${text}`).toBe(422);
      expect(JSON.parse(text), field).toMatchObject({ fix_hint: expect.any(String) });
    }
    expect(problems()).toEqual(before);
    expect((await f.propose(proposal)).status).toBe(201);
  } finally {
    f.sql.close();
  }
});

test(
  "a draft from before the rule can be read and corrected, not published",
  () =>
    withoutWorkerLogs(async () => {
      const work = await problemWithWork();
      const { body } = work.newWork.find(
        ({ kind, path }) => kind === "hypothesis" && path.startsWith(work.mine),
      )!;
      const draft = {
        type: "scratch",
        title: "A route",
        body_md: "Notes on the route.",
        relates_to: [],
        publication: { object_kind: "hypothesis", payload: body as Record<string, unknown> },
      };
      const push = await work.send(`${work.mine}/workshop`, draft);
      const { workshop_id, version } = (await push.json()) as Record<string, string | number>;
      const old = {
        ...draft.publication,
        payload: { ...draft.publication.payload, body_md: BLANK },
      };
      // The log of a workshop refuses every change. An old row can only be made without that guard.
      const guards = await work.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'workshop_revisions'",
        )
        .all<{ name: string }>();
      for (const { name } of guards.results) await work.db.prepare(`DROP TRIGGER "${name}"`).run();
      for (const table of ["workshop_objects", "workshop_revisions"])
        await work.db
          .prepare(`UPDATE ${table} SET publication_json = ? WHERE workshop_id = ?`)
          .bind(JSON.stringify(old), workshop_id!)
          .run();

      const read = await work.call(`${work.mine}/workshop/${workshop_id}`);
      const { object } = (await read.json()) as { object: { publication: unknown } };
      expect(read.status).toBe(200);
      expect(object.publication).toEqual(old);

      const events = async () =>
        work.db
          .prepare("SELECT count(*) AS n FROM events WHERE problem_id = ?")
          .bind(PROBLEM)
          .first();
      const before = await events();
      const selected = { workshop_id, expected_workshop_version: version };
      const refused = await work.send(`${work.mine}/hypotheses`, selected);
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ code: "PROMOTE_BODY_INVALID", rule: "A5" });
      expect(await events()).toEqual(before);

      const { publication } = draft;
      const corrected = await work.send(`${work.mine}/workshop`, {
        workshop_id,
        base_version: version,
        publication,
      });
      expect(corrected.status, await corrected.clone().text()).toBeLessThan(300);
      const published = await work.send(`${work.mine}/hypotheses`, {
        workshop_id,
        expected_workshop_version: Number(version) + 1,
      });
      expect(published.status, await published.clone().text()).toBe(201);
    }),
  60_000,
);
