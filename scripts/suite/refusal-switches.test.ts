import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { findRefusals, measure, unsettled } from "../refusal-switches.mjs";

// The script that switches off one refusal at a time (ejsx.66), measured on a small
// tree in which every answer is known. The real run needs an export and takes long.
const SCRIPT = resolve(import.meta.dir, "../refusal-switches.mjs");
const CONFIG = {
  entries: ["src/index.ts"],
  sources: ["src/"],
  packages: {},
  tests: [{ dir: ".", folder: "test" }],
};

const CHECKS = `import { closedNote } from "./closed.ts";
const problem = (answer: { code: string }) => answer;
export function answer(word: string) {
  if (word === "caught") return { code: "CAUGHT_CODE", rule: "P1" };
  if (word === "twice") return { code: "TWICE_CODE", detail: "first" };
  if (word.startsWith("twice")) return { code: "TWICE_CODE", detail: "second" };
  if (word === "thrown") {
    return { code: "THROWN_CODE", detail: "first" };
  }
  if (word === "unnoticed") return { code: "UNNOTICED_CODE", rule: "P3" };
  if (word === "never") return { code: "NEVER_CODE" };
  const closed = closedNote(word);
  if (closed !== undefined) return problem(closed);
  try {
    if (word === "thrown") JSON.parse("{");
  } catch {
    return { code: "THROWN_CODE", detail: "second" };
  }
  try {
    if (word === "broken") JSON.parse("{");
  } catch (error) {
    return { code: "BROKEN_CODE", rule: "P2/P4", detail: String(error) };
  }
  if (word === "fine") return { result: "ordinary result" };
  return undefined;
}
export function lookAgain(word: string, first: { code: string }) {
  let last: { code: string } = first;
  const answerInstead = (next: { code: string }) => {
    last = next;
  };
  const ended = word.length > 0 && (closedNote(word));
  if (ended) answerInstead(ended);
  return last;
}
`;
const CLOSED = `export function closedNote(word: string) {
  if (word !== "closed") return undefined;
  return { code: "CLOSED_CODE", rule: "P3" };
}
`;
const TESTS = `import { expect, test } from "bun:test";
import { answer, lookAgain } from "../src/index.ts";
test("each word", () => {
  expect(answer("caught")).toMatchObject({ code: "CAUGHT_CODE" });
  expect(answer("twice")).toMatchObject({ code: "TWICE_CODE" });
  expect(answer("thrown")).toMatchObject({ code: "THROWN_CODE" });
  expect(answer("broken")).toMatchObject({ code: "BROKEN_CODE" });
  answer("unnoticed");
  expect(answer("closed")).toMatchObject({ code: "CLOSED_CODE" });
  expect(lookAgain("closed", { code: "FIRST_CODE" })).toEqual({ code: "CLOSED_CODE", rule: "P3" });
});
`;

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "asimposium-refusal-fixture-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const FILES = { "src/index.ts": CHECKS, "src/closed.ts": CLOSED, "test/answer.test.ts": TESTS };

test("each refusal of the small tree lands in its group, and the tree stays as it was", async () => {
  const dir = tree(FILES);
  const { results, failing } = await measure(dir, () => true, { config: CONFIG });
  expect(failing).toEqual([]);
  expect(
    Object.fromEntries(results.map((r) => [`${r.code} ${r.condition}`, [r.group, r.next]])),
  ).toEqual({
    'CAUGHT_CODE word === "caught"': ["caught", undefined],
    'TWICE_CODE word === "twice"': ["doubled", "src/index.ts:6"],
    // The first one answers, so nothing ever reaches the second.
    'TWICE_CODE word.startsWith("twice")': ["never", undefined],
    // The one in the catch block takes over.
    'THROWN_CODE word === "thrown"': ["doubled", "src/index.ts:17"],
    "THROWN_CODE null": ["never", undefined],
    // Without the refusal in a catch block the error goes on.
    "BROKEN_CODE null": ["caught", undefined],
    'UNNOTICED_CODE word === "unnoticed"': ["unnoticed", undefined],
    'NEVER_CODE word === "never"': ["never", undefined],
    // A refusal that a central check returns counts on the route that asks for it.
    "CLOSED_CODE closed !== undefined": ["caught", undefined],
    // So does one that a middleware puts in place of the first answer.
    "CLOSED_CODE ended": ["caught", undefined],
  });
  for (const [name, text] of Object.entries(FILES))
    expect(readFileSync(join(dir, name), "utf8"), name).toBe(text);
}, 60_000);

test("the rule is read however it is written, and one in a variable counts as any of them", () => {
  const rules = (answer: string) =>
    [
      ...findRefusals(
        new Map([["a.ts", `export function a(b: any) {\n  if (b) return ${answer};\n}\n`]]),
      ).values(),
    ].flatMap((found) => found.map(({ code, rule }) => [code, rule]));
  expect(rules('{ code: "X_CODE", rule: "P9" }')).toEqual([["X_CODE", "P9"]]);
  expect(rules('{ code: "X_CODE", rule: "P2/P4" }')).toEqual([["X_CODE", "P2/P4"]]);
  expect(rules('{ code: "X_CODE", rule: b.old ? "P11" : "P6" }')).toEqual([["X_CODE", "P11+P6"]]);
  expect(rules("{ code: b.code, rule: b.rule }")).toEqual([[null, "P?"]]);
  expect(rules('{ code: "X_CODE" }')).toEqual([["X_CODE", null]]);
  expect(rules("b.value")).toEqual([]);
});

test("a refusal that somebody removed shows as a test that fails without any switch", async () => {
  const dir = tree({
    ...FILES,
    "src/index.ts": CHECKS.replace(/^ {2}if \(word === "caught"\).*\n/m, ""),
  });
  const { failing } = await measure(dir, () => false, { config: CONFIG });
  expect(failing).toEqual(["./test/answer.test.ts"]);
}, 60_000);

test("a doubled refusal is settled only by a reason, and only until its condition changes", () => {
  const refusal = { file: "a.ts", line: 4, code: "X_CODE", rule: "P3", condition: "closed" };
  const doubled = { ...refusal, group: "doubled" as const, next: "a.ts:9" };
  const decided = [{ ...refusal, reason: "The last check before the commit stays." }];
  expect(unsettled([{ ...refusal, group: "caught" }], [])).toEqual([]);
  expect(unsettled([doubled], [])).toEqual([doubled]);
  expect(unsettled([doubled], decided)).toEqual([]);
  expect(unsettled([{ ...doubled, condition: "closed && old" }], decided)).toHaveLength(1);
  expect(unsettled([{ ...refusal, group: "unnoticed" }], decided)).toHaveLength(1);
  expect(unsettled([{ ...refusal, group: "never" }], decided)).toHaveLength(1);
});

test("a comment changes no refusal, and the same check on one more route is a new one", () => {
  const conditions = (text: string) =>
    [...findRefusals(new Map([["src/index.ts", text]])).values()]
      .flat()
      .map(({ code, condition }) => `${code} ${condition}`);
  const before = conditions(CHECKS);
  expect(conditions(`// A comment.\n${CHECKS}`)).toEqual(before);
  const route = '  if (word === "caught") return { code: "CAUGHT_CODE", rule: "P1" };\n';
  expect(conditions(CHECKS.replace(route, route + route))).toHaveLength(before.length + 1);
});

test("the script refuses its own checkout, another checkout and a tree that differs", () => {
  const root = resolve(import.meta.dir, "../..");
  const run = (dir: string, revision = "HEAD", repository = root) => {
    const { status, stderr } = spawnSync(
      process.execPath,
      [SCRIPT, "--run", dir, "--revision", revision, "--repository", repository],
      { encoding: "utf8", timeout: 60_000 },
    );
    return [status, stderr.trim()];
  };
  const git = (dir: string, ...args: string[]) =>
    expect(spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" }).status).toBe(0);
  const checkout = tree(FILES);
  git(checkout, "init", "-q");
  git(checkout, "add", ".");
  git(checkout, "-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-qm", "one");
  expect(run(root)).toEqual([2, "refusing: pass a separate export, never the primary checkout"]);
  expect(run(checkout, "HEAD", checkout)).toEqual([
    2,
    "refusing: this is a git checkout, not an export",
  ]);
  const changed = tree({ ...FILES, "src/closed.ts": `${CLOSED}// changed\n` });
  expect(run(changed, "HEAD", checkout)).toEqual([
    2,
    "refusing: 1 path(s) differ from HEAD, first: src/closed.ts",
  ]);
}, 60_000);
