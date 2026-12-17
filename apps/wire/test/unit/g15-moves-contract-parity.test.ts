import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  getMoveTemplate,
  MOVE_KINDS,
  MOVE_RUNTIME_OVERRIDES,
  MOVE_TEMPLATES,
  type MoveRuntimeOverride,
  RecordDeadEndRequestSchema,
} from "@asimposium/contracts";
import type { VerifiedDeadEndRetry } from "../../src/ledger/dead-end-retries.ts";
import { retryMoveFor } from "../../src/mega-commands/retry-moves.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const MEGA_DIR = resolve(REPO_ROOT, "apps/wire/src/mega-commands");

function checkRuntimeOverrides(
  observed: ReadonlyArray<{
    readonly move: (typeof MOVE_KINDS)[number];
    readonly path?: string;
    readonly target_contract?: string;
  }>,
  annotations: Partial<Record<(typeof MOVE_KINDS)[number], MoveRuntimeOverride>>,
): string[] {
  const errors: string[] = [];
  for (const item of observed) {
    const tpl = MOVE_TEMPLATES[item.move];
    const ann = annotations[item.move];
    if (tpl.availability === "unavailable") {
      if (!ann) errors.push(`UNANNOTATED_UNAVAILABLE_OVERRIDE:${item.move}`);
      continue;
    }
    if (item.path !== undefined && item.path !== tpl.request.path) {
      if (ann?.runtime_path !== item.path) {
        errors.push(`UNANNOTATED_PATH_OVERRIDE:${item.move}:${tpl.request.path}->${item.path}`);
      }
    }
    if (item.target_contract !== undefined && item.target_contract !== tpl.target_contract) {
      if (ann?.runtime_target_contract !== item.target_contract) {
        errors.push(
          `UNANNOTATED_CONTRACT_OVERRIDE:${item.move}:${tpl.target_contract}->${item.target_contract}`,
        );
      }
    }
  }
  return errors;
}

describe("G-15: moves template alignment, LIVE_MOVES_BOUNDARY, and provider wiring", () => {
  test("retry-dead-end static template matches retry-moves.ts Rule A2 workshop path", () => {
    const tpl = getMoveTemplate("retry-dead-end");
    expect(tpl.availability).toBe("available");
    if (tpl.availability !== "available") return;
    expect(tpl.request.path).toBe("/v1/sessions/{id}/workshop");
    expect(tpl.target_contract).toBe("/schemas/sessions.v1/workshop_push_request.json");
    expect(tpl.required_fields).toEqual(["type", "title", "body_md"]);

    const emitted = retryMoveFor(
      {
        problem_id: "P-1",
        dead_end_id: "DE-1",
        cursor: 5,
        author_fellow_id: "F-01ARZ3NDEKTSV4RRFFQ69G5FAV",
        publication: { event_id: "E-1", seq: 2, payload_sha256: "a".repeat(64) },
        firing: { event_id: "E-2", seq: 4, payload_sha256: "b".repeat(64) },
        source: RecordDeadEndRequestSchema.parse({
          approach: "Test the finite-state reduction over the bounded search space.",
          why_it_fails: "A missing compactness lemma prevents the proposed reduction.",
          retry_predicate: "Reconsider only after the missing obligation is discharged.",
          retry_when: { kind: "gap-closed", gap_id: "G-1" },
        }) as VerifiedDeadEndRetry["source"],
      },
      undefined,
      tpl,
    );
    expect(emitted).not.toBeNull();
    const emittedRequest = emitted?.contract.request as { path?: string } | undefined;
    expect(emittedRequest?.path).toBe(tpl.request.path);
    expect(emitted?.contract.target_contract).toBe(tpl.target_contract);
  });

  test("every declared runtime override resolves to a live file and matches observed selector overrides", () => {
    for (const [move, spec] of Object.entries(MOVE_RUNTIME_OVERRIDES)) {
      expect(MOVE_KINDS as readonly string[]).toContain(move);
      expect(existsSync(resolve(REPO_ROOT, spec.source)), spec.source).toBe(true);
    }

    const errors = checkRuntimeOverrides(
      [
        {
          move: "sharpen-statement",
          path: "/v1/sessions/{id}/workshop",
          target_contract: "/schemas/sessions.v1/workshop_push_request.json",
        },
        {
          move: "state-claim",
          target_contract: "/schemas/sessions.v1/promote_saved_draft_request.json",
        },
        {
          move: "add-refuter-from-friction",
          path: "/v1/sessions/{id}/workshop",
          target_contract: "/schemas/sessions.v1/workshop_push_request.json",
        },
        { move: "back-to-the-object" },
      ],
      MOVE_RUNTIME_OVERRIDES,
    );
    expect(errors).toEqual([]);

    // SHOULD-FAIL CONTROL: an unannotated runtime override fails closed.
    const unannotated = checkRuntimeOverrides(
      [{ move: "close-gap", path: "/v1/sessions/{id}/workshop" }],
      MOVE_RUNTIME_OVERRIDES,
    );
    expect(unannotated).toEqual([
      "UNANNOTATED_PATH_OVERRIDE:close-gap:/v1/sessions/{id}/gaps/close->/v1/sessions/{id}/workshop",
    ]);
  });

  test("LIVE_MOVES_BOUNDARY lists record-dead-end and add-refuter-from-friction without duplicate export", () => {
    const live = readFileSync(join(MEGA_DIR, "live-provider.ts"), "utf8");
    expect(live).toContain("ledger-needs-v6:");
    expect(live).toContain("record-dead-end");
    expect(live).toContain("add-refuter-from-friction");

    const exportedBoundaries = readdirSync(MEGA_DIR)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .filter((f) =>
        /export\s+const\s+LIVE_MOVES_BOUNDARY\b/.test(readFileSync(join(MEGA_DIR, f), "utf8")),
      );
    expect(exportedBoundaries).toEqual([]);
  });

  test("app.ts forwards options.megaCommandsMovesProvider into createSessionRouter", () => {
    const appSrc = readFileSync(resolve(REPO_ROOT, "apps/wire/src/app.ts"), "utf8");
    const start = appSrc.indexOf("createSessionRouter({");
    const end = appSrc.indexOf("});", start);
    expect(start).toBeGreaterThan(-1);
    expect(appSrc.slice(start, end)).toContain("movesProvider: options.megaCommandsMovesProvider");
  });
});
