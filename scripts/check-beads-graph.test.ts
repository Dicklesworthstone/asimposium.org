import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  auditBeadsDatabase,
  auditBeadsGraph,
  type GraphDependency,
  type GraphIssue,
  REQUIRED_DEPLOY_GATE,
  REQUIRED_G0_GATES,
  REQUIRED_LAUNCH_TARGETS,
} from "./check-beads-graph.ts";

function baseHealthyGraph(): { issues: GraphIssue[]; deps: GraphDependency[] } {
  const issues: GraphIssue[] = [
    {
      id: REQUIRED_DEPLOY_GATE,
      title: "OPERATOR ACTION: deploy staging",
      status: "open",
      issue_type: "task",
      priority: 0,
    },
    {
      id: REQUIRED_G0_GATES[0],
      title: "S-7 G0 exit",
      status: "open",
      issue_type: "task",
      priority: 1,
    },
    {
      id: REQUIRED_G0_GATES[1],
      title: "G0: Laws of the Machine",
      status: "open",
      issue_type: "epic",
      priority: 1,
    },
    {
      id: "asimposiumorg-6q0",
      title: "W2: Krater data plane",
      status: "open",
      issue_type: "epic",
      priority: 1,
    },
    {
      id: "asimposiumorg-leaf",
      title: "W7.1 The /cursor endpoint",
      status: "open",
      issue_type: "task",
      priority: 1,
    },
    ...REQUIRED_LAUNCH_TARGETS.map((id) => ({
      id,
      title: `W12.8 Launch gate ${id}`,
      status: "open",
      issue_type: id === "asimposiumorg-gfd" ? "epic" : "task",
      priority: 1,
    })),
  ];
  const deps: GraphDependency[] = [
    { issue_id: REQUIRED_G0_GATES[0], depends_on_id: REQUIRED_DEPLOY_GATE, type: "blocks" },
    ...REQUIRED_LAUNCH_TARGETS.map((id) => ({
      issue_id: id,
      depends_on_id: REQUIRED_G0_GATES[0],
      type: "blocks",
    })),
  ];
  return { issues, deps };
}

describe("Beads dependency-graph health audit (bead jc0h)", () => {
  test("accepts a healthy graph with launch gates preserved and ready product work", () => {
    const { issues, deps } = baseHealthyGraph();
    const report = auditBeadsGraph(issues, deps);
    expect(report.ok).toBe(true);
    expect(report.violations).toHaveLength(0);
    expect(report.ready_product_count).toBeGreaterThanOrEqual(1);
  });

  test("should-fail: detects blocking cycles", () => {
    const { issues, deps } = baseHealthyGraph();
    issues.push({
      id: "asimposiumorg-leaf2",
      title: "W7.2 DO rooms",
      status: "open",
      issue_type: "task",
      priority: 1,
    });
    deps.push(
      { issue_id: "asimposiumorg-leaf", depends_on_id: "asimposiumorg-leaf2", type: "blocks" },
      { issue_id: "asimposiumorg-leaf2", depends_on_id: "asimposiumorg-leaf", type: "blocks" },
    );
    const report = auditBeadsGraph(issues, deps);
    expect(report.ok).toBe(false);
    expect(report.violations.some((v) => v.code === "DEPENDENCY_CYCLE")).toBe(true);
  });

  test("should-fail: detects epic-blocks-own-child inversion", () => {
    const { issues, deps } = baseHealthyGraph();
    deps.push(
      { issue_id: "asimposiumorg-leaf", depends_on_id: "asimposiumorg-6q0", type: "parent-child" },
      { issue_id: "asimposiumorg-leaf", depends_on_id: "asimposiumorg-6q0", type: "blocks" },
    );
    const report = auditBeadsGraph(issues, deps);
    expect(report.ok).toBe(false);
    expect(report.violations.some((v) => v.code === "EPIC_BLOCKS_OWN_CHILD")).toBe(true);
  });

  test("should-fail: refuses ungated launch beads when G0 or rs5n gate is missing", () => {
    const { issues, deps } = baseHealthyGraph();
    const filtered = deps.filter((d) => d.issue_id !== "asimposiumorg-oot");
    const report = auditBeadsGraph(issues, filtered);
    expect(report.ok).toBe(false);
    expect(
      report.violations.some(
        (v) => v.code === "LAUNCH_GATE_UNGATED" && v.ids.includes("asimposiumorg-oot"),
      ),
    ).toBe(true);
  });

  test("should-fail: notices each lost launch gate alone, also behind a finished item (jc0h)", () => {
    const ungated = (issues: GraphIssue[], deps: GraphDependency[]) =>
      auditBeadsGraph(issues, deps)
        .violations.filter((v) => v.code === "LAUNCH_GATE_UNGATED")
        .map((v) => [v.ids[0], v.ids[1]]);
    const closing = (issues: readonly GraphIssue[], ...ids: readonly string[]) =>
      issues.map((issue) => (ids.includes(issue.id) ? { ...issue, status: "closed" } : issue));
    const [g0Exit, g0Epic] = REQUIRED_G0_GATES;
    for (const target of REQUIRED_LAUNCH_TARGETS) {
      const { issues, deps } = baseHealthyGraph();
      const others = deps.filter((dep) => dep.issue_id !== target);
      const waitsFor = (...ids: readonly string[]) => [
        ...others,
        ...ids.map((id) => ({ issue_id: target, depends_on_id: id, type: "blocks" })),
      ];
      // Only G0 is lost, and only the deployment.
      expect(ungated(issues, waitsFor(REQUIRED_DEPLOY_GATE))).toEqual([[target, g0Exit]]);
      expect(ungated(issues, waitsFor(g0Epic))).toEqual([[target, REQUIRED_DEPLOY_GATE]]);
      // The deployment is done, so nothing but G0 holds the launch back.
      const deployed = closing(issues, REQUIRED_DEPLOY_GATE);
      expect(ungated(deployed, waitsFor(g0Exit))).toEqual([]);
      expect(ungated(deployed, waitsFor())).toEqual([[target, g0Exit]]);
      // A finished item no longer holds the launch back, whatever it once waited for.
      const past = closing(issues, "asimposiumorg-leaf");
      const throughLeaf = [
        ...waitsFor("asimposiumorg-leaf"),
        { issue_id: "asimposiumorg-leaf", depends_on_id: g0Exit, type: "blocks" },
      ];
      expect(ungated(issues, throughLeaf)).toEqual([]);
      expect(ungated(past, throughLeaf)).toEqual([
        [target, REQUIRED_DEPLOY_GATE],
        [target, g0Exit],
      ]);
      // When everything is done, the launch needs no gate.
      expect(ungated(closing(issues, REQUIRED_DEPLOY_GATE, g0Exit, g0Epic), waitsFor())).toEqual(
        [],
      );
    }
  });

  test("should-fail: detects coarse open-epic blocking non-launch leaf", () => {
    const { issues, deps } = baseHealthyGraph();
    deps.push({
      issue_id: "asimposiumorg-leaf",
      depends_on_id: "asimposiumorg-6q0",
      type: "blocks",
    });
    const report = auditBeadsGraph(issues, deps);
    expect(report.ok).toBe(false);
    expect(report.violations.some((v) => v.code === "COARSE_EPIC_DEADLOCK")).toBe(true);
    expect(report.violations.some((v) => v.code === "READY_QUEUE_STARVED")).toBe(true);
  });

  test("should-fail: detects hidden 2-node closed-parent cycle (3b9 <-> ksq, G-02a)", () => {
    const { issues, deps } = baseHealthyGraph();
    issues.push(
      {
        id: "asimposiumorg-ksq",
        title: "W5: Ledger objects + validator",
        status: "closed",
        issue_type: "epic",
        priority: 1,
      },
      {
        id: "asimposiumorg-3b9",
        title: "W5.4 Disposition state machine",
        status: "open",
        issue_type: "task",
        priority: 0,
      },
    );
    deps.push(
      { issue_id: "asimposiumorg-3b9", depends_on_id: "asimposiumorg-ksq", type: "parent-child" },
      { issue_id: "asimposiumorg-ksq", depends_on_id: "asimposiumorg-3b9", type: "blocks" },
    );
    const report = auditBeadsGraph(issues, deps);
    expect(report.ok).toBe(false);
    expect(
      report.violations.some(
        (v) => v.code === "DEPENDENCY_CYCLE" && v.ids.includes("asimposiumorg-3b9"),
      ),
    ).toBe(true);
    expect(report.ready_ids).not.toContain("asimposiumorg-3b9");
    expect(report.hidden_by_ancestor.some((h) => h.id === "asimposiumorg-3b9")).toBe(true);
  });

  test("should-fail: a finished task beside a loop does not hide it, in any order of the rows (7m2f)", () => {
    const { issues, deps } = baseHealthyGraph();
    const item = (name: string, status: string, issue_type = "task"): GraphIssue => ({
      id: `asimposiumorg-${name}`,
      title: `W5: ${name}`,
      status,
      issue_type,
      priority: 1,
    });
    const own = [
      item("open-task", "open"),
      item("done-task", "closed"),
      item("done-epic", "closed", "epic"),
    ];
    const edge = (from: string, to: string, type: string): GraphDependency => ({
      issue_id: `asimposiumorg-${from}`,
      depends_on_id: `asimposiumorg-${to}`,
      type,
    });
    // The open task waits for its own epic; the finished task lies on another way round.
    const loop = [
      edge("open-task", "done-task", "blocks"),
      edge("open-task", "done-epic", "parent-child"),
      edge("done-task", "done-epic", "parent-child"),
      edge("done-epic", "open-task", "blocks"),
    ];
    for (const rows of [loop, [...loop].reverse()])
      for (const first of [own, [...own].reverse()]) {
        const report = auditBeadsGraph([...first, ...issues], [...rows, ...deps]);
        expect(report.ok).toBe(false);
        expect(report.violations.filter((v) => v.code === "DEPENDENCY_CYCLE")).toHaveLength(1);
        expect(report.hidden_by_ancestor.map((hidden) => hidden.id)).toEqual([
          "asimposiumorg-open-task",
        ]);
      }
    // Once the open task is done as well, nothing blocks anything.
    const finished = own.map((issue) => ({ ...issue, status: "closed" }));
    expect(auditBeadsGraph([...finished, ...issues], [...loop, ...deps]).violations).toEqual([]);
  });

  test("should-fail: propagates parent-child blocking and detects 0-product-ready starvation (G-02a)", () => {
    const { issues, deps } = baseHealthyGraph();
    issues.push({
      id: "asimposiumorg-v2v",
      title: "W3: Auth",
      status: "open",
      issue_type: "epic",
      priority: 1,
    });
    // Put the only product leaf under blocked epic v2v -> 6q0.
    deps.push(
      { issue_id: "asimposiumorg-leaf", depends_on_id: "asimposiumorg-v2v", type: "parent-child" },
      { issue_id: "asimposiumorg-v2v", depends_on_id: "asimposiumorg-6q0", type: "blocks" },
    );
    const report = auditBeadsGraph(issues, deps);
    expect(report.ready_product_count).toBe(0);
    expect(report.ready_ids).not.toContain("asimposiumorg-leaf");
    expect(report.hidden_by_ancestor_count).toBe(1);
    expect(report.hidden_by_ancestor[0]?.chain).toEqual([
      "asimposiumorg-leaf",
      "asimposiumorg-v2v",
      "asimposiumorg-6q0",
    ]);
    expect(report.violations.some((v) => v.code === "READY_QUEUE_STARVED")).toBe(true);
  });

  test("surfaces Tier-2 and launch coarse epic->leaf edges transparently instead of skipping them (G-02a)", () => {
    const { issues, deps } = baseHealthyGraph();
    issues.push(
      {
        id: "asimposiumorg-t2",
        title: "Tier 2: signed webhooks delivery",
        status: "open",
        issue_type: "task",
        priority: 3,
      },
      {
        id: "asimposiumorg-w12",
        title: "W12.3 Dogfood board",
        status: "open",
        issue_type: "task",
        priority: 2,
      },
    );
    deps.push(
      { issue_id: "asimposiumorg-t2", depends_on_id: "asimposiumorg-6q0", type: "blocks" },
      { issue_id: "asimposiumorg-w12", depends_on_id: "asimposiumorg-6q0", type: "blocks" },
    );
    const report = auditBeadsGraph(issues, deps);
    expect(report.ok).toBe(true);
    expect(report.coarse_epic_deferred_edges).toContainEqual({
      blocker: "asimposiumorg-6q0",
      blocked: "asimposiumorg-t2",
      category: "tier2",
    });
    expect(report.coarse_epic_deferred_edges).toContainEqual({
      blocker: "asimposiumorg-6q0",
      blocked: "asimposiumorg-w12",
      category: "launch",
    });
    expect(
      report.warnings.some(
        (w) => w.code === "COARSE_EPIC_DEFERRED_EDGE" && w.ids.includes("asimposiumorg-t2"),
      ),
    ).toBe(true);
  });

  test("live repository .beads/beads.db passes all graph health and launch-gate invariants and matches br ready", () => {
    const report = auditBeadsDatabase(".beads/beads.db");
    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    // Previously >= 5 only because ancestor-blocked leaves were falsely counted
    // as ready prior to G-02a (7m2f). Require >= 1 honest product leaf and exact
    // set equality with `br ready --json`.
    expect(report.ready_product_count).toBeGreaterThanOrEqual(1);
    const brProc = spawnSync("br", ["ready", "--json"], { encoding: "utf8" });
    // Without `br` there is nothing to compare. A `br` that fails is a failure.
    if ((brProc.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      console.warn("br is not installed: ready_ids were not compared with `br ready`");
      return;
    }
    expect({ status: brProc.status, stderr: brProc.stderr }).toMatchObject({ status: 0 });
    const brReadyIds = (JSON.parse(brProc.stdout) as Array<{ id: string }>)
      .map((item) => item.id)
      .sort();
    expect(report.ready_ids).toEqual(brReadyIds);
    expect(report.ready_count).toBe(brReadyIds.length);
  });
});
