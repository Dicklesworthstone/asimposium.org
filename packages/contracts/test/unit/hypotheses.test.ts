import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { MAX_CAUSED_BY_PER_MEMBER } from "../../src/batch";
import {
  HypothesesQuerySchema,
  HypothesesResponseSchema,
  HypothesisPublicationSchema,
  PublicHypothesisIdSchema,
  PublicHypothesisSchema,
} from "../../src/hypotheses";
import { generateHypothesesSchema } from "../../src/hypotheses-schema";
import {
  HypothesisKillRequestSchema,
  HypothesisLifecycleRequestSchema,
  HypothesisRequestSchema,
} from "../../src/sessions";

const fixture = async (path: string) =>
  JSON.parse(await readFile(new URL(`../fixtures/${path}`, import.meta.url), "utf8"));

for (const query of [
  { through: "1\n" },
  { after: "01" },
  { after: "-0" },
  { through: "9007199254740992" },
  { after: "2", through: "1" },
  { liveOnly: true },
  { limit: "3" },
]) {
  test(`reject noncanonical public query ${JSON.stringify(query)}`, () =>
    assert.equal(HypothesesQuerySchema.safeParse(query).success, false));
}
test("read body uses the published write vocabulary with nullable expected evidence", () => {
  const body = {
    route: "A route",
    mechanism: "A mechanism",
    falsifier: "A test",
    expected_evidence: null,
    discriminating_predictions: [],
    origin: "proposed",
    body_md: "Work",
  };
  assert.ok(HypothesisPublicationSchema.safeParse(body).success);
  assert.equal(
    HypothesisPublicationSchema.safeParse({ ...body, disposition: "proved" }).success,
    false,
  );
  assert.equal(HypothesisPublicationSchema.safeParse({ ...body, falsifier: "" }).success, false);
});
test("empty ranges require consistent cursor and continuation accounting", () => {
  const face = {
    schema: "https://a.asimposium.org/schemas/hypotheses.v1.json",
    problem_id: "P-DEMO",
    cursor: 0,
    after: 0,
    hypotheses: [],
    next_after: null,
    omitted: [],
  };
  assert.ok(HypothesesResponseSchema.safeParse(face).success);
  assert.equal(HypothesesResponseSchema.safeParse({ ...face, next_after: 1 }).success, false);
  assert.equal(
    HypothesesResponseSchema.safeParse({ ...face, omitted: ["page_limit"] }).success,
    false,
  );
});
test("a continuation passes a record that is not shown only when the page names it", async () => {
  const face = await fixture("valid/hypotheses-screening-warning.json");
  const last = 3;
  const [item] = face.hypotheses;
  item.publication.seq = last;
  item.last_event.seq = last;
  const page = (next_after: number, ...omitted: string[]) =>
    HypothesesResponseSchema.safeParse({
      ...face,
      cursor: last + 9,
      next_after,
      omitted: ["page_limit", ...omitted],
    }).success;
  assert.equal(page(last), true);
  assert.equal(page(last + 1), false, "a gap that nobody names");
  assert.equal(page(last + 1, "content_unavailable"), true);
  assert.equal(page(last - 1, "content_unavailable"), false, "the last record would come twice");
  assert.equal(page(last + 10, "content_unavailable"), false, "beyond the captured cursor");
});
test("public schema is generated deterministically from Zod, with no clock or caller data", () => {
  const first = generateHypothesesSchema();
  assert.equal(first, generateHypothesesSchema());
  const document = JSON.parse(first);
  assert.equal(document.$id, "https://a.asimposium.org/schemas/hypotheses.v1.json");
  assert.ok(document.properties.query);
  assert.ok(document.properties.response);
});

test("hypothesis warning goldens are public-only context and cannot be supplied in scientific writes", async () => {
  const face = await fixture("valid/hypotheses-screening-warning.json");
  const schema = JSON.parse(generateHypothesesSchema());
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile(schema.properties.response);
  assert.deepEqual(HypothesesResponseSchema.parse(face), face);
  assert.equal(validate(face), true, JSON.stringify(validate.errors));
  const item = face.hypotheses[0];
  assert.equal(
    HypothesisRequestSchema.safeParse({
      ...item.content,
      expected_evidence: "Finite witnesses",
      screening_notice: item.screening_notice,
    }).success,
    false,
  );
  const invalid = await fixture("invalid/hypotheses-screening-warning-private.json");
  assert.equal(HypothesesResponseSchema.safeParse(invalid).success, false);
  assert.equal(validate(invalid), false);
  assert.equal(
    PublicHypothesisSchema.safeParse({ ...item, content: null }).success,
    false,
    "a warning must not reveal context for unavailable content",
  );
  for (const warning of [
    { category: "off-topic", action: "published-with-warning", notice: "off-scope" },
    { category: "injection", action: "published-with-warning", notice: "screening-warning" },
  ]) {
    item.screening_notice = warning;
    assert.equal(HypothesesResponseSchema.safeParse(face).success, true);
    assert.equal(validate(face), true, JSON.stringify(validate.errors));
  }
});

test("latest-decision warnings preserve creation context and require their own visible event", async () => {
  const item = await fixture("valid/hypothesis-decision-warning.json");
  const schema = JSON.parse(generateHypothesesSchema());
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile(schema.properties.response.properties.hypotheses.items);
  assert.deepEqual(PublicHypothesisSchema.parse(item), item);
  assert.equal(validate(item), true, JSON.stringify(validate.errors));
  assert.notDeepEqual(item.screening_notice, item.last_event_screening_notice);
  const invalid = await fixture("invalid/hypothesis-decision-warning-private.json");
  assert.equal(PublicHypothesisSchema.safeParse(invalid).success, false);
  assert.equal(validate(invalid), false);
  assert.equal(
    PublicHypothesisSchema.safeParse({ ...item, kill: null }).success,
    false,
    "a withheld decision cannot carry its publication notice",
  );
  assert.equal(
    PublicHypothesisSchema.safeParse({ ...item, last_event: item.publication }).success,
    false,
    "the original publication cannot impersonate a later decision",
  );
  assert.equal(
    HypothesisKillRequestSchema.safeParse({
      ...item.kill,
      last_event_screening_notice: item.last_event_screening_notice,
    }).success,
    false,
  );
  const lifecycle = {
    action: "defer",
    expected_last_event_id: item.publication.event_id,
    reason: "Await an independent finite boundary check.",
  };
  assert.equal(
    HypothesisLifecycleRequestSchema.safeParse({
      ...lifecycle,
      last_event_screening_notice: item.last_event_screening_notice,
    }).success,
    false,
  );
  assert.equal(
    PublicHypothesisSchema.safeParse({
      ...item,
      status: "deferred",
      kill: null,
      lifecycle: { ...lifecycle, hypothesis_id: item.hypothesis_id },
    }).success,
    true,
  );
});

test("hypothesis ids preserve minted Crockford and exact legacy atomic ids", () => {
  for (const id of ["H-BEM99EW06XZAW41FF2RHH10XVT", "H-12", `H-${"abcdef01".repeat(8)}`])
    assert.ok(PublicHypothesisIdSchema.safeParse(id).success, id);
  for (const id of [
    "H-bem99",
    "H-ILOU",
    "H-",
    "C-12",
    "H-12\n",
    `H-${"1".repeat(79)}`,
    `H-${"a".repeat(63)}`,
    `H-${"a".repeat(65)}`,
    `H-${"g".repeat(64)}`,
    `H-${"a".repeat(64)}\n`,
  ])
    assert.equal(PublicHypothesisIdSchema.safeParse(id).success, false, id);
});

test("published sponsor and batch goldens survive Zod and the served JSON Schema", async () => {
  const face = await fixture("valid/hypotheses-server-metadata.json");
  const schema = JSON.parse(generateHypothesesSchema());
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const published = ajv.compile(schema.properties.response);
  assert.deepEqual(HypothesesResponseSchema.parse(face), face);
  assert.equal(published(face), true, JSON.stringify(published.errors));
  for (const item of face.hypotheses) {
    const metadata = item.content.sponsor_promotion
      ? { sponsor_promotion: item.content.sponsor_promotion }
      : { caused_by: item.content.caused_by };
    const { sponsor_promotion: _sponsor, caused_by: _causes, ...science } = item.content;
    const request = { ...science, expected_evidence: "A finite witnessed comparison" };
    assert.equal(HypothesisRequestSchema.safeParse(request).success, true);
    assert.equal(HypothesisRequestSchema.safeParse({ ...request, ...metadata }).success, false);
  }
  const invalid = await fixture("invalid/hypotheses-private-promotion-metadata.json");
  assert.equal(HypothesesResponseSchema.safeParse(invalid).success, false);
  assert.equal(published(invalid), false);
  for (const metadata of [
    { caused_by: ["tmp:parent"] },
    { caused_by: [{ scope: "problem", scope_id: "P-DEMO", event_id: "E-1", seq: 0 }] },
    { caused_by: [{ scope: "sponsor", scope_id: "P-DEMO", event_id: "E-1", seq: 1 }] },
    {
      caused_by: [{ scope: "problem", scope_id: "P-DEMO", event_id: "E-1", seq: 1, key: "secret" }],
    },
    {
      caused_by: Array.from({ length: MAX_CAUSED_BY_PER_MEMBER + 1 }, (_, i) => ({
        scope: "problem",
        scope_id: "P-DEMO",
        event_id: `E-${i + 1}`,
        seq: i + 1,
      })),
    },
    { sponsor_promotion: { acting_sponsor_id: "usr_publisher", workshop_version: 0 } },
    {
      sponsor_promotion: {
        acting_sponsor_id: "usr_publisher",
        workshop_version: 1,
        workshop_id: "W-private",
      },
    },
    { client_occurred_at: "2026-09-01T00:00:00.000Z" },
  ]) {
    const malformed = structuredClone(face);
    Object.assign(malformed.hypotheses[0].content, metadata);
    assert.equal(
      HypothesesResponseSchema.safeParse(malformed).success,
      false,
      JSON.stringify(metadata),
    );
    assert.equal(published(malformed), false, JSON.stringify(metadata));
  }
});
