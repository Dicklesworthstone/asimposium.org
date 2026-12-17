import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalReadinessReceipt,
  REQUIRED_READINESS_PROOFS,
  ReadinessReceiptSchema,
} from "../../packages/contracts/src/readiness.ts";
import { buildReadinessReceipt } from "../build-readiness-receipt.ts";

const script = fileURLToPath(new URL("../build-readiness-receipt.ts", import.meta.url));
const scope = {
  origin: "https://a-staging.asimposium.org",
  revision: "a".repeat(40),
  runId: "receipt-reducer-test",
};
const privateBody = "private-evidence-must-stay-in-the-input-file";
const now = Date.parse("2026-11-27T12:00:15.000Z");

function checkedObservations() {
  const actor = {
    problem_id: "P-REHEARSAL",
    sponsor_id: "usr_gallery_owner",
    fellow_id: privateBody,
    release_sha256: "e".repeat(64),
  };
  const work = { ...actor, session_id: `S-${"A".repeat(26)}` };
  const source = { workshop_id: `W-${"B".repeat(26)}`, workshop_version: 1 };
  const claim = { claim_id: "C-9", version: 1, seq: 13 };
  const digest = "c".repeat(64);
  const before = {
    limit: 5,
    remaining: 5,
    window_seconds: 120,
    sponsor_limit: 50,
    sponsor_remaining: 40,
  };
  return [
    {
      ...actor,
      enrollment_id: "ASIMP-EN-1234567890",
      status: "approved",
      worker_revision: scope.revision,
      agora_revision: scope.revision,
      capabilities_sha256: "1".repeat(64),
      health_sha256: "2".repeat(64),
    },
    { ...work, intent: "explore" },
    { ...work, profile: "working", cursor: 12, promotion_budget: before },
    { ...work, ...source, type: "claim-draft" },
    { ...work, ...source, ...claim, content_sha256: digest },
    {
      ...work,
      ...claim,
      event: "claim.created",
      object_kind: "claim",
      json_sha256: digest,
      markdown_sha256: digest,
      html_sha256: digest,
    },
    { ...work, before: 12, after: 13 },
    { ...work, before, after: { ...before, remaining: 4, sponsor_remaining: 39 } },
  ];
}

function makeObservations(options: { readonly skip?: number; readonly at?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "asimposium-readiness-reducer-"));
  const at = options.at ?? now;
  const observations = checkedObservations();
  const files = REQUIRED_READINESS_PROOFS.map((proof, index) => {
    const file = join(directory, `${proof.proof_id}.json`);
    const document = {
      record: "readiness_observation",
      mode: "mock_free",
      ...proof,
      result: "pass",
      origin: scope.origin,
      revision: scope.revision,
      environment: "staging",
      run_id: scope.runId,
      observed_at: new Date(at - (10 - index) * 1000).toISOString(),
      expires_at: new Date(at + (60 - index) * 1000).toISOString(),
      observation: observations[index],
    };
    const raw = `${JSON.stringify(document, null, 2)}\n`;
    if (index !== options.skip) writeFileSync(file, raw, { mode: 0o600 });
    return { file, document, raw };
  });
  return { directory, files };
}

test("receipt bytes are canonical and each digest covers the retained original observation", () => {
  const { directory, files } = makeObservations();
  const text = buildReadinessReceipt(directory, scope, now);
  const receipt = ReadinessReceiptSchema.parse(JSON.parse(text));
  expect(text).toBe(canonicalReadinessReceipt(receipt));
  expect(buildReadinessReceipt(directory, scope, now + 1)).toBe(text);
  expect(text).not.toContain(privateBody);
  expect(text).not.toContain("usr_gallery_owner");
  expect(text).not.toContain("P-REHEARSAL");
  const last = files.at(-1);
  if (!last) throw new Error("fixture must contain an observation");
  expect(receipt.observed_at).toBe(last.document.observed_at);
  expect(receipt.expires_at).toBe(last.document.expires_at);
  expect(receipt.proofs.map((proof) => proof.evidence_sha256)).toEqual(
    files.map(({ raw }) => createHash("sha256").update(raw).digest("hex")),
  );
});

test("valid envelopes do not redeem a different journey or an invisible write", () => {
  const mutations: [number, Record<string, unknown>][] = [
    [0, { agora_revision: "b".repeat(40) }],
    [0, { worker_revision: "b".repeat(40) }],
    [1, { problem_id: "P-OTHER" }],
    [2, { profile: "review" }],
    [2, { promotion_budget: undefined }],
    [3, { workshop_id: `W-${"C".repeat(26)}` }],
    [4, { workshop_version: 2 }],
    [5, { session_id: `S-${"Z".repeat(26)}` }],
    [5, { fellow_id: "different-fellow" }],
    [5, { sponsor_id: "usr_other" }],
    [5, { version: 2 }],
    [5, { seq: 14 }],
    [5, { event: "claim.revised" }],
    [5, { json_sha256: "b".repeat(64) }],
    [5, { markdown_sha256: "d".repeat(64) }],
    [5, { html_sha256: "a".repeat(64) }],
    [5, { claim_id: "C-8" }],
    [6, { before: 13, after: 14 }],
    [6, { after: 12 }],
    [7, { before: undefined }],
    [7, { after: { remaining: 4 } }],
    [7, { release_sha256: "4".repeat(64) }],
  ];
  for (const [index, change] of mutations) {
    const { directory, files } = makeObservations();
    const item = files[index];
    if (!item) throw new Error("fixture unavailable");
    writeFileSync(
      item.file,
      JSON.stringify({
        ...item.document,
        observation: { ...item.document.observation, ...change },
      }),
    );
    expect(() => buildReadinessReceipt(directory, scope, now)).toThrow();
  }
});

test("reject duplicate or reversed journey proofs, including plausible but empty facts", () => {
  const { directory, files } = makeObservations();
  const [first, second] = files;
  if (!first || !second) throw new Error("fixture unavailable");
  for (const raw of [
    second.raw,
    JSON.stringify({ ...first.document, observation: { index: 0 } }),
    JSON.stringify({ ...first.document, observed_at: new Date(now - 1).toISOString() }),
  ]) {
    writeFileSync(first.file, raw);
    expect(() => buildReadinessReceipt(directory, scope, now)).toThrow();
  }
});

test("missing, mixed, expired, or fixture observations cannot produce a receipt", () => {
  const missing = makeObservations({ skip: 7 });
  expect(() => buildReadinessReceipt(missing.directory, scope, now)).toThrow();
  for (const mutation of [
    { run_id: "different-run" },
    { origin: "https://a.asimposium.org" },
    { revision: "b".repeat(40) },
    { proof_id: "invented_proof" },
    { expires_at: "2026-11-27T12:00:14.000Z" },
    { mode: "fixture" },
    { evidence_sha256: "f".repeat(64) },
  ]) {
    const { directory, files } = makeObservations();
    const [first] = files;
    if (!first) throw new Error("fixture must contain an observation");
    writeFileSync(first.file, JSON.stringify({ ...first.document, ...mutation }));
    expect(() => buildReadinessReceipt(directory, scope, now)).toThrow();
  }
});

test("an observation must be a bounded regular file rather than a symbolic link", () => {
  const { directory, files } = makeObservations({ skip: 0 });
  const [first, second] = files;
  if (!first || !second) throw new Error("fixture must contain two observations");
  symlinkSync(second.file, first.file);
  expect(() => buildReadinessReceipt(directory, scope, now)).toThrow();
  const oversized = makeObservations();
  if (!oversized.files[0]) throw new Error("fixture must contain an observation");
  writeFileSync(oversized.files[0].file, "x".repeat(256 * 1024 + 1));
  expect(() => buildReadinessReceipt(oversized.directory, scope, now)).toThrow();
});

test("command output contains only the receipt and invalid observations emit no private bytes", () => {
  const { directory, files } = makeObservations({ at: Date.now() });
  const args = [script, directory, scope.origin, scope.revision, scope.runId];
  const pass = spawnSync(process.execPath, args, { encoding: "utf8" });
  expect(pass.status).toBe(0);
  expect(pass.stderr).toBe("");
  expect(pass.stdout).toBe(buildReadinessReceipt(directory, scope));
  const [first] = files;
  if (!first) throw new Error("fixture must contain an observation");
  writeFileSync(first.file, `not valid JSON ${privateBody}`);
  const fail = spawnSync(process.execPath, args, { encoding: "utf8" });
  expect(fail.status).toBe(1);
  expect(fail.stdout).toBe("");
  expect(fail.stderr).not.toContain(privateBody);
  expect(fail.stderr).not.toContain(directory);
});
