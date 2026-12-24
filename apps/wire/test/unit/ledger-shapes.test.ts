import { expect, test } from "bun:test";
import {
  LEDGER_SHAPES_SQL,
  type LedgerShapeReceipt,
  ledgerShapeReceipt,
} from "../../../../scripts/ledger-shapes.ts";
import { admitStatement, PROBLEM, problemWithWork } from "../support/problem-with-work.ts";

type Rows = Parameters<typeof ledgerShapeReceipt>[0];

const eventsOf = ({ shapes }: LedgerShapeReceipt, type: string) =>
  shapes.filter((shape) => shape.type === type).reduce((sum, { events }) => sum + events, 0);

/** Every text inside a stored body, however deep. */
function texts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(texts) : [];
}

test("the count of stored shapes names fields and types, never a value", async () => {
  const work = await problemWithWork();
  await admitStatement(work);
  const review = [...work.newWork, ...work.stays].find(({ kind }) => kind === "review")!;
  expect((await work.send(review.path, review.body, review.by)).status).toBe(201);
  const run = (sql: string, ...values: string[]) =>
    work.db
      .prepare(sql)
      .bind(...values)
      .run();
  const census = async () => {
    const { results } = await work.db.prepare(LEDGER_SHAPES_SQL).all<Rows[number]>();
    return ledgerShapeReceipt(results);
  };
  const { results: stored } = await work.db
    .prepare(
      "SELECT e.type, e.object_id, c.payload_json FROM events e JOIN event_content c ON c.event_id = e.id",
    )
    .all<{ type: string; object_id: string; payload_json: string }>();

  const receipt = await census();
  expect(receipt.events).toBe(stored.length);
  expect(receipt.not_public).toBe(0);
  for (const type of new Set(stored.map((event) => event.type)))
    expect(eventsOf(receipt, type), type).toBe(stored.filter((e) => e.type === type).length);
  const claim = receipt.shapes.find(({ type }) => type === "claim.created");
  expect(claim?.fields).toContain("statement text");
  const evidence = receipt.shapes.find(({ object_kind }) => object_kind === "evidence");
  expect(evidence?.fields).toEqual(
    expect.arrayContaining(["coercion_flags[] text", "source.kind text"]),
  );
  expect(receipt.shapes.flatMap(({ fields }) => fields).join()).not.toContain("(odd");
  expect(receipt.shapes.find(({ type }) => type === "review.created")).toMatchObject({
    independence_policy: expect.any(String),
    fields: expect.arrayContaining(["body_md text", "rubric array", "target_claim_id text"]),
  });
  const printed = JSON.stringify(receipt);
  const tags = new Set(receipt.shapes.map(({ independence_policy }) => independence_policy));
  const long = stored
    .flatMap(({ payload_json }) => texts(JSON.parse(payload_json)))
    .filter((text) => text.length > 12 && !tags.has(text));
  expect(long.length).toBeGreaterThan(20);
  expect(long.filter((text) => printed.includes(text))).toEqual([]);

  // Hidden and private work is only counted.
  await run(
    `INSERT INTO content_controls (control_id, problem_id, target_kind, target_ref, visibility,
       source, reason_category, reason, actor, version, created_at)
     VALUES ('CC-SHAPES', ?, 'ledger-object', 'C-1', 'hidden', 'operator', 'other', 'fixture',
       'OP-test', 1, '2026-12-24T00:00:00.000Z')`,
    PROBLEM,
  );
  const hidden = await census();
  const ofFirstClaim = stored.filter(({ object_id }) => object_id === "C-1").length;
  expect(hidden.not_public).toBe(ofFirstClaim);
  expect(eventsOf(hidden, "claim.created")).toBe(eventsOf(receipt, "claim.created") - 1);
  await run("UPDATE problems SET status = 'private-draft' WHERE id = ?", PROBLEM);
  expect(await census()).toEqual({ events: stored.length, not_public: stored.length, shapes: [] });
}, 60_000);

test("an odd name or tag is not printed, and a body that is no JSON has no fields", () => {
  const row = (fields: string | null, independence_policy: string | null = null) => ({
    ...{ type: "claim.created", object_kind: "claim", not_public: 0, events: 1 },
    ...{ fields, independence_policy },
  });
  expect(
    ledgerShapeReceipt([
      row('$ object\n$."Ada Example" text\n$.a array\n$.a[0].b true\n$.a[1].b false'),
      row('$ object\n$."Ada\nExample" text', "someone@example.org"),
      row(null),
      { ...row("$ object\n$.secret text"), not_public: 1 },
    ]),
  ).toEqual({
    events: 4,
    not_public: 1,
    shapes: [
      {
        ...{ type: "claim.created", object_kind: "claim", independence_policy: null, events: 1 },
        fields: ["(odd name) text", "(whole) object", "a array", "a[].b boolean"],
      },
      {
        ...{ type: "claim.created", object_kind: "claim", events: 1 },
        independence_policy: "(odd tag)",
        fields: ["(odd name)", "(odd name) text", "(whole) object"],
      },
      {
        ...{ type: "claim.created", object_kind: "claim", independence_policy: null, events: 1 },
        fields: null,
      },
    ],
  });
});

test("the count only reads", () => {
  expect(LEDGER_SHAPES_SQL).toStartWith("WITH ");
  expect(LEDGER_SHAPES_SQL).not.toMatch(/\b(?:insert|update|delete|replace|drop|alter|create)\b/i);
});
