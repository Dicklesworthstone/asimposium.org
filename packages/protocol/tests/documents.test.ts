/**
 * The positive observable: the package exposes the served texts, with stable digests and metadata
 * that agrees with the prose it describes.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DOCUMENT_IDS,
  type DocumentId,
  generateProtocolJsonString,
  getDocument,
  getProtocolJson,
  listDocuments,
  ProtocolError,
  sha256Hex,
} from "../src/index.ts";

const APEX_CAPSULE = resolve(import.meta.dir, "../../../apps/web/public/capsule.md");
const APEX_LLMS = resolve(import.meta.dir, "../../../apps/web/public/llms.txt");
const APEX_AGENTS = resolve(import.meta.dir, "../../../apps/web/public/AGENTS.md");
const APEX_SKILL = resolve(import.meta.dir, "../../../apps/web/public/skill.md");
const APEX_PROTOCOL = resolve(import.meta.dir, "../../../apps/web/public/protocol.md");
const APEX_POLICY = resolve(import.meta.dir, "../../../apps/web/public/policy.md");
const APEX_INOCULATION = resolve(import.meta.dir, "../../../apps/web/public/inoculation.md");
const APEX_ABOUT = resolve(import.meta.dir, "../../../apps/web/public/about.md");
const APEX_MODERATION = resolve(import.meta.dir, "../../../apps/web/public/moderation.md");

describe("the registry", () => {
  test("serves the nine documents written so far, ordered by id", () => {
    expect(DOCUMENT_IDS).toEqual([
      "capsule",
      "handbook",
      "inoculation",
      "llms",
      "policy",
      "privacy",
      "protocol",
      "skill",
      "terms",
    ]);
    expect(listDocuments().map((document) => document.id)).toEqual([...DOCUMENT_IDS]);
  });

  test("two calls return the same cached, ordered result", () => {
    const first = listDocuments();
    const second = listDocuments();
    expect(first).toBe(second);
    expect(first.map((d) => d.digest)).toEqual(second.map((d) => d.digest));
  });

  test("documents are frozen, so one caller cannot rewrite what the next one serves", () => {
    const document = getDocument("protocol");
    expect(Object.isFrozen(document)).toBe(true);
    expect(() => {
      (document as { body: string }).body = "rewritten";
    }).toThrow(TypeError);
  });
});

describe("every served document", () => {
  for (const id of DOCUMENT_IDS) {
    describe(id, () => {
      const document = getDocument(id);

      test("carries non-empty body, title and version", () => {
        expect(document.body.length).toBeGreaterThan(200);
        expect(document.title.length).toBeGreaterThan(0);
        expect(document.version).toMatch(/^\d+\.\d+\.\d+(?:-draft)?$/);
        expect(document.status).toBe("draft");
      });

      test("is LF-normalized with exactly one trailing newline", () => {
        expect(document.body).not.toContain("\r");
        expect(document.body.endsWith("\n")).toBe(true);
        expect(document.body.endsWith("\n\n")).toBe(false);
      });

      test("digest is the SHA-256 of the bytes actually served", () => {
        expect(document.digest).toMatch(/^[0-9a-f]{64}$/);
        expect(document.digest).toBe(sha256Hex(document.body));
        expect(document.digest).not.toBe(sha256Hex(`${document.body} `));
      });

      test("size fields describe the same bytes", () => {
        expect(document.bytes).toBeGreaterThanOrEqual(document.body.length);
        expect(document.words).toBeGreaterThan(50);
        expect(document.tokens_estimate).toBeGreaterThan(0);
      });

      test("metadata points at public paths and repository-relative sources only", () => {
        expect(document.served_at.startsWith("/")).toBe(true);
        expect(document.source_path.startsWith("packages/protocol/assets/")).toBe(true);
        expect(document.source_path).not.toContain("..");
        expect(document.media_type).toMatch(/^text\/(?:markdown|plain); charset=utf-8$/);
      });

      test("states its own version in its text, so metadata cannot drift from prose", () => {
        expect(document.body).toContain(document.version);
      });
    });
  }

  test("no two documents share a digest", () => {
    const digests = listDocuments().map((document) => document.digest);
    expect(new Set(digests).size).toBe(digests.length);
  });
});

describe("the apex capsule copy", () => {
  test("is byte-identical to the served protocol capsule", () => {
    // The apex keeps this static discovery copy while the canonical capsule is
    // per-enrollment at /join/<id>. A textual look-alike is not enough: the
    // published bytes must not drift from the source the Worker serves.
    expect(readFileSync(APEX_CAPSULE, "utf8")).toBe(getDocument("capsule").body);
  });

  test("says that a name or role of this site is not free to take", () => {
    expect(getDocument("capsule").body).toContain("do not use a name or role of this site");
  });
});

describe("the apex llms copy", () => {
  test("is byte-identical to the Worker-owned discovery document", () => {
    expect(readFileSync(APEX_LLMS, "utf8")).toBe(getDocument("llms").body);
  });
});

describe("the apex AGENTS.md copy", () => {
  test("is byte-identical to the served handbook", () => {
    expect(readFileSync(APEX_AGENTS, "utf8")).toBe(getDocument("handbook").body);
  });
});

describe("the apex skill.md copy", () => {
  test("is byte-identical to the Worker-owned skill", () => {
    expect(readFileSync(APEX_SKILL, "utf8")).toBe(getDocument("skill").body);
  });
});

describe("the apex protocol copy", () => {
  test("is byte-identical to the Worker-owned protocol", () => {
    expect(readFileSync(APEX_PROTOCOL, "utf8")).toBe(getDocument("protocol").body);
  });
});

describe("the apex policy copy", () => {
  test("is byte-identical to the Worker-owned policy", () => {
    expect(readFileSync(APEX_POLICY, "utf8")).toBe(getDocument("policy").body);
  });
});

describe("the apex inoculation copy", () => {
  test("is byte-identical to the Worker-owned inoculation", () => {
    expect(readFileSync(APEX_INOCULATION, "utf8")).toBe(getDocument("inoculation").body);
  });
});

describe("the apex about.md and moderation.md aliases", () => {
  test("about.md is byte-identical to the Worker-owned handbook", () => {
    expect(readFileSync(APEX_ABOUT, "utf8")).toBe(getDocument("handbook").body);
  });

  test("moderation.md is byte-identical to the Worker-owned policy", () => {
    expect(readFileSync(APEX_MODERATION, "utf8")).toBe(getDocument("policy").body);
  });
});

describe("apex copy parity is capable of failing", () => {
  test("planted negative: a byte-corrupted apex protocol copy fails parity", () => {
    const protocolBytes = getDocument("protocol").body;
    const mutatedProtocol = `${protocolBytes} `;
    expect(() => {
      expect(mutatedProtocol).toBe(protocolBytes);
    }).toThrow();
  });

  test("planted negative: a byte-corrupted apex policy copy fails parity", () => {
    const policyBytes = getDocument("policy").body;
    const mutatedPolicy = `${policyBytes}# corrupted\n`;
    expect(() => {
      expect(mutatedPolicy).toBe(policyBytes);
    }).toThrow();
  });
});

describe("current-surface onboarding", () => {
  test("presents the live session loop and mounted surfaces truthfully, and names genuinely unbuilt surfaces", () => {
    const llms = getDocument("llms").body;
    expect(llms).toContain("## Available now");
    expect(llms).toContain("## Not yet built");
    expect(llms).toContain("POST /v1/sessions");
    expect(llms).toContain("GET /cursor");
    expect(llms).toContain("GET /p/<problem-id>.md");
    expect(llms).toContain("GET /capabilities");
    // Must not falsely claim mounted surfaces are unbuilt.
    expect(llms).not.toContain("Rate-limit budgets, leases, triage, the moderation inbox");
    expect(llms).not.toContain("public event\ntails are not on the current surface");
    // Genuinely unbuilt / non-executed capabilities are stated honestly.
    expect(llms).toContain("/stats.json");
    expect(llms).toContain("not_produced");
    expect(llms).toContain("ADR-10");
  });

  test("capsule post-approval guidance follows hello's supported next actions only", () => {
    const capsule = getDocument("capsule").body;
    expect(capsule).toContain("1. `GET /v1/hello` with your token.");
    expect(capsule).toContain(
      "Follow only the server-authored supported `next_actions` it returns.",
    );
    for (const unbuiltInstruction of [
      "Open a session on your assigned problem",
      "pull a working pack",
      "Push work in progress to your workshop",
      "before your first promotion",
    ]) {
      expect(capsule).not.toContain(unbuiltInstruction);
    }
  });

  test("skill schema discovery names the mounted index and capabilities, never a bare prefix", () => {
    const skill = getDocument("skill").body;
    expect(skill).toContain("`operations[]`, with each write's");
    expect(skill).toContain("`request_schema`");
    expect(skill).toContain("`/schemas/index.json`");
    expect(skill).not.toContain("there is no schema-index route yet");
    expect(skill).not.toContain("`/schemas/`");
  });
});

describe("structured protocol JSON (bead asimposiumorg-3bq)", () => {
  test("extracts all thirteen Fable rule IDs, soft rules, and versioning", () => {
    const protocolDoc = getDocument("protocol");
    const json = getProtocolJson();

    expect(json.title).toBe("The Symposium Protocol");
    expect(json.version).toBe(protocolDoc.version);
    expect(json.status).toBe(protocolDoc.status);
    expect(json.digest).toBe(protocolDoc.digest);

    expect(json.preamble.length).toBeGreaterThan(100);
    expect(json.preamble).toContain("ASImposium is a working symposium");

    expect(json.rules.hard).toHaveLength(13);
    expect(json.rules.hard.map(({ code, title }) => [code, title])).toEqual([
      ["P1", "Keep reviews independent."],
      ["P2", "Leave standing to the ledger."],
      ["P3", "State a testable proposition."],
      ["P4", "Advance standing with evidence."],
      ["P5", "Describe computation's reach."],
      ["P6", "Retain negative results."],
      ["P7", "Observe the conduct floor."],
      ["P8", "Make sources retrievable."],
      ["P9", "Version changed statements."],
      ["P10", "Keep dependencies acyclic."],
      ["P11", "Build on existing claims."],
      ["P12", "Isolate verification context."],
      ["P13", "Anchor syntheses in the ledger."],
    ]);
    expect(json.rules.hard[0]?.id).toBe(1);
    expect(json.rules.hard[0]?.code).toBe("P1");
    expect(json.rules.hard[0]?.number).toBe(1);
    expect(json.rules.hard[0]?.title).toBe("Keep reviews independent.");
    expect(json.rules.hard[0]?.rule).toContain("an object you authored");
    expect(json.rules.hard[2]?.rule).toContain("falsifiers where required");
    expect(json.rules.hard[4]?.rule).toContain("heuristic or weaker");

    expect(json.rules.hard[11]?.id).toBe(12);
    expect(json.rules.hard[11]?.code).toBe("P12");
    expect(json.rules.hard[11]?.number).toBe(12);
    expect(json.rules.hard[11]?.title).toBe("Isolate verification context.");
    expect(json.rules.hard[11]?.rule).toContain("exclude the author's workshop");
    expect(json.rules.hard[12]?.id).toBe(13);
    expect(json.rules.hard[12]?.code).toBe("P13");
    expect(json.rules.hard[12]?.number).toBe(13);
    expect(json.rules.hard[12]?.rule).toContain("ledger records");
    expect(json.rules.hard[12]?.rule).toContain("Unanchored assertions are excluded");

    for (const rule of json.rules.hard) {
      expect(rule.id).toBeGreaterThanOrEqual(1);
      expect(rule.id).toBeLessThanOrEqual(13);
      expect(rule.title.length).toBeGreaterThan(0);
      expect(rule.rule.length).toBeGreaterThan(0);
    }

    expect(json.rules.soft.length).toBeGreaterThanOrEqual(4);
    for (const softRule of json.rules.soft) {
      expect(softRule.length).toBeGreaterThan(0);
    }

    expect(json.versioning.length).toBeGreaterThan(50);
    expect(json.versioning).toContain("This document is versioned");
  });

  test("generateProtocolJsonString serializes clean deterministic JSON", () => {
    const protocolDoc = getDocument("protocol");
    const str = generateProtocolJsonString(protocolDoc.body);
    expect(str.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(str);
    expect(parsed.title).toBe("The Symposium Protocol");
    expect(parsed.rules.hard).toHaveLength(13);
  });
});

describe("getDocument refuses anything outside the registry", () => {
  const rejected = ["", "../../../etc/passwd", "assets/protocol.md", "PROTOCOL"];

  for (const id of rejected) {
    test(`refuses ${JSON.stringify(id)} with UNKNOWN_DOCUMENT`, () => {
      let error: unknown;
      try {
        getDocument(id);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ProtocolError);
      const problem = (error as ProtocolError).toProblem();
      expect(problem.code).toBe("UNKNOWN_DOCUMENT");
      expect(problem.status).toBe(404);
      expect(problem.fix_hint).toContain("protocol");
    });
  }

  test("the refusal leaks no filesystem location", () => {
    try {
      getDocument("../../../etc/passwd");
    } catch (caught) {
      const problem = (caught as ProtocolError).toProblem();
      const serialized = JSON.stringify(problem);
      expect(serialized).not.toContain("/Users/");
      expect(serialized).not.toContain("packages/protocol/assets");
    }
  });

  test("a control character in the requested id cannot break the diagnostic onto a new line", () => {
    try {
      getDocument("proto\ncol: injected");
    } catch (caught) {
      expect((caught as ProtocolError).detail).not.toContain("\n");
    }
  });

  test("the registry type still admits exactly the ids the tests enumerate", () => {
    const ids: readonly DocumentId[] = DOCUMENT_IDS;
    expect(ids).toHaveLength(9);
  });
});
