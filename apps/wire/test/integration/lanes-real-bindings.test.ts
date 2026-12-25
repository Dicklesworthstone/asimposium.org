import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import {
  DISCOVERY_LANES,
  JOURNEY_LANES,
  type Lane,
  laneVerdict,
  MANUAL_LANES,
} from "./lane-registry.mjs";

// Real-bindings journeys that are not screening modes of the discovery
// registry (discovery-real-bindings.test.ts). Each runs as its own genuine
// Node process against local Workerd/D1/R2 and must exit 0 with a passing
// final record. Until 2026-09-26 no suite ran these lanes at all; they
// were reachable only through hand-run scripts/e2e-*.sh wrappers.

const INTEGRATION = import.meta.dir;

async function genuineNode(): Promise<string> {
  const candidates = [
    ...(process.env.PATH ?? "")
      .split(delimiter)
      .filter(Boolean)
      .map((dir) => resolve(dir, "node")),
    "/usr/bin/node",
    "/usr/local/bin/node",
  ];
  for (const candidate of candidates) {
    if (!(await Bun.file(candidate).exists())) continue;
    const probe = Bun.spawnSync(
      [
        candidate,
        "-e",
        "process.exit(process.versions.bun || Number(process.versions.node.split('.')[0]) < 22 ? 1 : 0)",
      ],
      { stdout: "ignore", stderr: "ignore", timeout: 5000 },
    );
    if (probe.exitCode === 0) return candidate;
  }
  throw new Error(
    "REAL_BINDINGS_NODE_UNAVAILABLE: install genuine Node >=22; Bun's Node alias cannot run Wrangler's test harness",
  );
}

describe("real-bindings lane registry", () => {
  test("every real-bindings journey is registered in exactly one runner", () => {
    const files = readdirSync(INTEGRATION).filter((name) => name.endsWith("-real-bindings.mjs"));
    const journeys = JOURNEY_LANES.map((lane) => lane.file);
    const discovery = new Set(DISCOVERY_LANES.map((lane) => lane.file));
    const manual = Object.keys(MANUAL_LANES).map((name) => `${name}-real-bindings.mjs`);
    const registered = [...journeys, ...discovery, ...manual];
    expect({
      unregistered: files.filter((file) => !registered.includes(file)),
      missing: registered.filter((file) => !files.includes(file)),
      doubled: registered.filter((file, index) => registered.indexOf(file) !== index),
    }).toEqual({ unregistered: [], missing: [], doubled: [] });
    const names = [...JOURNEY_LANES, ...DISCOVERY_LANES].map((lane) => lane.name);
    expect(names.length).toBe(new Set(names).size);
  });

  test("a lane passes only when it exits 0 and says so in its last own record", () => {
    const [journey] = JOURNEY_LANES as [Lane];
    const science = DISCOVERY_LANES.find((lane) => lane.name === "science") as Lane;
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const parity = line({ stage: "projection-parity", status: "pass" });
    const verdict = (lane: Lane, stdout: string, exit = 0) => laneVerdict(lane, stdout, exit).pass;
    expect(verdict(journey, line({ status: "pass" }) + parity)).toBe(true);
    expect(verdict(journey, line({ stage: "journey-complete" }))).toBe(true);
    expect(verdict(journey, line({ status: "pass" }), 1)).toBe(false);
    expect(verdict(journey, "")).toBe(false);
    expect(verdict(journey, parity)).toBe(false);
    expect(verdict(journey, `${line({ status: "pass" })}{"status": "pa`)).toBe(false);
    expect(verdict(journey, line({ status: "pass" }) + line({ stage: "started" }))).toBe(false);
    const receipt = {
      kind: "scientific-journey-real-bindings",
      status: "pass",
      screening_mode: "science",
      screening_refusals: 1,
    };
    expect(verdict(science, line(receipt))).toBe(true);
    expect(verdict(science, line({ ...receipt, screening_refusals: 0 }))).toBe(false);
    expect(verdict(science, line({ ...receipt, kind: "another" }))).toBe(false);
  });
});

test.each(JOURNEY_LANES.map((lane) => [lane.name, lane] as const))(
  "%s journey passes on real local bindings",
  async (name, lane) => {
    const node = await genuineNode();
    const child = Bun.spawn([node, resolve(INTEGRATION, lane.file), ...lane.args], {
      cwd: resolve(INTEGRATION, "../../../.."),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exit !== 0) throw new Error(`${name} lane failed (${exit}): ${stderr.slice(-2000)}`);
    const verdict = laneVerdict(lane, stdout, exit);
    expect(verdict.pass, `${name}: ${verdict.reason} ${JSON.stringify(verdict.record)}`).toBe(true);
  },
  600_000,
);
