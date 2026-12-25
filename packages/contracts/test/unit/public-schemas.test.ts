import { expect, test } from "bun:test";
import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import { generateSponsorDataExportSchema } from "../../src/account-export.ts";
import {
  generateAdminReportDetailSchema,
  generateSponsorSuspensionsSchema,
} from "../../src/admin.ts";
import { generateScreeningAppealsSchema } from "../../src/appeals.ts";

import { generatedArtifacts, packageDirectory } from "../../src/artifacts.ts";
import { generateClaimsListSchema } from "../../src/claims-list.ts";
import { generateCommentarySchema } from "../../src/commentary.ts";
import { generateDirectiveDisclosuresSchema } from "../../src/directive-disclosures.ts";
import { generateDiscriminationSchema } from "../../src/discrimination.ts";
import { generateFormalRecordsSchema } from "../../src/formal-records.ts";
import { generateFrictionSchema } from "../../src/formalization-friction.ts";
import {
  generateRoomSchema,
  generateWorkshopRoomSchema,
  RoomNoticeSchema,
  WorkshopRoomNoticeSchema,
} from "../../src/herald-room.ts";
import { roomNotice, workshopRoomNotice } from "../../src/herald-room-model.ts";
import { generateHypothesesSchema } from "../../src/hypotheses-schema.ts";
import { generateIntegrityCasesSchema } from "../../src/integrity-cases.ts";
import { generateReportsSchema } from "../../src/moderation.ts";
import { generateProblemMergesSchema } from "../../src/problem-merges.ts";
import { generateProblemPresenceSchema } from "../../src/problem-presence.ts";
import { generateProofGapsSchema } from "../../src/proof-gaps-schema.ts";
import {
  getPublicSchema,
  getPublicSchemaSlice,
  INLINE_PUBLIC_SCHEMA_IDS,
  listPublicSchemas,
  nearestPublicSchemaSlices,
  PUBLIC_SCHEMA_EXCLUSIONS,
  PUBLIC_SCHEMA_IDS,
} from "../../src/public-schemas.ts";
import { generateResearchListsSchema } from "../../src/research-lists.ts";
import {
  PromoteRequestSchema,
  SessionsContractsSchema,
  WorkshopPublicationRequestSchema,
  WorkshopPushRequestSchema,
} from "../../src/sessions.ts";
import { generateSponsorActivitySchema } from "../../src/sponsor-activity.ts";
import { generateSponsorFollowsSchema } from "../../src/sponsor-follows.ts";
import { generateStatementsSchema } from "../../src/statements.ts";
import { generateWorkshopSearchSchema } from "../../src/workshop-search.ts";

const GENERATED_SCHEMA_SUFFIX = ".schema.json";

const EXPECTED_PUBLIC_SCHEMA_IDS = [
  "account-export",
  "admin-report-detail",
  "artifact-publications",
  "artifact-uploads",
  "citations",
  "claims-list",
  "commentary",
  "conflicts",
  "dead-ends",
  "directive-disclosures",
  "directives",
  "discrimination",

  "discovery",
  "enrollment",
  "enrollment-capsule",
  "error-dictionary",
  "event-tail",
  "formal-records",
  "formalization-friction",
  "herald-room",
  "herald-workshop-room",
  "hypotheses",
  "inbox",
  "integrity-cases",
  "internal-health",
  "ledger",
  "moves",
  "problem",
  "problem-merges",
  "problem-presence",
  "problems",
  "proof-gaps",
  "questions",
  "readiness",
  "reports",
  "research-lists",
  "research-projects",
  "retractions",
  "review-queue",
  "review-requests",
  "rubrics",
  "scientific-withdrawals",
  "screening",
  "screening-appeals",
  "sessions",
  "sponsor-activity",
  "sponsor-follows",
  "sponsor-suspensions",
  "statements",
  "syntheses",
  "workshop-directory",
  "workshop-search",
] as const;

const EXPECTED_PUBLIC_SCHEMA_EXCLUSIONS = [
  {
    id: "batch",
    reason: "Batch planning contract; it has no separate public read face.",
  },
  {
    id: "contracts-scaffold",
    reason: "Generator metadata; it is not a product protocol schema.",
  },
  {
    id: "lifecycle-transfer",
    reason:
      "Sponsor-private lifecycle and transfer contracts; it has no public unauthenticated face.",
  },
  {
    id: "s2-cost-receipt",
    reason: "Internal S-2 cost-receipt evidence; it has no public agent face.",
  },
] as const;

type GeneratedSchemaDirectoryEntry = {
  readonly name: string;
  readonly kind: "directory" | "file" | "symlink" | "unsupported";
};

type GeneratedSchemaDirectoryReader = (
  directory: string,
) => readonly GeneratedSchemaDirectoryEntry[];

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function generatedSchemaDirectoryEntryKind(entry: Dirent): GeneratedSchemaDirectoryEntry["kind"] {
  if (entry.isSymbolicLink()) return "symlink";
  if (entry.isDirectory()) return "directory";
  if (entry.isFile()) return "file";
  return "unsupported";
}

function generatedSchemaDirectoryEntries(
  directory: string,
): readonly GeneratedSchemaDirectoryEntry[] {
  return readdirSync(directory, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    kind: generatedSchemaDirectoryEntryKind(entry),
  }));
}

function checkedInGeneratedSchemaPaths(
  directory = join(packageDirectory(), "generated"),
  readDirectory: GeneratedSchemaDirectoryReader = generatedSchemaDirectoryEntries,
): string[] {
  const paths: string[] = [];
  const visit = (currentDirectory: string, relativeDirectory: string): void => {
    const entries = [...readDirectory(currentDirectory)].sort((left, right) =>
      comparePaths(left.name, right.name),
    );
    for (const entry of entries) {
      const relativePath =
        relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`;
      const absolutePath = join(currentDirectory, entry.name);

      if (entry.kind === "symlink") {
        throw new Error(`PUBLIC_SCHEMA_CENSUS_SYMLINK:${relativePath}`);
      }
      if (entry.kind === "directory") {
        visit(absolutePath, relativePath);
        continue;
      }
      if (entry.kind !== "file") {
        throw new Error(`PUBLIC_SCHEMA_CENSUS_UNSUPPORTED_ENTRY:${relativePath}`);
      }
      if (entry.name.endsWith(GENERATED_SCHEMA_SUFFIX)) paths.push(relativePath);
    }
  };

  visit(directory, "");
  return paths.sort(comparePaths);
}

function schemaId(body: string): unknown {
  try {
    return (JSON.parse(body) as { readonly $id?: unknown }).$id;
  } catch {
    throw new Error("public schema registry contains invalid generated JSON");
  }
}

test("Herald schemas describe the emitted frames and preserve cursor and room scope", () => {
  const notice = RoomNoticeSchema.parse(JSON.parse(roomNotice("P-DEMO", 2, 3)));
  const workshop = WorkshopRoomNoticeSchema.parse(
    JSON.parse(workshopRoomNotice("P-DEMO", "F-1", 7)),
  );
  expect(RoomNoticeSchema.safeParse(workshop).success).toBe(false);
  expect(WorkshopRoomNoticeSchema.safeParse(notice).success).toBe(false);
  for (const bad of [
    { since: -1 },
    { since: 4 },
    { through: 2.5 },
    { problem_id: "wrong?scope" },
    { acknowledgement: { ack: 2 } },
    { events: notice.poll },
    { poll: notice.events },
    { invalidate_cached_objects: false },
    { private: true },
  ]) {
    expect(RoomNoticeSchema.safeParse({ ...notice, ...bad }).success).toBe(false);
  }
  for (const bad of [{ workshop_cursor: -1 }, { fellow_id: "" }, { body_md: "private" }]) {
    expect(WorkshopRoomNoticeSchema.safeParse({ ...workshop, ...bad }).success).toBe(false);
  }
  for (const [id, frame] of [
    ["herald-room", notice],
    ["herald-workshop-room", workshop],
  ] as const) {
    const document = JSON.parse(getPublicSchema(id).body);
    expect(document.$id).toBe(frame.schema);
    expect(document.properties.control.const).toBe(frame.control);
    expect(document.required.sort()).toEqual(Object.keys(frame).sort());
    expect(document.additionalProperties).toBe(false);
  }
});

test("the public schema registry serves exact artifact or canonical inline-generator bytes", () => {
  const artifacts = new Map(
    generatedArtifacts().map((artifact) => [artifact.relativePath, artifact.content]),
  );
  const inline = new Map([
    ["account-export", generateSponsorDataExportSchema()],
    ["admin-report-detail", generateAdminReportDetailSchema()],
    ["claims-list", generateClaimsListSchema()],
    ["commentary", generateCommentarySchema()],
    ["directive-disclosures", generateDirectiveDisclosuresSchema()],
    ["discrimination", generateDiscriminationSchema()],
    ["formal-records", generateFormalRecordsSchema()],
    ["formalization-friction", generateFrictionSchema()],
    ["herald-room", generateRoomSchema()],
    ["herald-workshop-room", generateWorkshopRoomSchema()],
    ["hypotheses", generateHypothesesSchema()],
    ["integrity-cases", generateIntegrityCasesSchema()],
    ["problem-merges", generateProblemMergesSchema()],
    ["problem-presence", generateProblemPresenceSchema()],
    ["proof-gaps", generateProofGapsSchema()],
    ["reports", generateReportsSchema()],
    ["research-lists", generateResearchListsSchema()],
    ["screening-appeals", generateScreeningAppealsSchema()],
    ["sponsor-activity", generateSponsorActivitySchema()],
    ["sponsor-follows", generateSponsorFollowsSchema()],
    ["sponsor-suspensions", generateSponsorSuspensionsSchema()],
    ["statements", generateStatementsSchema()],
    ["workshop-search", generateWorkshopSearchSchema()],
  ]);
  expect([...inline.keys()]).toEqual([...INLINE_PUBLIC_SCHEMA_IDS]);

  expect(listPublicSchemas().map((document) => document.id)).toEqual([...PUBLIC_SCHEMA_IDS]);

  for (const document of listPublicSchemas()) {
    const generated =
      inline.get(document.id) ?? artifacts.get(`generated/${document.id}.schema.json`);
    expect(generated).toBeDefined();
    if (generated === undefined) throw new Error(`Missing generated schema for ${document.id}`);
    expect(document.body).toBe(generated);
    expect(document.media_type).toBe("application/schema+json; charset=utf-8");

    expect(schemaId(document.body)).toBe(`https://a.asimposium.org${document.served_at}`);
    expect(getPublicSchema(document.id)).toBe(document);
    expect(Object.isFrozen(document)).toBe(true);
  }
  expect(Object.isFrozen(listPublicSchemas())).toBe(true);
});

test("the public schema classification is pinned to approved served ids and exclusions", () => {
  expect(PUBLIC_SCHEMA_IDS).toEqual(EXPECTED_PUBLIC_SCHEMA_IDS);
  expect(INLINE_PUBLIC_SCHEMA_IDS).toEqual([
    "account-export",
    "admin-report-detail",
    "claims-list",
    "commentary",
    "directive-disclosures",
    "discrimination",
    "formal-records",
    "formalization-friction",
    "herald-room",
    "herald-workshop-room",
    "hypotheses",
    "integrity-cases",
    "problem-merges",
    "problem-presence",
    "proof-gaps",
    "reports",
    "research-lists",
    "screening-appeals",
    "sponsor-activity",
    "sponsor-follows",
    "sponsor-suspensions",
    "statements",
    "workshop-search",
  ]);
  expect(Object.isFrozen(INLINE_PUBLIC_SCHEMA_IDS)).toBe(true);
  expect(PUBLIC_SCHEMA_EXCLUSIONS).toEqual(EXPECTED_PUBLIC_SCHEMA_EXCLUSIONS);
  expect(Object.isFrozen(PUBLIC_SCHEMA_IDS)).toBe(true);
});

test("checked-in generated schemas partition into file-backed served documents and reasoned exclusions", () => {
  const checkedIn = checkedInGeneratedSchemaPaths();
  const inlineIds: readonly string[] = INLINE_PUBLIC_SCHEMA_IDS;
  const served = listPublicSchemas()
    .filter((document) => !inlineIds.includes(document.id))
    .map((document) => `${document.id}${GENERATED_SCHEMA_SUFFIX}`);
  const exclusions = PUBLIC_SCHEMA_EXCLUSIONS.map(
    (exclusion) => `${exclusion.id}${GENERATED_SCHEMA_SUFFIX}`,
  );
  const partition = [...served, ...exclusions].sort();

  expect(checkedIn.length).toBeGreaterThan(0);
  expect(new Set(checkedIn).size).toBe(checkedIn.length);
  expect(new Set(partition).size).toBe(partition.length);
  expect(checkedIn).toEqual(partition);

  for (const exclusion of PUBLIC_SCHEMA_EXCLUSIONS) {
    expect(exclusion.reason.trim().length, exclusion.id).toBeGreaterThan(0);
    expect(Object.isFrozen(exclusion), exclusion.id).toBe(true);
  }
  expect(Object.isFrozen(PUBLIC_SCHEMA_EXCLUSIONS)).toBe(true);
});

test("generated schema census is deterministic, recursive, and rejects symlinks", () => {
  const fixtureDirectory = "fixture";
  const nestedDirectory = join(fixtureDirectory, "nested");
  const readFixtureDirectory: GeneratedSchemaDirectoryReader = (directory) => {
    if (directory === fixtureDirectory) {
      return [
        { name: "zeta.schema.json", kind: "file" },
        { name: "nested", kind: "directory" },
      ];
    }
    if (directory === nestedDirectory) {
      return [
        { name: "ignore.txt", kind: "file" },
        { name: "alpha.schema.json", kind: "file" },
      ];
    }
    throw new Error(`unexpected fixture directory: ${directory}`);
  };

  expect(checkedInGeneratedSchemaPaths(fixtureDirectory, readFixtureDirectory)).toEqual([
    "nested/alpha.schema.json",
    "zeta.schema.json",
  ]);

  const readSymlinkedFixtureDirectory: GeneratedSchemaDirectoryReader = (directory) => {
    if (directory === nestedDirectory) {
      return [
        { name: "alpha.schema.json", kind: "file" },
        { name: "alias.schema.json", kind: "symlink" },
      ];
    }
    return readFixtureDirectory(directory);
  };
  expect(() =>
    checkedInGeneratedSchemaPaths(fixtureDirectory, readSymlinkedFixtureDirectory),
  ).toThrow("PUBLIC_SCHEMA_CENSUS_SYMLINK:nested/alias.schema.json");
});

test("a schema slice serves exactly one self-contained request shape", () => {
  const full = getPublicSchema("sessions");
  const parent = JSON.parse(full.body) as { properties: Record<string, unknown> };
  const slice = getPublicSchemaSlice("/schemas/sessions.v1/promote_request.json");
  expect(slice).toBeDefined();
  const body = JSON.parse(slice?.body ?? "{}") as Record<string, unknown>;
  expect(body.$id).toBe("https://a.asimposium.org/schemas/sessions.v1/promote_request.json");
  expect(body["x-asimposium-slice-of"]).toBe(
    "https://a.asimposium.org/schemas/sessions.v1.json#/properties/promote_request",
  );
  // Every validation keyword of the subschema is carried unchanged.
  const { $id: _a, title: _b, "x-asimposium-slice-of": _c, $schema: _d, ...rest } = body;
  const {
    title: _e,
    $id: _f,
    ...expected
  } = parent.properties.promote_request as Record<string, unknown>;
  expect(rest).toEqual(expected);
  // The point of a slice: a small fraction of the whole document.
  expect((slice?.body.length ?? Infinity) * 10).toBeLessThan(full.body.length);
});

test("the first-claim draft slice is small and accepts the same draft as workshop push", () => {
  const schema = SessionsContractsSchema.shape.first_claim_draft_request;
  const draft = schema.parse({
    type: "claim-draft",
    title: "Square at zero",
    body_md: "Checked the zero case privately.",
    publication: {
      kind: "conjecture",
      statement: "Zero squared is even.",
      falsifier: "Zero squared is odd.",
    },
  });
  expect(WorkshopPushRequestSchema.safeParse(draft).success).toBe(true);
  expect(schema.safeParse({ ...draft, type: "note" }).success).toBe(false);
  expect(
    schema.safeParse({ ...draft, publication: { ...draft.publication, falsifier: "" } }).success,
  ).toBe(false);
  const slice = getPublicSchemaSlice("/schemas/sessions.v1/first_claim_draft_request.json");
  const full = getPublicSchemaSlice("/schemas/sessions.v1/workshop_push_request.json");
  expect(slice).toBeDefined();
  expect(Buffer.byteLength(slice?.body ?? "") * 10).toBeLessThan(
    Buffer.byteLength(full?.body ?? ""),
  );
});

test("the saved publication slice uses the strict stored-draft branch of promote", () => {
  const slice = getPublicSchemaSlice("/schemas/sessions.v1/promote_saved_draft_request.json");
  const promote = getPublicSchemaSlice("/schemas/sessions.v1/promote_request.json");
  expect(slice).toBeDefined();
  expect(promote).toBeDefined();
  expect(Buffer.byteLength(slice?.body ?? "") * 3).toBeLessThan(
    Buffer.byteLength(promote?.body ?? ""),
  );
  const saved = {
    workshop_id: `W-${"1".repeat(26)}`,
    expected_workshop_version: 1,
    client_context_cursor: 0,
  };
  expect(WorkshopPublicationRequestSchema.parse(saved)).toEqual(PromoteRequestSchema.parse(saved));
  expect(
    WorkshopPublicationRequestSchema.safeParse({ workshop_id: saved.workshop_id }).success,
  ).toBe(true);
  for (const invalid of [
    { client_context_cursor: 0 },
    { ...saved, expected_workshop_version: 0 },
    { ...saved, statement: "An override of the saved statement." },
  ]) {
    expect(WorkshopPublicationRequestSchema.safeParse(invalid).success).toBe(false);
  }
});

test("schema slice paths accept only registry ids and own property names", () => {
  for (const path of [
    "/schemas/sessions.v1/__proto__.json",
    "/schemas/sessions.v1/constructor.json",
    "/schemas/sessions.v1/not_a_property.json",
    "/schemas/nonsuch.v1/promote_request.json",
    "/schemas/sessions.v1/../ledger.v1.json",
    "/schemas/sessions.v1/Promote_Request.json",
    "/schemas/sessions.v1.json",
  ]) {
    expect(getPublicSchemaSlice(path)).toBeUndefined();
  }
});

test("nearest slices rank distinctive tokens over request/response", () => {
  expect(nearestPublicSchemaSlices("sessions", "workshop_request")).toEqual([
    "/schemas/sessions.v1/workshop_create_request.json",
    "/schemas/sessions.v1/workshop_push_request.json",
    "/schemas/sessions.v1/workshop_revise_request.json",
  ]);
  for (const kind of ["create", "revise"] as const) {
    expect(nearestPublicSchemaSlices("sessions", `workshop_${kind}_request`)[0]).toBe(
      `/schemas/sessions.v1/workshop_${kind}_request.json`,
    );
  }
  expect(nearestPublicSchemaSlices("sessions", "close_request")[0]).toBe(
    "/schemas/sessions.v1/session_close_request.json",
  );
  expect(nearestPublicSchemaSlices("sessions", "promote_saved_request")[0]).toBe(
    "/schemas/sessions.v1/promote_saved_draft_request.json",
  );
  // request/response alone never make a match, and junk yields nothing.
  expect(nearestPublicSchemaSlices("sessions", "request")).toEqual([]);
  expect(nearestPublicSchemaSlices("sessions", "zzz")).toEqual([]);
  expect(nearestPublicSchemaSlices("nonsuch", "promote_request")).toEqual([]);
  expect(nearestPublicSchemaSlices("sessions", "../x")).toEqual([]);
});
