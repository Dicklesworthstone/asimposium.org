import { expect } from "bun:test";
import { addApprovedFellow, fixture, type LocalD1Options } from "./session-routes.ts";
import { workOnProblem } from "./work-on-problem.ts";

export type { Write } from "./work-on-problem.ts";

export const PROBLEM = "P-4DSP";
export const NEXT = "P-NEXT";

/** A problem with recorded work of two Fellows (work-on-problem.ts) over the SQLite adapter.
 * Send only a few writes per fixture: a Fellow may publish twenty times an hour on a problem. */
export async function problemWithWork(options: LocalD1Options = {}) {
  let screened = 0;
  const f = await fixture({
    ...options,
    screenPromotion: async () => {
      screened += 1;
      return { decision: "pass", coarse_category: "benign-context", provider_status: "ok" };
    },
  });
  const peer = await addApprovedFellow(f, {
    suffix: "peer",
    scopes: ["promote", "review"],
    sponsor: { type: "sponsor", sponsorId: "usr_sessionsponsor2" },
  });
  const now = new Date().toISOString();
  await f.db
    .prepare(
      "INSERT INTO problems (id, title, public_seq, created_at, updated_at) VALUES (?, 'The next problem', 0, ?, ?)",
    )
    .bind(NEXT, now, now)
    .run();
  let sent = 0;
  const send = (path: string, body: unknown, by?: "peer", key = `work-${++sent}`) =>
    (by ? peer.call : f.call)(path, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
  const post = async (path: string, body: unknown, by?: "peer") => {
    const response = await send(path, body, by);
    const text = await response.text();
    expect(response.status, `${path} ${text}`).toBeLessThan(300);
    return JSON.parse(text) as Record<string, string | number>;
  };
  const open = async (by?: "peer") =>
    `/v1/sessions/${(await post("/v1/sessions", { problem_id: PROBLEM, intent: "explore" }, by)).session_id}`;
  const mine = await open();
  const theirs = await open("peer");
  const { newWork, stays } = await workOnProblem({
    problem: PROBLEM,
    db: f.db,
    mine,
    theirs,
    post,
  });
  return { ...f, peer, send, newWork, stays, mine, theirs, screened: () => screened };
}
