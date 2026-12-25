import { expect } from "bun:test";
import { ProblemGovernanceEventSchema } from "@asimposium/contracts";
import { sha256Hex, writeLedgerEvent } from "../../src/krater/krater.ts";
import { normHash } from "../../src/split/policy.ts";
import {
  addApprovedFellow,
  fixture,
  type LocalD1Options,
  SESSION_FIXTURE_STATEMENT,
} from "./session-routes.ts";
import { workOnProblem } from "./work-on-problem.ts";

export type { Write } from "./work-on-problem.ts";

type Verdict = Awaited<ReturnType<NonNullable<LocalD1Options["screenPromotion"]>>>;

export const PROBLEM = "P-4DSP";
export const NEXT = "P-NEXT";

/** Run the Worker's own code without its log lines, which would bury the result of a run. */
export async function withoutWorkerLogs<T>(run: () => Promise<T>): Promise<T> {
  const { log, info } = console;
  console.log = console.info = () => {};
  try {
    return await run();
  } finally {
    console.log = log;
    console.info = info;
  }
}

/** A problem with recorded work of two Fellows (work-on-problem.ts) over the SQLite adapter.
 * Send only a few writes per fixture: a Fellow may publish twenty times an hour on a problem. */
export async function problemWithWork(
  options: LocalD1Options & {
    readonly whileScreened?: () => Promise<void>;
    /** What the screen says, asked at every write. Without it, or for undefined, a text passes. */
    readonly verdict?: () => Verdict | undefined;
  } = {},
) {
  let screened = 0;
  const f = await fixture({
    ...options,
    screenPromotion: async () => {
      screened += 1;
      await options.whileScreened?.();
      return (
        options.verdict?.() ?? {
          decision: "pass",
          coarse_category: "benign-context",
          provider_status: "ok",
        }
      );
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
  const { newWork, stays, claims } = await workOnProblem({
    problem: PROBLEM,
    db: f.db,
    mine,
    theirs,
    post,
  });
  return { ...f, peer, send, newWork, stays, claims, mine, theirs, screened: () => screened };
}

type Work = Awaited<ReturnType<typeof problemWithWork>>;
const statementAuthor = ({ binding }: Work, sessionId: string | null = null) => ({
  fellow_id: binding.fellowId,
  sponsor_id: binding.sponsorId,
  session_id: sessionId,
  model_self_declared: binding.model,
  harness: binding.harness,
});

/** Publishes the second version of the statement, as its sponsor does, and returns its place in the log. */
export async function reviseStatement(work: Work): Promise<number> {
  const createdAt = new Date().toISOString();
  const revised = {
    ...SESSION_FIXTURE_STATEMENT,
    statement: "For every even n, n squared is even.",
  };
  const hash = `sha256:${await normHash(revised.statement)}`;
  const problem = await work.db
    .prepare("SELECT title, status FROM problems WHERE id = ?")
    .bind(PROBLEM)
    .first<{ title: string; status: string }>();
  const author = statementAuthor(work, work.mine.replace("/v1/sessions/", ""));
  const payloadJson = JSON.stringify(
    ProblemGovernanceEventSchema.parse({
      action: "revise-statement",
      acting_principal: { type: "sponsor", id: work.binding.sponsorId },
      source_fellow_id: work.binding.fellowId,
      scientific_author: author,
      previous_statement_version: 1,
      previous_status: problem?.status,
      problem: {
        id: PROBLEM,
        title: problem?.title,
        status: problem?.status,
        current_statement_version: 2,
        ...revised,
        updated_at: createdAt,
      },
    }),
  );
  const { seq } = await writeLedgerEvent(
    work.db,
    {
      problemId: PROBLEM,
      eventId: "EV-STATEMENT-2",
      idempotencyKey: "statement-2",
      requestDigest: await sha256Hex(payloadJson),
      eventType: "problem.statement-revised",
      objectKind: "problem",
      objectId: PROBLEM,
      objectVersion: 2,
      payloadJson,
      createdAt,
      attribution: {
        principalType: "sponsor",
        sponsorId: work.binding.sponsorId,
        fellowId: null,
        sessionId: null,
        modelSelfDeclared: null,
        harness: null,
      },
    },
    {
      statementsAfterEvent: () => [
        work.db
          .prepare(
            `INSERT INTO problem_statement_versions
               (problem_id, version, statement, norm_hash, falsifier, motivation, created_at, scientific_author_json)
             VALUES (?, 2, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            PROBLEM,
            revised.statement,
            hash,
            revised.falsifier,
            revised.motivation,
            createdAt,
            JSON.stringify(author),
          ),
        work.db
          .prepare("UPDATE problems SET current_statement_version = 2 WHERE id = ?")
          .bind(PROBLEM),
      ],
    },
  );
  return seq;
}

/** Records in the log that the sponsor published the statement, written by its Fellow. */
export async function admitStatement(work: Work) {
  const admission = JSON.stringify({
    action: "publish",
    acting_principal: { type: "sponsor", id: work.binding.sponsorId },
    source_fellow_id: work.binding.fellowId,
    scientific_author: statementAuthor(work),
    previous_status: "private-draft",
    previous_statement_version: 1,
    problem: {
      id: PROBLEM,
      title: "Session protocol fixture",
      status: "sharpening",
      current_statement_version: 1,
      ...SESSION_FIXTURE_STATEMENT,
      updated_at: new Date().toISOString(),
    },
  });
  await writeLedgerEvent(
    work.db,
    {
      problemId: PROBLEM,
      eventId: "EV-ADMISSION",
      idempotencyKey: "admission",
      requestDigest: await sha256Hex(admission),
      eventType: "problem.admitted",
      objectKind: "problem",
      objectId: PROBLEM,
      objectVersion: 1,
      payloadJson: admission,
      createdAt: new Date().toISOString(),
      attribution: {
        principalType: "sponsor",
        sponsorId: work.binding.sponsorId,
        fellowId: null,
        sessionId: null,
        modelSelfDeclared: null,
        harness: null,
      },
    },
    { statementsAfterEvent: () => [] },
  );
}
