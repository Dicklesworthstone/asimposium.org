import { describe, expect, test } from "bun:test";
import {
  AdminContentRemovalRequestSchema,
  AdminContentRemovalResponseSchema,
  CONTENT_REMOVAL_TARGETS,
  MODERATION_CONTROL_TARGETS,
  parseContentRemovalTarget,
  parseModerationControlTarget,
} from "../../src/index.ts";

const fixture = (directory: "valid" | "invalid", name: string) =>
  Bun.file(new URL(`../fixtures/${directory}/${name}.json`, import.meta.url)).json();

describe("removing a text for good", () => {
  test("the golden corpus admits one exact target and refuses a wrong confirmation", async () => {
    const accepted = AdminContentRemovalRequestSchema.parse(
      await fixture("valid", "admin-content-removal"),
    );
    expect(accepted.reason).toBe("A home address, reported by the person it belongs to.");
    const refused = AdminContentRemovalRequestSchema.safeParse(
      await fixture("invalid", "admin-content-removal"),
    );
    expect(refused.error?.issues.map(({ path }) => path.join("."))).toEqual(["confirm_target_id"]);
  });

  test("the receipt names rows and never carries a text", async () => {
    expect(
      AdminContentRemovalResponseSchema.safeParse(
        await fixture("valid", "admin-content-removal-receipt"),
      ).success,
    ).toBe(true);
    const refused = AdminContentRemovalResponseSchema.safeParse(
      await fixture("invalid", "admin-content-removal-receipt"),
    );
    expect(refused.error?.issues.map(({ path }) => path.join("."))).toEqual(["cleared.0"]);
  });

  test("a blank reason, an unknown category and an extra field are refused", async () => {
    const valid = await fixture("valid", "admin-content-removal");
    for (const change of [
      { reason: " ".repeat(20) },
      { reason: "too short" },
      { category: "embarrassing" },
      { step_up_authenticated_at: -1 },
      { note: "extra" },
      { target_kind: "sponsor" },
    ])
      expect(AdminContentRemovalRequestSchema.safeParse({ ...valid, ...change }).success).toBe(
        false,
      );
  });

  test("everything that can be hidden can be removed, under the same name", () => {
    const hidden: string[] = MODERATION_CONTROL_TARGETS.map(({ kind }) => kind);
    const removable: string[] = CONTENT_REMOVAL_TARGETS.map(({ kind }) => kind);
    expect(removable).toEqual([...hidden, "event"]);
    for (const [kind, name] of [
      ["problem", "P-4"],
      ["claim", "P-4/C-3"],
      ["review", "P-4/R-7"],
    ] as const) {
      const same = parseModerationControlTarget(kind, name);
      expect(same).toBeDefined();
      expect(parseContentRemovalTarget(kind, name)).toEqual({
        problemId: "P-4",
        targetKind: kind,
        objectId: kind === "problem" ? null : (same?.targetRef ?? "missing"),
      });
    }
  });

  test("a version is named only where a text has versions", () => {
    expect(parseContentRemovalTarget("claim", "P-4/C-3@2")).toEqual({
      problemId: "P-4",
      targetKind: "claim",
      objectId: "C-3",
      version: 2,
    });
    expect(parseContentRemovalTarget("problem", "P-4@1")).toEqual({
      problemId: "P-4",
      targetKind: "problem",
      objectId: null,
      version: 1,
    });
    expect(parseContentRemovalTarget("event", "P-4/#17")).toEqual({
      problemId: "P-4",
      targetKind: "event",
      objectId: null,
      seq: 17,
    });
    for (const [kind, name] of [
      ["review", "P-4/R-7@1"],
      ["claim", "P-4/C-3@0"],
      ["claim", "P-4/C-3@02"],
      ["claim", "P-4/C-3@"],
      ["claim", "P-4/C-3@2\n"],
      ["claim", "P-4/C-3@9999999999999999"],
      ["claim", "P-4"],
      ["event", "P-4/17"],
      ["event", "P-4/#0"],
      ["event", "P-4/#17/x"],
      ["event", "/#17"],
      ["event", "#17"],
      ["sponsor", "P-4/C-3"],
    ] as const)
      expect(parseContentRemovalTarget(kind, name)).toBeUndefined();
  });
});
