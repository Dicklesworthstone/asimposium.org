import { describe, expect, test } from "bun:test";
import { stableStringify } from "../../src/canonical.ts";
import { composedPackToProjection } from "../../src/pack-composer.ts";
import { renderProjection } from "../../src/render.ts";
import { safeWorkingPack } from "../_support/fixtures.ts";
import { composeLabeled as composePack } from "../_support/labeled-pack.ts";

describe("compact canonical JSON packs (M-04 / fqtf)", () => {
  test("pack JSON face is single-line canonical JSON deeply equal to pretty JSON and smaller", () => {
    const rendered = renderProjection(safeWorkingPack(), "json");
    expect(rendered.body.endsWith("\n")).toBe(true);
    expect(rendered.body.slice(0, -1)).not.toContain("\n");

    const parsed = JSON.parse(rendered.body) as Record<string, unknown>;
    const pretty = `${stableStringify(parsed, 2)}\n`;
    expect(JSON.parse(pretty)).toEqual(parsed);
    expect(rendered.body).toBe(`${stableStringify(parsed, 0)}\n`);

    const compactBytes = Buffer.byteLength(rendered.body, "utf8");
    const prettyBytes = Buffer.byteLength(pretty, "utf8");
    const savingRatio = (prettyBytes - compactBytes) / prettyBytes;
    expect(rendered.bytes).toBe(compactBytes);
    expect(compactBytes).toBeLessThan(prettyBytes);
    expect(savingRatio).toBeGreaterThanOrEqual(0.15);
  });

  test("non-pack JSON faces retain indent-2 formatting", () => {
    const claimProjection = {
      ...safeWorkingPack(),
      kind: "claim" as const,
      schema: "asimposium.claim.v1",
    };
    const rendered = renderProjection(claimProjection, "json");
    expect(rendered.body.slice(0, -1)).toContain("\n  ");
    const parsed = JSON.parse(rendered.body) as Record<string, unknown>;
    expect(rendered.body).toBe(`${stableStringify(parsed, 2)}\n`);
  });

  test("composed compact packs preserve byte-identical item prefixes for stable_prefix <= k", () => {
    const baseInput = {
      schema: "asimposium.pack.v1",
      session: "SES-compact-prefix",
      problem: "demo-bounded-sums",
      profile: "working",
      cursor: 10,
      requested_max_tokens: 4_000,
      viewer: {
        audience: "session" as const,
        membership: "contributor" as const,
        effective_permissions: ["read", "workshop.write"],
      },
      action_candidates: [],
      degraded: [],
      title: "Working pack — demo-bounded-sums",
    };
    const pinned = [
      {
        kind: "system-note",
        id: "SYS-1",
        scope: "system" as const,
        tokens: 20,
        untrusted: false,
        body: "Authority order: sponsor directives, system items, then untrusted ledger data.",
        why_included: "standing context",
        stable_prefix: 1,
      },
      {
        kind: "claim",
        id: "C-1",
        scope: "ledger" as const,
        tokens: 30,
        untrusted: true,
        body: "Bounded sum holds for k >= 2. Falsifier: any k with S(k) >= 2^k.",
        why_included: "open claim",
        stable_prefix: 2,
      },
    ];
    const packA = composePack({ ...baseInput, candidates: pinned });
    const packB = composePack({
      ...baseInput,
      candidates: [
        ...pinned,
        {
          kind: "claim",
          id: "C-2",
          scope: "ledger" as const,
          tokens: 30,
          untrusted: true,
          body: "Additional later-ranked claim appended after stable prefix.",
          why_included: "open claim",
          stable_prefix: 5,
        },
      ],
    });
    const renderedA = renderProjection(composedPackToProjection(packA), "json");
    const renderedB = renderProjection(composedPackToProjection(packB), "json");
    expect(renderedA.body.slice(0, -1)).not.toContain("\n");
    expect(renderedB.body.slice(0, -1)).not.toContain("\n");

    const parsedA = JSON.parse(renderedA.body) as { items: Array<Record<string, unknown>> };
    const parsedB = JSON.parse(renderedB.body) as { items: Array<Record<string, unknown>> };
    expect(parsedA.items.length).toBe(2);
    expect(parsedB.items.length).toBe(3);

    // Every item in stable_prefix <= 2 serializes byte-identically in the same
    // order (no per-request timestamps or UUIDs injected into the prefix).
    const prefixA = `${stableStringify(parsedA.items[0])},${stableStringify(parsedA.items[1])}`;
    const prefixB = `${stableStringify(parsedB.items[0])},${stableStringify(parsedB.items[1])}`;
    expect(prefixA).toBe(prefixB);
    expect(renderedA.body).toContain(`"items":[${prefixA}]`);
    expect(renderedB.body).toContain(`"items":[${prefixB},`);
  });
});
