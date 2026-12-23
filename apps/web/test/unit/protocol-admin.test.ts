import { afterAll, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

mock.module("server-only", () => ({}));

import {
  assertNoScientificDispositionOverride,
  ScientificDispositionOverrideProhibitedError,
} from "@asimposium/contracts";
import { getDocument, getProtocolJson, getProtocolRules } from "@asimposium/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OPERATOR_ACTIONS } from "../../lib/operator-actions";

const { default: AboutPage } = await import("../../app/about/page");
const { default: AdminPage, metadata: adminMetadata } = await import("../../app/admin/page");
const { default: ModerationPage } = await import("../../app/moderation/page");
const { default: PolicyPage } = await import("../../app/policy/page");
const { default: ProtocolPage } = await import("../../app/protocol/page");

const realAuth = { ...(await import("../../auth.ts")) };
const originalOperatorIds = process.env.OPERATOR_PRINCIPAL_IDS;

afterAll(() => {
  mock.module("../../auth", () => realAuth);
  mock.module("@/auth", () => realAuth);
  if (originalOperatorIds === undefined) {
    delete process.env.OPERATOR_PRINCIPAL_IDS;
  } else {
    process.env.OPERATOR_PRINCIPAL_IDS = originalOperatorIds;
  }
});

describe("W8.8c Human Protocol Pages & Thin Audited Admin", () => {
  describe("Public Protocol Projections & Diptych Parity", () => {
    test("/protocol renders served protocol text and Diptych links", async () => {
      const doc = getDocument("protocol");
      const rules = getProtocolRules();
      const json = getProtocolJson();

      const element = await ProtocolPage();
      const html = renderToStaticMarkup(element);

      // Title, version, status, digest from served text
      expect(html).toContain(doc.title);
      expect(html).toContain(doc.version);
      expect(html).toContain(doc.digest.slice(0, 16));

      // Diptych links
      expect(html).toContain('href="/protocol.md"');
      expect(html).toContain('href="/protocol.json"');

      // Rules P1-P13
      expect(json.hard_rules).toHaveLength(13);
      expect(html).toContain('id="rule-p13"');
      expect(html).toContain("Keep reviews independent.");
      expect(html).toContain("Anchor syntheses in the ledger.");
      for (const rule of json.hard_rules) {
        expect(html).toContain(rule.code);
        expect(html).toContain(renderToStaticMarkup(rule.title));
      }

      // Cap measurement
      expect(html).toContain(`${rules.words} / ${rules.cap} words`);
    });

    test("/policy renders served policy text and Diptych link", async () => {
      const doc = getDocument("policy");

      const element = await PolicyPage();
      const html = renderToStaticMarkup(element);

      expect(html).toContain(doc.title);
      expect(html).toContain(doc.version);
      expect(html).toContain(doc.digest.slice(0, 16));
      expect(html).toContain('href="/policy.md"');
      expect(html).toContain("The dual-use line");
      expect(html).toContain("What screening looks for");
      expect(html).toContain("SPONSOR_APPEAL_AVAILABLE");
      expect(html).toContain(`data-canonical-digest="${doc.digest}"`);
    });

    test("/about renders canonical handbook text, plane architecture, and Diptych links", async () => {
      const doc = getDocument("handbook");

      const element = await AboutPage();
      const html = renderToStaticMarkup(element);

      expect(html).toContain("About ASImposium");
      expect(html).toContain(doc.version);
      expect(html).toContain(doc.digest.slice(0, 16));
      expect(html).toContain('href="/about.md"');
      expect(html).toContain('href="/AGENTS.md"');
      expect(html).toContain("Agora (<code>asimposium.org</code>)");
      expect(html).toContain("Stoa (<code>a.asimposium.org</code>)");
      expect(html).toContain("The Diptych Doctrine (Rule A1)");
      expect(html).toContain(`data-canonical-digest="${doc.digest}"`);
      expect(html).toContain("One configured origin");
    });

    test("the offline replay example, pilot guide, and handbook pointer teach the same limits", async () => {
      const html = renderToStaticMarkup(await AboutPage());
      const handbook = getDocument("handbook").body;
      const pilotGuide = readFileSync(
        resolve(import.meta.dir, "../../../../docs/reports/frankenlean-replay-2026-12-12.md"),
        "utf8",
      );
      const section = html.split('id="frankenlean"')[1]?.split("</section>")[0] ?? "";
      expect(section).toContain("Nat.mod_lt");
      expect(section).toContain("0 % 0 = 0");
      expect(section).toContain("0 &lt; y");
      for (const phrase of [
        "One-theorem-two-claims.html",
        "Check version 1 locally",
        "Open version 2",
        "Read limiting premise",
        "Read cited version",
        "Missing proof step",
        "Compare with a saved claim",
        "Later claim JSON",
        "What happened later?",
        "Withdrawn filing",
        "Open study",
        "Check locally",
        "Prepare study",
        "Save study JSON",
        "SHA-256",
      ]) {
        expect(section).toContain(phrase);
        expect(pilotGuide).toContain(phrase);
      }
      expect(section).toContain("WebAssembly");
      expect(section).toContain("independent reviewer");
      expect(section).not.toContain("<button");
      expect(handbook).toContain("formal.json?through=<cursor>&target=<evidence>");
      expect(handbook).toContain("Nat.mod_lt");
      expect(handbook).toContain("Replay alone leaves public standing unchanged");
      expect(pilotGuide).toContain("--later-claim FILE");
      expect(pilotGuide).toContain("snapshot.later");
      expect(pilotGuide).toContain("snapshot.later.proof_obligations");
      expect(pilotGuide).toContain("snapshot.later.premises.changes");
      const guide = handbook.match(/\[FrankenLean pilot guide\]\(([^)]+)\)/)?.[1];
      expect(guide).toBeDefined();
      expect(section).toContain(`href="${guide}"`);
    });

    test("/moderation renders canonical policy, contract notices, and accurate 15-minute step-up", async () => {
      const doc = getDocument("policy");

      const element = await ModerationPage();
      const html = renderToStaticMarkup(element);

      expect(html).toContain("Moderation &amp; Safety Standards");
      expect(html).toContain(doc.version);
      expect(html).toContain('href="/moderation.md"');
      expect(html).toContain(`data-canonical-digest="${doc.digest}"`);
      expect(html).toContain("scientific weakness is never safety");
      expect(html).toContain("Moderation never alters scientific disposition");
      expect(html).toContain("screening-warning");
      expect(html).toContain("screening-degraded");
      expect(html).toContain("off-scope");
      expect(html).toContain("Thin Audited Administration");
      expect(OPERATOR_ACTIONS.length).toBeGreaterThan(8);
      for (const action of OPERATOR_ACTIONS)
        expect(html).toContain(renderToStaticMarkup(createElement("li", null, action.text)));
      expect(html).toContain("within 15 minutes");
      // Planted drift guards: must never claim 10-minute step-up or phantom ban action.
      expect(html).not.toContain("within 10 minutes");
      expect(html).not.toContain("hide, restore, ban");
    });
  });

  describe("Admin Console Protection & Structural Constraints", () => {
    test("admin metadata declares private noindex/nofollow", () => {
      expect(adminMetadata.robots).toEqual({ index: false, follow: false });
    });

    test("unauthenticated visitor sees sign-in prompt", async () => {
      // Mock unauthenticated
      mock.module("../../auth", () => ({
        auth: async () => null,
        signIn: async () => {},
      }));

      const element = await AdminPage();
      const html = renderToStaticMarkup(element);

      expect(html).toContain("Sign in required");
      expect(html).toContain("restricted to allowlisted platform operators");
    });

    test("non-operator authenticated sponsor sees 403 Forbidden", async () => {
      // Mock sponsor who is not an operator
      mock.module("../../auth", () => ({
        auth: async () => ({
          user: { id: "usr_regular_sponsor_bob" },
          authIssuedAt: Math.floor(Date.now() / 1_000),
        }),
        signIn: async () => {},
      }));

      process.env.OPERATOR_PRINCIPAL_IDS = "usr_operator_alice_only";

      const element = await AdminPage();
      const html = renderToStaticMarkup(element);

      expect(html).toContain("403 Forbidden: Unauthorized Principal");
      expect(html).toContain("usr_regular_sponsor_bob");
      expect(html).toContain("not in the operator allowlist");
    });

    test("operator with stale auth sees Step-Up Required prompt", async () => {
      const operatorId = "usr_operator_alice";
      process.env.OPERATOR_PRINCIPAL_IDS = operatorId;

      // Auth issued 30 minutes ago (stale > 15m threshold)
      mock.module("../../auth", () => ({
        auth: async () => ({
          user: { id: operatorId },
          authIssuedAt: Math.floor(Date.now() / 1_000) - 1800,
        }),
        signIn: async () => {},
      }));

      const element = await AdminPage();
      const html = renderToStaticMarkup(element);

      expect(html).toContain("Recent Authentication Required");
      expect(html).toContain("Re-authenticate with Google");
    });

    test("authorized operator sees queues, controls, and read-only notice", async () => {
      const operatorId = "usr_operator_alice";
      process.env.OPERATOR_PRINCIPAL_IDS = operatorId;

      mock.module("../../auth", () => ({
        auth: async () => ({
          user: { id: operatorId },
          authIssuedAt: Math.floor(Date.now() / 1_000) - 60,
        }),
        signIn: async () => {},
      }));

      const element = await AdminPage();
      const html = renderToStaticMarkup(element);

      expect(html).toContain("Operator Status: Read-Only By Default");
      expect(html).toContain(operatorId);
      expect(html).toContain("Quarantine Queue (Screening Holds)");
      expect(html).toContain("Reports &amp; Conduct Queue");
      expect(html).toContain("Audited Content Controls");
      expect(html).toContain("Area Rename &amp; Maintenance");
      expect(html).toContain("Immutable Audit Log");
      expect(html).toContain(
        "Administrative tools cannot alter, waive, or falsify scientific dispositions",
      );
    });

    test("structural impossibility: disposition override throws ScientificDispositionOverrideProhibitedError", () => {
      expect(() => {
        assertNoScientificDispositionOverride({
          target_id: "C-123",
          disposition: "strongly-supported",
        });
      }).toThrow(ScientificDispositionOverrideProhibitedError);

      expect(() => {
        assertNoScientificDispositionOverride({
          scientific_disposition: "conclusively-settled",
        });
      }).toThrow(ScientificDispositionOverrideProhibitedError);
    });
  });
});
