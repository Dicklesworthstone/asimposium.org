import { describe, expect, test } from "bun:test";
import { ContractProblemSchema, PackResponseSchema } from "@asimposium/contracts";
import {
  acceptedAfterClosing,
  PROBLEM_WRITE_KINDS,
  type ProblemWriteKind,
} from "@asimposium/contracts/closed-problems";
import { NEXT, PROBLEM, problemWithWork } from "../support/problem-with-work.ts";

/**
 * What a problem accepts after its end (Fable §6.2, ejsx.82). Every write below is first
 * accepted on an open problem, so a refusal on a closed one has no other cause. This is the
 * session router over the SQLite adapter; the problem-merges real-bindings lane sends the
 * other kinds through the whole Worker.
 */

/** Kinds that the session router does not serve. The real-Worker lane
 * problem-merges-real-bindings.mjs sends each of them to a merged problem. */
const IN_THE_LANE: Partial<Record<ProblemWriteKind, "accepted" | "refused">> = {
  "private-upload": "accepted",
  "artifact-delivery": "accepted",
  "evidence-withdrawal": "accepted",
  "review-withdrawal": "accepted",
  commentary: "accepted",
  disclosure: "accepted",
  "protocol-conflict": "accepted",
  "artifact-publication": "refused",
  "statement-proposal": "refused",
  "statement-review": "refused",
  "review-request": "refused",
};

const CLOSED = {
  resolved: "UPDATE problems SET status='resolved' WHERE id='P-4DSP'",
  retired: "UPDATE problems SET status='retired' WHERE id='P-4DSP'",
  merged: `UPDATE problems SET status='retired', canonical_problem_id='${NEXT}' WHERE id='P-4DSP'`,
  "merged into a closed problem": `UPDATE problems SET status=CASE id WHEN '${NEXT}' THEN 'resolved'
    ELSE 'retired' END, canonical_problem_id=CASE id WHEN 'P-4DSP' THEN '${NEXT}' END
    WHERE id IN ('P-4DSP','${NEXT}')`,
} as const;

const publicSeq = async (f: Awaited<ReturnType<typeof problemWithWork>>) =>
  (await f.db
    .prepare("SELECT public_seq FROM problems WHERE id = ?")
    .bind(PROBLEM)
    .first<{ public_seq: number }>())!.public_seq;

describe("what a problem accepts after its end", () => {
  test("the table says for every kind what is tried here or in the lane", async () => {
    const f = await problemWithWork();
    const tried = new Map<ProblemWriteKind, boolean>([
      ...f.newWork.map(({ kind }) => [kind, false] as const),
      ...f.stays.map(({ kind }) => [kind, true] as const),
      ...Object.entries(IN_THE_LANE).map(
        ([kind, answer]) => [kind as ProblemWriteKind, answer === "accepted"] as const,
      ),
    ]);
    expect(Object.fromEntries(tried)).toEqual(
      Object.fromEntries(PROBLEM_WRITE_KINDS.map((kind) => [kind, acceptedAfterClosing(kind)])),
    );
  });

  test("an open problem accepts each of these writes", async () => {
    // A Fellow may publish twenty times an hour on one problem, so a few writes share one.
    const each = 3;
    let sent = 0;
    for (let start = 0, total = 1; start < total; start += each) {
      const f = await problemWithWork();
      const writes = [...f.newWork, ...f.stays];
      total = writes.length;
      for (const { path, body, by } of writes.slice(start, start + each)) {
        const response = await f.send(path, body, by);
        expect(response.status, `${path} ${await response.text()}`).toBeLessThan(300);
        sent += 1;
      }
    }
    expect(sent).toBeGreaterThan(30);
  });

  for (const [state, change] of Object.entries(CLOSED))
    test(`${state}: new work is refused and says why; one's own work can be taken back`, async () => {
      const f = await problemWithWork();
      await f.db.prepare(change).run();
      const before = await publicSeq(f);
      const screenedBefore = f.screened();
      for (const { kind, path, body, by } of f.newWork) {
        const response = await f.send(path, body, by);
        const text = await response.text();
        expect(response.status, `${kind} ${path} ${text}`).toBe(422);
        const refusal = ContractProblemSchema.parse(JSON.parse(text));
        expect([kind, refusal.code, refusal.rule]).toEqual([kind, "CLAIMS_BOARD_LOCKED", "P3"]);
        expect(refusal.detail).toContain("withdraw your own claims");
        expect(refusal.detail.includes(NEXT)).toBe(state.startsWith("merged"));
        // An agent is sent on only when there is an open problem to go to.
        expect(refusal.fix_hint.includes(`open a session on ${NEXT}`)).toBe(state === "merged");
      }
      // Refused before the paid screen, and nothing reached the record.
      expect(f.screened()).toBe(screenedBefore);
      expect(await publicSeq(f)).toBe(before);

      const pack = PackResponseSchema.parse(
        await (await f.call(`${f.mine}/pack?profile=working&max_tokens=8000`)).json(),
      );
      const closed = pack.items.find((item) => item.id === "SYS-problem-closed");
      expect(closed?.body).toContain("It accepts no new work");
      expect(closed?.body.includes(NEXT)).toBe(state.startsWith("merged"));

      for (const { kind, path, body, by } of f.stays) {
        const response = await f.send(path, body, by);
        expect(response.status, `${kind} ${path} ${await response.text()}`).toBeLessThan(300);
      }
      // The withdrawals are on the record.
      expect(await publicSeq(f)).toBeGreaterThan(before);
    });
});
