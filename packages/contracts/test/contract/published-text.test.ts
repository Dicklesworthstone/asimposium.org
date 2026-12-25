/**
 * Every text in a published schema takes blanks exactly where its parser does (ejsx.108).
 *
 * `.trim()` leaves no trace in a JSON Schema, so a document that calls z.toJSONSchema itself tells an
 * agent that a blank `explanation` is fine, and the parser then refuses the request. This test watches
 * every call that builds a served document, so a new document needs no entry here.
 */
import { expect, mock, test } from "bun:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import * as zod from "zod";

const BLANKS = [" ", " \n\u00a0\ufeff", " ".repeat(40)];
const toJSONSchema = zod.z.toJSONSchema;
type Params = NonNullable<Parameters<typeof toJSONSchema>[1]>;

const ajv = new Ajv2020({ strict: false, logger: false });
addFormats.default(ajv);
const different = new Set<string>();
let calls = 0;
let compared = 0;

function watched(schema: zod.z.ZodType, params: Params = {}) {
  calls += 1;
  return toJSONSchema(schema, {
    ...params,
    override(node) {
      params.override?.(node);
      const { zodSchema, jsonSchema, path } = node;
      if (zodSchema._zod.def.type !== "string" || jsonSchema.$ref !== undefined) return;
      compared += 1;
      const published = ajv.compile(structuredClone(jsonSchema));
      for (const text of BLANKS) {
        if (published(text) === zod.safeParse(zodSchema, text).success) continue;
        const names = Object.keys((schema as Partial<zod.z.ZodObject>).shape ?? {});
        different.add(`${path.join("/")} of the schema with ${names.slice(0, 3).join(", ")}`);
      }
    },
  });
}

test("every text of every served schema takes blanks exactly where its parser does", async () => {
  mock.module("zod", () => ({ ...zod, z: { ...zod.z, toJSONSchema: watched } }));
  // Both modules build their documents from the same declarations; the second does so while it loads.
  const { generatedArtifacts } = await import("../../src/artifacts.ts");
  generatedArtifacts();
  await import("../../src/public-schemas.ts");

  expect([...different]).toEqual([]);
  expect(calls).toBeGreaterThan(120);
  expect(compared).toBeGreaterThan(2_000);
});
