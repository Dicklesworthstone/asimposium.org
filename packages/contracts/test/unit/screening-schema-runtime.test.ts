import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

test("standard JSON-module runtime starts the public registry with exact screening schema bytes", () => {
  const generator = new URL("../../src/screening-schema.ts", import.meta.url).href;
  const registry = new URL("../../src/public-schemas.ts", import.meta.url).href;
  const artifact = new URL("../../generated/screening.schema.json", import.meta.url);
  // Bun accepts named properties on JSON namespace imports. Genuine Node
  // exercises the default-only JSON-module behavior used by Workerd instead.
  const result = spawnSync(
    "node",
    [
      "--input-type=module",
      "--eval",
      `import assert from "node:assert/strict";
       import { readFileSync } from "node:fs";
       import { generateScreeningSchema } from ${JSON.stringify(generator)};
       import { getPublicSchema } from ${JSON.stringify(registry)};
       assert.equal(process.versions.bun, undefined);
       const expected = readFileSync(new URL(${JSON.stringify(artifact.href)}), "utf8");
       assert.equal(generateScreeningSchema(), expected);
       assert.equal(getPublicSchema("screening")?.body, expected);
       process.stdout.write(String(Buffer.byteLength(expected)));`,
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(String(Buffer.byteLength(readFileSync(artifact))));
});
