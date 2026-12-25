import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import * as fc from "fast-check";
import { runLocalWorkerJourney } from "../../apps/wire/test/integration/problem-lifecycle-real-bindings.mjs";
import {
  CLAIM_KINDS,
  createWorld,
  EVIDENCE_KINDS,
  faceDifferences,
  LawBroken,
  normalisedFace,
  runHistory,
} from "./feature-laws.mjs";

/**
 * Runner for the laws that span features (asimposiumorg-rc1222-epic-ejsx.51).
 * Real local Workerd, D1 and Durable Objects; enrollment and the screening
 * model are fixtures. This is local proof, never hosted proof. How to run it,
 * and what each law says, is in README.md.
 */
assert.equal(process.versions.bun, undefined, "This suite requires genuine Node");

const { values: options } = parseArgs({
  options: {
    seed: { type: "string", default: process.env.PBT_SEED ?? "20261223" },
    histories: { type: "string", default: process.env.PBT_LANE === "nightly" ? "500" : "40" },
    path: { type: "string" },
    laws: { type: "string" },
    /** On a revision that still has the defects: each written-down one must show. */
    "expect-broken": { type: "boolean", default: false },
  },
});
const seed = Number(options.seed);
const histories = Number(options.histories);
const laws = options.laws && new Set(options.laws.split(",").map(Number));
assert.ok(Number.isSafeInteger(seed) && Number.isSafeInteger(histories) && histories >= 0);

/** Defects this suite found or was built for, shrunk. Each was seen to break its
 * law on the revision named; here each must hold. */
const REGRESSIONS = [
  {
    law: 4,
    item: "asimposiumorg-rc1222-epic-ejsx.14",
    guarded: false,
    steps: [
      { op: "open", args: { who: "a1", problem: 0 } },
      { op: "wait", args: { minutes: 20 } },
      { op: "heartbeat", args: { who: "a1" } },
    ],
  },
  {
    law: 0,
    item: "asimposiumorg-rc1222-epic-ejsx.98",
    guarded: false,
    steps: [
      { op: "open", args: { who: "a2", problem: 0 } },
      { op: "hide", args: { object: "problem", index: 0, action: "hide" } },
      { op: "deadEnd", args: { who: "a2" } },
    ],
  },
];
/** Defects that are still open. Each must still break its law. When one no longer
 * does, the suite fails until its line is moved up. `shows` is the part of the
 * message by which a random history knows it, counts it and goes on. */
const OPEN_DEFECTS = [];

const who = fc.constantFrom("a1", "a2", "b1");
const sponsor = fc.constantFrom("A", "B");
const index = fc.nat({ max: 3 });
const kind = fc.constantFrom(...CLAIM_KINDS);
const likely = fc.oneof({ weight: 3, arbitrary: fc.constant(true) }, fc.constant(false));
/** One command and its arguments; fast-check removes and simplifies these. */
class Step {
  constructor(op, args) {
    this.op = op;
    this.args = args;
  }
  check(world) {
    return world.may(this);
  }
  run(world) {
    return world.run(this);
  }
  toString() {
    return `${this.op}(${JSON.stringify(this.args)})`;
  }
}
const step = (op, shape) => fc.record(shape).map((args) => new Step(op, args));
const open = step("open", { who, problem: index });
const promote = step("promote", {
  who,
  kind,
  falsifier: likely,
  screen: fc.oneof(
    { weight: 8, arbitrary: fc.constant("pass") },
    fc.constantFrom("hold", "lost-case"),
  ),
});
const COMMANDS = [
  open,
  open,
  open,
  promote,
  promote,
  promote,
  step("push", { who }),
  step("edit", { who }),
  step("revise", { who, claim: index, kind, falsifier: likely }),
  step("evidence", {
    who,
    claim: index,
    kind: fc.constantFrom(...EVIDENCE_KINDS),
    locator: fc.boolean(),
    excerpt: fc.boolean(),
    domain: fc.boolean(),
  }),
  step("review", { who, claim: index, verdict: fc.constantFrom("confirm", "refute", "inform") }),
  step("deadEnd", { who }),
  step("lease", { who, claim: index }),
  step("challenge", { who }),
  step("propose", { who, guarded: fc.boolean() }),
  step("fork", { sponsor, problem: index }),
  step("merge", { problem: index }),
  step("restate", { problem: index }),
  step("hide", {
    object: fc.constantFrom("claim", "problem"),
    index,
    action: fc.constantFrom("hide", "restore"),
  }),
  step("heartbeat", { who }),
  step("close", { who }),
  step("wait", { minutes: fc.constantFrom(20, 40, 300, 420, 660) }),
];
/** How a random history can start. Without open sessions and a claim most of its
 * commands are skipped, and a takeover needs a lease that has been idle. */
const AT_WORK = [
  ...["a1", "a2", "b1"].map((name) => ({ op: "open", args: { who: name, problem: 0 } })),
  { op: "promote", args: { who: "a1", kind: "conjecture", falsifier: true, screen: "pass" } },
];
const IDLE_LEASE = [
  { op: "lease", args: { who: "a1", claim: 0 } },
  { op: "wait", args: { minutes: 40 } },
];
/** Every command that must have been accepted at least once in a full run. */
const MUST_HAPPEN = [
  "open",
  "push",
  "edit",
  "promote",
  "revise",
  "evidence",
  "review",
  "deadEnd",
  "lease",
  "challenge",
  "propose",
  "heartbeat",
  "close",
  "wait",
  "hide",
  "restore",
  "lifecycle-fork",
  "lifecycle-merge",
  "restate",
].map((op) => `${op}:accepted`);

const say = (record) => console.log(JSON.stringify(record));
const started = Date.now();
const seconds = () => Math.round((Date.now() - started) / 1000);

await runLocalWorkerJourney(
  async (context) => {
    const coverage = new Map();
    const base = { laws, openDefects: OPEN_DEFECTS, coverage };

    if (options["expect-broken"]) {
      for (const { law, item, guarded, steps } of [...REGRESSIONS, ...OPEN_DEFECTS]) {
        const outcome = await runHistory(
          context,
          { guarded, steps },
          { laws: new Set([law]) },
        ).then(
          () => "held",
          (error) => {
            if (error instanceof LawBroken) return error.message;
            throw error;
          },
        );
        say({ stage: "expected-defect", law, item, outcome });
        assert.notEqual(outcome, "held", `law ${law} should break here: ${item}`);
      }
      return;
    }

    for (const { law, item, guarded, steps } of REGRESSIONS) {
      await runHistory(context, { guarded, steps }, base);
      say({ stage: "fixed-defect-holds", law, item, seconds: seconds() });
    }
    for (const { law, item, guarded, steps } of OPEN_DEFECTS) {
      if (laws && !laws.has(law)) continue;
      await assert.rejects(
        runHistory(context, { guarded, steps }, { laws: new Set([law]) }),
        (error) => error instanceof LawBroken && error.law === law,
        `${item} no longer breaks law ${law}. Move its history to REGRESSIONS.`,
      );
      say({ stage: "open-defect-still-there", law, item, seconds: seconds() });
    }

    /** Run a property and report the shortest history that breaks it. */
    async function hold(name, property, runs) {
      let last;
      let details;
      // The details of the run in place of a thrown report.
      const keepDetails = () => ({
        onAllRunsComplete(result) {
          details = result;
        },
      });
      await fc.assert(
        property((failure) => {
          last = failure;
        }),
        {
          seed,
          numRuns: runs,
          noDefaultPlugins: true,
          plugins: [keepDetails],
          ...(options.path ? { path: options.path } : {}),
        },
      );
      assert.ok(details, "the property was never assessed");
      if (!details.failed) {
        say({ stage: name, histories: details.numRuns, seed, seconds: seconds() });
        return;
      }
      const record = {
        stage: `${name}-broken`,
        seed,
        path: details.counterexamplePath,
        shrinks: details.numShrinks,
        law: last?.error.law,
        message: last?.error.message ?? String(details.errorInstance),
        guarded: last?.guarded,
        steps: last?.steps,
      };
      say(record);
      if (process.env.PBT_FAILURE_RECORD_PATH)
        appendFileSync(process.env.PBT_FAILURE_RECORD_PATH, `${JSON.stringify(record)}\n`);
      throw last?.error ?? details.errorInstance;
    }

    if (!laws || [...laws].some((law) => law !== 7))
      await hold(
        "laws",
        (failed) =>
          fc.asyncProperty(
            fc.boolean(),
            fc.constantFrom([], AT_WORK, [...AT_WORK, ...IDLE_LEASE]),
            fc.commands(COMMANDS, { maxCommands: 24, size: "medium" }),
            async (guarded, start, commands) => {
              const world = await createWorld(context, { ...base, guarded });
              try {
                for (const entry of start) await world.run(entry);
                await fc.asyncModelRun(() => ({ model: world, real: world }), commands);
                await world.finish();
              } catch (error) {
                failed({ error, guarded, steps: world.ran });
                throw error;
              }
            },
          ),
        histories,
      );

    // Law 7. Read every public face, let people work in private, read again.
    const privateStep = fc.record({
      op: fc.constantFrom(
        "push",
        "edit",
        "synthesisDraft",
        "acknowledge",
        "readPack",
        "briefing",
        "heartbeat",
        "close",
      ),
      who,
    });
    const before = [
      ...AT_WORK,
      {
        op: "evidence",
        args: {
          who: "a2",
          claim: 0,
          kind: "argument",
          locator: false,
          excerpt: false,
          domain: false,
        },
      },
      { op: "review", args: { who: "b1", claim: 0, verdict: "inform" } },
      { op: "deadEnd", args: { who: "b1" } },
    ];
    const quiet = { ...base, laws: new Set([7]) };
    let faces = 0;
    if (!laws || laws.has(7)) {
      await hold(
        "private-work-changes-no-public-byte",
        (failed) =>
          fc.asyncProperty(
            fc.array(privateStep, { minLength: 1, maxLength: 8 }),
            async (privately) => {
              const world = await createWorld(context, quiet);
              for (const entry of before) await world.run(entry);
              const was = await world.publicFaces();
              faces = was.size;
              for (const { op, who: name } of privately)
                if (world.sessions[name]) await world.privately[op]({ who: name });
              const is = await world.publicFaces();
              // It counts the closed sessions of the whole site.
              const closed = privately.some(({ op }) => op === "close");
              const leaks = faceDifferences(was, is).filter(
                ({ path }) => !(closed && path.startsWith("/stats.")),
              );
              for (const [path, face] of is)
                if (face.text.includes(world.canary)) leaks.push({ path, part: "private text" });
              if (leaks.length === 0) return;
              const error = new LawBroken(
                7,
                leaks.map(({ path, part }) => `${part} of ${path}`).join("; "),
              );
              failed({ error, guarded: false, steps: privately });
              throw error;
            },
          ),
        Math.ceil(histories / 8),
      );
      say({ stage: "public-faces-compared", faces });

      // The same public work twice, with different private work around it.
      const variants = [];
      let wordsAs;
      for (const privateText of [
        (n) => `short ${n}`,
        (n) => `A much longer private note, number ${n}. ${"It has many words. ".repeat(40)}`,
      ]) {
        const world = await createWorld(context, { ...quiet, privateText, wordsAs });
        wordsAs = world.firstText;
        for (const entry of before) {
          await world.run(entry);
          const { who: name } = entry.args;
          for (let extra = 0; extra < variants.length * 2; extra += 1)
            await world.privately.push({ who: name });
        }
        const own = [...(await world.publicFaces())].filter(([path]) => /^\/(?:p|a)\//.test(path));
        variants.push(
          own.map(([path, face]) => ({
            path,
            lines: normalisedFace(face.text, world.history).split("\n"),
          })),
        );
      }
      assert.equal(variants[0].length, variants[1].length);
      const traces = variants[0].flatMap(({ path, lines }, at) =>
        variants[1][at].lines
          .map((line, n) => [line, lines[n] ?? ""])
          .filter(([line, was]) => line !== was)
          .map(([line, was]) => {
            const from = Math.max(0, [...line].findIndex((sign, n) => sign !== was[n]) - 60);
            return `${path}: ${was.slice(from, from + 160)} -> ${line.slice(from, from + 160)}`;
          }),
      );
      assert.deepEqual(traces, [], "private work shows in a later public face");
      say({ stage: "private-text-leaves-no-trace", faces: variants[0].length, seconds: seconds() });
    }

    say({ stage: "coverage", ...Object.fromEntries([...coverage].sort()) });
    if (!laws && !options.path && histories >= 40)
      assert.deepEqual(
        MUST_HAPPEN.filter((key) => !coverage.has(key)),
        [],
        "every command was accepted at least once",
      );
    say({ stage: "feature-laws-passed", seed, histories, seconds: seconds() });
    // An old revision is asked for its known defects only, not for its replay.
  },
  { projectionParity: !options["expect-broken"] },
);
