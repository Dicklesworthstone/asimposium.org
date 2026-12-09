import { z } from "zod";
import * as screeningArtifact from "../generated/screening.schema.json" with { type: "json" };
import { ScreeningSchemaDocumentSchema } from "./screening.ts";

let schemaText: string | undefined;

/** Reuse the runtime contract while retaining the artifact's validated examples.
 * Selecting only the JSON namespace's examples lets browser builds omit the
 * duplicate schema object. The public registry and later reads share one text. */
export function generateScreeningSchema(): string {
  if (schemaText === undefined) {
    // JSON artifacts have opaque declarations; their corpus is independently
    // checked against the generator and the exact served bytes.
    const examples = (screeningArtifact as unknown as { readonly examples: unknown }).examples;
    if (!Array.isArray(examples)) throw new TypeError("Screening schema examples are missing");
    schemaText = `${JSON.stringify(
      {
        $id: "https://a.asimposium.org/schemas/screening.v1.json",
        title: "ASImposium screening promotion decision contracts",
        description:
          "Fable §7.7 and §9.1. Public actions contain only category, action, and a coarse notice. Promotion policy responses contain only a coarse category and appeal path. Private publication provenance binds successful ledger events to bounded decision facts and candidate/actor digests; it does not attest history screening and is not the complete screening log. No submitted content or detector detail is retained.",
        ...z.toJSONSchema(ScreeningSchemaDocumentSchema),
        examples,
      },
      null,
      2,
    )}\n`;
  }
  return schemaText;
}
