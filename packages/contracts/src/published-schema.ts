import { z } from "zod";

type Params = NonNullable<Parameters<typeof z.toJSONSchema>[1]>;

/** `.trim()` leaves no trace in a JSON Schema, and `.min(n)` counts what is left after
 * it. Without this pattern the published schema accepts blank text that the parser refuses. */
function publishTrimmedMinimum({
  zodSchema,
  jsonSchema,
}: Parameters<NonNullable<Params["override"]>>[0]): void {
  const { minLength: minimum = 0, pattern } = jsonSchema;
  const trims = (zodSchema._zod.def.checks ?? []).some(({ _zod: { def } }) => {
    return def.check === "overwrite" && (def as z.core.$ZodCheckOverwriteDef).tx(" a ") === "a";
  });
  if (minimum < 1 || !trims) return;
  const readable = minimum === 1 ? "\\S" : `\\S[\\s\\S]{${minimum - 2},}\\S`;
  if (pattern === undefined) jsonSchema.pattern = readable;
  else if (new RegExp(pattern).test(" ".repeat(minimum)))
    jsonSchema.pattern = `^(?=[\\s\\S]*${readable})${pattern.replace(/^\^/, "")}`;
}

/** z.toJSONSchema for a schema whose texts are trimmed before they are measured.
 * test/contract/published-text.test.ts names every served document that needs it. */
export function publishedJsonSchema(schema: z.ZodType, params: Omit<Params, "override"> = {}) {
  return z.toJSONSchema(schema, { ...params, override: publishTrimmedMinimum });
}
