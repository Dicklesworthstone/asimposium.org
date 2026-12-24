import { afterEach, expect, test } from "bun:test";
import {
  type AdminContentControlRequest,
  ConflictsListResponseSchema,
  OpaqueProblemSchema,
  ProblemDocumentSchema,
  type ScreeningPublicationNotice,
} from "@asimposium/contracts";
import { screeningNoticeText } from "@asimposium/render";
import type { Env } from "../../src/env.ts";
import { sha256Hex, writeLedgerEvent } from "../../src/krater/krater.ts";
import { loadProblemConflicts } from "../../src/ledger/conflicts.ts";
import { createLedgerFaceRoutes } from "../../src/ledger-face.ts";
import { operatorContentControl } from "../../src/moderation/operator-http.ts";
import { bindingDecisions } from "../../src/moderation/store.ts";
import {
  publicationProvenance,
  type ScreenedPublication,
  screeningPublicationStatements,
} from "../../src/screening/ingress.ts";
import {
  directiveDisclosureFixture,
  DISCLOSURE_PROBLEM as problemId,
  DISCLOSURE_SPONSOR as sponsorId,
} from "../support/directive-disclosure.ts";
import { signedInNow } from "../support/operator-sign-in.ts";
import { syntheticScreeningObservation } from "../support/screening.ts";

type Fixture = Awaited<ReturnType<typeof directiveDisclosureFixture>>;
const fixtures: Fixture[] = [];
const formats = ["json", "md", "html"] as const;
const normalized = {
  claims: [
    { claim_id: "C-1", version: 1 },
    { claim_id: "C-2", version: 2 },
  ],
  aligned_definitions: "Both claims use the same finite-set cardinality convention.",
  aligned_scope: "Both claims concern finite nonempty sets within the stated domain.",
  aligned_quantifiers: "Both claims quantify over every member of the same finite set.",
  smallest_disagreement: "The two claims disagree about the exact upper boundary.",
  agreed_facts: ["The common domain contains the stated boundary element."],
  discriminating_tests: ["Evaluate both claimed bounds on the shared boundary element."],
};
const resolution = "The explicit boundary calculation distinguishes the two claims.";
afterEach(() => {
  for (const f of fixtures.splice(0)) f.sql.close();
});

// All migrations, legal enrollment and atomic ledger publication. These
// scientific payloads model admitted writes; this suite verifies public reads.
async function fixture() {
  const f = await directiveDisclosureFixture();
  fixtures.push(f);
  return f;
}
async function publish(
  f: Fixture,
  conflictId = "CF-1",
  status?: "resolved" | "persistent-uncertainty",
  extra: Record<string, unknown> = {},
  screened?: ScreenedPublication,
) {
  const createdAt = new Date().toISOString(),
    eventId = `E-conflict-${crypto.randomUUID()}`;
  const payload =
    status === undefined
      ? {
          conflict_id: conflictId,
          problem_id: problemId,
          ...normalized,
          status: "open",
          author_fellow_id: f.binding.fellowId,
          ...extra,
        }
      : {
          conflict_id: conflictId,
          problem_id: problemId,
          status,
          resolution,
          resolved_at: createdAt,
          ...extra,
        };
  const payloadJson = JSON.stringify(payload);
  const requestDigest = await sha256Hex(payloadJson);
  return writeLedgerEvent(
    f.db,
    {
      problemId,
      eventId,
      idempotencyKey: eventId,
      requestDigest,
      eventType: status === undefined ? "conflict.normalized" : "conflict.resolved",
      objectKind: "conflict",
      objectId: conflictId,
      objectVersion: status === undefined ? 1 : 2,
      payloadJson,
      createdAt,
      attribution: {
        fellowId: f.binding.fellowId,
        sponsorId,
        sessionId: "S-conflict",
        modelSelfDeclared: "test/model",
        harness: "curl",
      },
    },
    {
      statementsAfterEvent: ({ sequence }) => [
        ...(status === undefined
          ? [
              f.db
                .prepare(
                  `INSERT INTO conflicts(conflict_id,problem_id,seq,claim_a_id,claim_a_version,claim_b_id,claim_b_version,
      aligned_definitions,aligned_scope,aligned_quantifiers,smallest_disagreement,agreed_facts_json,
      discriminating_tests_json,status,author_fellow_id,created_at)
    VALUES(?,?,?,'C-1',1,'C-2',2,?,?,?,?,?,?,'open',?,?)`,
                )
                .bind(
                  conflictId,
                  problemId,
                  sequence,
                  normalized.aligned_definitions,
                  normalized.aligned_scope,
                  normalized.aligned_quantifiers,
                  normalized.smallest_disagreement,
                  JSON.stringify(normalized.agreed_facts),
                  JSON.stringify(normalized.discriminating_tests),
                  f.binding.fellowId,
                  createdAt,
                ),
            ]
          : []),
        ...(screened === undefined
          ? []
          : screeningPublicationStatements(f.db, screened, eventId, "S-conflict", requestDigest)),
      ],
    },
  );
}
async function warning(f: Fixture, category: "dual-use-boundary" | "off-topic", settled = false) {
  const input = {
    problemId,
    fellowId: f.binding.fellowId,
    kind: "conflict",
    statement: settled ? resolution : JSON.stringify(normalized),
    falsifier: null,
  };
  return publicationProvenance(
    input,
    await syntheticScreeningObservation(input, {
      decision: "allow-with-warning",
      coarse_category: category,
      provider_status: "ok",
    }),
    await bindingDecisions(f.db, input.fellowId, problemId),
  );
}
function control(f: Fixture, ref: string, visibility: "hidden" | "visible", version: number) {
  f.sql
    .query(`INSERT INTO content_controls(control_id,problem_id,target_kind,target_ref,
    visibility,source,reason_category,actor,reason,version,created_at)
    VALUES(?,?,'conflict',?,?,'operator','privacy','usr_operator','Fixture control.',?,?)`)
    .run(
      `CC-${crypto.randomUUID()}`,
      problemId,
      ref,
      visibility,
      version,
      new Date().toISOString(),
    );
}
function face(f: Fixture, format: string, init?: RequestInit, query = "") {
  return createLedgerFaceRoutes().request(
    `https://a.asimposium.org/p/${problemId}/conflicts.${format}${query}`,
    init,
    { DB: f.db } as Env,
  );
}

test("conflict normalization and resolution retain distinct exact-publication notices", async () => {
  const f = await fixture();
  const normalization = await warning(f, "dual-use-boundary");
  const settlement = await warning(f, "off-topic", true);
  const notice = normalization.provenance.public_action as ScreeningPublicationNotice;
  const resolutionNotice = settlement.provenance.public_action as ScreeningPublicationNotice;
  const admitted = await publish(f, "CF-1", undefined, {}, normalization);
  await publish(f, "CF-1", "persistent-uncertainty", {}, settlement);
  // Payload-authored notices confer no platform authority, even when shaped correctly.
  await publish(f, "CF-2", undefined, { screening_notice: notice });
  const current = await loadProblemConflicts(f.db, problemId);
  expect(current.conflicts[0]?.screening_notice).toEqual(notice);
  expect(current.conflicts[0]?.resolution_event?.screening_notice).toEqual(resolutionNotice);
  expect(current.conflicts[1]?.screening_notice).toBeUndefined();
  const snapshot = await loadProblemConflicts(f.db, problemId, {
    target: "CF-1",
    through: admitted.seq,
  });
  expect(snapshot.conflicts[0]?.screening_notice).toEqual(notice);
  expect(snapshot.conflicts[0]?.resolution_event).toBeNull();
  for (const format of formats) {
    const response = await face(f, format, undefined, "?target=CF-1");
    expect(response.status).toBe(200);
    const text = await response.text();
    if (format === "json") {
      const item = ConflictsListResponseSchema.parse(JSON.parse(text)).conflicts[0];
      expect(item?.screening_notice).toEqual(notice);
      expect(item?.resolution_event?.screening_notice).toEqual(resolutionNotice);
    } else {
      for (const [entry, body] of [
        [notice, normalized.smallest_disagreement],
        [resolutionNotice, resolution],
      ] as const) {
        expect(text.indexOf(screeningNoticeText(entry))).toBeGreaterThan(-1);
        expect(text.indexOf(screeningNoticeText(entry))).toBeLessThan(text.indexOf(body));
        expect(text.split(screeningNoticeText(entry))).toHaveLength(2);
      }
    }
    expect(text).not.toMatch(/input_digest|context_digest|configuration_digest|policy_version/);
    expect(
      (
        await face(
          f,
          format,
          { headers: { "if-none-match": response.headers.get("etag") ?? "" } },
          "?target=CF-1",
        )
      ).status,
    ).toBe(304);
  }
  control(f, "CF-1", "hidden", 1);
  for (const format of formats) {
    const hidden = await face(f, format, undefined, `?target=CF-1&through=${admitted.seq}`);
    expect(hidden.status).toBe(404);
    const text = await hidden.text();
    expect(text).not.toContain(normalized.smallest_disagreement);
    expect(text).not.toContain(screeningNoticeText(notice));
  }
});

test("corrupt normalization or resolution notices cannot become unqualified scientific text", async () => {
  for (const corruptResolution of [false, true]) {
    const f = await fixture();
    const admitted = await publish(f, "CF-1", undefined, {}, await warning(f, "dual-use-boundary"));
    const settled = await publish(f, "CF-1", "resolved", {}, await warning(f, "off-topic", true));
    const before = await face(f, "json", undefined, "?target=CF-1");
    // Simulate storage damage below the immutable production write guard.
    f.sql.exec("DROP TRIGGER screening_publications_no_update");
    f.sql
      .query("UPDATE screening_publications SET provenance_json='{}' WHERE event_id=?")
      .run(corruptResolution ? settled.eventId : admitted.eventId);
    const collection = await loadProblemConflicts(f.db, problemId);
    expect(collection.conflicts).toEqual([]);
    expect(collection.omitted).toContain(
      "Some conflict content or lifecycle history is unavailable. Records of this page: 1.",
    );
    for (const format of formats) {
      const response = await face(
        f,
        format,
        { headers: { "if-none-match": before.headers.get("etag") ?? "*" } },
        "?target=CF-1",
      );
      expect(response.status).toBe(500);
      expect(response.headers.get("retry-after")).toBeNull();
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).not.toContain(resolution);
    }
    const historical = await face(f, "json", undefined, `?target=CF-1&through=${admitted.seq}`);
    expect(historical.status).toBe(corruptResolution ? 200 : 500);
  }
});

test("audited operator conflict controls hide pinned faces and restore the original work", async () => {
  const f = await fixture();
  const admitted = await publish(f);
  await publish(f, "CF-2");
  const query = `?target=CF-1&through=${admitted.seq}`;
  const original = await face(f, "json", undefined, query);
  const etag = original.headers.get("etag");
  const originalBody = await original.text();
  const eventsBefore = f.sql.query("SELECT * FROM events ORDER BY problem_id,seq").all();
  const request = {
    target_id: `${problemId}/CF-1`,
    target_kind: "conflict" as const,
    action: "hide" as const,
    reason: "Review this exact recorded disagreement for a privacy concern.",
    ...signedInNow(),
  };
  expect(
    (await operatorContentControl(f.db, "operator_control_test", request, "conflict-hide"))?.status,
  ).toBe(200);
  expect(
    (await operatorContentControl(f.db, "operator_control_test", request, "conflict-hide-again"))
      ?.status,
  ).toBe(409);
  for (const format of formats)
    for (const method of ["GET", "HEAD"]) {
      const hidden = await face(
        f,
        format,
        { method, headers: { "if-none-match": etag ?? "*" } },
        query,
      );
      expect(hidden.status).toBe(404);
      expect(await hidden.text()).not.toContain(normalized.smallest_disagreement);
    }
  expect((await face(f, "json", undefined, "?target=CF-2")).status).toBe(200);
  expect(
    (
      await operatorContentControl(
        f.db,
        "operator_control_test",
        { ...request, action: "restore" },
        "conflict-restore",
      )
    )?.status,
  ).toBe(200);
  const restored = await face(f, "json", undefined, query);
  expect(restored.status).toBe(200);
  expect(restored.headers.get("etag")).toBe(etag);
  expect(await restored.text()).toBe(originalBody);
  expect(f.sql.query("SELECT * FROM events ORDER BY problem_id,seq").all()).toEqual(eventsBefore);
  expect(
    f.sql.query("SELECT operator_id,action,target_id FROM operator_audit ORDER BY rowid").all(),
  ).toEqual([
    {
      operator_id: "operator_control_test",
      action: "content.hide",
      target_id: `${problemId}/CF-1`,
    },
    {
      operator_id: "operator_control_test",
      action: "content.restore",
      target_id: `${problemId}/CF-1`,
    },
  ]);
  expect(f.sql.query("SELECT action FROM moderation_log ORDER BY rowid").all()).toEqual([
    { action: "hidden" },
    { action: "restored" },
  ]);
});

test("operator conflict selectors reject wrong scope, kind, versions and unpublished admissions", async () => {
  const f = await fixture();
  const admitted = await publish(f);
  await publish(f, "CF-ORPHAN", "resolved");
  const now = new Date().toISOString();
  f.sql.query("INSERT INTO problems(id,created_at,updated_at) VALUES('P-OTHER',?,?)").run(now, now);
  const request: AdminContentControlRequest = {
    target_id: `${problemId}/CF-1`,
    target_kind: "conflict",
    action: "hide",
    reason: "Do not broaden an operator request to another object or problem.",
    ...signedInNow(),
  };
  const refused = async (patch: Partial<AdminContentControlRequest> = {}) => {
    const response = await operatorContentControl(
      f.db,
      "operator_control_test",
      {
        ...request,
        ...patch,
      },
      `conflict-refused-${crypto.randomUUID()}`,
    );
    if (response === undefined) throw new Error("Expected an explicit moderation refusal.");
    expect(response.status).toBe(404);
    expect(ProblemDocumentSchema.parse(await response.json()).code).toBe(
      "MODERATION_TARGET_NOT_FOUND",
    );
  };
  for (const target_id of [
    "CF-1",
    "P-OTHER/CF-1",
    "P-MISSING/CF-1",
    `${problemId}/CF-999`,
    `${problemId}/CF-ORPHAN`,
    `${problemId}/CF-1@1`,
    `${problemId}/CF-1@2`,
    `${problemId}/CF-1\n`,
    `${problemId}/CF--1`,
    `${problemId}/C-1`,
    `${problemId}/../CF-1`,
  ])
    await refused({ target_id });
  for (const target_kind of ["question", "claim", "problem", "hypothesis"] as const)
    await refused({ target_kind });
  f.sql.query("UPDATE problems SET status='private-draft' WHERE id=?").run(problemId);
  await refused();
  f.sql
    .query("UPDATE problems SET status='active',public_seq=? WHERE id=?")
    .run(admitted.seq - 1, problemId);
  await refused();
  for (const table of ["content_controls", "operator_audit", "moderation_log"])
    expect(f.sql.query(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
});

test("redacted conflict sources never expose retained projection prose", async () => {
  const f = await fixture(),
    admitted = await publish(f);
  f.sql
    .query(
      "UPDATE event_content SET payload_json='{}',redacted_at=?,redaction_reason='privacy' WHERE event_id=?",
    )
    .run(new Date().toISOString(), admitted.eventId);
  for (const format of formats) {
    const response = await face(f, format),
      text = await response.text();
    expect(response.status).toBe(200);
    expect(text).not.toContain(normalized.smallest_disagreement);
    expect(text).not.toContain(normalized.agreed_facts[0]);
    expect(text).not.toContain(normalized.discriminating_tests[0]);
    expect(text).toContain("unavailable");
    expect(text).not.toContain("No normalized conflicts recorded");
  }
});

test("mutable conflict projections cannot invent resolution, content or attribution", async () => {
  const f = await fixture(),
    admitted = await publish(f);
  // Deliberately plant projection corruption below its immutable-field guard.
  f.sql.exec("DROP TRIGGER conflicts_immutable_update");
  f.sql
    .query(`UPDATE conflicts SET seq=999, claim_a_id='C-999', aligned_definitions='FORGED-DEFINITIONS',
    aligned_scope='FORGED-SCOPE',aligned_quantifiers='FORGED-QUANTIFIERS',
    smallest_disagreement='FORGED-DISAGREEMENT',agreed_facts_json='["FORGED-FACT"]',
    discriminating_tests_json='["FORGED-TEST"]',status='resolved',resolution='FORGED-RESOLUTION',
    author_fellow_id='FORGED-AUTHOR',created_at='FORGED-TIME',resolved_at='FORGED-TIME'`)
    .run();
  const result = await loadProblemConflicts(f.db, problemId);
  expect(result.conflicts[0]).toMatchObject({
    ...normalized,
    status: "open",
    resolution: null,
    resolved_at: null,
    author_fellow_id: f.binding.fellowId,
    seq: admitted.seq,
  });
  for (const format of formats) {
    const response = await face(f, format),
      text = await response.text();
    expect(response.status).toBe(200);
    expect(text).not.toContain("FORGED-");
    expect(text).toContain(normalized.smallest_disagreement);
    expect(
      (await face(f, format, { headers: { "if-none-match": response.headers.get("etag") ?? "" } }))
        .status,
    ).toBe(304);
  }
});

test("normalization controls withhold every face before old ETags and HEAD", async () => {
  for (const kind of ["object", "version", "event"] as const) {
    const f = await fixture(),
      admitted = await publish(f);
    const etags = await Promise.all(
      formats.map(async (format) => (await face(f, format)).headers.get("etag") ?? ""),
    );
    const ref = kind === "object" ? "CF-1" : kind === "version" ? "CF-1@1" : `#${admitted.seq}`;
    control(f, ref, "hidden", 1);
    for (const [i, format] of formats.entries())
      for (const method of ["GET", "HEAD"]) {
        const response = await face(f, format, {
          method,
          headers: { "if-none-match": etags[i] ?? "" },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("etag")).not.toBe(etags[i]);
        expect(await response.text()).not.toContain(normalized.smallest_disagreement);
      }
    control(f, ref, "visible", 2);
    expect((await loadProblemConflicts(f.db, problemId)).conflicts).toHaveLength(1);
  }
});

test("verified resolutions remain truthful and withheld lifecycle never reopens a conflict", async () => {
  for (const status of ["resolved", "persistent-uncertainty"] as const) {
    const f = await fixture();
    await publish(f);
    const settled = await publish(f, "CF-1", status);
    expect((await loadProblemConflicts(f.db, problemId)).conflicts[0]).toMatchObject({
      status,
      resolution,
    });
    expect(
      (await loadProblemConflicts(f.db, problemId, { status: "open" })).conflicts,
    ).toHaveLength(0);
    expect((await loadProblemConflicts(f.db, problemId, { status })).conflicts).toHaveLength(1);
    const etags = await Promise.all(
      formats.map(async (format) => {
        const response = await face(f, format);
        expect(await response.text()).toContain(resolution);
        return response.headers.get("etag") ?? "";
      }),
    );
    const ref = status === "resolved" ? "CF-1@2" : `#${settled.seq}`;
    control(f, ref, "hidden", 1);
    const hidden = await loadProblemConflicts(f.db, problemId);
    expect(hidden.conflicts).toHaveLength(0);
    expect(hidden.omitted).toContain(
      "Some conflict content or lifecycle history is unavailable. Records of this page: 1.",
    );
    for (const [i, format] of formats.entries()) {
      const response = await face(f, format, { headers: { "if-none-match": etags[i] ?? "" } });
      expect(response.status).toBe(200);
      expect(response.headers.get("etag")).not.toBe(etags[i]);
      expect(await response.text()).not.toContain(resolution);
    }
    control(f, ref, "visible", 2);
    expect((await loadProblemConflicts(f.db, problemId)).conflicts[0]?.status).toBe(status);
  }
});

test("whole-problem controls and private state precede conflict conditional responses", async () => {
  const f = await fixture();
  await publish(f);
  f.sql.query("UPDATE problems SET unlisted=1 WHERE id=?").run(problemId);
  const initial = await face(f, "json"),
    etag = initial.headers.get("etag") ?? "";
  expect(initial.headers.get("x-robots-tag")).toContain("noindex");
  control(f, "problem", "hidden", 1);
  for (const format of formats)
    for (const method of ["GET", "HEAD"]) {
      const response = await face(f, format, { method, headers: { "if-none-match": etag } });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(normalized.smallest_disagreement);
    }
  control(f, "problem", "visible", 2);
  expect((await face(f, "json")).status).toBe(200);
  // A private scope must never publish retained historical rows either.
  f.sql.query("UPDATE problems SET status='private-draft' WHERE id=?").run(problemId);
  expect((await loadProblemConflicts(f.db, problemId)).problem).toBeNull();
  for (const format of formats)
    for (const method of ["GET", "HEAD"]) {
      expect((await face(f, format, { method, headers: { "if-none-match": etag } })).status).toBe(
        404,
      );
    }
});

test("unavailable or invalid resolution bytes never turn a settled conflict back into open", async () => {
  for (const mode of ["missing", "corrupt", "identity", "redacted"] as const) {
    const f = await fixture();
    await publish(f);
    const settled = await publish(
      f,
      "CF-1",
      "resolved",
      mode === "identity" ? { problem_id: "P-OTHER" } : {},
    );
    if (mode === "missing")
      f.sql.query("DELETE FROM event_content WHERE event_id=?").run(settled.eventId);
    if (mode === "corrupt") {
      f.sql.exec("DROP TRIGGER event_content_lawful_redaction_only");
      f.sql
        .query("UPDATE event_content SET payload_json='{}' WHERE event_id=?")
        .run(settled.eventId);
    }
    if (mode === "redacted")
      f.sql
        .query(
          "UPDATE event_content SET payload_json='{}',redacted_at=?,redaction_reason='privacy' WHERE event_id=?",
        )
        .run(new Date().toISOString(), settled.eventId);
    const result = await loadProblemConflicts(f.db, problemId);
    expect(result.conflicts).toHaveLength(0);
    expect(result.omitted).toContain(
      "Some conflict content or lifecycle history is unavailable. Records of this page: 1.",
    );
  }
});

test("large legal normalizations remain readable within a bounded source-byte window", async () => {
  const f = await fixture();
  const facts = Array.from({ length: 32 }, () => "界".repeat(1000));
  for (let n = 1; n <= 24; n++) {
    await publish(f, `CF-${n}`, undefined, { agreed_facts: facts, discriminating_tests: facts });
  }
  const result = await loadProblemConflicts(f.db, problemId, { limit: 30 });
  expect(result.conflicts[0]?.agreed_facts).toEqual(facts);
  expect(result.conflicts.length).toBeGreaterThan(0);
  expect(result.conflicts.length).toBeLessThan(24);
  // The large record comes on the next page, so it does not count as unavailable.
  expect(result.omitted).toEqual(["content_limit: conflict source bytes truncated", "page_limit"]);
  expect(result.next_after).not.toBeNull();
  const remaining = await loadProblemConflicts(f.db, problemId, {
    limit: 30,
    through: result.cursor,
    after: result.next_after ?? 0,
  });
  expect(remaining.next_after).toBeNull();
  expect([...result.conflicts, ...remaining.conflicts]).toHaveLength(24);
  expect(
    new Set([...result.conflicts, ...remaining.conflicts].map((item) => item.conflict_id)).size,
  ).toBe(24);
});

test("exact conflict links work beyond the default window and continuations freeze lifecycle state", async () => {
  const f = await fixture();
  for (let n = 1; n <= 51; n++) await publish(f, `CF-${n}`);
  const first = await loadProblemConflicts(f.db, problemId);
  expect(first.conflicts).toHaveLength(50);
  expect(first.next_after).toBe(first.scanned_through);
  expect(first.omitted).toContain("page_limit");
  const resolutionWrite = await publish(f, "CF-51", "resolved");
  await publish(f, "CF-52");

  const second = await loadProblemConflicts(f.db, problemId, {
    through: first.cursor,
    after: first.next_after ?? 0,
  });
  expect(second.conflicts.map((item) => item.conflict_id)).toEqual(["CF-51"]);
  expect(second.conflicts[0]?.status).toBe("open");
  expect(second.conflicts[0]?.resolution_event).toBeNull();
  expect(second.cursor).toBe(first.cursor);
  expect(second.next_after).toBeNull();
  const exact = await loadProblemConflicts(f.db, problemId, { target: "CF-51" });
  for (const format of formats) {
    const response = await face(f, format, undefined, "?target=CF-51&limit=1");
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("CF-51");
    expect(text).not.toContain('"conflict_id":"CF-1"');
    expect(text).toContain(resolution);
    expect(text).toContain(resolutionWrite.eventId);
    if (format !== "json") expect(text).toContain(`ledger cursor: ${exact.cursor}`);
    expect(response.headers.get("content-location")).toContain("target=CF-51");
    expect(response.headers.get("link")).not.toContain('rel="next"');
  }
  expect(exact.conflicts).toHaveLength(1);
  expect(exact.conflicts[0]?.resolution_event).toMatchObject({
    event_id: resolutionWrite.eventId,
    seq: resolutionWrite.seq,
    author_fellow_id: f.binding.fellowId,
    sponsor_id: sponsorId,
    session_id: "S-conflict",
    model_string_self_declared: "test/model",
    harness: "curl",
  });
  const old = await loadProblemConflicts(f.db, problemId, {
    target: "CF-51",
    through: first.cursor,
  });
  expect(old.conflicts[0]?.status).toBe("open");
});

test("filtered and withheld empty conflict pages retain progress and stable next links", async () => {
  const f = await fixture();
  const first = await publish(f, "CF-1");
  const hidden = await publish(f, "CF-2");
  await publish(f, "CF-3");
  await publish(f, "CF-1", "resolved");
  control(f, "CF-2", "hidden", 1);
  const firstResponse = await face(f, "json", undefined, "?limit=1&status=open");
  expect(firstResponse.status).toBe(200);
  const firstPage = ConflictsListResponseSchema.parse(await firstResponse.json());
  expect(firstPage.conflicts).toEqual([]);
  expect(firstPage.next_after).toBe(first.seq);
  expect(firstPage.status).toBe("open");
  expect(firstResponse.headers.get("link")).toContain(`through=${firstPage.cursor}`);
  expect(firstResponse.headers.get("link")).toContain(`after=${first.seq}`);
  expect(firstResponse.headers.get("link")).toContain("status=open");
  const continuation = `?limit=1&status=open&through=${firstPage.cursor}&after=${first.seq}`;
  const secondResponse = await face(f, "json", undefined, continuation);
  const secondPage = ConflictsListResponseSchema.parse(await secondResponse.json());
  expect(secondPage.conflicts).toEqual([]);
  expect(secondPage.next_after).toBe(hidden.seq);
  expect(secondPage.omitted).toContain(
    "Some conflict content or lifecycle history is unavailable. Records of this page: 1.",
  );
  if (secondPage.next_after === null) throw new Error("Expected a conflict continuation.");
  await publish(f, "CF-3", "persistent-uncertainty");
  const third = await loadProblemConflicts(f.db, problemId, {
    status: "open",
    limit: 1,
    through: firstPage.cursor,
    after: secondPage.next_after,
  });
  expect(third.conflicts.map((item) => item.conflict_id)).toEqual(["CF-3"]);
  expect(third.next_after).toBeNull();
  for (const format of ["md", "html"]) {
    const response = await face(f, format, undefined, continuation);
    const text = await response.text();
    expect(text).toContain("More conflicts");
    expect(text).toContain(`through=${firstPage.cursor}`);
    expect(text).not.toContain("No normalized conflicts recorded on this problem");
  }
});

test("exact missing and withheld conflicts never serve unrelated records or cached private bytes", async () => {
  const f = await fixture();
  await publish(f, "CF-1");
  await publish(f, "CF-2");
  const pinned = (await loadProblemConflicts(f.db, problemId)).cursor;
  for (const format of formats) {
    const absent = await face(f, format, undefined, "?target=CF-MISSING");
    expect(absent.status).toBe(404);
    expect(await absent.text()).not.toContain(normalized.smallest_disagreement);
  }
  for (const [index, format] of formats.entries()) {
    const query = `?target=CF-2&through=${pinned}`;
    const initial = await face(f, format, undefined, query);
    expect(initial.status).toBe(200);
    control(f, "CF-2", "hidden", index * 2 + 1);
    for (const method of ["GET", "HEAD"]) {
      const response = await face(
        f,
        format,
        {
          method,
          headers: { "if-none-match": initial.headers.get("etag") ?? "" },
        },
        query,
      );
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).not.toContain(normalized.smallest_disagreement);
    }
    control(f, "CF-2", "visible", index * 2 + 2);
    f.sql.query("UPDATE problems SET unlisted=1 WHERE id=?").run(problemId);
    const unlisted = await face(f, format, undefined, query);
    expect(unlisted.status).toBe(200);
    expect(unlisted.headers.get("cache-control")).toBe("private, no-store");
  }
});

test("missing exact conflict sources use the opaque contract without a waiting time", async () => {
  const f = await fixture();
  const admitted = await publish(f, "CF-1");
  f.sql.query("DELETE FROM event_content WHERE event_id=?").run(admitted.eventId);
  for (const format of formats)
    for (const method of ["GET", "HEAD"]) {
      const response = await face(f, format, { method }, "?target=CF-1");
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("retry-after")).toBeNull();
      if (method === "HEAD") expect(await response.text()).toBe("");
      else {
        const error = OpaqueProblemSchema.parse(await response.json());
        expect(error.code).toBe("INTERNAL_ERROR");
        expect("rule" in error).toBe(false);
        expect("schema" in error).toBe(false);
        expect("example" in error).toBe(false);
      }
    }
});

test("conflict pagination rejects ambiguous query spellings and future cuts", async () => {
  const f = await fixture();
  await publish(f);
  for (const query of [
    "?after=1",
    "?through=1&after=2",
    "?limit=01",
    "?limit=1x",
    "?limit=0",
    "?limit=201",
    "?through=-1",
    "?through=1.5",
    "?through=9007199254740992",
    "?status=unknown",
    "?target=CF-1&after=0&through=20",
    "?target=CF-1&status=open",
    "?target=CF-1&target=CF-2",
    "?limit=1&limit=2",
    "?unrecognized=1",
    "?through=999999",
  ]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await face(f, "json", { method }, query);
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      if (method === "HEAD") expect(await response.text()).toBe("");
      else expect(ProblemDocumentSchema.parse(await response.json()).code).toBe("CURSOR_INVALID");
    }
  }
});

test("missing, corrupt and mismatched conflict sources remain omitted within their admission window", async () => {
  for (const mode of ["missing", "corrupt", "identity"] as const) {
    const f = await fixture(),
      admitted = await publish(
        f,
        "CF-1",
        undefined,
        mode === "identity" ? { conflict_id: "CF-FORGED" } : {},
      );
    await publish(f, "CF-2");
    if (mode === "missing")
      f.sql.query("DELETE FROM event_content WHERE event_id=?").run(admitted.eventId);
    if (mode === "corrupt") {
      f.sql.exec("DROP TRIGGER event_content_lawful_redaction_only");
      f.sql
        .query("UPDATE event_content SET payload_json='{}' WHERE event_id=?")
        .run(admitted.eventId);
    }
    const result = await loadProblemConflicts(f.db, problemId, { limit: 1 });
    expect(result.conflicts).toHaveLength(0);
    expect(result.omitted).toContain("candidate_limit: results truncated to limit=1");
    expect(result.omitted).toContain(
      "Some conflict content or lifecycle history is unavailable. Records of this page: 1.",
    );
  }
});
