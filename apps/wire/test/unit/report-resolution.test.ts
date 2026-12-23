import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ProblemDocumentSchema } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import {
  fileReportRequest,
  REPORTS_PER_SPONSOR_PER_DAY,
  type Reporter,
} from "../../src/moderation/router.ts";
import {
  applyOperatorControl,
  currentContentControl,
  fileReport,
  resolveReport,
} from "../../src/moderation/store.ts";

const databases: Database[] = [];
afterEach(() => {
  setSystemTime();
  for (const db of databases.splice(0)) db.close();
});

describe("report admission shares one atomic sponsor budget", () => {
  function admissionFixture() {
    const f = fixture();
    for (let index = 1; index <= REPORTS_PER_SPONSOR_PER_DAY + 8; index++) {
      const eventId = `EV-report-${index}`;
      const payload = JSON.stringify({
        claim_id: `C-${index}`,
        kind: "conjecture",
        statement: `Committed claim ${index}.`,
        falsifier: "A counterexample.",
      });
      const digest = createHash("sha256").update(payload).digest("hex");
      f.sql
        .query(
          "INSERT INTO events VALUES (?, 'P-REPORTS', 1, 'claim.created', 'claim', ?, 1, ?, ?)",
        )
        .run(eventId, `C-${index}`, digest, "2026-10-30T00:00:00.000Z");
      f.sql.query("INSERT INTO event_content VALUES (?, ?, ?, NULL)").run(eventId, digest, payload);
    }
    const family: [Reporter, Reporter, Reporter] = [
      { reporterClass: "sponsor", reporterSponsorId: "budget-sponsor", reporterFellowId: null },
      { reporterClass: "fellow", reporterSponsorId: "budget-sponsor", reporterFellowId: "first" },
      { reporterClass: "fellow", reporterSponsorId: "budget-sponsor", reporterFellowId: "second" },
    ];
    const submit = (target: number, reporter: Reporter = family[0]) =>
      fileReportRequest(f.db, reporter, {
        problem_id: "P-REPORTS",
        target: `C-${target}`,
        reason: "privacy",
        note: "Private report evidence retained only on the first submission.",
      });
    const countReports = (sponsor = "budget-sponsor") =>
      (
        f.sql
          .query("SELECT COUNT(*) AS n FROM reports WHERE reporter_sponsor_id = ?")
          .get(sponsor) as { n: number }
      ).n;
    const fill = async (count: number) => {
      for (let index = 1; index <= count; index++) {
        expect((await submit(index)).status).toBe(201);
      }
    };
    return { ...f, family, submit, countReports, fill };
  }

  test("concurrent sponsor and Fellow reports cannot overspend, while accepted reports replay at the cap", async () => {
    const f = admissionFixture();
    await f.fill(REPORTS_PER_SPONSOR_PER_DAY - 2);
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        f.submit(REPORTS_PER_SPONSOR_PER_DAY - 1 + index, f.family[index % f.family.length]),
      ),
    );
    expect(responses.filter((response) => response.status === 201)).toHaveLength(2);
    expect(responses.filter((response) => response.status === 429)).toHaveLength(6);
    expect(f.countReports()).toBe(REPORTS_PER_SPONSOR_PER_DAY);
    for (const response of responses.filter((response) => response.status === 429)) {
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("retry-after")).toBe("3600");
      const refusal = ProblemDocumentSchema.parse(await response.json());
      expect(refusal.code).toBe("REPORT_RATE_LIMITED");
      if (refusal.code !== "REPORT_RATE_LIMITED") throw new Error("Expected report quota refusal");
      expect(refusal.limit).toBe(REPORTS_PER_SPONSOR_PER_DAY);
      expect(refusal.remaining).toBe(0);
      expect(JSON.stringify(refusal)).not.toContain("Private report evidence");
    }
    const original = f.sql.query("SELECT * FROM reports WHERE target_ref = 'C-1'").get();
    for (const reporter of f.family) {
      const replay = await f.submit(1, reporter);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({
        report_id: (original as { report_id: string }).report_id,
        deduplicated: true,
        target_hidden: false,
      });
    }
    const pinnedReplay = await fileReportRequest(f.db, f.family[1], {
      problem_id: "P-REPORTS",
      target: "C-1@1",
      reason: "integrity",
      note: "A later report must not replace the first report's evidence or sponsor attribution.",
    });
    expect(pinnedReplay.status).toBe(200);
    expect(await pinnedReplay.json()).toMatchObject({
      report_id: (original as { report_id: string }).report_id,
      deduplicated: true,
    });
    expect(f.sql.query("SELECT * FROM reports WHERE target_ref = 'C-1'").get()).toEqual(original);
    expect(f.countReports()).toBe(REPORTS_PER_SPONSOR_PER_DAY);
    expect(f.count("content_controls")).toBe(0);
    expect(f.count("operator_audit")).toBe(0);
    expect(f.count("moderation_log")).toBe(0);
    expect(
      (
        await f.submit(REPORTS_PER_SPONSOR_PER_DAY + 8, {
          reporterClass: "sponsor",
          reporterSponsorId: "another-accountable-sponsor",
          reporterFellowId: null,
        })
      ).status,
    ).toBe(201);
  });

  test("a failed community hide rolls back admission and its quota slot, and a full budget cannot hide another target", async () => {
    const f = admissionFixture();
    await f.fill(REPORTS_PER_SPONSOR_PER_DAY - 1);
    const finalTarget = REPORTS_PER_SPONSOR_PER_DAY;
    for (const target of [finalTarget, finalTarget + 1]) {
      await f.report("privacy", `C-${target}`);
      await f.report("privacy", `C-${target}`);
    }
    f.sql.exec(`CREATE TRIGGER fail_report_log BEFORE INSERT ON moderation_log
      WHEN NEW.action = 'hidden' BEGIN SELECT RAISE(ABORT, 'planted report log failure'); END;`);
    await expect(f.submit(finalTarget)).rejects.toThrow("planted report log failure");
    expect(f.countReports()).toBe(REPORTS_PER_SPONSOR_PER_DAY - 1);
    expect(f.count("content_controls")).toBe(0);
    expect(f.count("moderation_log")).toBe(0);
    f.sql.exec("DROP TRIGGER fail_report_log");
    const accepted = await f.submit(finalTarget);
    expect(accepted.status).toBe(201);
    expect(await accepted.json()).toMatchObject({ target_hidden: true, deduplicated: false });
    expect(f.countReports()).toBe(REPORTS_PER_SPONSOR_PER_DAY);
    expect(f.count("content_controls")).toBe(1);
    expect(f.count("moderation_log")).toBe(1);
    expect((await f.submit(finalTarget)).status).toBe(200);
    expect((await f.submit(finalTarget + 1)).status).toBe(429);
    expect(f.countReports()).toBe(REPORTS_PER_SPONSOR_PER_DAY);
    expect(f.count("content_controls")).toBe(1);
    expect(f.count("moderation_log")).toBe(1);
  });

  test("resolving a report cannot refill its budget; the rolling window expires at the exact boundary", async () => {
    const instant = Date.parse("2026-10-30T12:00:00.000Z");
    setSystemTime(new Date(instant));
    const f = admissionFixture();
    await f.fill(REPORTS_PER_SPONSOR_PER_DAY);
    const first = f.sql.query("SELECT report_id FROM reports WHERE target_ref = 'C-1'").get() as {
      report_id: string;
    };
    expect((await f.resolve(first.report_id)).ok).toBe(true);
    expect((await f.submit(REPORTS_PER_SPONSOR_PER_DAY + 1)).status).toBe(429);
    const replay = await f.submit(1);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      report_id: first.report_id,
      status: "dismissed",
      deduplicated: true,
    });
    setSystemTime(new Date(instant + 86_400_000 - 1));
    expect((await f.submit(REPORTS_PER_SPONSOR_PER_DAY + 1)).status).toBe(429);
    setSystemTime(new Date(instant + 86_400_000));
    expect((await f.submit(REPORTS_PER_SPONSOR_PER_DAY + 1)).status).toBe(201);
    expect(f.countReports()).toBe(REPORTS_PER_SPONSOR_PER_DAY + 1);
    expect((await f.submit(1)).status).toBe(200);
    expect(f.countReports()).toBe(REPORTS_PER_SPONSOR_PER_DAY + 1);
  });
});

// Unit SQLite adapter with the shipped moderation tables and triggers. The
// separate Workerd/D1 journey owns provider-binding evidence.
function fixture() {
  const sql = new Database(":memory:", { strict: true });
  databases.push(sql);
  sql.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE sponsors(sponsor_id TEXT PRIMARY KEY);
    CREATE TABLE public_cursor(singleton INTEGER PRIMARY KEY, cursor INTEGER);
    INSERT INTO public_cursor VALUES(1, 0);
    CREATE TABLE enrollment_fellows (fellow_id TEXT PRIMARY KEY, sponsor_id TEXT NOT NULL);
    CREATE TABLE problems (id TEXT PRIMARY KEY, status TEXT, unlisted INTEGER, public_seq INTEGER);
    CREATE TABLE events(id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, type TEXT,
      object_kind TEXT, object_id TEXT, object_version INTEGER, payload_sha256 TEXT, created_at TEXT);
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY, payload_sha256 TEXT, payload_json TEXT, redacted_at TEXT);
    CREATE TABLE claims(id TEXT, problem_id TEXT, statement TEXT, source_seq INTEGER, payload_sha256 TEXT);
    CREATE VIRTUAL TABLE public_claim_fts USING fts5(claim_id UNINDEXED, problem_id UNINDEXED, statement);
    INSERT INTO problems VALUES ('P-REPORTS', 'active', 0, 1);`);
  for (const name of [
    "0080_deletion_journal.sql",
    "0091_moderation_plane.sql",
    "0135_report_source_pins.sql",
    "0145_sponsor_problem_hides.sql",
    "0155_integrity_cases.sql",
  ]) {
    sql.exec(readFileSync(new URL(`../../../../db/migrations/${name}`, import.meta.url), "utf8"));
  }
  let beforeBatch: (() => Promise<void>) | undefined;
  function prepare(text: string) {
    let values: (string | number | null)[] = [];
    const statement = {
      bind(...bound: (string | number | null)[]) {
        values = bound;
        return statement;
      },
      async first() {
        return sql.query(text).get(...values);
      },
      async all() {
        return statement.execute();
      },
      async run() {
        return statement.execute();
      },
      execute() {
        const results = sql.query(text).all(...values);
        const changes = (sql.query("SELECT changes() AS n").get() as { n: number }).n;
        return { results, success: true, meta: { changes } };
      },
    };
    return statement;
  }
  const db = {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      const hook = beforeBatch;
      beforeBatch = undefined;
      await hook?.();
      sql.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.execute());
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  let sponsor = 0;
  const report = async (reason: string, target = "C-1", targetKind = "claim") =>
    fileReport(db, {
      problemId: "P-REPORTS",
      targetKind,
      targetRef: target,
      reason,
      note: "PRIVATE-REPORT-NOTE",
      reporterClass: "sponsor",
      reporterFellowId: null,
      reporterSponsorId: `sponsor-${++sponsor}`,
    });
  const resolve = (reportId: string, resolution: "dismiss" | "uphold" = "dismiss") =>
    resolveReport(db, "operator", { reportId, resolution, reason: "PRIVATE-OPERATOR-RATIONALE" });
  const status = (reportId: string) =>
    (
      sql.query("SELECT status FROM reports WHERE report_id = ?").get(reportId) as {
        status: string;
      }
    ).status;
  const count = (table: "operator_audit" | "content_controls" | "moderation_log") =>
    (sql.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const logs = () =>
    sql.query("SELECT action, category FROM moderation_log ORDER BY seq").all() as {
      action: string;
      category: string;
    }[];
  const control = () => currentContentControl(db, "P-REPORTS", "C-1");
  const operatorControl = (visibility: "hidden" | "visible") =>
    applyOperatorControl(db, "operator", {
      problemId: "P-REPORTS",
      targetKind: "claim",
      targetRef: "C-1",
      visibility,
      reason: "A separately reviewed operator visibility decision.",
    });
  return {
    sql,
    db,
    report,
    resolve,
    status,
    count,
    logs,
    control,
    operatorControl,
    beforeNextBatch(hook: () => Promise<void>) {
      beforeBatch = hook;
    },
  };
}

async function communityHold(f: ReturnType<typeof fixture>, reasons = ["spam", "spam", "spam"]) {
  const reports = [];
  for (const reason of reasons) reports.push(await f.report(reason));
  expect((await f.control())?.source).toBe("community-reports");
  expect((await f.control())?.visibility).toBe("hidden");
  return reports;
}

describe("report resolution preserves independent allegations", () => {
  test("dismisses only the observed category, retaining safety/privacy holds until their own reviews", async () => {
    const f = fixture();
    const [spam, privacy, safety] = await communityHold(f, ["spam", "privacy", "safety"]);
    const duplicate = await f.report("spam");
    const otherTarget = await f.report("spam", "C-1@2");
    const original = await f.control();
    expect((await f.resolve(spam!.reportId)).ok).toBe(true);
    expect(f.status(spam!.reportId)).toBe("dismissed");
    expect(f.status(duplicate.reportId)).toBe("dismissed");
    expect(f.status(privacy!.reportId)).toBe("pending");
    expect(f.status(safety!.reportId)).toBe("pending");
    expect(f.status(otherTarget.reportId)).toBe("pending");
    expect(await f.control()).toEqual(original);
    expect(f.logs().some((item) => item.action === "restored")).toBe(false);
    expect((await f.resolve(privacy!.reportId)).ok).toBe(true);
    expect(await f.control()).toEqual(original);
    expect((await f.resolve(safety!.reportId)).ok).toBe(true);
    expect((await f.control())?.visibility).toBe("visible");
    expect(f.logs().filter((item) => item.action === "restored")).toHaveLength(1);
    expect(f.count("operator_audit")).toBe(3);
    expect(await f.resolve(spam!.reportId)).toEqual({ ok: false, reason: "not-pending" });
    expect(f.count("operator_audit")).toBe(3);
    expect(JSON.stringify(f.logs())).not.toContain("PRIVATE-");
  });

  test("an open integrity report does not keep a target hidden", async () => {
    // The runbook and the report form say so to the operator who dismisses.
    const f = fixture();
    const [spam] = await communityHold(f);
    const integrity = await f.report("integrity");
    expect((await f.resolve(spam!.reportId)).ok).toBe(true);
    expect((await f.control())?.visibility).toBe("visible");
    expect(f.status(integrity.reportId)).toBe("pending");
  });

  test("a spam dismissal cannot settle a distinct privacy allegation", async () => {
    const f = fixture();
    const [spam, duplicate, privacy] = await communityHold(f, ["spam", "spam", "privacy"]);
    await f.resolve(spam!.reportId);
    expect(f.status(duplicate!.reportId)).toBe("dismissed");
    expect(f.status(privacy!.reportId)).toBe("pending");
    expect((await f.control())?.visibility).toBe("hidden");
    expect(f.logs().filter((item) => item.action === "report-dismissed")).toEqual([
      { action: "report-dismissed", category: "spam" },
    ]);
  });

  test("upholding a community-hidden target creates a durable operator hold", async () => {
    const f = fixture();
    const [spam, privacy, safety] = await communityHold(f, ["spam", "privacy", "safety"]);
    expect((await f.resolve(privacy!.reportId, "uphold")).ok).toBe(true);
    const held = await f.control();
    expect(held?.source).toBe("operator");
    expect(held?.visibility).toBe("hidden");
    expect(held?.version).toBe(2);
    await f.resolve(spam!.reportId);
    await f.resolve(safety!.reportId);
    expect(await f.control()).toEqual(held);
    expect(f.status(privacy!.reportId)).toBe("upheld");
    expect(f.logs().some((item) => item.action === "restored")).toBe(false);
  });

  test("a legacy upheld report blocks automatic restoration even under a community control", async () => {
    const f = fixture();
    const [spam, privacy, safety] = await communityHold(f, ["spam", "privacy", "safety"]);
    // Older deployments could uphold an already-hidden target without upgrading
    // its community control. Preserve that prior human decision during migration.
    f.sql
      .query(
        "UPDATE reports SET status = 'upheld', resolved_at = ?, resolved_by = ?, resolution_reason = ? WHERE report_id = ?",
      )
      .run(
        "2026-10-01T00:00:00.000Z",
        "earlier-operator",
        "A prior reviewed privacy finding.",
        privacy!.reportId,
      );
    await f.resolve(spam!.reportId);
    await f.resolve(safety!.reportId);
    expect((await f.control())?.visibility).toBe("hidden");
    expect(f.status(privacy!.reportId)).toBe("upheld");
    expect(f.logs().some((item) => item.action === "restored")).toBe(false);
  });

  for (const incoming of ["spam", "privacy"]) {
    test(`a new ${incoming} report arriving after the reviewed snapshot remains pending`, async () => {
      const f = fixture();
      const reports = await communityHold(f);
      let lateId = "";
      f.beforeNextBatch(async () => {
        lateId = (await f.report(incoming)).reportId;
      });
      expect((await f.resolve(reports[0]!.reportId)).ok).toBe(true);
      for (const report of reports) expect(f.status(report.reportId)).toBe("dismissed");
      expect(f.status(lateId)).toBe("pending");
      expect((await f.control())?.visibility).toBe("hidden");
      expect(f.logs().some((item) => item.action === "restored")).toBe(false);
      await f.resolve(lateId);
      expect((await f.control())?.visibility).toBe("visible");
    });
  }

  test("a new operator hold between read and commit cannot be undone by a stale dismissal", async () => {
    const f = fixture();
    const reports = await communityHold(f);
    let heldId: string | undefined;
    f.beforeNextBatch(async () => {
      await f.operatorControl("visible");
      await f.operatorControl("hidden");
      heldId = (await f.control())?.control_id;
    });
    expect((await f.resolve(reports[0]!.reportId)).ok).toBe(true);
    expect((await f.control())?.control_id).toBe(heldId);
    expect((await f.control())?.source).toBe("operator");
    expect((await f.control())?.visibility).toBe("hidden");
    // Only the explicit operator restore was logged; the dismissal did not restore.
    expect(f.logs().filter((item) => item.action === "restored")).toHaveLength(1);
  });

  test("a competing decision wins once even for the same operator and millisecond", async () => {
    setSystemTime(new Date("2026-10-27T12:00:00.000Z"));
    const f = fixture();
    const reports = await communityHold(f);
    f.beforeNextBatch(async () => {
      expect((await f.resolve(reports[0]!.reportId, "uphold")).ok).toBe(true);
    });
    expect(await f.resolve(reports[0]!.reportId, "dismiss")).toEqual({
      ok: false,
      reason: "not-pending",
    });
    for (const report of reports) expect(f.status(report.reportId)).toBe("upheld");
    expect(f.count("operator_audit")).toBe(1);
    expect(f.logs().filter((item) => item.action.startsWith("report-"))).toEqual([
      { action: "report-upheld", category: "spam" },
    ]);
    expect(f.logs().some((item) => item.action === "restored")).toBe(false);
    expect((await f.control())?.source).toBe("operator");
  });

  test("concurrent decisions on duplicate category reports cannot double-audit or double-control", async () => {
    setSystemTime(new Date("2026-10-27T12:00:00.000Z"));
    const f = fixture();
    const reports = await communityHold(f);
    const outcomes = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        f.resolve(reports[i % reports.length]!.reportId, "uphold"),
      ),
    );
    expect(outcomes.filter((item) => item.ok)).toHaveLength(1);
    expect(outcomes.filter((item) => !item.ok && item.reason === "not-pending")).toHaveLength(23);
    expect(f.count("operator_audit")).toBe(1);
    expect(f.count("content_controls")).toBe(2);
    expect(f.logs().filter((item) => item.action === "report-upheld")).toHaveLength(1);
  });

  test("a failed visibility transition rolls back the selected report, peers, audit and public log", async () => {
    const f = fixture();
    const reports = await communityHold(f);
    f.sql.exec(`CREATE TRIGGER fail_control BEFORE INSERT ON content_controls
      WHEN NEW.source = 'operator' BEGIN SELECT RAISE(ABORT, 'planted control failure'); END;`);
    await expect(f.resolve(reports[0]!.reportId)).rejects.toThrow("planted control failure");
    for (const report of reports) expect(f.status(report.reportId)).toBe("pending");
    expect(f.count("operator_audit")).toBe(0);
    expect(f.count("content_controls")).toBe(1);
    expect(f.logs()).toEqual([{ action: "hidden", category: "spam" }]);
    f.sql.exec("DROP TRIGGER fail_control");
    expect((await f.resolve(reports[0]!.reportId)).ok).toBe(true);
    expect(f.count("operator_audit")).toBe(1);
    expect((await f.control())?.visibility).toBe("visible");
  });

  test("unsupported visibility targets retain report outcomes without false hide logs", async () => {
    const f = fixture();
    const report = await f.report("spam", "C-1@1-implies-C-2@1", "relation");
    expect((await f.resolve(report.reportId, "uphold")).ok).toBe(true);
    expect(f.status(report.reportId)).toBe("upheld");
    expect(f.count("content_controls")).toBe(0);
    expect(f.logs()).toEqual([{ action: "report-upheld", category: "spam" }]);
    expect(await f.resolve("RP-absent")).toEqual({ ok: false, reason: "not-found" });
    expect(f.count("operator_audit")).toBe(1);
  });
});
