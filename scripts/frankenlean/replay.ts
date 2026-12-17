import {
  JudgeOutput,
  READER_SHA256,
  ReplayName,
  ReplayReference,
} from "../../packages/contracts/src/formal-replay.ts";

const maxBytes = 64 * 1024 * 1024;
const encoder = new TextEncoder();

export async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function describe(bytes: Uint8Array<ArrayBuffer>) {
  return { bytes: bytes.length, sha256: await sha256(bytes) };
}

async function unpack(input: Uint8Array<ArrayBuffer>, limit: number) {
  if (input[0] !== 31 || input[1] !== 139) return input;
  // Limit the input to each inflater step too. A single compressed chunk
  // could otherwise enqueue far more than the output budget before a read.
  let position = 0;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      const chunk = input.subarray(position, position + 8192);
      position += chunk.length;
      if (chunk.length) controller.enqueue(chunk);
      else controller.close();
    },
  }).pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      throw new Error(limit < maxBytes ? "REFERENCE_MISMATCH" : "Expanded input exceeds 64 MiB");
    }
    chunks.push(value);
  }
  const raw = new Uint8Array(length);
  let offset = 0;
  for (const c of chunks) {
    raw.set(c, offset);
    offset += c.length;
  }
  return raw;
}

// No filesystem, argv, network, clock or environment. This is the entire
// host interface available to the pinned WASI binary in both clients.
async function invoke(core: Uint8Array<ArrayBuffer>, input: Uint8Array, requested: string) {
  const module = await WebAssembly.compile(core);
  const prefix = encoder.encode(requested);
  let offset = 0;
  const outputs = new Uint8Array(65536);
  let written = 0;
  let memory: WebAssembly.Memory;
  const exit = Symbol();
  let code = 0;
  const view = () => new DataView(memory.buffer);
  const put = (p: number, n: number) => view().setUint32(p, n, true);
  const get = (p: number) => view().getUint32(p, true);
  const flat = () => new Uint8Array(memory.buffer);
  const wasi = {
    environ_get: () => 0,
    environ_sizes_get(count: number, size: number) {
      put(count, 0);
      put(size, 0);
      return 0;
    },
    clock_time_get: () => 52,
    sched_yield: () => 0,
    random_get(p: number, n: number) {
      if (n < 0 || n > 65536) return 28;
      crypto.getRandomValues(new Uint8Array(memory.buffer, p, n));
      return 0;
    },
    proc_exit(status: number) {
      code = status;
      throw exit;
    },
    fd_read(fd: number, iov: number, count: number, result: number) {
      if (fd !== 0) return 8;
      const start = offset;
      for (let i = 0; i < count; i++) {
        const p = iov + 8 * i;
        let dest = get(p),
          left = get(p + 4);
        while (left && offset <= prefix.length) {
          flat()[dest++] = offset === 0 ? prefix.length : (prefix[offset - 1] ?? 0);
          offset++;
          left--;
        }
        if (left) {
          const pos = offset - prefix.length - 1;
          const take = Math.min(left, input.length - pos);
          flat().set(input.subarray(pos, pos + take), dest);
          offset += take;
        }
      }
      put(result, offset - start);
      return 0;
    },
    fd_write(fd: number, iov: number, count: number, result: number) {
      if (fd !== 1) throw new Error("Judge diagnostic");
      const start = written;
      for (let i = 0; i < count; i++) {
        const p = iov + 8 * i,
          addr = get(p),
          n = get(p + 4);
        if (n > outputs.length - written) throw new Error("Output too large");
        outputs.set(new Uint8Array(memory.buffer, addr, n), written);
        written += n;
      }
      put(result, written - start);
      return 0;
    },
  };
  for (const entry of WebAssembly.Module.imports(module)) {
    if (
      entry.module !== "wasi_snapshot_preview1" ||
      entry.kind !== "function" ||
      !Object.hasOwn(wasi, entry.name)
    )
      throw new Error("Unsupported checker import");
  }
  const instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasi });
  const start = instance.exports._start;
  if (!(instance.exports.memory instanceof WebAssembly.Memory) || typeof start !== "function")
    throw new Error("Missing entry point");
  memory = instance.exports.memory;
  try {
    start();
  } catch (e) {
    if (e !== exit) throw e;
  }
  const result = JudgeOutput.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(outputs.subarray(0, written))),
  );
  if (
    offset !== input.length + prefix.length + 1 ||
    ["accepted", "rejected", "malformed", "inconclusive"][code] !== result.verdict.status ||
    ("target" in result && result.target && result.target.name !== requested)
  )
    throw new Error("Judge response disagrees with request");
  return result;
}

export function checkReference(
  expected: ReplayReference,
  result: Awaited<ReturnType<typeof inspect>>,
) {
  // Both observations have passed the same strict schema. No prefix match,
  // accepting an axiom as a theorem, or reusing an earlier partial slice.
  const actual = ReplayReference.safeParse(result);
  if (
    !actual.success ||
    JSON.stringify(actual.data) !== JSON.stringify(ReplayReference.parse(expected))
  )
    throw new Error("REFERENCE_MISMATCH");
}

export async function inspect(
  core: Uint8Array<ArrayBuffer>,
  workerHash: string,
  bytes: Uint8Array<ArrayBuffer>,
  name: string,
  expected?: ReplayReference,
) {
  const requested = ReplayName.parse(name);
  if (!bytes.length || bytes.length > maxBytes) throw new Error("Invalid input size");
  const transport = await describe(bytes);
  if (
    expected &&
    (expected.requested !== requested ||
      expected.worker_sha256 !== workerHash ||
      expected.transport.bytes !== transport.bytes ||
      expected.transport.sha256 !== transport.sha256)
  )
    throw new Error("REFERENCE_MISMATCH");
  if ((await sha256(core)) !== READER_SHA256) throw new Error("Unrecognized checker");
  const raw = await unpack(bytes, expected?.capsule.bytes ?? maxBytes);
  if (!raw.length) throw new Error("Empty capsule");
  const capsule = raw === bytes ? transport : await describe(raw);
  if (
    expected &&
    (expected.capsule.bytes !== capsule.bytes || expected.capsule.sha256 !== capsule.sha256)
  )
    throw new Error("REFERENCE_MISMATCH");
  return {
    schema: "asimposium.local-replay/1" as const,
    reader_sha256: READER_SHA256,
    worker_sha256: workerHash,
    transport,
    capsule,
    requested,
    observation: await invoke(core, raw, requested),
  };
}
