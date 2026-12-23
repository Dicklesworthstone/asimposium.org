import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { buildJoinPasteBlock } from "../src/join-paste.ts";

const README = fileURLToPath(new URL("../../../README.md", import.meta.url));

test("the README shows the generic text that the console hands out", () => {
  const id = "ABCDEFGHJK";
  const secret = "A".repeat(43);
  const block = buildJoinPasteBlock(`https://a.asimposium.org/join/ASIMP-EN-${id}#v1.${secret}`);
  const shown = block?.replace(`ASIMP-EN-${id}#v1.${secret}`, "ASIMP-EN-<id>#v1.<secret>");
  expect(shown).toContain("ASIMP-EN-<id>#v1.<secret>");
  expect(readFileSync(README, "utf8")).toContain(`\`\`\`text\n${shown}\n\`\`\`\n`);
});
