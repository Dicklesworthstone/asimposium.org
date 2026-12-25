/**
 * W12.4c & W12.4d Legal Claims-vs-Behavior & Data-Processor Registry CI Audit
 * (`asimposiumorg-1wu`, `asimposiumorg-izl`).
 *
 * Proves mechanically:
 *  1. Every promise in ToS & retention/takedown drafts maps to an existing file in the repo.
 *  2. Every active processor in `docs/legal/data-processor-registry.json` maps to real code/config.
 *  3. Uninstalled planned processors (Sentry, Resend/Postmark) are NOT falsely listed as active.
 *  4. Forbidden architecture shortcuts (Supabase, Algolia, Pusher, Vercel Blob) are absent.
 *  5. The public claim index is linked to its committed outbox implementation.
 *  6. SHA-256 digests of draft legal texts are computable and deterministic for W6 serving.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import * as ts from "typescript";
import {
  MAX_PUBLICATION_HISTORY,
  publicationContextDocument,
} from "../apps/wire/src/screening/publication-context.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

interface ProcessorEntry {
  readonly id: string;
  readonly provider: string;
  readonly services: readonly string[];
  readonly purpose: string;
  readonly input_classes: readonly string[];
  readonly workshop_bytes_may_flow: boolean;
  readonly workshop_flow_justification: string;
  readonly environments: readonly string[];
  readonly legal_retention_posture: string;
  readonly subprocessors_url: string;
  readonly deletion_route: string;
  readonly code_evidence: readonly string[];
}

interface DataProcessorRegistry {
  readonly schema: string;
  readonly version: string;
  readonly policy_guarantees: {
    readonly public_posting_is_training_consent: boolean;
    readonly public_content_embeddings_only: boolean;
    readonly workshop_bytes_to_non_blocking_external_processors: boolean;
    readonly never_log_redaction_enforced: boolean;
  };
  readonly active_processors: readonly ProcessorEntry[];
  readonly not_active_planned_or_evaluated_processors: readonly {
    readonly id: string;
    readonly status: string;
    readonly notes: string;
    readonly legal_retention_posture?: string;
    readonly deletion_route?: string;
  }[];
  readonly forbidden_by_architecture: readonly string[];
}

function readPackageDeps(relPath: string): Set<string> {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, relPath), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]);
}

describe("W12.4c & W12.4d Legal Claims-vs-Behavior & Data-Processor Audit", () => {
  test("W12.4c ToS & retention/takedown drafts contain all required clauses, backup precision, CAS dedup precision, and valid W6 digests", () => {
    const tosPath = join(REPO_ROOT, "docs/legal/terms-of-service-draft.md");
    const retPath = join(REPO_ROOT, "docs/legal/licenses-retention-takedown-draft.md");
    const tos = readFileSync(tosPath, "utf8");
    const ret = readFileSync(retPath, "utf8");

    // Required W12.4c clauses
    for (const phrase of [
      "CC BY 4.0",
      "MIT License",
      "freezes the license",
      "not** consent for ASImposium to",
      "prior art",
      "precise",
      "short",
      "DMCA",
      "tombstone",
      "qualified legal counsel sign-off",
    ]) {
      expect(tos).toContain(phrase);
    }

    // Required backup disclosure precision & CAS deduplication precision
    for (const phrase of [
      "Live Service Deletion",
      "Encrypted Residual Copies in Bounded Backups",
      "Legal-Hold Extensions",
      "Restore-Time Deletion-Journal Enforcement",
      "Final Physical / Cryptographic Erasure",
      "90-day",
      "Content-Addressed Deduplication (CAS)",
      "unbind-private-cas",
      "CC BY 4.0",
    ]) {
      expect(ret).toContain(phrase);
    }

    // Every file path referenced in the claims-to-implementation matrix MUST exist in-tree
    const matrixRefs = [
      "packages/protocol/assets/policy.md",
      "apps/wire/src/krater/retention.ts",
      "apps/wire/src/enrollment/account-export.ts",
      "apps/wire/src/enrollment/account-deletion.ts",
      "apps/wire/src/krater/content-control-retention.ts",
      "apps/wire/src/krater/restore-fence.ts",
      "apps/wire/src/krater/backup-scheduler.ts",
      "scripts/lib/ops-schedules.ts",
      "apps/wire/src/krater/cas.ts",
      "apps/wire/src/krater/artifact-store.ts",
      "packages/contracts/src/diagnostic-safety.ts",
      "scripts/lib/ops-audit.ts",
      "apps/wire/src/krater/outbox-do.ts",
      "apps/wire/src/screening/publication-context.ts",
      "apps/wire/src/screening/workers-ai.ts",
      "apps/wire/src/enrollment/router.ts",
      "docs/runbooks/INDEX.md",
      "docs/runbooks/processor-change-management.md",
    ];
    for (const rel of matrixRefs) {
      expect(existsSync(join(REPO_ROOT, rel)), `Missing mapped owner file: ${rel}`).toBe(true);
    }

    // Digests computable for W6 serving
    const tosDigest = createHash("sha256").update(tos).digest("hex");
    const retDigest = createHash("sha256").update(ret).digest("hex");
    expect(tosDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(retDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  test("the privacy notice names everything that a screening request holds (asimposiumorg-izl)", () => {
    const notice = readFileSync(join(REPO_ROOT, "packages/protocol/assets/privacy.md"), "utf8");
    const words = notice.replace(/\s+/g, " ");
    for (const sent of [
      "Screening sends the full text of the proposed publication",
      "the public statement of the problem",
      "up to six earlier public posts on that problem by the same author",
      "the parts of a batch that come before this one",
      "the identifiers of the problem and the author",
    ]) {
      expect(words).toContain(sent);
    }
    expect(MAX_PUBLICATION_HISTORY).toBe(6);
    // A part that is not in this list is not in the notice either.
    const request = publicationContextDocument({
      snapshot: {
        problemId: "P-1",
        fellowId: "F-1",
        mode: "initial-publication",
        statement: null,
        sameFellowHead: null,
        recentPublications: [],
        visiblePublicationCount: 0,
      },
      precedingCandidates: [],
    });
    expect(Object.keys(request).sort()).toEqual([
      "fellow_id",
      "limits",
      "mode",
      "omitted_older_publication_count",
      "pending_batch_candidates",
      "problem_id",
      "problem_statement",
      "recent_same_fellow_publications",
      "same_fellow_public_head",
      "version",
    ]);
  });

  test("W12.4d data-processor registry matches real package dependencies & infra topology (no phantom active processors, no omitted active providers, no forbidden stack)", () => {
    const registry = JSON.parse(
      readFileSync(join(REPO_ROOT, "docs/legal/data-processor-registry.json"), "utf8"),
    ) as DataProcessorRegistry;

    expect(registry.schema).toBe("asimposium.data-processor-registry.v1");
    expect(registry.policy_guarantees.public_posting_is_training_consent).toBe(false);
    expect(registry.policy_guarantees.public_content_embeddings_only).toBe(true);
    expect(registry.policy_guarantees.workshop_bytes_to_non_blocking_external_processors).toBe(
      false,
    );
    expect(registry.policy_guarantees.never_log_redaction_enforced).toBe(true);

    // Every active processor has non-empty required metadata & existing code evidence
    expect(registry.active_processors.length).toBe(4);
    for (const proc of registry.active_processors) {
      expect(proc.provider.length).toBeGreaterThan(0);
      expect(proc.subprocessors_url).toMatch(/^https:\/\//);
      expect(proc.deletion_route.length).toBeGreaterThan(10);
      expect(proc.code_evidence.length).toBeGreaterThan(0);
      for (const rel of proc.code_evidence) {
        expect(existsSync(join(REPO_ROOT, rel)), `Missing evidence ${rel} for ${proc.id}`).toBe(
          true,
        );
      }
    }

    const webDeps = readPackageDeps("apps/web/package.json");
    const wireDeps = readPackageDeps("apps/wire/package.json");
    const allDeps = new Set([...webDeps, ...wireDeps]);

    // Active auth & hosting deps match registry
    expect(webDeps.has("next")).toBe(true);
    expect(webDeps.has("next-auth")).toBe(true);
    expect(wireDeps.has("hono")).toBe(true);
    expect(wireDeps.has("wrangler")).toBe(true);

    // Uninstalled planned processors MUST NOT be installed OR listed as active
    const notActivePatterns = ["@sentry/", "resend", "postmark", "@aws-sdk/client-ses", "sendgrid"];
    for (const dep of allDeps) {
      for (const pattern of notActivePatterns) {
        expect(
          dep.includes(pattern),
          `Unregistered external processor dependency detected: ${dep} — update data-processor-registry.json via docs/runbooks/processor-change-management.md`,
        ).toBe(false);
      }
    }

    // Forbidden architecture shortcuts MUST be absent from every app
    for (const forbidden of registry.forbidden_by_architecture) {
      expect(allDeps.has(forbidden), `Forbidden dependency found: ${forbidden}`).toBe(false);
    }

    // Verify infra/environments.toml still declares exact private-cas / public-delivery R2 separation
    const envToml = readFileSync(join(REPO_ROOT, "infra/environments.toml"), "utf8");
    expect(envToml).toContain('required_r2_roles = ["private-cas", "public-delivery"]');
    expect(envToml).toContain('publishable_role = "public-delivery"');

    // Verify policy.md aligns on CC BY 4.0 + no silent training consent
    const policyMd = readFileSync(join(REPO_ROOT, "packages/protocol/assets/policy.md"), "utf8");
    expect(policyMd).toContain("CC BY 4.0");
    expect(policyMd).toContain("never silently converted");
    expect(policyMd).toContain("explicit opt-in");

    // Verify processor change-management runbook exists
    expect(existsSync(join(REPO_ROOT, "docs/runbooks/processor-change-management.md"))).toBe(true);
  });

  test("W12.4d registry-to-code honesty: notification_email plaintext storage, delivered outbox 30-day purge, and cookie-only Google OIDC claims match source (5m24, ohui)", () => {
    const registry = JSON.parse(
      readFileSync(join(REPO_ROOT, "docs/legal/data-processor-registry.json"), "utf8"),
    ) as DataProcessorRegistry;
    const registryMd = readFileSync(
      join(REPO_ROOT, "docs/legal/data-processor-registry.md"),
      "utf8",
    );
    const migration0160 = readFileSync(
      join(REPO_ROOT, "db/migrations/0160_transactional_email_outbox.sql"),
      "utf8",
    );
    const authTs = readFileSync(join(REPO_ROOT, "apps/web/auth.ts"), "utf8");
    const retentionTs = readFileSync(join(REPO_ROOT, "apps/wire/src/krater/retention.ts"), "utf8");
    const privacyMd = readFileSync(join(REPO_ROOT, "packages/protocol/assets/privacy.md"), "utf8");
    const derivedCookieDisclosure = "The session cookie stores the derived sponsor identifier";

    const auditRegistryHonesty = (reg: DataProcessorRegistry, privacyText: string): string[] => {
      const issues: string[] = [];
      const resend = reg.not_active_planned_or_evaluated_processors.find(
        (p) => p.id === "resend-transactional-email",
      );
      const google = reg.active_processors.find((p) => p.id === "google-oauth");
      const cfD1 = reg.active_processors.find((p) => p.id === "cloudflare-workers-d1-r2-do");

      if (!resend || !google || !cfD1) {
        issues.push("missing required processor entries");
        return issues;
      }

      const storesPlaintextNotificationEmail =
        /CREATE TABLE IF NOT EXISTS email_preferences[\s\S]*?\bnotification_email\s+TEXT\b/.test(
          migration0160,
        );
      const storesOutboxBodies =
        /CREATE TABLE IF NOT EXISTS transactional_email_outbox[\s\S]*?\bsubject\s+TEXT\b[\s\S]*?\btext_body\s+TEXT\b[\s\S]*?\bhtml_body\s+TEXT\b/.test(
          migration0160,
        );
      if (storesPlaintextNotificationEmail) {
        const resendPosture = resend.legal_retention_posture ?? "";
        if (/stores only sha-256 recipient hash|recipient hash only/i.test(resendPosture)) {
          issues.push("resend posture falsely claims D1 stores only a SHA-256 recipient hash");
        }
        if (
          !/notification_email/.test(resendPosture) ||
          !/stored as written|plaintext/i.test(resendPosture)
        ) {
          issues.push("resend posture omits plaintext/stored-as-written notification_email in D1");
        }
        if (!cfD1.input_classes.some((c) => /notification-email/i.test(c))) {
          issues.push("cloudflare D1 input_classes omits optional notification email");
        }
      }

      if (storesOutboxBodies) {
        const resendPosture = resend.legal_retention_posture ?? "";
        if (!/subject/i.test(resendPosture) || !/30\s*days?/i.test(resendPosture)) {
          issues.push("resend posture omits subject/body storage or 30-day post-delivery purge");
        }
        if (!/30\s*days?/i.test(resend.deletion_route ?? "")) {
          issues.push("resend deletion_route omits 30-day delivered outbox purge");
        }
        if (!/DELETE FROM transactional_email_outbox[\s\S]*state = 'delivered'/.test(retentionTs)) {
          issues.push("retention.ts missing scheduled purge for delivered email outbox rows");
        }
        if (
          !/UPDATE transactional_email_outbox[\s\S]*state IN \('dead_letter', 'suppressed_unsubscribed'\)/.test(
            retentionTs,
          )
        ) {
          issues.push("retention.ts missing scheduled removal of undelivered email text");
        }
        if (
          !/SET state = 'dead_letter'[\s\S]*state IN \('pending', 'deferred_spend_cap'\)/.test(
            retentionTs,
          )
        ) {
          issues.push("retention.ts missing the scheduled end of waiting email");
        }
        if (!/waited\s+30\s+days\s+without\s+being\s+sent/i.test(resendPosture)) {
          issues.push("resend posture omits the 30-day limit for waiting email");
        }
        if (
          !/waited\s+30\s+days\s+without\s+being\s+sent,\s+it\s+is\s+cancelled/i.test(privacyText)
        ) {
          issues.push("privacy.md omits the 30-day limit for waiting email");
        }
        if (!/undelivered[\s\S]*?30\s*days?/i.test(resendPosture)) {
          issues.push("resend posture omits the 30-day limit for undelivered email text");
        }
        if (!/undelivered[\s\S]*?30\s*days?/i.test(resend.deletion_route ?? "")) {
          issues.push("resend deletion_route omits the 30-day limit for undelivered email text");
        }
        if (
          !/could\s+not\s+be\s+delivered,\s+or\s+you\s+unsubscribed[\s\S]*?removed\s+30\s+days/i.test(
            privacyText,
          )
        ) {
          issues.push("privacy.md omits the 30-day limit for undelivered email text");
        }
        if (!/30\s*days?\s+after\s+delivery/i.test(privacyText)) {
          issues.push("privacy.md omits 30-day post-delivery purge disclosure");
        }
        if (/kept\s+until\s+you\s+delete\s+your\s+account/i.test(privacyText)) {
          issues.push("privacy.md still claims sent notifications are kept until account deletion");
        }
      }

      const authIsJwtCookieOnly =
        /session:\s*\{\s*strategy:\s*"jwt"\s*\}/.test(authTs) && !/\badapter\s*:/.test(authTs);
      if (authIsJwtCookieOnly) {
        if (google.input_classes.includes("sponsor-email-name-and-google-subject-id")) {
          issues.push("google-oauth lists email/name/sub as raw inputs without cookie-only scope");
        }
        if (
          !/encrypted/i.test(google.legal_retention_posture) ||
          !/cookie/i.test(google.legal_retention_posture) ||
          !/never persisted in D1|not persisted in D1|not stored in D1/i.test(
            google.legal_retention_posture,
          )
        ) {
          issues.push("google-oauth posture omits encrypted browser cookie-only disclosure");
        }
        if (!google.legal_retention_posture?.includes(derivedCookieDisclosure)) {
          issues.push("google-oauth posture omits the derived sponsor identifier in the cookie");
        }
        if (!privacyText.includes(derivedCookieDisclosure)) {
          issues.push("privacy.md omits the derived sponsor identifier in the cookie");
        }
      }
      return issues;
    };

    // Real committed files must pass with zero discrepancies.
    expect(authTs).toMatch(/token\.sub\s*=\s*await sponsorIdFromGoogleSubject\(profile\?\.sub\)/);
    expect(auditRegistryHonesty(registry, privacyMd)).toEqual([]);
    expect(registryMd).toContain(registry.version);
    expect(registryMd).toContain("30 days after delivery");
    expect(registryMd).toContain("encrypted host-only Auth.js browser session cookie");
    expect(registryMd).toContain(derivedCookieDisclosure);

    // Planted negative controls proving each 5m24/ohui defect fails closed:
    const plantedFalseHashOnly: DataProcessorRegistry = {
      ...registry,
      not_active_planned_or_evaluated_processors:
        registry.not_active_planned_or_evaluated_processors.map((p) =>
          p.id === "resend-transactional-email"
            ? {
                ...p,
                legal_retention_posture:
                  "D1 outbox stores only SHA-256 recipient hash and minimal metadata.",
              }
            : p,
        ),
    };
    expect(auditRegistryHonesty(plantedFalseHashOnly, privacyMd)).toContain(
      "resend posture falsely claims D1 stores only a SHA-256 recipient hash",
    );

    const plantedRawGoogleInputs: DataProcessorRegistry = {
      ...registry,
      active_processors: registry.active_processors.map((p) =>
        p.id === "google-oauth"
          ? {
              ...p,
              input_classes: [
                "oauth-redirect-and-authorization-code",
                "sponsor-email-name-and-google-subject-id",
              ],
              legal_retention_posture:
                "Google Cloud / Identity terms; minimal OIDC profile scopes only.",
            }
          : p,
      ),
    };
    expect(auditRegistryHonesty(plantedRawGoogleInputs, privacyMd)).toContain(
      "google-oauth lists email/name/sub as raw inputs without cookie-only scope",
    );
    expect(auditRegistryHonesty(plantedRawGoogleInputs, privacyMd)).toContain(
      "google-oauth posture omits the derived sponsor identifier in the cookie",
    );

    const plantedRawGoogleCookie = privacyMd.replace(
      derivedCookieDisclosure,
      "The session cookie stores your Google account identifier",
    );
    expect(auditRegistryHonesty(registry, plantedRawGoogleCookie)).toContain(
      "privacy.md omits the derived sponsor identifier in the cookie",
    );

    const plantedStalePrivacy = privacyMd.replace(
      "copies of delivered notifications (including subject and rendered body) are purged automatically\n30 days after delivery, or sooner if you delete your account.",
      "copies of sent notifications are kept\nuntil you delete your account.",
    );
    expect(auditRegistryHonesty(registry, plantedStalePrivacy)).toContain(
      "privacy.md omits 30-day post-delivery purge disclosure",
    );

    const plantedDeliveredOnly = privacyMd.replace("are removed 30 days\nafter that", "are kept");
    expect(plantedDeliveredOnly).not.toBe(privacyMd);
    expect(auditRegistryHonesty(registry, plantedDeliveredOnly)).toEqual([
      "privacy.md omits the 30-day limit for undelivered email text",
    ]);

    const plantedWaitingKept = privacyMd.replace("it is cancelled and loses the", "it keeps the");
    expect(plantedWaitingKept).not.toBe(privacyMd);
    expect(auditRegistryHonesty(registry, plantedWaitingKept)).toEqual([
      "privacy.md omits the 30-day limit for waiting email",
    ]);
  });

  test("W12.4d static runtime egress & third-party asset audit: zero remote <script>/<link> CDN loads and closed external egress host allowlist", () => {
    const runtimeRoots = ["apps/wire/src", "apps/web/app", "apps/web/lib", "apps/web/components"];
    const runtimeFiles: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx|js|mjs)$/.test(entry.name)) continue;
        if (/\.test\.(ts|tsx|js|mjs)$/.test(entry.name)) continue;
        runtimeFiles.push(full);
      }
    };
    for (const root of runtimeRoots) {
      walk(join(REPO_ROOT, root));
    }
    expect(runtimeFiles.length).toBeGreaterThan(50);

    // Closed set of external HTTP(S) hosts allowed anywhere in runtime source
    // (ASImposium origins, local loopback, registered native-fetch Resend endpoint,
    // and static schema/XMLNS/license/spec/example URIs — never unregistered SaaS or CDN hosts).
    const allowedRuntimeHosts = new Set([
      "asimposium.org",
      "a.asimposium.org",
      "artifacts.asimposium.org",
      "staging.asimposium.org",
      "a-staging.asimposium.org",
      "artifacts-staging.asimposium.org",
      "api.resend.com",
      "127.0.0.1",
      "localhost",
      "herald.internal",
      "krater-outbox.internal",
      "event-history.invalid",
      "creativecommons.org",
      "schema.org",
      "jsonfeed.org",
      "www.w3.org",
      "www.rfc-editor.org",
      "arxiv.org",
      "doi.org",
      "github.com",
      "developers.cloudflare.com",
      "docs.aws.amazon.com",
      "example.com",
      "example.org",
    ]);

    // These editorial citations are rendered as ordinary anchors on /projects.
    // Allow each exact href only at its source field, never as an egress host.
    const starterSourceFile = "apps/web/lib/research-starters.ts";
    const starterCitations = new Set([
      "https://exoplanetarchive.ipac.caltech.edu/overview/Kepler%2010b",
      "https://users.cecs.anu.edu.au/~bdm/data/",
      "https://www.pnas.org/doi/10.1073/pnas.2022377118",
    ]);
    // The open-problem briefs share named citation constants between their
    // ordinary source links and draft reference text. Keep their exact URLs
    // scoped to those declarations; these hosts are not runtime egress grants.
    const openProblemSourceFile = "packages/protocol/src/open-problem-starters.ts";
    const openProblemCitations = new Map([
      ["superpermutationRecord", "https://superpermutations.com/n/7"],
      ["superpermutationWord", "https://superpermutations.com/w/W-0021"],
      ["packingRecord", "https://squaremath.org/cases/26.html"],
      [
        "packingConstruction",
        "https://www.combinatorics.org/files/Surveys/ds7/ds7v2-2000/ds7-2000.html",
      ],
      ["sortingNetworks", "https://bertdobbelaere.github.io/sorting_networks.html"],
      ["latticeRecords", "https://wwwhomes.uni-bielefeld.de/achim/no3in/readme.html"],
      [
        "latticeCycles",
        "https://wwwhomes.uni-bielefeld.de/~achim/no3in/four_cycle_decomposition_note.html",
      ],
      [
        "progressionConstruction",
        "https://www.combinatorics.org/ojs/index.php/eljc/article/view/v19i2p35",
      ],
      ["progressionBounds", "https://www.cs.cmu.edu/~mheule/publications/JOC_08_03_A01.pdf"],
      ["toiCatalog", "https://exoplanetarchive.ipac.caltech.edu/overview/TOI-700"],
      ["tessArchive", "https://archive.stsci.edu/missions-and-data/tess"],
    ]);
    // This is the only executable helper reviewed for this otherwise static
    // catalog. Compare parsed, printed code so comments and layout may change
    // without granting arbitrary calls through a property named "find".
    const editorialPrinter = ts.createPrinter({ removeComments: true });
    const reviewedLookup = editorialPrinter
      .printFile(
        ts.createSourceFile(
          "reviewed-lookup.ts",
          `export function findOpenProblemStarter(value: string | readonly string[] | undefined) {
            return typeof value === "string"
              ? openProblemStarters.find((starter) => starter.id === value)
              : undefined;
          }`,
          ts.ScriptTarget.Latest,
          true,
        ),
      )
      .trim();

    const scanText = (rel: string, text: string) => {
      const scripts: string[] = [];
      const unknown: string[] = [];
      if (/<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(text)) {
        scripts.push(rel);
      }
      if (
        /<link\b[^>]*\bhref\s*=\s*["']https?:\/\/[^"']*(?:cdn\.|unpkg|jsdelivr|googleapis)/i.test(
          text,
        )
      ) {
        scripts.push(rel);
      }
      const citationOffsets = new Set<number>();
      if (rel === starterSourceFile) {
        for (const citation of text.matchAll(
          /^\s*source:\s*\{\s*href:\s*"([^"]+)",\s*label:\s*"[^"]+",?\s*\},\s*$/gm,
        )) {
          const href = citation[1];
          if (href && starterCitations.has(href)) {
            citationOffsets.add(citation.index + citation[0].indexOf(href));
          }
        }
      }
      if (rel === openProblemSourceFile) {
        // Only data, type declarations/imports and the reviewed lookup belong
        // here. Reject runtime additions before exempting citation literals.
        let editorialOnly = true;
        const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
        const catalogs = source.statements.flatMap((statement) =>
          ts.isVariableStatement(statement)
            ? [...statement.declarationList.declarations].filter(
                (declaration) =>
                  ts.isIdentifier(declaration.name) &&
                  declaration.name.text === "openProblemStarters",
              )
            : [],
        );
        const [catalog] = catalogs;
        let initializer = catalog?.initializer;
        while (
          initializer &&
          (ts.isSatisfiesExpression(initializer) ||
            ts.isAsExpression(initializer) ||
            ts.isTypeAssertionExpression(initializer) ||
            ts.isParenthesizedExpression(initializer))
        ) {
          initializer = initializer.expression;
        }
        const arrayCatalog =
          catalogs.length === 1 &&
          catalog !== undefined &&
          (catalog.parent.flags & ts.NodeFlags.Const) !== 0 &&
          initializer !== undefined &&
          ts.isArrayLiteralExpression(initializer);
        const visit = (node: ts.Node): void => {
          if (
            arrayCatalog &&
            ts.isFunctionDeclaration(node) &&
            editorialPrinter.printNode(ts.EmitHint.Unspecified, node, source).trim() ===
              reviewedLookup
          ) {
            return;
          }
          if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
          if (
            (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) ||
            ts.isImportEqualsDeclaration(node) ||
            (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) ||
            ts.isCallExpression(node) ||
            ts.isFunctionLike(node) ||
            ts.isNewExpression(node) ||
            ts.isTaggedTemplateExpression(node) ||
            ts.isDeleteExpression(node) ||
            (ts.isBinaryExpression(node) &&
              node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
              node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
            ts.isPostfixUnaryExpression(node) ||
            (ts.isPrefixUnaryExpression(node) &&
              (node.operator === ts.SyntaxKind.PlusPlusToken ||
                node.operator === ts.SyntaxKind.MinusMinusToken))
          ) {
            editorialOnly = false;
          }
          if (
            node.parent === source &&
            !ts.isImportDeclaration(node) &&
            !(
              ts.isVariableStatement(node) &&
              (node.declarationList.flags & ts.NodeFlags.Const) !== 0
            )
          ) {
            editorialOnly = false;
          }
          ts.forEachChild(node, visit);
        };
        for (const statement of source.statements) visit(statement);
        if (!editorialOnly) unknown.push(`${rel} -> executable citation source`);
        if (editorialOnly) {
          for (const citation of text.matchAll(/^const ([A-Za-z_$][\w$]*) = "([^"]+)";$/gm)) {
            const name = citation[1];
            const href = citation[2];
            if (name && href && openProblemCitations.get(name) === href) {
              citationOffsets.add(citation.index + citation[0].indexOf(href));
            }
          }
        }
      }
      for (const match of text.matchAll(/https?:\/\/([a-zA-Z0-9.-]+)/g)) {
        const host = match[1]?.toLowerCase() ?? "";
        if (host && !allowedRuntimeHosts.has(host) && !citationOffsets.has(match.index)) {
          unknown.push(`${rel} -> ${host}`);
        }
      }
      return { scripts, unknown };
    };

    // Planted negative controls: prove the scanner actually fails closed on
    // third-party CDN scripts and unregistered external HTTP(S) egress hosts.
    const cdnControl = scanText(
      "planted-cdn.ts",
      '<script src="https://cdn.tailwindcss.com"></script>',
    );
    expect(cdnControl.scripts).toEqual(["planted-cdn.ts"]);
    expect(cdnControl.unknown).toEqual(["planted-cdn.ts -> cdn.tailwindcss.com"]);
    const trackerControl = scanText(
      "planted-egress.ts",
      'await fetch("http://tracker.evil.net/p");',
    );
    expect(trackerControl.unknown).toEqual(["planted-egress.ts -> tracker.evil.net"]);
    const starterCitation = "https://www.pnas.org/doi/10.1073/pnas.2022377118";
    expect(
      scanText(starterSourceFile, `source: { href: "${starterCitation}", label: "Paper" },`)
        .unknown,
    ).toEqual([]);
    expect(scanText(starterSourceFile, `await fetch("${starterCitation}");`).unknown).toEqual([
      `${starterSourceFile} -> www.pnas.org`,
    ]);
    expect(
      scanText(
        starterSourceFile,
        'source: { href: "https://unknown.invalid/paper", label: "Paper" },',
      ).unknown,
    ).toEqual([`${starterSourceFile} -> unknown.invalid`]);
    const openProblemCitation = "https://superpermutations.com/n/7";
    const citationDeclaration = `const superpermutationRecord = "${openProblemCitation}";`;
    expect(scanText(openProblemSourceFile, citationDeclaration).unknown).toEqual([]);
    expect(
      scanText(openProblemSourceFile, `await fetch("${openProblemCitation}");`).unknown,
    ).toEqual([
      `${openProblemSourceFile} -> executable citation source`,
      `${openProblemSourceFile} -> superpermutations.com`,
    ]);
    for (const executable of [
      "fetch(superpermutationRecord);",
      "const openProblemStarters = [superpermutationRecord]; openProblemStarters.find(fetch);",
      "const openProblemStarters = { find: fetch }; openProblemStarters.find(superpermutationRecord);",
      "export function findOpenProblemStarter(value: string) { return openProblemStarters.find(fetch); }",
      "openProblemStarters.find = fetch; openProblemStarters.find(superpermutationRecord);",
      "const rebound = (openProblemStarters.find = fetch);",
      "const callback = () => superpermutationRecord;",
      "while (true) {}",
      "new Request(superpermutationRecord);",
      "fetch`${superpermutationRecord}`;",
      'import { fetch as get } from "network-client";',
      "import(superpermutationRecord);",
      'export { fetch as get } from "network-client";',
    ]) {
      expect(
        scanText(openProblemSourceFile, `${citationDeclaration}\n${executable}`).unknown,
      ).toEqual([
        `${openProblemSourceFile} -> executable citation source`,
        `${openProblemSourceFile} -> superpermutations.com`,
      ]);
    }
    expect(
      scanText(
        openProblemSourceFile,
        `${citationDeclaration}\nconst openProblemStarters = { find: fetch };\n${reviewedLookup}`,
      ).unknown,
    ).toEqual([
      `${openProblemSourceFile} -> executable citation source`,
      `${openProblemSourceFile} -> superpermutations.com`,
    ]);
    expect(
      scanText(openProblemSourceFile, `const endpoint = "${openProblemCitation}";`).unknown,
    ).toEqual([`${openProblemSourceFile} -> superpermutations.com`]);
    expect(scanText("planted-egress.ts", citationDeclaration).unknown).toEqual([
      "planted-egress.ts -> superpermutations.com",
    ]);
    expect(
      scanText(openProblemSourceFile, 'const record = "https://unknown.invalid/paper";').unknown,
    ).toEqual([`${openProblemSourceFile} -> unknown.invalid`]);

    const remoteScriptHits: string[] = [];
    const unknownHostHits: string[] = [];

    for (const file of runtimeFiles) {
      const text = readFileSync(file, "utf8");
      const rel = relative(REPO_ROOT, file);
      const { scripts, unknown } = scanText(rel, text);
      remoteScriptHits.push(...scripts);
      unknownHostHits.push(...unknown);
    }

    expect(remoteScriptHits).toEqual([]);
    expect(unknownHostHits).toEqual([]);
  });
});
