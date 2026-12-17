import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ScreeningExportContextSchema } from "@asimposium/contracts";
import { verifyExportOffline } from "../../../../scripts/verify-export.ts";
import {
  EXPORT_FORMAT,
  PUBLIC_EXPORT_FORMAT,
  PUBLIC_EXPORT_V4_FORMAT,
  parseProblemExport,
  parsePublicProblemExport,
  publicationContextDigest,
  verifyProblemExportChain,
  verifyProblemRestorePreflight,
  verifyPublicProblemExportChain,
} from "../../src/krater/export.ts";
import {
  collectPublicExportEvents,
  type PublicExportDatabase,
  type PublicExportEventRef,
  PublicExportUnavailableError,
  readPublicExportCut,
  readPublicExportPayloadSnapshot,
  revalidatePublicExportCut,
} from "../../src/ledger/event-export-snapshot.ts";

// Retain the existing independently serialized, signed v5 fixture. Omitting
// its bytes must not require rewriting a historical commitment or signature.
const COMPLETE = readFileSync(
  new URL("../../../../cli/tests/fixtures/public-export-v5.jsonl", import.meta.url),
  "utf8",
);
const TRUSTED_KEYS: { key_id: string; public_key: string }[] = JSON.parse(
  readFileSync(
    new URL("../../../../cli/tests/fixtures/public-export-keys.json", import.meta.url),
    "utf8",
  ),
);
const V6 = "asimposium.problem-export.v6";
const ROOT = "52ff1b93a0401873d5b425536b0238fdec6169731a44ce13e0cc4757f94d7282";
const PIN = { problemId: "P-PULL", checkpointSeq: 2, rootChainDigest: ROOT };
type RecordValue = Record<string, unknown>;

function records(ndjson: string): RecordValue[] {
  return ndjson
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as RecordValue);
}

function encoded(rows: readonly RecordValue[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function asRecord(value: unknown): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected fixture object");
  return value as RecordValue;
}

async function repinContext(rows: RecordValue[]): Promise<void> {
  const context = ScreeningExportContextSchema.parse(rows[1]);
  context.context_sha256 = await publicationContextDigest(context);
  rows[0]!.publication_context_sha256 = context.context_sha256;
  rows[1] = context;
}

async function omittedFixture(sequences: readonly number[] = [1]): Promise<string> {
  const rows = records(COMPLETE);
  rows[0]!.format = V6;
  rows[0]!.payload_omission_authority = "not-authenticated-by-event-chain";
  const context = ScreeningExportContextSchema.parse(rows[1]);
  context.notices = context.notices.filter((notice) => !sequences.includes(notice.seq));
  rows[1] = context;
  for (let index = 2; index < rows.length - 1; index++) {
    const source = rows[index]!;
    if (!sequences.includes(Number(source.seq))) continue;
    rows[index] = {
      seq: source.seq,
      payload_sha256: source.payload_sha256,
      row_digest: source.row_digest,
      chain_digest: source.chain_digest,
      chain_version: source.chain_version,
      payload_json: null,
      payload_omission: "content_controlled",
    };
  }
  await repinContext(rows);
  return encoded(rows);
}

describe("public exports with explicit unavailable content", () => {
  for (const sequences of [[1], [2], [1, 2]]) {
    test(`original signed chain survives omitted sequences ${sequences.join(",")}`, async () => {
      const ndjson = await omittedFixture(sequences);
      const parsed = parsePublicProblemExport(ndjson);
      expect(parsed.ok).toBe(true);
      const verified = await verifyPublicProblemExportChain(ndjson, PIN, undefined, TRUSTED_KEYS);
      expect(verified).toMatchObject({
        intact: true,
        eventCount: 2,
        finalChainDigest: ROOT,
        chainLinkageValid: true,
        payloadCommitmentRecomputed: false,
        envelopeCommitmentRecomputed: false,
        payloadOmissionCount: sequences.length,
        payloadOmissionReasons: ["content_controlled"],
        omissionAuthority: "not-authenticated-by-event-chain",
        authenticated: true,
        trustedThrough: 2,
        authenticationScope: "original-event-chain-only",
        publicationNoticeCount: sequences.includes(2) ? 0 : 1,
        publicationContextAssurance: "export-self-consistency-only",
      });
      expect(records(ndjson)[0]!.checkpoint_signatures).toEqual(
        records(COMPLETE)[0]!.checkpoint_signatures,
      );
      expect(records(ndjson)[0]!.payload_omission_authority).toBe(
        "not-authenticated-by-event-chain",
      );
      const offline = await verifyExportOffline({ ndjson, trustedKeys: TRUSTED_KEYS });
      expect(offline).toMatchObject({
        ok: true,
        format: V6,
        chainLinkageValid: true,
        payloadCommitmentRecomputed: false,
        envelopeCommitmentRecomputed: false,
        authenticated: true,
      });
    });
  }

  test("omitted records disclose no event, actor, credential, or body fields", async () => {
    const ndjson = await omittedFixture([1]);
    const omitted = records(ndjson)[2]!;
    expect(Object.keys(omitted).sort()).toEqual(
      [
        "seq",
        "payload_sha256",
        "row_digest",
        "chain_digest",
        "chain_version",
        "payload_json",
        "payload_omission",
      ].sort(),
    );
    for (const secret of ["CRD-pull", "F-pull", "U-pull", "S-pull", "model-α"])
      expect(ndjson).not.toContain(secret);
    expect(omitted.payload_json).toBeNull();
    expect(omitted.payload_omission).toBe("content_controlled");
  });

  test("complete exports retain full v5 payload assurance", async () => {
    expect(records(COMPLETE)[0]).not.toHaveProperty("payload_omission_authority");
    const verified = await verifyPublicProblemExportChain(COMPLETE, PIN, undefined, TRUSTED_KEYS);
    expect(verified).toMatchObject({
      intact: true,
      payloadCommitmentRecomputed: true,
      envelopeCommitmentRecomputed: true,
      payloadOmissionCount: 0,
      payloadOmissionReasons: [],
      authenticated: true,
      finalChainDigest: ROOT,
    });
    expect((await verifyExportOffline({ ndjson: COMPLETE, trustedKeys: TRUSTED_KEYS })).ok).toBe(
      true,
    );
  });

  test("an omission is not a trust anchor or a source-completeness assertion", async () => {
    // This transformation can be performed by an offline mirror. The existing
    // signature authenticates commitments, not who removed the content or why.
    const ndjson = await omittedFixture();
    const verified = await verifyPublicProblemExportChain(ndjson);
    expect(verified).toMatchObject({
      intact: true,
      authenticated: false,
      payloadCommitmentRecomputed: false,
      envelopeCommitmentRecomputed: false,
      authenticationScope: "original-event-chain-only",
      omissionAuthority: "not-authenticated-by-event-chain",
    });
    expect((await verifyExportOffline({ ndjson, trustedKeys: [] })).ok).toBe(false);
  });

  for (const authority of [undefined, null, "authenticated-by-event-chain"]) {
    test(`refuses a v6 header with omission authority ${String(authority)}`, async () => {
      const rows = records(await omittedFixture());
      if (authority === undefined) delete rows[0]!.payload_omission_authority;
      else rows[0]!.payload_omission_authority = authority;
      expect(parsePublicProblemExport(encoded(rows)).ok).toBe(false);
    });
  }

  test("omission-bearing exports cannot enter the full-content restore grammar", async () => {
    const ndjson = await omittedFixture();
    expect(parseProblemExport(ndjson).ok).toBe(false);
    expect((await verifyProblemExportChain(ndjson, PIN)).intact).toBe(false);
    expect(
      (
        await verifyProblemRestorePreflight(ndjson, {
          ...PIN,
          checkpointDigest: "fdbb6c4f9491a5cc51b83e62d23083d8ea5e0b222265ef855c491a6b1932b677",
          checkpointVersion: 1,
          chainVersion: 2,
          checkpointMode: "unsigned-v0",
        })
      ).intact,
    ).toBe(false);
  });

  test("older export versions cannot silently accept sparse records", async () => {
    for (const format of [EXPORT_FORMAT, PUBLIC_EXPORT_V4_FORMAT, PUBLIC_EXPORT_FORMAT]) {
      const rows = records(await omittedFixture());
      rows[0]!.format = format;
      delete rows[0]!.payload_omission_authority;
      if (format === PUBLIC_EXPORT_V4_FORMAT) delete rows[0]!.checkpoint_signatures;
      expect(parsePublicProblemExport(encoded(rows)).ok).toBe(false);
      expect(parseProblemExport(encoded(rows)).ok).toBe(false);
    }
    const rows = records(await omittedFixture());
    rows[0]!.format = EXPORT_FORMAT;
    delete rows[0]!.publication_context_sha256;
    delete rows[0]!.checkpoint_signatures;
    delete rows[0]!.payload_omission_authority;
    rows.splice(1, 1);
    expect(parseProblemExport(encoded(rows)).ok).toBe(false);
  });

  const invalidOmissions: readonly [string, (omitted: RecordValue) => void][] = [
    ["body bytes alongside an omission", (row) => (row.payload_json = "withheld bytes")],
    ["missing omission reason", (row) => delete row.payload_omission],
    ["null omission reason", (row) => (row.payload_omission = null)],
    ["unrecognized omission reason", (row) => (row.payload_omission = "missing")],
    ["private event identifier", (row) => (row.event_id = "E-hidden")],
    ["private credential identifier", (row) => (row.writer_credential_id = "CRD-hidden")],
    ["free-form moderation detail", (row) => (row.reason = "private operator note")],
    ["empty payload commitment", (row) => (row.payload_sha256 = "")],
    ["missing envelope commitment", (row) => delete row.row_digest],
    ["unknown chain formula", (row) => (row.chain_version = 1)],
    ["unsafe sequence", (row) => (row.seq = Number.MAX_SAFE_INTEGER + 1)],
  ];
  for (const [name, edit] of invalidOmissions) {
    test(`refuses ${name}`, async () => {
      const rows = records(await omittedFixture());
      edit(rows[2]!);
      expect((await verifyPublicProblemExportChain(encoded(rows))).intact).toBe(false);
    });
  }

  const brokenChains: readonly [string, (rows: RecordValue[]) => void][] = [
    ["changed omitted payload commitment", (rows) => (rows[2]!.payload_sha256 = "a".repeat(64))],
    ["changed omitted envelope commitment", (rows) => (rows[2]!.row_digest = "b".repeat(64))],
    ["changed omitted chain commitment", (rows) => (rows[2]!.chain_digest = "c".repeat(64))],
    ["changed available payload", (rows) => (rows[3]!.payload_json = "altered visible bytes")],
    ["changed available envelope", (rows) => (rows[3]!.type = "claim.revised")],
    ["missing omitted sequence", (rows) => rows.splice(2, 1)],
    ["duplicated omitted sequence", (rows) => rows.splice(2, 0, { ...rows[2]! })],
    ["reordered records", (rows) => ([rows[2], rows[3]] = [rows[3]!, rows[2]!])],
    ["wrong terminal count", (rows) => (rows[4]!.event_count = 1)],
    ["wrong terminal cursor", (rows) => (rows[4]!.final_cursor = 1)],
    ["missing terminal witness", (rows) => rows.pop()],
  ];
  for (const [name, edit] of brokenChains) {
    test(`refuses ${name}`, async () => {
      const rows = records(await omittedFixture());
      edit(rows);
      expect(
        (await verifyPublicProblemExportChain(encoded(rows), PIN, undefined, TRUSTED_KEYS)).intact,
      ).toBe(false);
    });
  }

  test("an omitted event cannot retain a source-identifying publication notice", async () => {
    const rows = records(await omittedFixture([2]));
    const original = ScreeningExportContextSchema.parse(records(COMPLETE)[1]);
    rows[1]!.notices = original.notices;
    await repinContext(rows);
    expect((await verifyPublicProblemExportChain(encoded(rows))).intact).toBe(false);
  });

  test("a separately retained context pin catches removed screening context", async () => {
    const original = ScreeningExportContextSchema.parse(records(COMPLETE)[1]);
    const ndjson = await omittedFixture([2]);
    expect((await verifyPublicProblemExportChain(ndjson, PIN)).intact).toBe(true);
    expect(
      (await verifyPublicProblemExportChain(ndjson, PIN, original.context_sha256)).intact,
    ).toBe(false);
  });

  test("a valid chain cannot conceal a corrupt checkpoint signature", async () => {
    const rows = records(await omittedFixture());
    const bundle = asRecord(rows[0]!.checkpoint_signatures);
    if (!Array.isArray(bundle.signatures)) throw new Error("Expected signature fixture");
    asRecord(bundle.signatures[1]).signature = "00".repeat(64);
    expect(
      (await verifyPublicProblemExportChain(encoded(rows), PIN, undefined, TRUSTED_KEYS)).intact,
    ).toBe(false);
  });
});

/** Actual production SELECTs, with a structural D1 adapter over SQLite. These
 * are deterministic query/race unit controls, not native Workerd acceptance. */
function snapshotFixture(type = "claim.created", objectKind = "claim") {
  const sql = new Database(":memory:");
  sql.exec(`CREATE TABLE problems (id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT, unlisted INTEGER);
    CREATE TABLE events (id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, payload_sha256 TEXT,
      type TEXT, object_kind TEXT, object_id TEXT, object_version INTEGER, created_at TEXT);
    CREATE TABLE event_content (event_id TEXT PRIMARY KEY, payload_sha256 TEXT,
      payload_json TEXT, redacted_at TEXT);
    CREATE TABLE screening_publications (event_id TEXT PRIMARY KEY, provenance_json TEXT NOT NULL);
    CREATE TABLE content_controls (problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);
    INSERT INTO problems VALUES ('P-OMIT', 2, 'active', 0);`);
  const createdAt = "2026-12-14T00:00:00.000Z";
  const sources: PublicExportEventRef[] = [];
  for (const seq of [1, 2]) {
    const eventId = `E-${seq}`;
    const objectId = `C-${seq}`;
    const payload = JSON.stringify({ statement: `SNAPSHOT-CONTENT-${seq}` });
    const digest = createHash("sha256").update(payload).digest("hex");
    sql
      .query("INSERT INTO events VALUES (?, 'P-OMIT', ?, ?, ?, ?, ?, 1, ?)")
      .run(eventId, seq, digest, type, objectKind, objectId, createdAt);
    sql.query("INSERT INTO event_content VALUES (?, ?, ?, NULL)").run(eventId, digest, payload);
    sources.push({
      eventId,
      problemId: "P-OMIT",
      seq,
      payloadSha256: digest,
      type,
      objectKind,
      objectId,
      objectVersion: 1,
      createdAt,
    });
  }
  const db: PublicExportDatabase = {
    prepare(query) {
      return {
        bind(...values) {
          return {
            all: async <T>() => ({
              success: true,
              results: sql.query(query).all(...values) as T[],
            }),
          };
        },
      };
    },
  };
  const control = (target: string, visibility: "hidden" | "visible", version: number) =>
    sql
      .query("INSERT INTO content_controls VALUES ('P-OMIT', ?, ?, ?)")
      .run(target, visibility, version);
  const capture = async () => {
    const cut = await readPublicExportCut(db, "P-OMIT");
    const events = await collectPublicExportEvents(cut, async (after, limit) =>
      sources.slice(after, after + limit),
    );
    const snapshot = await readPublicExportPayloadSnapshot(db, cut, events, undefined, {
      allowWithheld: true,
    });
    return { cut, events, snapshot };
  };
  return { sql, db, sources, control, capture };
}

describe("public omission snapshots preserve exact disclosure decisions", () => {
  test("swapping one hide for one restore cannot preserve a leaking prepared response", async () => {
    const f = snapshotFixture();
    try {
      const provenance = readFileSync(
        new URL(
          "../../../../packages/contracts/test/fixtures/valid/screening-publication-warning-provenance.json",
          import.meta.url,
        ),
        "utf8",
      );
      for (const id of ["E-1", "E-2"])
        f.sql.query("INSERT INTO screening_publications VALUES (?, ?)").run(id, provenance);
      f.control("C-2@1", "hidden", 1);
      const before = await f.capture();
      expect([...before.snapshot.payloadOmissions]).toEqual(["E-2"]);
      expect([...before.snapshot.payloads.keys()]).toEqual(["E-1"]);
      expect(before.snapshot.notices.map((notice) => notice.event_id)).toEqual(["E-1"]);
      await expect(revalidatePublicExportCut(f.db, before.cut, before.snapshot)).resolves.toEqual({
        unlisted: false,
      });

      // Both the payload count and the required-notice count stay at one.
      // A count-only recheck would serve the now-hidden E-1 payload unchanged.
      f.control("#1", "hidden", 1);
      f.control("C-2@1", "visible", 2);
      await expect(
        revalidatePublicExportCut(f.db, before.cut, before.snapshot),
      ).rejects.toBeInstanceOf(PublicExportUnavailableError);

      const after = await f.capture();
      expect([...after.snapshot.payloadOmissions]).toEqual(["E-1"]);
      expect([...after.snapshot.payloads.keys()]).toEqual(["E-2"]);
      expect(after.snapshot.notices.map((notice) => notice.event_id)).toEqual(["E-2"]);
      await expect(revalidatePublicExportCut(f.db, after.cut, after.snapshot)).resolves.toEqual({
        unlisted: false,
      });
    } finally {
      f.sql.close();
    }
  });

  test("a newly redacted payload cannot escape through an earlier snapshot", async () => {
    const f = snapshotFixture();
    try {
      const before = await f.capture();
      f.sql.exec(`UPDATE event_content SET payload_json='{"control":"redacted"}',
        redacted_at='2026-12-14T01:00:00.000Z' WHERE event_id='E-1'`);
      await expect(
        revalidatePublicExportCut(f.db, before.cut, before.snapshot),
      ).rejects.toBeInstanceOf(PublicExportUnavailableError);
      const after = await f.capture();
      expect([...after.snapshot.payloadOmissions]).toEqual(["E-1"]);
      expect(after.snapshot.payloads.has("E-1")).toBe(false);
      await expect(revalidatePublicExportCut(f.db, after.cut, after.snapshot)).resolves.toEqual({
        unlisted: false,
      });
    } finally {
      f.sql.close();
    }
  });

  test("the complete-content caller still refuses a permitted public omission", async () => {
    const f = snapshotFixture();
    try {
      f.control("C-1", "hidden", 1);
      const { cut, events } = await f.capture();
      await expect(readPublicExportPayloadSnapshot(f.db, cut, events)).rejects.toBeInstanceOf(
        PublicExportUnavailableError,
      );
    } finally {
      f.sql.close();
    }
  });

  for (const change of [
    "DELETE FROM event_content WHERE event_id='E-1'",
    "UPDATE event_content SET payload_sha256='detached' WHERE event_id='E-1'",
    "UPDATE event_content SET payload_json='corrupt visible content' WHERE event_id='E-1'",
  ]) {
    test(`unavailable source is not invented moderation: ${change.split(" ").slice(0, 3).join(" ")}`, async () => {
      const f = snapshotFixture();
      try {
        f.sql.exec(change);
        await expect(f.capture()).rejects.toBeInstanceOf(PublicExportUnavailableError);
      } finally {
        f.sql.close();
      }
    });
  }

  for (const [type, kind] of [
    ["workshop.updated", "workshop"],
    ["problem.private-revision", "problem"],
    ["unknown.created", "unknown"],
  ]) {
    test(`an undisclosed ${type} envelope cannot become a public omission`, async () => {
      const f = snapshotFixture(type, kind);
      try {
        f.control("#1", "hidden", 1);
        await expect(f.capture()).rejects.toBeInstanceOf(PublicExportUnavailableError);
      } finally {
        f.sql.close();
      }
    });
  }

  test("omitting a public event cannot expose a different private producer's available bytes", async () => {
    const f = snapshotFixture();
    try {
      f.control("C-1", "hidden", 1);
      f.sources[1] = { ...f.sources[1]!, type: "workshop.updated", objectKind: "workshop" };
      f.sql.exec(
        "UPDATE events SET type='workshop.updated', object_kind='workshop' WHERE id='E-2'",
      );
      await expect(f.capture()).rejects.toBeInstanceOf(PublicExportUnavailableError);
    } finally {
      f.sql.close();
    }
  });

  for (const change of [
    "DELETE FROM event_content WHERE event_id='E-1'",
    "UPDATE event_content SET payload_sha256='detached' WHERE event_id='E-1'",
  ]) {
    test(`a current hide cannot mask missing source identity: ${change.split(" ").slice(0, 3).join(" ")}`, async () => {
      const f = snapshotFixture();
      try {
        f.control("C-1", "hidden", 1);
        f.sql.exec(change);
        await expect(f.capture()).rejects.toBeInstanceOf(PublicExportUnavailableError);
      } finally {
        f.sql.close();
      }
    });
  }

  test("whole-problem moderation still withholds every commitment", async () => {
    const f = snapshotFixture();
    try {
      f.control("C-1", "hidden", 1);
      const before = await f.capture();
      f.control("problem", "hidden", 1);
      await expect(
        revalidatePublicExportCut(f.db, before.cut, before.snapshot),
      ).rejects.toBeInstanceOf(PublicExportUnavailableError);
      await expect(f.capture()).rejects.toBeInstanceOf(PublicExportUnavailableError);
    } finally {
      f.sql.close();
    }
  });
});
