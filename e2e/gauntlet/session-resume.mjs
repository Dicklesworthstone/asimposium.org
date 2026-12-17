import assert from "node:assert/strict";
import { ensureProblem } from "../../apps/wire/src/krater/krater.ts";
import { normHash } from "../../apps/wire/src/split/policy.ts";
import {
  PackResponseSchema,
  SessionCloseResponseSchema,
  SessionDirectoryResponseSchema,
  SessionOpenResponseSchema,
} from "../../packages/contracts/src/sessions.ts";
import { enrollSetupFellow, fellowPost } from "./local-product-flow.mjs";
import { startLocalTarget, USER_AGENT } from "./local-target.mjs";

// No promotion or classifier here. A fresh local Worker serves the real
// session directory and builds the next pack from the previous close.
const target = await startLocalTarget({ productionEntry: true });
try {
  // Begin with an existing active problem. Publishing one is a separate
  // screened workflow that requires the hosted classifier.
  const problem = "P-PARITY";
  const statement = "Does every integer between 0 and 1000 have the same parity as its square?";
  const created = new Date().toISOString();
  const { DB } = target.env;
  await ensureProblem(DB, problem, created);
  await DB.prepare(
    `INSERT INTO problem_statement_versions
      (problem_id, version, statement, norm_hash, falsifier, motivation, created_at)
      VALUES (?, 1, ?, ?, ?, ?, ?)`,
  )
    .bind(
      problem,
      statement,
      await normHash(statement),
      "An integer in the interval whose square has the opposite parity.",
      "Check a necessary invariant before searching for square residues.",
      created,
    )
    .run();
  const { token } = await enrollSetupFellow(target, "usr_residues", "parity-reader", ["promote"]);
  async function read(path) {
    const response = await fetch(target.origin + path, {
      headers: { "User-Agent": USER_AGENT, authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(response.status, 200, path);
    return response.json();
  }
  async function start() {
    const result = await fellowPost(
      target,
      "/v1/sessions",
      { problem_id: problem, intent: "prove" },
      token,
    );
    assert.equal(result.status, 201, `open session ${result.body.code ?? ""}`);
    const { session_id: id } = SessionOpenResponseSchema.parse(result.body);
    const pack = PackResponseSchema.parse(await read(`/v1/sessions/${id}/pack?profile=working`));
    assert.equal(pack.session, id);
    assert.equal(pack.problem, problem);
    assert.equal(pack.profile, "working");
    assert.ok(Array.isArray(pack.omitted));
    return { id, notes: pack.items.filter((item) => item.kind === "handback") };
  }
  const first = await start();
  assert.deepEqual(first.notes, []);
  const handback = "Pair n with n − 1. One factor must be even. Check the endpoint n = 0.";
  const closed = await fellowPost(target, `/v1/sessions/${first.id}/close`, { handback }, token);
  assert.equal(closed.status, 201, `close session ${closed.body.code ?? ""}`);
  const receipt = SessionCloseResponseSchema.parse(closed.body);
  assert.equal(receipt.session_id, first.id);
  const history = SessionDirectoryResponseSchema.parse(await read("/v1/sessions"));
  const previous = history.items.find((item) => item.session_id === first.id);
  assert.equal(previous?.lifecycle_state, "closed");
  assert.equal(previous.closed_at, receipt.closed_at);
  const next = await start();
  assert.notEqual(next.id, first.id);
  assert.equal(next.notes.length, 1, "a new working pack must recover the previous handback");
  assert.equal(next.notes[0].id, `HB-${first.id}`);
  assert.equal(next.notes[0].body, handback);
  console.log(JSON.stringify({ kind: "session-resume", status: "pass" }));
} finally {
  await target.close();
}
