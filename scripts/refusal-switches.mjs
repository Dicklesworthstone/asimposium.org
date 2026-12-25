#!/usr/bin/env node
/**
 * Switches off one refusal of the Worker at a time and says whether a test
 * notices (bead ejsx.66). planted-defects.mjs holds the defects that somebody
 * thought of; this script finds the refusals that no test would miss.
 *
 *   node scripts/refusal-switches.mjs --run <export-dir> --revision <sha>
 *        [--since <sha> | --rules] [--repository <path>] [--jobs <n>]
 *        [--lane-jobs <n> | --no-lanes]
 *
 * --since  only refusals that are new, or whose condition changed, since that
 *          revision (the run for one change);
 * --rules  only refusals that cite a rule from P1 to P13;
 * neither  all of them (the run before a release).
 *
 * In an export of <sha> (`git archive <sha> | tar -x -C <export-dir>`, then
 * `bun install` there) every `if (condition)` that refuses gets a numbered
 * switch, and so does every `catch` block that refuses: without its refusal the
 * error goes on. One prepared copy serves every refusal, so nothing is rebuilt between
 * runs (Untch, Offutt and Harrold 1993). The tests run once with all switches
 * on, to learn which file makes which refusal fire; then once more per refusal,
 * with only that one switched off. The original bytes are written back at the
 * end, also after an interruption, and the export must match <sha> before and
 * after. The script never runs in a git checkout, and product code has no switch.
 *
 * One JSON line per refusal, with its group:
 *   caught       a test fails without it;
 *   doubled      the tests still pass, and the next refusal that answers has the
 *                same code (the same status and rule where there is no code);
 *   unnoticed    the tests still pass, and no such refusal was seen. For a test
 *                that calls a function without a request a person has to decide;
 *   never        no test makes it fire.
 *
 * Not covered: refusals inside Zod schemas, conditional expressions and SQL
 * triggers, refusals through a helper that also has other results, lanes with a
 * test server of their own, and refusals that are missing altogether.
 *
 * A test file that fails with the switches in place says nothing here; it runs
 * again on the restored source, and must pass there.
 *
 * Exit: 0; 1 a refusal that is new, changed or cites a rule is neither caught
 * nor doubled with a reason below, a test fails without any switch, or the
 * export could not be restored; 2 usage.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exportDrift } from "./planted-defects.mjs";

const ts = createRequire(import.meta.url)("typescript");

/**
 * Refusals that another one covers, and why both stay. An entry counts until
 * the condition changes. `condition` is the text in the source, on one line.
 */
export const DOUBLED = [
  {
    file: "apps/wire/src/sessions/router-core.ts",
    code: "CLAIMS_BOARD_LOCKED",
    rule: "P3",
    condition: "error instanceof KraterProblemClosedError",
    reason:
      "The error handler of the router gives the same answer for a direct append. Asking here first spares the look at the session, which has nothing to say about a closed problem.",
  },
  {
    file: "apps/wire/src/sessions/router-core.ts",
    code: "STALE_ROUTE",
    rule: "P10",
    condition: "closed !== undefined",
    reason:
      "The guard after it reads the target again and refuses the same evidence. This look comes first and answers without that read; the guard stays for a target that closes in between.",
  },
];

/** What the script measures in this repository. The self-test passes a small tree instead. */
const PRODUCT = {
  entries: ["apps/wire/src/index.ts"],
  sources: ["apps/wire/src/", "packages/contracts/src/"],
  packages: { "@asimposium/contracts": "packages/contracts" },
  tests: [
    // The two harness files need a git checkout or 12 GB, and make no refusal fire.
    {
      dir: "apps/wire",
      folder: "test",
      skip: /^test\/(integration|fixtures)\/|(token-lifecycle|s2-krater)-harness/,
    },
    { dir: "packages/contracts", folder: "test", skip: /^test\/fixtures\// },
  ],
  lanes: {
    dir: "apps/wire",
    folder: "test/integration",
    worker: "test/integration/discovery-local-worker.ts",
    server: "test/integration/problem-lifecycle-real-bindings.mjs",
  },
};

const lineOf = (text, at) => text.slice(0, at).split("\n").length;
const oneLine = (text) => text.replace(/\s+/g, " ").trim();
/** Names a refusal independently of its line number. */
const identity = (refusal) =>
  [refusal.file, refusal.code, refusal.rule, refusal.condition].join("\u0000");

/** Every source that the entries load, as paths relative to the tree. */
export function reachableSources(read, exists, config) {
  const exportsOf = Object.fromEntries(
    Object.entries(config.packages).map(([name, dir]) => [
      name,
      { dir, exports: JSON.parse(read(`${dir}/package.json`)).exports },
    ]),
  );
  const seen = new Set();
  const queue = [...config.entries];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const { fileName } of ts.preProcessFile(read(file)).importedFiles) {
      let target;
      if (fileName.startsWith(".")) target = join(dirname(file), fileName);
      else {
        const name = fileName.split("/").slice(0, 2).join("/");
        const found = exportsOf[name];
        const path = found?.exports[`.${fileName.slice(name.length)}`];
        if (path !== undefined) target = join(found.dir, path);
      }
      if (target === undefined) continue;
      const source = [target, `${target}.ts`, join(target, "index.ts")].find(
        (path) => /\.ts$/.test(path) && exists(path),
      );
      if (source !== undefined) queue.push(source);
    }
  }
  return [...seen].filter((file) => config.sources.some((dir) => file.startsWith(dir))).sort();
}

const leaves = (node) => ts.isReturnStatement(node) || ts.isThrowStatement(node);
const isFunction = (node) =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isMethodDeclaration(node);
const isNothing = (node) =>
  node === undefined || node.kind === ts.SyntaxKind.NullKeyword || node.getText() === "undefined";
/** Several values as one, for example the codes of a function that checks three things. */
const joined = (values) => [...new Set(values.filter(Boolean))].sort().join("+") || null;

/**
 * The refusals of each source (path to text), with the places where the switches go.
 * A refusal names its code itself, or it comes from a function whose every result is a
 * refusal or nothing: `if (closed) return problemResponse(c, closed)`.
 */
export function findRefusals(sources) {
  const files = [...sources].map(([file, text]) => ({
    file,
    text,
    source: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true),
    functions: new Map(),
  }));
  const byName = new Map();
  const lookUp = (file, name) => {
    const own = file.functions.get(name);
    if (own !== undefined) return own;
    const others = byName.get(name) ?? [];
    return others.every(({ code, rule }) => code === others[0].code && rule === others[0].rule)
      ? others[0]
      : undefined;
  };
  /** What a statement or expression refuses with, or undefined. */
  const describe = (file, node) => {
    const words = node.getText(file.source);
    const code =
      /\bcode:\s*"([A-Z][A-Z0-9_]+)"/.exec(words)?.[1] ??
      /\(\s*"([A-Z][A-Z0-9_]{5,})"/.exec(words)?.[1] ??
      null;
    // "P9", "P2/P4", or one of two rules by a condition. A rule that comes in a variable may be
    // any of them, so it counts as one that has to be settled.
    const cited = /\brule:\s*([^,}]+)/.exec(words)?.[1] ?? "";
    const named = [...cited.matchAll(/"([AP]\d+(?:\/P\d+)*)"/g)].map(([, one]) => one);
    const rule = named.length > 0 ? joined(named) : /\.rule\b/.test(cited) ? "P?" : null;
    const status = /\bstatus:\s*(\d{3})/.exec(words)?.[1] ?? null;
    if (code !== null || (rule !== null && rule !== "P?")) return { code, rule, status };
    let found;
    const visit = (part) => {
      if (found !== undefined || isFunction(part)) return;
      if (ts.isCallExpression(part) && ts.isIdentifier(part.expression))
        found = lookUp(file, part.expression.text);
      else if (ts.isIdentifier(part) && !ts.isPropertyAccessExpression(part.parent)) {
        const made = declared(part);
        if (made !== undefined) found = lookUp(file, made);
      }
      if (found === undefined) ts.forEachChild(part, visit);
    };
    visit(node);
    return found ?? (rule === null ? undefined : { code, rule, status });
  };
  /** `await x`, `(x)`, `a && x` and `x.catch(…)` all hold what x gives. */
  const given = (value) => {
    if (value === undefined) return undefined;
    if (ts.isAwaitExpression(value) || ts.isParenthesizedExpression(value))
      return given(value.expression);
    if (
      ts.isBinaryExpression(value) &&
      value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    )
      return given(value.right);
    return ts.isCallExpression(value) &&
      ts.isPropertyAccessExpression(value.expression) &&
      value.expression.name.text === "catch"
      ? given(value.expression.expression)
      : value;
  };
  /** The function whose result this name holds: `const closed = await closedProblem(…)`. */
  const declared = (name) => {
    for (let scope = name.parent; scope !== undefined; scope = scope.parent) {
      if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
      for (const statement of scope.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const { name: held, initializer } of statement.declarationList.declarations) {
          if (!ts.isIdentifier(held) || held.text !== name.text) continue;
          const value = given(initializer);
          return value && ts.isCallExpression(value) && ts.isIdentifier(value.expression)
            ? value.expression.text
            : undefined;
        }
      }
    }
    return undefined;
  };
  /** The results of a function, without those of the functions inside it. */
  const results = (node) => {
    if (node.body === undefined) return [];
    if (!ts.isBlock(node.body)) return [node.body];
    const found = [];
    const visit = (part) => {
      if (isFunction(part)) return;
      if (leaves(part)) found.push(part.expression);
      ts.forEachChild(part, visit);
    };
    visit(node.body);
    return found;
  };
  // A helper may use another helper, so this repeats until nothing new turns up.
  for (let before = -1, known = 0; known !== before; ) {
    before = known;
    for (const file of files) {
      const visit = (node) => {
        const name =
          ts.isFunctionDeclaration(node) && node.name
            ? node.name.text
            : ts.isVariableDeclaration(node) &&
                ts.isIdentifier(node.name) &&
                node.initializer &&
                isFunction(node.initializer)
              ? node.name.text
              : undefined;
        if (name !== undefined && !file.functions.has(name)) {
          const all = results(ts.isVariableDeclaration(node) ? node.initializer : node);
          const abouts = all
            .filter((result) => !isNothing(result))
            .map((result) => describe(file, result));
          if (abouts.length > 0 && abouts.every((about) => about !== undefined)) {
            const about = {
              code: joined(abouts.map(({ code }) => code)),
              rule: joined(abouts.map(({ rule }) => rule)),
              status: joined(abouts.map(({ status }) => status)),
            };
            file.functions.set(name, about);
            byName.set(name, [...(byName.get(name) ?? []), about]);
            known += 1;
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(file.source);
    }
  }

  const refusals = new Map();
  for (const file of files) {
    const { source, text } = file;
    const found = [];
    const add = (node, about, condition, places) =>
      found.push({
        file: file.file,
        line: lineOf(text, node.getStart(source)),
        ...about,
        condition,
        places,
      });
    const visit = (node) => {
      // Only tests use the stores that keep everything in memory.
      if (ts.isClassDeclaration(node) && node.name?.text.startsWith("InMemory")) return;
      if (ts.isIfStatement(node)) {
        const body = ts.isBlock(node.thenStatement)
          ? [...node.thenStatement.statements]
          : [node.thenStatement];
        const calls = body.flatMap((statement) =>
          ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)
            ? [statement.expression]
            : [],
        );
        const named = (name) => (call) => call.expression.getText(source).endsWith(name);
        const issue = calls.find(named(".addIssue"));
        // A middleware puts a refusal in place of the first answer.
        const instead = calls.find(named("answerInstead"))?.arguments.at(-1);
        const exit = body.find(leaves);
        const about =
          exit?.expression !== undefined
            ? describe(file, exit.expression)
            : instead !== undefined
              ? describe(file, instead)
              : exit === undefined && issue !== undefined
                ? { code: null, rule: null, status: null, ...describe(file, issue) }
                : undefined;
        if (about !== undefined) {
          const { expression } = node;
          add(node, about, oneLine(expression.getText(source)), [
            expression.getStart(source),
            expression.getEnd(),
          ]);
        }
      }
      // A refusal in a catch block has no condition. Without it the error goes on.
      if (ts.isCatchClause(node)) {
        const exit = [...node.block.statements].find(leaves);
        const about = exit?.expression && describe(file, exit.expression);
        const caught = node.variableDeclaration?.name;
        if (about !== undefined)
          add(exit, { ...about, error: caught?.getText(source) }, null, [exit.getStart(source)]);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (found.length > 0) refusals.set(file.file, found);
  }
  return refusals;
}

/** The source with a switch at each refusal. `numbers` gives each its number. */
export function withSwitches(text, refusals, numbers) {
  const inserts = refusals.flatMap((refusal, index) => {
    const id = numbers[index];
    const call = "(globalThis as any).__refusal";
    if (refusal.condition === null) {
      const error = refusal.error ?? 'new Error("A refusal was switched off")';
      return [[refusal.places[0], `if (${call}?.(${id}, true) === false) throw ${error}; `]];
    }
    return [
      [refusal.places[0], `((value: any) => ${call} ? ${call}(${id}, value) : value)(`],
      [refusal.places[1], ")"],
    ];
  });
  let next = text;
  for (const [at, insert] of inserts.sort((a, b) => b[0] - a[0]))
    next = next.slice(0, at) + insert + next.slice(at);
  return next;
}

/** The switch itself. `say` is the statement that reports one line. */
const SWITCH = (off, say) => `
const refusalSeen = new Set<string>();
let refusalTripped = false;
const refusalSay = (line: string) => {
  if (!refusalSeen.has(line)) {
    refusalSeen.add(line);
    ${say}
  }
};
(globalThis as any).__refusal = (id: number, value: any) => {
  if (!value) return value;
  if (String(id) === ${off}) {
    refusalTripped = true;
    refusalSay("off " + id);
    return false;
  }
  if (refusalTripped) refusalSay("next " + id);
  refusalTripped = false;
  refusalSay("fired " + id);
  return value;
};
`;

function start(command, cwd, env, timeoutMs) {
  return new Promise((done) => {
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        output = (output + chunk).slice(-200_000);
      });
    const limit = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (error) => done({ status: null, output: String(error) }));
    child.on("close", (status) => {
      clearTimeout(limit);
      done({ status, output });
    });
  });
}

/** Runs `work` on each item, `jobs` at a time. */
async function each(items, jobs, work) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
    }),
  );
}

/**
 * Measures the refusals of `tree` that `choose` picks. Writes the switches into
 * the tree and the original bytes back.
 */
export async function measure(tree, choose, options = {}) {
  // A lane starts a Worker of its own, with its own database, so fewer of them run at once.
  const { config = PRODUCT, jobs = 4, laneJobs = 1, lanes = config.lanes !== undefined } = options;
  const say = options.say ?? (() => {});
  const read = (file) => readFileSync(resolve(tree, file), "utf8");
  const exists = (file) =>
    existsSync(resolve(tree, file)) && statSync(resolve(tree, file)).isFile();
  const out = mkdtempSync(join(tmpdir(), "asimposium-refusals-"));
  const refusals = [];
  const originals = new Map();
  const changed = new Map();
  const change = (file, text) => {
    if (!originals.has(file)) originals.set(file, read(file));
    changed.set(file, text);
  };
  const sources = new Map(reachableSources(read, exists, config).map((file) => [file, read(file)]));
  for (const [file, found] of findRefusals(sources)) {
    const text = sources.get(file);
    const numbers = found.map((_, index) => refusals.length + index);
    change(file, withSwitches(text, found, numbers));
    refusals.push(...found);
  }
  refusals.forEach((refusal, id) => {
    refusal.id = id;
    delete refusal.places;
    delete refusal.error;
  });
  const switches = join(out, "switches.ts");
  writeFileSync(
    switches,
    `import { appendFileSync } from "node:fs";
${SWITCH("process.env.REFUSAL_OFF", 'appendFileSync(process.env.REFUSAL_LOG!, line + "\\n");')}`,
  );
  if (lanes) {
    const once = (file, find, replace) => {
      const text = changed.get(file) ?? read(file);
      if (text.split(find).length !== 2) throw new Error(`${file}: no single place for the hook`);
      change(
        file,
        text.replace(find, () => replace),
      );
    };
    const worker = `${config.lanes.dir}/${config.lanes.worker}`;
    const server = `${config.lanes.dir}/${config.lanes.server}`;
    once(
      worker,
      'import { WorkerEntrypoint } from "cloudflare:workers";\n',
      'import { env as refusalEnv, WorkerEntrypoint } from "cloudflare:workers";\n',
    );
    change(
      worker,
      changed.get(worker) +
        SWITCH("(refusalEnv as any).REFUSAL_OFF", 'console.log("REFUSAL " + line);'),
    );
    once(
      server,
      "            STOA_ORIGIN: stoaOrigin,\n",
      "            STOA_ORIGIN: stoaOrigin,\n            ...(process.env.REFUSAL_OFF ? { REFUSAL_OFF: process.env.REFUSAL_OFF } : {}),\n",
    );
    const logs = "    const allLogs = [...clearedLogs, ...server.getLogs()];\n";
    once(
      server,
      logs,
      `${logs}    for (const log of allLogs)
      for (const [, line] of log.message.matchAll(/REFUSAL (\\w+ \\d+)/g))
        (await import("node:fs")).appendFileSync(process.env.REFUSAL_LOG, line + "\\n");
`,
    );
  }
  const restore = () => {
    for (const [file, text] of originals) writeFileSync(resolve(tree, file), text);
  };
  const interrupted = () => {
    restore();
    process.exit(1);
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  let run = 0;
  /** Runs one command and returns what it reported, line by line. */
  const observe = async (command, cwd, off, timeoutMs) => {
    const log = join(out, `${run++}.log`);
    writeFileSync(log, "");
    const env = { REFUSAL_LOG: log, ...(off === undefined ? {} : { REFUSAL_OFF: String(off) }) };
    const result = await start(command, resolve(tree, cwd), env, timeoutMs);
    const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
    return {
      ...result,
      lines: lines.map((line) => {
        const [kind, id] = line.split(" ");
        return { kind, id: Number(id) };
      }),
    };
  };
  const unit = (files) => [
    "bun",
    "test",
    "--bail=1",
    "--timeout=60000",
    "--preload",
    switches,
    ...files,
  ];
  try {
    for (const [file, text] of changed) writeFileSync(resolve(tree, file), text);

    // First with every switch on: which test makes which refusal fire?
    const firedBy = new Map(refusals.map(({ id }) => [id, []]));
    const tests = config.tests.flatMap(({ dir, folder, skip }) =>
      readdirSync(resolve(tree, dir, folder), { recursive: true })
        .map((name) => `${folder}/${name}`)
        .filter((name) => name.endsWith(".test.ts") && !skip?.test(name))
        .map((name) => ({ dir, name, size: statSync(resolve(tree, dir, name)).size })),
    );
    const failed = [];
    // The largest first, so that the last ones to end are short.
    await each(
      tests.sort((a, b) => b.size - a.size),
      jobs,
      async (item) => {
        const result = await observe(unit([`./${item.name}`]), item.dir, undefined, 900_000);
        if (result.status !== 0) {
          failed.push({ command: unit([`./${item.name}`]), dir: item.dir, name: item.name });
          return;
        }
        for (const { kind, id } of result.lines) if (kind === "fired") firedBy.get(id).push(item);
      },
    );
    const chosen = refusals.filter(choose);
    const verdicts = new Map();
    const takesOver = (refusal, lines) => {
      const next = lines
        .filter(({ kind }) => kind === "next")
        .map(({ id }) => refusals[id])
        .find((other) =>
          refusal.code === null
            ? other.status === refusal.status && other.rule === refusal.rule
            : refusal.code.split("+").some((code) => other.code?.split("+").includes(code)),
        );
      return next === undefined ? undefined : `${next.file}:${next.line}`;
    };
    await each(
      chosen.filter(({ id }) => firedBy.get(id).length > 0),
      jobs,
      async (refusal) => {
        const verdict = { group: "unnoticed" };
        for (const item of firedBy.get(refusal.id).sort((a, b) => a.size - b.size)) {
          const result = await observe(unit([`./${item.name}`]), item.dir, refusal.id, 900_000);
          if (result.status !== 0) {
            verdict.group = "caught";
            verdict.by = `${item.dir}/${item.name}`;
            verdict.test = /^\(fail\) (.*?)(?: \[[\d.]+ms\])?$/m.exec(result.output)?.[1];
            break;
          }
          verdict.next ??= takesOver(refusal, result.lines);
        }
        verdicts.set(refusal.id, verdict);
      },
    );

    // What no ordinary test catches goes to the lanes that reach it.
    const open = () => chosen.filter(({ id }) => verdicts.get(id)?.group !== "caught");
    if (lanes && open().length > 0) {
      const names = readdirSync(resolve(tree, config.lanes.dir, config.lanes.folder))
        .filter((name) => name.endsWith("-real-bindings.mjs"))
        .filter((name) =>
          read(`${config.lanes.dir}/${config.lanes.folder}/${name}`).includes(
            "runLocalWorkerJourney",
          ),
        );
      const lane = (name) => ["node", `${config.lanes.folder}/${name}`];
      const reached = new Map(chosen.map(({ id }) => [id, []]));
      await each(names, laneJobs, async (name) => {
        const result = await observe(lane(name), config.lanes.dir, undefined, 600_000);
        if (result.status !== 0) {
          failed.push({ command: lane(name), dir: config.lanes.dir, name });
          return;
        }
        for (const { kind, id } of result.lines) if (kind === "fired") reached.get(id)?.push(name);
      });
      await each(
        open().filter(({ id }) => reached.get(id).length > 0),
        laneJobs,
        async (refusal) => {
          const verdict = verdicts.get(refusal.id) ?? { group: "unnoticed" };
          for (const name of reached.get(refusal.id)) {
            const result = await observe(lane(name), config.lanes.dir, refusal.id, 600_000);
            if (result.status !== 0) {
              verdict.group = "caught";
              verdict.by = name;
              verdict.test = /AssertionError.*?: (.*)/.exec(result.output)?.[1]?.slice(0, 200);
              break;
            }
            verdict.next ??= takesOver(refusal, result.lines);
          }
          verdicts.set(refusal.id, verdict);
        },
      );
    }
    restore();
    const failing = [];
    await each(failed, jobs, async ({ command, dir, name }) => {
      const { status } = await observe(command, dir, undefined, 900_000);
      say({ [status === 0 ? "reads_the_source" : "fails"]: `${dir}/${name}` });
      if (status !== 0) failing.push(`${dir}/${name}`);
    });
    return {
      failing,
      results: chosen.map(({ id, ...refusal }) => {
        const { group = "never", next, by, test } = verdicts.get(id) ?? {};
        if (group === "caught") return { ...refusal, group, by, test };
        if (next !== undefined) return { ...refusal, group: "doubled", next };
        return { ...refusal, group };
      }),
    };
  } finally {
    restore();
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
  }
}

/** The refusals of a revision, read from git without a checkout. */
function refusalsAt(repository, revision) {
  const show = (file) =>
    spawnSync("git", ["-C", repository, "show", `${revision}:${file}`], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  const listing = spawnSync(
    "git",
    ["-C", repository, "ls-tree", "-r", "--name-only", revision, "--", ...PRODUCT.sources],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (listing.status !== 0) throw new Error(`cannot read revision ${revision}`);
  const files = listing.stdout.split("\n").filter((file) => file.endsWith(".ts"));
  return [...findRefusals(new Map(files.map((file) => [file, show(file).stdout]))).values()].flat();
}

/** Neither caught nor covered by another refusal for a stated reason. */
export function unsettled(results, doubled = DOUBLED) {
  const reasons = new Set(doubled.filter(({ reason }) => reason).map(identity));
  return results.filter(
    (result) =>
      result.group !== "caught" && !(result.group === "doubled" && reasons.has(identity(result))),
  );
}

async function main(args) {
  const root = realpathSync(resolve(fileURLToPath(new URL("..", import.meta.url))));
  const option = (name) => {
    const at = args.indexOf(name);
    return at === -1 ? undefined : (args[at + 1] ?? "");
  };
  const refuse = (reason) => {
    console.error(`refusing: ${reason}`);
    return 2;
  };
  const since = option("--since");
  const rules = args.includes("--rules");
  const jobs = Number(option("--jobs") ?? 4);
  const laneJobs = Number(option("--lane-jobs") ?? 1);
  if (
    !option("--run") ||
    !option("--revision") ||
    (since !== undefined && rules) ||
    !(jobs >= 1 && laneJobs >= 1)
  ) {
    console.error(
      "usage: node scripts/refusal-switches.mjs --run <export-dir> --revision <sha> [--since <sha> | --rules] [--repository <path>] [--jobs <n>] [--lane-jobs <n> | --no-lanes]",
    );
    return 2;
  }
  if (!existsSync(option("--run"))) return refuse("pass an existing export directory");
  const tree = realpathSync(resolve(option("--run")));
  if (tree === root) return refuse("pass a separate export, never the primary checkout");
  if (existsSync(join(tree, ".git"))) return refuse("this is a git checkout, not an export");
  const repository = resolve(option("--repository") ?? root);
  const drift = () => {
    const { error, drift: paths = [] } = exportDrift(repository, option("--revision"), tree);
    if (error !== undefined) return error;
    return paths.length === 0
      ? undefined
      : `${paths.length} path(s) differ from ${option("--revision")}, first: ${paths.slice(0, 3).join(", ")}`;
  };
  const before = drift();
  if (before !== undefined) return refuse(before);
  let choose = () => true;
  const cites = ({ rule }) => /\bP(?:\d+\b|\?)/.test(rule ?? "");
  if (rules) choose = cites;
  if (since !== undefined) {
    const count = (refusals) => {
      const counts = new Map();
      for (const refusal of refusals)
        counts.set(identity(refusal), (counts.get(identity(refusal)) ?? 0) + 1);
      return counts;
    };
    const old = count(refusalsAt(repository, since));
    const now = count(refusalsAt(repository, option("--revision")));
    // The same check on one more route is new, too.
    choose = (refusal) => now.get(identity(refusal)) > (old.get(identity(refusal)) ?? 0);
  }
  const say = (line) => console.log(JSON.stringify(line));
  const began = Date.now();
  const { results, failing } = await measure(tree, choose, {
    jobs,
    laneJobs,
    say,
    ...(args.includes("--no-lanes") ? { lanes: false } : {}),
  });
  for (const result of results) say(result);
  const count = (group) => results.filter((result) => result.group === group).length;
  // The full run lists the rest as a record. Only the rules and a change have to be settled.
  const open = unsettled(since === undefined ? results.filter(cites) : results);
  say({
    kind: "refusal-switches",
    revision: option("--revision"),
    refusals: results.length,
    caught: count("caught"),
    doubled: count("doubled"),
    unnoticed: count("unnoticed"),
    never: count("never"),
    failing_without_a_switch: failing,
    unsettled: open.map(({ file, line, code }) => `${file}:${line} ${code ?? ""}`.trim()),
    seconds: Math.round((Date.now() - began) / 1000),
  });
  const after = drift();
  if (after !== undefined) {
    console.error(`restore failed: ${after}`);
    return 1;
  }
  return open.length + failing.length === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exit(await main(process.argv.slice(2)));
