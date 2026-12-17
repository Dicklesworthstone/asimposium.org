import {
  AmbiguousRecordError,
  bindStudy,
  CertificateCheckError,
  decodeRecord,
  LaterClaimError,
  lockLimit,
  prepareStudy,
  ReviewMethodError,
  StaleClaimError,
  StudyDigestError,
  studyLimit,
} from "./binding.ts";
import { sha256 } from "./replay.ts";

type Selection = { lock: File; workerHash: string } & (
  | { action: "open"; file: File; anchor: string; later?: File }
  | { action: "prepare"; claim: File; evidence: File; review?: File; reference: unknown }
);

async function read(file: File, limit: number) {
  if (!(file instanceof Blob) || !file.size || file.size > limit)
    throw new Error("File outside size limits");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length !== file.size) throw new Error("File changed during read");
  return bytes;
}

// A local draft and an independently pinned study have distinct responses.
// Never send parser errors, file paths or unchecked text to the display.
async function run(selection: Selection) {
  try {
    const { workerHash, lock } = selection;
    if (selection.action === "prepare") {
      const draft = await prepareStudy(
        {
          claim: decodeRecord(await read(selection.claim, studyLimit)),
          evidence: decodeRecord(await read(selection.evidence, studyLimit)),
          review: selection.review
            ? decodeRecord(await read(selection.review, studyLimit))
            : undefined,
          lock: await read(lock, lockLimit),
          reference: selection.reference,
        },
        workerHash,
      );
      postMessage({ draft });
      return;
    }
    const bytes = await read(selection.file, studyLimit);
    const study = await bindStudy(
      bytes,
      selection.anchor,
      workerHash,
      selection.later ? await read(selection.later, studyLimit) : undefined,
    );
    if ((await sha256(await read(lock, lockLimit))) !== study.context.lock_sha256) {
      postMessage({ error: "The dependency lock differs from the reviewed study." });
      return;
    }
    postMessage({ study });
  } catch (error) {
    if (error instanceof LaterClaimError) {
      postMessage({
        error:
          "Could not match the later claim. Choose JSON for the same claim version at a higher cursor, or remove the later file to inspect the saved study alone.",
      });
      return;
    }
    if (error instanceof ReviewMethodError) {
      postMessage({
        error:
          "Could not verify the evidence cited by the review method. Save the claim with the earlier evidence at the same cursor, or inspect the capsule separately.",
      });
      return;
    }
    if (error instanceof CertificateCheckError) {
      postMessage({
        error:
          "Could not verify the certificate’s falsification check. Check its result and make sure the claim includes all cited evidence. You can still inspect the capsule on its own.",
      });
      return;
    }
    if (error instanceof StaleClaimError) {
      postMessage({
        error:
          "The saved claim has stale inputs. Check the ledger for withdrawals or revisions. You can still inspect the capsule on its own.",
      });
      return;
    }
    if (error instanceof AmbiguousRecordError) {
      postMessage({
        error: "Ambiguous JSON. Save fresh records with unique fields and supported numbers.",
      });
      return;
    }
    if (selection.action === "prepare") {
      postMessage({
        error:
          "Could not prepare a study. Check that the public records share a cursor and match this theorem. The complete study must fit in 2 MiB.",
      });
      return;
    }
    postMessage({
      error:
        error instanceof StudyDigestError
          ? "The study digest does not match. Check the file and the independently supplied SHA-256."
          : "Could not verify the study records. Check the snapshot, reader version and selected files.",
    });
  }
}

globalThis.addEventListener("message", ({ data }: MessageEvent<Selection>) => void run(data), {
  once: true,
});
