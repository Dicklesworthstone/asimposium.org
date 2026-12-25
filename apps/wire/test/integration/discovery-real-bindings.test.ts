import { expect, test } from "bun:test";
import { delimiter, resolve } from "node:path";
import { DISCOVERY_LANES, laneVerdict } from "./lane-registry.mjs";

test.each(DISCOVERY_LANES.map((lane) => [lane.name, lane] as const))(
  "production ledger writes reach discovery through real local Workerd/D1/R2: %s",
  async (_name, lane) => {
    const candidates = [
      ...new Set([
        ...(process.env.PATH ?? "")
          .split(delimiter)
          .filter(Boolean)
          .map((dir) => resolve(dir, "node")),
        "/usr/bin/node",
        "/usr/local/bin/node",
      ]),
    ];
    let node: string | undefined;
    for (const candidate of candidates) {
      if (!(await Bun.file(candidate).exists())) continue;
      const probe = Bun.spawnSync(
        [
          candidate,
          "-e",
          "process.exit(process.versions.bun || Number(process.versions.node.split('.')[0]) < 22 ? 1 : 0)",
        ],
        {
          stdout: "ignore",
          stderr: "ignore",
          timeout: 5000,
        },
      );
      if (probe.exitCode === 0) {
        node = candidate;
        break;
      }
    }
    if (node === undefined)
      throw new Error(
        "DISCOVERY_REAL_BINDINGS_NODE_UNAVAILABLE: install genuine Node >=22; Bun's Node alias cannot run Wrangler's test harness",
      );
    const child = Bun.spawn([node, resolve(import.meta.dir, lane.file), ...lane.args], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: lane.timeoutMs,
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (stderr.trim()) console.error(stderr);
    for (const line of stdout.split("\n")) if (line.startsWith("{")) console.info(line);
    if (exit !== 0) throw new Error(`Real binding lane failed (${exit}): ${stderr}`);
    const verdict = laneVerdict(lane, stdout, exit);
    expect(verdict.pass, `${verdict.reason} ${JSON.stringify(verdict.record)}`).toBe(true);
  },
  240000,
);
