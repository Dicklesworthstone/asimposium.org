/**
 * Runs one property against one system under test, inside a fixed budget, and
 * reports what the run really did.
 *
 * A property is written once, as a function of the system it checks. The suites
 * pass the product; the should-fail controls pass the same product with one
 * planted defect, so a control always exercises the property it speaks for.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as fc from "fast-check";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const seed = Number(process.env.PBT_SEED ?? "");
export const PBT_SEED = process.env.PBT_SEED && Number.isInteger(seed) ? seed : 20261218;
export const PBT_LANE = process.env.PBT_LANE === "nightly" ? "nightly" : "pr";
/** Fewer than a fifth of all values may be discarded: 24 skips for 100 runs. */
const MAX_SKIPS_PER_RUN = 0.24;
/** Every red run leaves a record here, unless PBT_FAILURE_RECORD_PATH names another file. */
const FAILURE_RECORDS = resolve(REPO_ROOT, "e2e/artifacts/property-suite/failures.jsonl");

export interface Property<System, Value> {
  readonly suite: string;
  /** What this proves, and what it does not. */
  readonly boundary: string;
  readonly values: fc.Arbitrary<Value>;
  /** Cases that chance rarely meets. Every run starts with them. */
  readonly first?: readonly Value[];
  /** Throws when `system` breaks the property for `value`. */
  readonly holds: (system: System, value: Value) => void | Promise<void>;
  /** The time that 100 runs may take. Only suites that start a program or a database need more. */
  readonly prTimeLimitMs?: number;
}

export interface PropertyRun {
  readonly facility: "OPS.2a";
  readonly stage: "pbt-suite";
  readonly suite: string;
  readonly lane: "pr" | "nightly";
  readonly boundary: string;
  readonly seed: number;
  readonly num_runs: number;
  readonly num_skips: number;
  readonly discard_ratio: number;
  readonly elapsed_ms: number;
  readonly shrink_steps: number;
  readonly passed: boolean;
  readonly interrupted?: true;
  readonly path?: string;
  readonly counterexample?: string;
}

export interface RunOptions {
  readonly runs?: number;
  readonly maxShrinkSteps?: number;
  /** Starts at this counterexample, as a failure record names it. */
  readonly path?: string;
  /** Takes the record of a red run instead of the file, for a run that has to be red. */
  readonly record?: (line: string) => void;
}

function redact(raw: string): string {
  return raw
    .replace(/asimp_ag_[A-Za-z0-9_-]+/g, "[REDACTED_TOKEN]")
    .replace(/v1\.[A-Za-z0-9_-]{8,}/g, "[REDACTED_SECRET]")
    .replace(/ghp_[A-Za-z0-9]{16,}/g, "[REDACTED_GH_TOKEN]")
    .slice(0, 2_000);
}

/** Counterexamples that were found once. They run before anything random. */
export function frozenCounterexamples<Value>(suite: string): [Value][] {
  const archive = JSON.parse(
    readFileSync(join(import.meta.dir, "shrunk-fixtures.json"), "utf8"),
  ) as { fixtures: { surface: string; input: unknown }[] };
  return archive.fixtures
    .filter(({ surface }) => surface === suite)
    .map(({ input }) => [input as Value]);
}

/** Runs the property and returns what happened. A failure is recorded, not thrown. */
export async function runProperty<System, Value>(
  property: Property<System, Value>,
  system: System,
  options: RunOptions = {},
): Promise<{ readonly run: PropertyRun; readonly error: unknown }> {
  const nightly = PBT_LANE === "nightly";
  const startedAt = performance.now();
  const seen: { details?: fc.RunDetails<[Value]> } = {};
  let last: Promise<void> = Promise.resolve();
  let stopped: unknown;
  const run = fc.assert(
    fc.asyncProperty(fc.limitShrink(property.values, options.maxShrinkSteps ?? 500), (value) => {
      last = (async () => property.holds(system, value))();
      return last;
    }),
    {
      seed: PBT_SEED,
      numRuns: options.runs ?? (nightly ? 5_000 : 100),
      maxSkipsPerRun: MAX_SKIPS_PER_RUN,
      // They count as the first runs, so a path only leads back to its case together with them.
      examples: [
        ...frozenCounterexamples<Value>(property.suite),
        ...(property.first ?? []).map((value): [Value] => [value]),
      ],
      ...(options.path === undefined ? {} : { path: options.path, endOnFailure: true }),
      // This function reports by itself.
      noDefaultPlugins: true,
      plugins: [
        // By night the first limit that is reached ends the run, and the record says how far it
        // came. Before a merge all 100 runs count.
        fc.interruptAfterTimeLimit(nightly ? 60_000 : (property.prTimeLimitMs ?? 10_000), {
          failOnInterrupt: !nightly,
        }),
        () => ({
          onAllRunsComplete: (complete) => {
            seen.details = complete as fc.RunDetails<[Value]>;
          },
        }),
      ],
    },
  );
  // The product logs every request. Hundreds of them would bury the record of the run.
  const { log, info, warn, error } = console;
  const quiet = () => {};
  Object.assign(console, { log: quiet, info: quiet, warn: quiet, error: quiet });
  try {
    await run;
  } catch (thrown) {
    stopped = thrown;
  }
  // The time limit only stops waiting for the run that it meets. That run goes on, and may still
  // set the clock of the process, so it ends here, and a defect that it finds counts.
  try {
    await last;
  } catch (thrown) {
    if (seen.details?.interrupted) stopped ??= thrown;
  } finally {
    Object.assign(console, { log, info, warn, error });
  }
  if (seen.details === undefined) throw stopped;
  return report(property, seen.details, stopped, performance.now() - startedAt, options.record);
}

function appendToFile(line: string): void {
  const file = process.env.PBT_FAILURE_RECORD_PATH ?? FAILURE_RECORDS;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${line}\n`, "utf8");
}

function report<System, Value>(
  property: Property<System, Value>,
  details: fc.RunDetails<[Value]>,
  stopped: unknown,
  elapsed: number,
  record: (line: string) => void = appendToFile,
): { readonly run: PropertyRun; readonly error: unknown } {
  const tried = details.numRuns + details.numSkips;
  const failed = details.failed || stopped !== undefined;
  const run: PropertyRun = {
    facility: "OPS.2a",
    stage: "pbt-suite",
    suite: property.suite,
    lane: PBT_LANE,
    boundary: property.boundary,
    seed: details.seed,
    num_runs: details.numRuns,
    num_skips: details.numSkips,
    discard_ratio: tried === 0 ? 0 : Number((details.numSkips / tried).toFixed(4)),
    elapsed_ms: Math.round(elapsed),
    shrink_steps: details.numShrinks,
    passed: !failed,
    ...(details.interrupted ? { interrupted: true as const } : {}),
    ...(details.counterexamplePath === null ? {} : { path: details.counterexamplePath }),
    ...(details.counterexample === null
      ? {}
      : { counterexample: redact(fc.stringify(details.counterexample[0])) }),
  };
  if (failed) record(JSON.stringify(run));
  if (!failed) return { run, error: undefined };
  const discarded = `${property.suite}: ${details.numSkips} of ${tried} values were discarded`;
  return { run, error: details.errorInstance ?? stopped ?? new Error(discarded) };
}

/** For a suite: prints the record and throws what broke the property. */
export async function assertProperty<System, Value>(
  property: Property<System, Value>,
  system: System,
  options: RunOptions = {},
): Promise<PropertyRun> {
  const { run, error } = await runProperty(property, system, options);
  console.log(JSON.stringify(run));
  if (error !== undefined) throw error;
  return run;
}
