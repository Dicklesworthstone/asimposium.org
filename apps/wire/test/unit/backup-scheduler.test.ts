import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  archiveFault,
  BACKUP_SIGNATURE_WAIT_MS,
  BACKUP_STORAGE_WAIT_MS,
  LASTING_BACKUP_FAULTS,
  PASSING_BACKUP_FAULTS,
  runScheduledBackup,
} from "../../src/krater/backup-scheduler.ts";
import { checkpointSigningKey } from "../../src/krater/checkpoint-signing.ts";

// Pure configuration checks; the leased cursor and archive writes are tested
// separately against real Workerd/D1/R2 in backup-scheduler-real-bindings.mjs.
const signing = JSON.stringify({ kid: "backup-unit", seedHex: "5c".repeat(32) });
const signer = await checkpointSigningKey(signing);
if (!signer) throw new Error("the test signing key must import");
const verification = JSON.stringify([{ kid: signer.kid, publicKeyHex: signer.publicKeyHex }]);
function env(keys: Record<string, string | undefined>) {
  return {
    DB: new Proxy(
      {},
      {
        get() {
          throw new Error("configuration refusal touched D1");
        },
      },
    ),
    ARTIFACTS: new Proxy(
      {},
      {
        get() {
          throw new Error("configuration refusal touched R2");
        },
      },
    ),
    ...keys,
  } as Parameters<typeof runScheduledBackup>[0];
}

describe("nightly backups distinguish disabled and invalid key configuration", () => {
  test("missing keys explicitly disable backups without claiming completion", async () => {
    expect(await runScheduledBackup(env({}))).toEqual({
      enabled: false,
      status: "disabled",
      reason: "signing_key_missing",
    });
    expect(await runScheduledBackup(env({ CHECKPOINT_SIGNING_KEY: signing }))).toEqual({
      enabled: false,
      status: "disabled",
      reason: "verification_keys_missing",
    });
  });

  test("configured malformed signing keys fail even if verification keys are absent", async () => {
    for (const key of ["", "not-json", JSON.stringify({ kid: "x", seedHex: "00" })]) {
      await expect(runScheduledBackup(env({ CHECKPOINT_SIGNING_KEY: key }))).rejects.toThrow(
        "BACKUP_SIGNING_KEY_INVALID",
      );
    }
  });

  test("invalid, empty, truncated and duplicate verification keyrings fail", async () => {
    for (const keys of [
      "",
      "not-json",
      "[]",
      "[{}]",
      verification.replace("]", ",{}]"),
      JSON.stringify([JSON.parse(verification)[0], JSON.parse(verification)[0]]),
    ]) {
      await expect(
        runScheduledBackup(env({ CHECKPOINT_SIGNING_KEY: signing, CHECKPOINT_VERIFY_KEYS: keys })),
      ).rejects.toThrow("BACKUP_VERIFICATION_KEYS_INVALID");
    }
  });

  test("a valid signing key must match the independently configured public pin", async () => {
    await expect(
      runScheduledBackup(
        env({
          CHECKPOINT_SIGNING_KEY: signing,
          CHECKPOINT_VERIFY_KEYS: JSON.stringify([
            { kid: signer.kid, publicKeyHex: "ab".repeat(32) },
          ]),
        }),
      ),
    ).rejects.toThrow("BACKUP_SIGNING_KEY_NOT_PINNED");
  });
});

describe("what the nightly archive does with an error", () => {
  // The files whose errors can reach the archive step of the scheduler.
  const sources = ["backup", "backup-snapshot", "backup-segments", "checkpoint-face", "export"];

  test("every error the archive step can raise is judged by name, in one list only", async () => {
    const raised = new Set<string>();
    const read = (name: string) =>
      Bun.file(new URL(`../../src/krater/${name}.ts`, import.meta.url)).text();
    const archiveStep = (await read("backup-scheduler")).split("let archived")[1];
    if (archiveStep === undefined) throw new Error("the archive step was not found");
    for (const source of [archiveStep, ...(await Promise.all(sources.map(read)))]) {
      for (const [, code] of source.matchAll(/new Error\(\s*"([^"]*)"/g)) raised.add(code ?? "");
      for (const [, code] of source.matchAll(/checkedD1Rows\([^;]*?"([^"]*)"\)/g))
        raised.add(code ?? "");
      expect(source).not.toMatch(/new Error\(\s*`/);
    }
    raised.delete("BACKUP_SIGNATURE_UNAVAILABLE"); // has its own, longer wait
    raised.delete("BACKUP_PROBLEMS_UNAVAILABLE"); // the list of problems, before any archive
    expect(raised.size).toBeGreaterThan(20);
    for (const code of raised) {
      expect(code).toMatch(/^[A-Z][A-Z0-9_]+$/);
      expect([code, LASTING_BACKUP_FAULTS.has(code) || PASSING_BACKUP_FAULTS.has(code)]).toEqual([
        code,
        true,
      ]);
    }
    for (const code of LASTING_BACKUP_FAULTS) expect(PASSING_BACKUP_FAULTS.has(code)).toBe(false);
    for (const code of [...LASTING_BACKUP_FAULTS, ...PASSING_BACKUP_FAULTS])
      expect([code, raised.has(code)]).toEqual([code, true]);
  });

  test("a lasting fault is not tried again, a passing one is, for a bounded time", () => {
    expect(archiveFault(new Error("BACKUP_CONTENT_UNAVAILABLE"))).toEqual({
      code: "BACKUP_CONTENT_UNAVAILABLE",
      waitMs: 0,
    });
    expect(archiveFault(new Error("BACKUP_READ_UNAVAILABLE"))).toEqual({
      code: "BACKUP_READ_UNAVAILABLE",
      waitMs: BACKUP_STORAGE_WAIT_MS,
    });
    expect(archiveFault(new Error("BACKUP_SIGNATURE_UNAVAILABLE")).waitMs).toBe(
      BACKUP_SIGNATURE_WAIT_MS,
    );
    const refused = z.string().safeParse(1).error;
    expect(archiveFault(refused)).toEqual({ code: "BACKUP_EXPORT_INVALID", waitMs: 0 });
    expect(archiveFault(new SyntaxError("Unexpected token")).waitMs).toBe(0);
  });

  test("an unknown error waits, and its words are not kept", () => {
    for (const error of [new Error("D1_ERROR: Network connection lost"), "a string", undefined])
      expect(archiveFault(error)).toEqual({
        code: "BACKUP_STORAGE_UNAVAILABLE",
        waitMs: BACKUP_STORAGE_WAIT_MS,
      });
  });
});
