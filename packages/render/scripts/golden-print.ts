#!/usr/bin/env bun
/**
 * Print one face of the golden fixture to stdout, so a maintainer can regenerate a golden
 * by hand after an intended face change:
 *
 *   bun run golden:print md   > test/golden/working-pack.md
 *   bun run golden:print json > test/golden/working-pack.json
 *   bun run golden:print html > test/golden/working-pack.html
 *
 * The lists and the typeset document go by their file name:
 *
 *   bun run golden:print event-tail.toon > test/golden/event-tail.toon
 *
 * It writes nothing itself, and the golden suite has no update flag. The redirection is
 * the point: regenerating a golden is a deliberate act whose diff a human reads, never a
 * side effect of a test run that wanted to be green (Fable §17.0).
 */

import { renderProjection } from "../src/index.ts";
import type { FaceFormat } from "../src/types.ts";
import { GOLDEN_TEXTS, safeWorkingPack } from "../test/_support/fixtures.ts";

const ALIASES: Readonly<Record<string, FaceFormat>> = {
  md: "md",
  markdown: "md",
  json: "json",
  html: "html-fragment",
  "html-fragment": "html-fragment",
};

const requested = process.argv[2] ?? "";
const format = ALIASES[requested];
const text = GOLDEN_TEXTS[requested];

if (text !== undefined) {
  process.stdout.write(text());
} else if (format !== undefined) {
  process.stdout.write(renderProjection(safeWorkingPack(), format).body);
} else {
  const known = [...Object.keys(ALIASES), ...Object.keys(GOLDEN_TEXTS)].join(", ");
  process.stderr.write(`Unknown face ${JSON.stringify(requested)}. Known: ${known}.\n`);
  process.exit(2);
}
