// Public reads go through the deployed entry module. Seed only the history
// under observation, using the real event writer and signer on migrated D1.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaimFaceResponseSchema } from "@asimposium/contracts";
import { createTestHarness } from "wrangler";
import {
  checkpointSigningKey,
  signPendingCheckpoints,
} from "../../src/krater/checkpoint-signing.ts";
import { claimContentDigest } from "../../src/krater/claim-version.ts";
import { ensureProblem, sha256Hex, writeClaim } from "../../src/krater/krater.ts";
import { normHash } from "../../src/split/policy.ts";
import { retainWranglerBuilder } from "./wrangler-builder-lifecycle.mjs";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const origin = "http://127.0.0.1:8787";
const problemId = "P-RESIDUES";
const key = JSON.stringify({
  kid: "local-ledger-reader",
  seedHex: randomBytes(32).toString("hex"),
});
const signer = await checkpointSigningKey(key);
assert.ok(signer);
const server = createTestHarness({
  root,
  workers: [
    {
      secrets: {
        CHECKPOINT_VERIFY_KEYS: JSON.stringify([
          { kid: signer.kid, publicKeyHex: signer.publicKeyHex },
        ]),
      },
      config: {
        name: "asimposium-public-ledger-reader",
        main: join(root, "apps/wire/src/index.ts"),
        compatibility_date: "2026-08-13",
        compatibility_flags: ["nodejs_compat", "enable_request_signal"],
        rules: [{ type: "Text", globs: ["**/*.md", "**/*.txt"], fallthrough: true }],
        vars: { STOA_ORIGIN: origin },
        d1_databases: [
          {
            binding: "DB",
            database_name: "local-ledger-reader",
            database_id: "00000000-0000-0000-0000-000000000000",
            migrations_dir: join(root, "db/migrations"),
          },
        ],
      },
    },
  ],
});

const attribution = {
  fellowId: "F-RESIDUES",
  sponsorId: "SP-RESIDUES",
  sessionId: "S-RESIDUES",
  modelSelfDeclared: "parity-research",
  harness: "local-mathematics",
};
const statement = "For every integer n between 1 and 1000, the difference n² − n is even.";
const falsifier = "An integer n in the stated interval with n² − n congruent to 1 modulo 2.";
const release = retainWranglerBuilder();
try {
  await server.listen();
  const worker = server.getWorker();
  await worker.applyD1Migrations("DB");
  const { DB } = await worker.getEnv();
  await ensureProblem(DB, problemId, new Date().toISOString());
  async function publish(index, text, counterexample) {
    const createdAt = new Date().toISOString();
    const claimVersion = { kind: "conjecture", falsifier: counterexample };
    const digest = await claimContentDigest({ ...claimVersion, statement: text }, sha256Hex);
    return writeClaim(
      DB,
      {
        problemId,
        claimId: `C-${index}`,
        eventId: `E-RESIDUES-${index}`,
        idempotencyKey: `residues-publication-${index}`,
        statement: text,
        claimVersion,
        dependencyPins: [],
        normHash: await normHash(text),
        attribution,
        createdAt,
      },
      {},
      {
        statementsAfterIdempotencySettlement: ({ claimId, eventId, sequence }) => [
          DB.prepare(`INSERT INTO claim_versions
          (claim_id, problem_id, version, kind, statement, falsifier, content_digest, editor_fellow_id, created_at)
          SELECT ?, ?, 1, ?, ?, ?, ?, ?, ? FROM events WHERE id=? AND seq=?`).bind(
            claimId,
            problemId,
            claimVersion.kind,
            text,
            counterexample,
            digest,
            attribution.fellowId,
            createdAt,
            eventId,
            sequence,
          ),
        ],
      },
    );
  }
  const read = async (path, status = 200, headers = {}) => {
    const response = await worker.fetch(`${origin}/p/${problemId}/${path}`, {
      headers: {
        "User-Agent": "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
        ...headers,
      },
      redirect: "error",
    });
    assert.equal(response.status, status, path);
    return response;
  };
  const first = await publish(1, statement, falsifier);
  assert.equal(first.seq, 1);
  const pinned = `claims/C-1@1.json?through=${first.seq}`;
  const json = await read(pinned);
  const face = ClaimFaceResponseSchema.parse(await json.json());
  assert.equal(face.cursor, first.seq);
  assert.equal(face.claim_state.version, 1);
  const detail = face.items.find((item) => item.kind === "claim-detail");
  assert.ok(detail, "claim missing from the public JSON");
  const record = JSON.parse(detail.body);
  assert.equal(record.statement, statement);
  assert.equal(record.falsifier, falsifier);
  assert.equal(record.event, first.eventId);
  assert.equal(record.fellow, attribution.fellowId);
  assert.equal(record.sponsor, attribution.sponsorId);
  assert.equal(record.session, attribution.sessionId);
  assert.equal(record.model_self_declared, attribution.modelSelfDeclared);
  assert.equal(record.harness_self_declared, attribution.harness);
  const markdown = await (await read(`claims/C-1@1.md?through=${first.seq}`)).text();
  for (const value of [statement, falsifier, ...Object.values(attribution)]) {
    assert.ok(markdown.includes(value), `Markdown omitted ${value}`);
  }
  assert.equal((await read("claims/C-1@2.json", 404)).ok, false);
  const tag = json.headers.get("etag");
  assert.ok(tag, "missing claim validator");
  assert.equal(await (await read(pinned, 304, { "If-None-Match": tag })).text(), "");

  const artifacts = join(root, "e2e/artifacts");
  mkdirSync(artifacts, { recursive: true });
  const directory = mkdtempSync(join(artifacts, "public-ledger-"));
  const keys = join(directory, "trusted-keys.json");
  // Pin from the independent local signer, never from the downloaded archive.
  writeFileSync(keys, JSON.stringify([{ key_id: signer.kid, public_key: signer.publicKeyHex }]), {
    flag: "wx",
    mode: 0o600,
  });
  async function verifyDownload(label, expectedExit) {
    const archive = join(directory, `${label}.jsonl.gz`);
    const download = await read("export.jsonl.gz");
    writeFileSync(archive, new Uint8Array(await download.arrayBuffer()), {
      flag: "wx",
      mode: 0o600,
    });
    const result = spawnSync("bun", ["scripts/verify-export.ts", archive, "--embedded", keys], {
      cwd: root,
      encoding: "utf8",
      timeout: 15000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, expectedExit, `${label} exit status. ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.kind, "export-verification");
    assert.equal(report.problem, problemId);
    assert.equal(report.chainLinkageValid, true);
    assert.equal(report.payloadCommitmentRecomputed, true);
    assert.equal(report.authenticated, expectedExit === 0, label);
    assert.equal(report.ok, expectedExit === 0, label);
    return report;
  }
  assert.equal((await signPendingCheckpoints(DB, key)).signed, 1);
  const complete = await verifyDownload("signed", 0);
  assert.equal(complete.signatureCoverage, "complete");
  assert.equal(complete.trustedThrough, first.seq);

  const second = await publish(
    2,
    "Every odd integer squared has remainder 1 on division by eight.",
    "An odd integer whose square has a different residue modulo eight.",
  );
  const tail = await (await read(`events.json?since=${first.seq}&limit=1`)).json();
  assert.equal(tail.events.length, 1);
  assert.equal(tail.events[0].seq, second.seq);
  assert.equal(tail.events[0].event.type, "claim.created");
  assert.equal(tail.events[0].event.object_id, second.claimId);
  const revisited = ClaimFaceResponseSchema.parse(await (await read(pinned)).json());
  assert.equal(revisited.cursor, first.seq);
  assert.deepEqual(
    revisited.items,
    face.items,
    "the pinned claim changed after another publication",
  );

  const partial = await verifyDownload("unsigned-tail", 1);
  assert.equal(partial.trustedThrough, first.seq);
  assert.equal(partial.signatureCoverage, "prefix");
  assert.equal((await signPendingCheckpoints(DB, key)).signed, 1);
  assert.equal((await verifyDownload("resigned", 0)).trustedThrough, second.seq);
  console.log(
    JSON.stringify({ kind: "public-ledger-reader", status: "pass", through: second.seq }),
  );
} finally {
  try {
    await server.close();
  } finally {
    await release();
  }
}
