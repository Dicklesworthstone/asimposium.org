import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { READER_SHA256, ReplayName } from "../../packages/contracts/src/formal-replay.ts";
import { bindStudy, decodeRecord, lockLimit, prepareStudy, studyLimit } from "./binding.ts";
import { checkReference, type inspect } from "./replay.ts";

const usage = `bun scripts/frankenlean/main.ts pack --wasm reader.wasm --out reader.html
bun scripts/frankenlean/main.ts check --wasm reader.wasm --capsule FILE --declaration NAME
bun scripts/frankenlean/main.ts study --claim FILE --evidence FILE [--review FILE] --reference FILE --lock FILE --out study.json
bun scripts/frankenlean/main.ts demo --wasm reader.wasm --capsule FILE --study FILE --study-sha256 HEX --revision FILE --revision-sha256 HEX --lock FILE --out example.html
For a saved study, add --study FILE --study-sha256 HEX --lock FILE to pack or replace --declaration in check.
Optionally include --later-claim FILE for that exact version. For demo supply both --later-claim FILE and --later-revision FILE together.`;

export function digest(bytes: string | Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function bundleWorker(entry: "worker.ts" | "study-worker.ts") {
  const built = await Bun.build({
    entrypoints: [`${import.meta.dir}/${entry}`],
    target: "browser",
    format: "iife",
    minify: true,
  });
  const [worker] = built.outputs;
  if (!built.success || built.outputs.length !== 1 || !worker)
    throw new Error(`Cannot bundle ${entry}`);
  return new Uint8Array(await worker.arrayBuffer());
}

async function read(path: string, limit: number) {
  const file = Bun.file(path);
  if (!file.size || file.size > limit || !(await file.stat()).isFile())
    throw new Error("File missing or outside size limits");
  const bytes = await file.slice(0, limit + 1).bytes();
  if (bytes.length > limit || bytes.length !== file.size)
    throw new Error("Input changed during read");
  return bytes;
}

async function readJson(path: string): Promise<unknown> {
  return decodeRecord(await read(path, studyLimit));
}

async function check(worker: Blob, request: unknown) {
  const url = URL.createObjectURL(worker);
  let workerJob: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const job = new Worker(url);
    workerJob = job;
    return await new Promise<Awaited<ReturnType<typeof inspect>>>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Check timed out")), 90000);
      job.onmessage = ({ data }) => {
        if (data.error) reject(new Error(data.error));
        else resolve(data.report);
      };
      job.onerror = job.onmessageerror = () => reject(new Error("Worker failed"));
      job.postMessage(request);
    });
  } finally {
    clearTimeout(timer);
    workerJob?.terminate();
    URL.revokeObjectURL(url);
  }
}

// This is a local teaching example, never a general-purpose route for
// embedding arbitrary capsules or suggesting a review of someone's files.
type BoundStudy = Awaited<ReturnType<typeof bindStudy>>;
const sample = {
  transport: "60d02c4758caa1fa33a13a69a41f887e436d447194eb6af05897152c1a500e17",
  source: "9ce630a884f48836718171e531673db5627e1b1b1b831234c89a16f92f5d2b19",
  lock: "feff26e51b6e95db45e322b6715d1db4726706856dd037eb068bed1a7cc792bf",
};

export function checkExamplePair(first: BoundStudy, second: BoundStudy) {
  const a = first.context;
  const b = second.context;
  if (
    a.problem !== b.problem ||
    !a.claim.endsWith("@1") ||
    b.claim !== `${a.claim.split("@")[0]}@2` ||
    a.cursor >= b.claim_seq ||
    a.statement !== "For all natural numbers x and y, x % y < y." ||
    b.statement !== "For all natural numbers x and y with 0 < y, x % y < y." ||
    [first, second].some(
      ({ context, reference }) =>
        context.source_sha256 !== sample.source ||
        context.lock_sha256 !== sample.lock ||
        reference.requested !== "Nat.mod_lt" ||
        reference.transport.sha256 !== sample.transport,
    )
  )
    throw new Error("Expected the two ordered remainder studies and their original inputs");
  checkReference(first.reference, second.reference);
}

async function exampleNotices() {
  const revision = "360cd5e1f9b57ee9ea9782f9c0fd2c035645350a";
  const repository = process.env.FRANKEN_LEAN_ROOT ?? "/dp/franken_lean";
  const upstream = (file: string) =>
    execFileSync("git", ["-C", repository, "show", `${revision}:${file}`], {
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 128 * 1024,
    });
  const notice = async (path: string) =>
    new TextDecoder("utf-8", { fatal: true }).decode(
      await read(`${import.meta.dir}/../../${path}`, 128 * 1024),
    );
  return {
    ASImposium: await notice("LICENSE"),
    FrankenLean: upstream("LICENSE"),
    Lean: upstream("vendor/lean4-src/LICENSE"),
    "Lean dependencies": upstream("vendor/lean4-src/LICENSES"),
    Zod: await notice("packages/contracts/node_modules/zod/LICENSE"),
  };
}

async function main() {
  const {
    positionals,
    values: v,
    tokens,
  } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    tokens: true,
    options: {
      wasm: { type: "string" },
      capsule: { type: "string" },
      declaration: { type: "string" },
      out: { type: "string" },
      study: { type: "string" },
      "study-sha256": { type: "string" },
      "later-claim": { type: "string" },
      "later-revision": { type: "string" },
      revision: { type: "string" },
      "revision-sha256": { type: "string" },
      lock: { type: "string" },
      claim: { type: "string" },
      evidence: { type: "string" },
      review: { type: "string" },
      reference: { type: "string" },
    },
  });
  const [action] = positionals;
  const anchor = v["study-sha256"]?.trim().toLowerCase();
  const used = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (!token.value?.trim() || used.has(token.name)) throw new Error(usage);
    used.add(token.name);
  }
  const assembling = action === "study";
  const example = action === "demo";
  const revisionHash = v["revision-sha256"]?.trim().toLowerCase();
  const allowed = assembling
    ? ["claim", "evidence", "reference", "lock", "out", "review"]
    : [
        "wasm",
        "study",
        "study-sha256",
        "later-claim",
        "lock",
        ...(example
          ? ["capsule", "out", "revision", "revision-sha256", "later-revision"]
          : action === "pack"
            ? ["out"]
            : ["capsule", "declaration"]),
      ];
  if (positionals.length !== 1 || [...used].some((key) => !allowed.includes(key)))
    throw new Error(usage);
  if (assembling) {
    if (!v.claim || !v.evidence || !v.reference || !v.lock || !v.out) throw new Error(usage);
  } else if (example) {
    if (
      !v.wasm ||
      !v.out ||
      !v.study ||
      !anchor ||
      !v.lock ||
      !v.capsule ||
      !v.revision ||
      !!v["later-claim"] !== !!v["later-revision"] ||
      !revisionHash
    )
      throw new Error(usage);
  } else if (
    !v.wasm ||
    (v["later-claim"] && !v.study) ||
    !!v.study !== !!anchor ||
    !!v.study !== !!v.lock ||
    !(action === "pack" ? v.out : action === "check" && v.capsule && !!v.declaration !== !!v.study)
  )
    throw new Error(usage);
  const source = await bundleWorker("worker.ts");
  const workerHash = digest(source);
  const lock = v.lock ? await read(v.lock, lockLimit) : undefined;
  if (assembling && v.claim && v.evidence && v.reference && v.out && lock) {
    const { bytes, context } = await prepareStudy(
      {
        claim: await readJson(v.claim),
        evidence: await readJson(v.evidence),
        review: v.review ? await readJson(v.review) : undefined,
        reference: await readJson(v.reference),
        lock,
      },
      workerHash,
    );
    await writeFile(v.out, bytes, { flag: "wx", mode: 0o600 });
    console.log(
      JSON.stringify({ study_sha256: context.study_sha256, independent_review_required: true }),
    );
    return;
  }
  if (!v.wasm) throw new Error(usage);
  const core = await read(v.wasm, 8 * 1024 * 1024);
  if (digest(core) !== READER_SHA256) throw new Error("Unrecognized reader build");
  const open = async (path: string, hash: string, later?: string) =>
    bindStudy(
      await read(path, studyLimit),
      hash,
      workerHash,
      later ? await read(later, studyLimit) : undefined,
    );
  const study = v.study && anchor ? await open(v.study, anchor, v["later-claim"]) : null;
  if (study && (!lock || study.context.lock_sha256 !== digest(lock)))
    throw new Error("Lock digest mismatch");
  if ((action === "pack" || example) && v.out) {
    const encoded = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
    let demo:
      | {
          revision: BoundStudy;
          capsule: string;
          notices: Awaited<ReturnType<typeof exampleNotices>>;
        }
      | undefined;
    if (example) {
      if (!study || !v.revision || !revisionHash || !v.capsule) throw new Error(usage);
      const revision = await open(v.revision, revisionHash, v["later-revision"]);
      checkExamplePair(study, revision);
      const bytes = await read(v.capsule, 3794481);
      if (digest(bytes) !== sample.transport) throw new Error("Expected the pinned Init sample");
      // Compare against an actual execution, even if both files agree with
      // each other. No cached result is handed to the UI as a local check.
      await check(new Blob([source], { type: "text/javascript" }), {
        core,
        bytes,
        name: study.reference.requested,
        workerHash,
        expected: study.reference,
      });
      demo = { revision, capsule: encoded(bytes), notices: await exampleNotices() };
    }
    const resources = JSON.stringify({
      study,
      demo,
      // Keep the proof checker byte-identical for existing reviewed studies.
      // A reader with fixed records never accepts external studies.
      studyWorker: study ? null : encoded(await bundleWorker("study-worker.ts")),
      studyLimit,
      lockLimit,
      workerHash,
      worker: encoded(source),
      core: encoded(core),
    });
    const template = (await Bun.file(`${import.meta.dir}/reader.html`).text()).replace(
      "ASSET_HASH",
      digest(resources),
    );
    const script = template.split("<script>")[1]?.split("</script>")[0];
    if (!script) throw new Error("Missing reader code");
    const html = template
      .replace("SCRIPT_HASH", encoded(Buffer.from(digest(script), "hex")))
      .replace("REPLAY_DATA", encoded(Buffer.from(resources)));
    await writeFile(v.out, html, { flag: "wx", mode: 0o600 });
    console.log(
      JSON.stringify({
        html_sha256: digest(html),
        reader_sha256: READER_SHA256,
        worker_sha256: workerHash,
      }),
    );
  } else if (v.capsule) {
    const name = ReplayName.parse(study?.reference.requested ?? v.declaration);
    const bytes = await read(v.capsule, 64 * 1024 * 1024);
    const report = await check(new Blob([source], { type: "text/javascript" }), {
      core,
      bytes,
      name,
      workerHash,
      expected: study?.reference,
    });
    console.log(JSON.stringify(study ? { snapshot: study.context, report } : report));
    const { observation } = report;
    if (!("target" in observation && observation.target)) {
      process.exitCode = { rejected: 1, malformed: 2, inconclusive: 3, accepted: 4 }[
        observation.verdict.status
      ];
    }
  }
}
if (import.meta.main) {
  main().catch((error) => {
    console.error(
      error instanceof Error && error.name === "Error"
        ? error.message
        : "Invalid inputs. Check paths, schema and digests.",
    );
    process.exitCode = 5;
  });
}
