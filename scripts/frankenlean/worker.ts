import { ReplayReference } from "../../packages/contracts/src/formal-replay.ts";
import { checkReference, inspect } from "./replay.ts";

type Request = {
  core: Uint8Array<ArrayBuffer>;
  bytes: Uint8Array<ArrayBuffer> | Blob;
  workerHash: string;
  name: string;
  expected?: ReplayReference;
};

// Dedicated workers receive one request on the creating port. A window
// message listener would need an origin check and cannot serve this role.
async function run(data: Request) {
  try {
    const { core, bytes, workerHash, name } = data;
    const expected = data.expected === undefined ? undefined : ReplayReference.parse(data.expected);
    if (bytes instanceof Blob && bytes.size > 64 * 1024 * 1024) throw new Error("Input too large");
    if (expected && bytes instanceof Blob && bytes.size !== expected.transport.bytes)
      throw new Error("REFERENCE_MISMATCH");
    const input = bytes instanceof Blob ? new Uint8Array(await bytes.arrayBuffer()) : bytes;
    const report = await inspect(core, workerHash, input, name, expected);
    if (expected) checkReference(expected, report);
    postMessage({ report });
  } catch (error) {
    // Never echo participant strings into a diagnostic or terminal.
    postMessage({
      error:
        error instanceof Error && error.message === "REFERENCE_MISMATCH"
          ? "Replay differs from the reference. No association with the claim."
          : "Check unavailable. Check the file, compression, size and device limits.",
    });
  }
}

globalThis.addEventListener(
  "message",
  ({ data }: MessageEvent<Request>) => {
    void run(data);
  },
  { once: true },
);
