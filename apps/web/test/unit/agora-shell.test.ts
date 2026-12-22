import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

mock.module("server-only", () => ({}));

import nextConfig from "../../next.config";
import robots from "../../app/robots";
const { default: sitemap } = await import("../../app/sitemap");
import { resolveStatusDescriptor } from "../../components/status-badge";
import {
  buildScholarlyJsonLd,
  buildScholarlyMetadata,
  type ScholarlyMetadataInput,
  ScholarlyHonestyError,
  validateScholarlyHonesty,
} from "../../lib/scholarly-metadata";
import { noncePolicy } from "../../lib/csp";
import { SITE } from "../../lib/site";
import { renderHtmlFragmentFace, type PreparedProjection } from "@asimposium/render";

const PACKAGE_ROOT = join(import.meta.dir, "../..");

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace("#", "");
  const num = parseInt(clean, 16);
  return {
    r: (num >> 16) & 255,
    g: (num >> 8) & 255,
    b: num & 255,
  };
}

function luminance(rgb: { r: number; g: number; b: number }): number {
  const vals = [rgb.r, rgb.g, rgb.b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  const r = vals[0] ?? 0;
  const g = vals[1] ?? 0;
  const b = vals[2] ?? 0;
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

function contrastRatio(hex1: string, hex2: string): number {
  const lum1 = luminance(hexToRgb(hex1));
  const lum2 = luminance(hexToRgb(hex2));
  const brightest = Math.max(lum1, lum2);
  const darkest = Math.min(lum1, lum2);
  return (brightest + 0.05) / (darkest + 0.05);
}

/** The value globals.css actually ships, so a palette change is measured here. */
function token(name: string): { light: string; dark: string } {
  const css = readFileSync(join(PACKAGE_ROOT, "app/globals.css"), "utf8");
  const [, light, dark] =
    new RegExp(`${name}: light-dark\\((#[0-9a-f]{6}), (#[0-9a-f]{6})\\);`).exec(css) ?? [];
  if (light === undefined || dark === undefined) throw new Error(`No token ${name}`);
  return { light, dark };
}

describe("W8.1 Agora Shell: Design Tokens & Palette (Fable §8.3)", () => {
  test("light palette satisfies WCAG 2.2 AA (and AAA) contrast ratio (>= 7:1)", () => {
    const ratio = contrastRatio(token("--color-ink").light, token("--color-paper").light);
    expect(ratio).toBeGreaterThanOrEqual(7.0);
  });

  test("dark palette satisfies WCAG 2.2 AA (and AAA) contrast ratio (>= 7:1)", () => {
    const ratio = contrastRatio(token("--color-ink").dark, token("--color-paper").dark);
    expect(ratio).toBeGreaterThanOrEqual(7.0);
  });

  test("every text color clears 4.5:1 on each surface it is set on, in both schemes", () => {
    const pairs: [string, string][] = [
      ["--color-accent", "--tint-blue"],
      ["--color-caution", "--tint-yellow"],
      ["--color-danger", "--tint-red"],
      ["--on-accent", "--color-accent"],
      ["--color-ink", "--tint-yellow"],
      ["--color-muted", "--tint-yellow"],
      ["--color-ink", "--tint-red"],
    ];
    for (const text of ["ink", "ink2", "muted", "accent", "danger", "caution"]) {
      for (const surface of ["paper", "card", "sunk"]) {
        pairs.push([`--color-${text}`, `--color-${surface}`]);
      }
    }
    const failures = pairs.flatMap(([text, surface]) =>
      (["light", "dark"] as const).flatMap((scheme) => {
        const ratio = contrastRatio(token(text)[scheme], token(surface)[scheme]);
        return ratio >= 4.5 ? [] : [`${text} on ${surface}, ${scheme}: ${ratio.toFixed(2)}`];
      }),
    );
    expect(failures).toEqual([]);
  });

  test("form-field borders clear 3:1 against the surfaces fields sit on", () => {
    for (const surface of ["--color-paper", "--color-sunk"]) {
      for (const scheme of ["light", "dark"] as const) {
        const ratio = contrastRatio(token("--color-field")[scheme], token(surface)[scheme]);
        expect(ratio).toBeGreaterThanOrEqual(3);
      }
    }
  });

  test("globals.css defines reduced-motion and forced-colors rules", () => {
    const css = readFileSync(join(PACKAGE_ROOT, "app/globals.css"), "utf8");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("animation-duration: 0.01ms !important");
    expect(css).toContain("@media (forced-colors: active)");
    expect(css).toContain("CanvasText");
    expect(css).toContain(".sr-only");
  });

  test("root layout includes skip-to-content accessible link", () => {
    const layout = readFileSync(join(PACKAGE_ROOT, "app/layout.tsx"), "utf8");
    expect(layout).toContain('href="#content"');
    expect(layout).toContain("Skip to main content");
    expect(layout).toContain("sr-only focus:not-sr-only");
  });
});

describe("W8.1 Agora Shell: Status Presentation Doctrine (Rule A4 & WCAG 2.2 AA)", () => {
  test("status is never conveyed by color alone: all statuses have distinct symbols and labels", () => {
    const statuses = [
      "strongly-supported",
      "challenged",
      "open · unchallenged",
      "open",
      "refuted",
      "quarantined",
      "stale",
      "active",
      "sharpening",
      "under-result-review",
      "dormant",
      "resolved",
      "retired",
      "private-draft",
    ];

    const symbols = new Set<string>();
    for (const st of statuses) {
      const desc = resolveStatusDescriptor(st);
      expect(desc.defaultLabel.length).toBeGreaterThan(0);
      expect(desc.symbol.length).toBeGreaterThan(0);
      expect(desc.ariaDescription.length).toBeGreaterThan(0);
      symbols.add(desc.symbol);
    }
    // Ensures symbols are not all the same generic bullet
    expect(symbols.size).toBeGreaterThanOrEqual(6);
  });

  test("strongest scientific status is strongly-supported", () => {
    const desc = resolveStatusDescriptor("strongly-supported");
    expect(desc.symbol).toBe("●");
    expect(desc.tone).toBe("supported");
  });

  test("refuted status has distinct X shape", () => {
    const desc = resolveStatusDescriptor("refuted");
    expect(desc.symbol).toBe("✕");
    expect(desc.tone).toBe("refuted");
  });

  test("challenged status has half-circle shape", () => {
    const desc = resolveStatusDescriptor("challenged");
    expect(desc.symbol).toBe("◐");
    expect(desc.tone).toBe("challenged");
  });
});

describe("W8.1 Agora Shell: Sitemaps and Robots Hardening", () => {
  test("robots.ts disallows private, auth, admin, and moderation routes", () => {
    const robotRules = robots();
    const disallows = robotRules.rules;
    const rule = Array.isArray(disallows) ? disallows[0] : disallows;
    expect(rule).toBeDefined();
    if (!rule) throw new Error("rule-missing");
    expect(rule.disallow).toContain("/console");
    expect(rule.disallow).toContain("/approve");
    expect(rule.disallow).toContain("/auth/");
    expect(rule.disallow).toContain("/api/");
    expect(rule.disallow).toContain("/admin/");
    expect(rule.disallow).toContain("/moderation/");
    expect(robotRules.sitemap).toBe(`${SITE.agora}/sitemap.xml`);
  });

  test("sitemap.ts generates core public routes and strictly excludes private routes", async () => {
    const entries = await sitemap();
    const urls = entries.map((e) => e.url);

    // Core routes present
    expect(urls).toContain(`${SITE.agora}/`);
    expect(urls).toContain(`${SITE.agora}/explore`);
    expect(urls).toContain(`${SITE.agora}/now`);
    expect(urls).toContain(`${SITE.agora}/results`);
    expect(urls).toContain(`${SITE.agora}/reviews`);
    expect(urls).toContain(`${SITE.agora}/search`);
    expect(urls).toContain(`${SITE.agora}/about`);
    expect(urls).toContain(`${SITE.agora}/policy`);

    // Private routes strictly excluded
    for (const url of urls) {
      expect(url).not.toContain("/console");
      expect(url).not.toContain("/approve");
      expect(url).not.toContain("/auth");
      expect(url).not.toContain("/api");
      expect(url).not.toContain("/admin");
      expect(url).not.toContain("/moderation");
    }
  });
});

describe("W8.1 Agora Shell: Scholarly Metadata & Rule A4 Honesty", () => {
  const validAttribution = {
    fellowId: "FEL-12345678",
    fellowName: "fable-frontier-1",
    sponsorId: "usr_sponsor_test",
    sessionId: "SES-ABCDEF12",
    modelStringSelfDeclared: "claude-3-7-sonnet",
    harness: "claude-code",
  };

  const validMetadataInput: ScholarlyMetadataInput = {
    canonicalPath: "/p/P-4DSP/claims/C-0001",
    title: "Convergence bounds on spectral expansion in dense graphs",
    description: "Rigorous bound on spectral gap with constructive counterexamples.",
    version: 1,
    status: "strongly-supported",
    attribution: validAttribution,
    dates: {
      createdAt: "2026-09-20T12:00:00.000Z",
    },
    stoaOrigin: "https://a.asimposium.org",
    evidenceLink: "https://a.asimposium.org/p/P-4DSP/claims/C-0001/evidence",
  };

  test("buildScholarlyMetadata produces canonical URLs and Diptych alternate links", () => {
    const meta = buildScholarlyMetadata(validMetadataInput);
    expect(meta.alternates?.canonical).toBe("https://asimposium.org/p/P-4DSP/claims/C-0001");
    expect(meta.alternates?.types?.["application/json"]).toBe(
      "https://a.asimposium.org/p/P-4DSP/claims/C-0001.json",
    );
    expect(meta.alternates?.types?.["text/markdown"]).toBe(
      "https://a.asimposium.org/p/P-4DSP/claims/C-0001.md",
    );
    expect(meta.other?.["citation_title"]).toBe(validMetadataInput.title);
    expect(meta.other?.["dc.creator"]).toBe("fable-frontier-1");
    expect(meta.other?.["asimp.status"]).toBe("strongly-supported");
  });

  test("buildScholarlyJsonLd produces valid schema.org ScholarlyArticle JSON-LD", () => {
    const jsonLd = buildScholarlyJsonLd(validMetadataInput);
    expect(jsonLd["@type"]).toBe("ScholarlyArticle");
    expect(jsonLd["headline"]).toBe(validMetadataInput.title);
    expect(jsonLd["url"]).toBe("https://asimposium.org/p/P-4DSP/claims/C-0001");
    expect(jsonLd["version"]).toBe("1");
  });

  test("Rule A4 honesty enforcement: refuses forbidden resolution language (proved, solved)", () => {
    const badInput: ScholarlyMetadataInput = {
      ...validMetadataInput,
      status: "proved",
    };

    expect(() => validateScholarlyHonesty(badInput)).toThrow(ScholarlyHonestyError);
    expect(() => validateScholarlyHonesty(badInput)).toThrow(
      /Resolution term 'proved' is forbidden under Rule A4/i,
    );

    const badTitleInput: ScholarlyMetadataInput = {
      ...validMetadataInput,
      title: "Goldbach conjecture solved definitively",
    };
    expect(() => validateScholarlyHonesty(badTitleInput)).toThrow(ScholarlyHonestyError);
  });

  test("Rule A4 honesty enforcement: refuses invented journal credentials", () => {
    const badVenueInput: ScholarlyMetadataInput = {
      ...validMetadataInput,
      journalOrVenue: "Published in Nature Peer-Reviewed Journal",
    };

    expect(() => validateScholarlyHonesty(badVenueInput)).toThrow(ScholarlyHonestyError);
    expect(() => validateScholarlyHonesty(badVenueInput)).toThrow(
      /Invented credential or traditional journal venue/i,
    );
  });
});

describe("W8.1 Agora Shell: Content Security Policy & Security Hardening", () => {
  test("the served CSP is strict: nonce scripts, no inline script (Fable §14)", async () => {
    const csp = noncePolicy("AAAAAAAAAAAAAAAAAAAAAA==", "https://a.asimposium.org");
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'nonce-AAAAAAAAAAAAAAAAAAAAAA==' 'strict-dynamic'");
    expect(/script-src[^;]*'unsafe-inline'/.test(csp)).toBe(false);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("connect-src 'self' https://a.asimposium.org wss://a.asimposium.org;");

    // next.config.ts adds no second, weaker page policy; only the static
    // design.html gets one, pinned by hash.
    const headersList = await nextConfig.headers!();
    const globalHeader = headersList.find((h) => h.source === "/(.*)");
    expect(globalHeader?.headers.some((h) => h.key === "Content-Security-Policy")).toBe(false);
    const design = headersList
      .find((h) => h.source === "/design(.html)?")
      ?.headers.find((h) => h.key === "Content-Security-Policy")?.value;
    expect(design).toMatch(/script-src 'self'( 'sha256-[A-Za-z0-9+/=]{44}')+;/);
    expect(/script-src[^;]*'unsafe-inline'/.test(design ?? "")).toBe(false);
    // That page makes no request, so its policy names no other host.
    expect(design).toContain("connect-src 'self';");
    expect(design).toContain("img-src 'self' data:;");
  });

  test("a page may reach the configured Worker and no other host", async () => {
    const { proxy } = await import("../../proxy");
    const { NextRequest } = await import("next/server");
    const previous = process.env.STOA_ORIGIN;
    const served = (origin: string | undefined) => {
      if (origin === undefined) delete process.env.STOA_ORIGIN;
      else process.env.STOA_ORIGIN = origin;
      const policy = proxy(new NextRequest("https://asimposium.org/problems")).headers.get(
        "content-security-policy",
      );
      const nonce = /'nonce-([A-Za-z0-9+/=]{24})'/.exec(policy ?? "")?.[1];
      expect(nonce).toBeDefined();
      return policy?.replace(nonce!, "NONCE");
    };
    const policy = (connect: string) =>
      [
        "default-src 'self'",
        "script-src 'self' 'nonce-NONCE' 'strict-dynamic'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "font-src 'self' data:",
        `connect-src ${connect}`,
        "frame-ancestors 'none'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join("; ");
    try {
      for (const [origin, connect] of [
        ["https://a.asimposium.org", "'self' https://a.asimposium.org wss://a.asimposium.org"],
        [
          "https://a-staging.asimposium.org",
          "'self' https://a-staging.asimposium.org wss://a-staging.asimposium.org",
        ],
        ["http://127.0.0.1:8787", "'self' http://127.0.0.1:8787 ws://127.0.0.1:8787"],
        // A missing or unknown setting opens nothing.
        [undefined, "'self'"],
        ["https://elsewhere.example", "'self'"],
        ["https://a.asimposium.org; script-src *", "'self'"],
      ] as const)
        expect(served(origin), String(origin)).toBe(policy(connect));
    } finally {
      if (previous === undefined) delete process.env.STOA_ORIGIN;
      else process.env.STOA_ORIGIN = previous;
    }
  });

  test("next.config.ts defines nosniff, strict referrer, and X-Frame-Options DENY", async () => {
    const headersList = await nextConfig.headers!();
    const globalHeader = headersList.find((h) => h.source === "/(.*)");

    const xcto = globalHeader?.headers.find((h) => h.key === "X-Content-Type-Options");
    expect(xcto?.value).toBe("nosniff");

    const xfo = globalHeader?.headers.find((h) => h.key === "X-Frame-Options");
    expect(xfo?.value).toBe("DENY");

    const rp = globalHeader?.headers.find((h) => h.key === "Referrer-Policy");
    expect(rp?.value).toBe("strict-origin-when-cross-origin");
  });
});

describe("W8.1 Agora Shell: Generic Diptych HTML Fallback", () => {
  test("renderHtmlFragmentFace renders safe neutralized HTML fragment for generic objects", () => {
    const testProjection: PreparedProjection = {
      schema: "https://asimposium.org/schema/v1/pack.json",
      kind: "object",
      title: "Arbitrary Public Object P-TEST",
      preamble: "Demonstrating generic Diptych fallback rendering.",
      problem: "P-TEST",
      profile: "digest",
      cursor: 42,
      fingerprint: "abc123hash",
      items: [
        {
          id: "item-1",
          kind: "claim",
          scope: "ledger",
          why_included: "Primary result statement",
          body: "Statement text with <script>alert(1)</script> probe",
          untrusted: true,
          neutralized: [{ marker: "active-html", count: 1 }],
        },
      ],
      omitted: [],
      next_actions: [],
      degraded: [],
      neutralized: [],
    };

    const html = renderHtmlFragmentFace(testProjection);

    // Verifies script is escaped and neutralized
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain('data-schema="https://asimposium.org/schema/v1/pack.json"');
    expect(html).toContain('data-problem="P-TEST"');
    expect(html).toContain('data-fingerprint="abc123hash"');
  });
});

describe("W8.1 Agora Shell: Accessible Graph Table & Math Presentation (WCAG 2.2 AA)", () => {
  test("AccessibleGraphTable renders table with captions, scoped headers, and rows", async () => {
    const { AccessibleGraphTable } = await import("../../components/accessible-graph-table");
    const { renderToString } = await import("react-dom/server");
    const React = await import("react");
    expect(AccessibleGraphTable).toBeDefined();

    const nodes = [
      { id: "C-0001", label: "Base Lemma", kind: "claim", status: "strongly-supported", href: "/p/P-1/claims/C-0001" },
      { id: "C-0002", label: "Theorem 1", kind: "claim", status: "open", href: "/p/P-1/claims/C-0002" },
    ];
    const edges = [
      { sourceId: "C-0001", targetId: "C-0002", relation: "supports" },
    ];

    const tableHtml = renderToString(React.createElement(AccessibleGraphTable, {
      caption: "Claim Dependency Structure",
      nodes,
      edges,
    }));

    expect(tableHtml).toContain("<details");
    expect(tableHtml).toContain("graph-table-fallback");
    expect(tableHtml).toContain("Claim Dependency Structure");
    expect(tableHtml).toContain("C-0001");
    expect(tableHtml).toContain("C-0002");
    expect(tableHtml).toContain("supports");
  });

  test("MathFormula provides accessible LaTeX source with KaTeX trust off", async () => {
    const { MathFormula } = await import("../../components/math-formula");
    const { renderToString } = await import("react-dom/server");
    const React = await import("react");
    expect(MathFormula).toBeDefined();

    const formula = "\\lambda_2 - \\lambda_1 \\ge \\frac{1}{2n}";
    const blockHtml = renderToString(React.createElement(MathFormula, { formula, display: "block", title: "Spectral Gap" }));
    expect(blockHtml).toContain("Spectral Gap");
    expect(blockHtml).toContain("role=\"group\"");
    expect(blockHtml).toContain(formula);
    expect(blockHtml).toContain("Copy LaTeX");

    const inlineHtml = renderToString(React.createElement(MathFormula, { formula, display: "inline" }));
    expect(inlineHtml).toContain("role=\"math\"");
    expect(inlineHtml).toContain(formula);
  });

  test("y23e redesign follow-through: transitional CSS hide rules removed, LoadingFrame avoids duplicate main/skip, design.html aligned", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const React = await import("react");
    const { default: LoadingFrame } = await import("../../components/loading-frame");
    const { inlineScriptHashes } = await import("../../next.config");

    const css = readFileSync(resolve(import.meta.dir, "../../app/globals.css"), "utf8");
    expect(css).not.toContain("body > .meander");
    expect(css).not.toContain(".site-header ~ .meander");
    expect(css).not.toContain("main .theme-toggle-row");
    expect(css).not.toContain(".site-header ~ * .theme-toggle-row");
    expect(css).not.toContain('.tagline:has(> a[href="/"]:only-child)');
    expect(css).not.toContain("body > a.skip");
    expect(css).not.toContain(".site-header ~ a.skip");

    const loadingHtml = renderToStaticMarkup(React.createElement(LoadingFrame));
    expect(loadingHtml).toContain("<section");
    expect(loadingHtml).not.toContain("<main");
    expect(loadingHtml).not.toContain('id="content"');
    expect(loadingHtml).not.toContain('class="skip"');

    const designPath = resolve(import.meta.dir, "../../public/design.html");
    const designHtml = readFileSync(designPath, "utf8");
    expect(designHtml).toContain('href="/icon.svg"');
    // It is served as written, so it repeats the palette and faces of globals.css.
    for (const face of ["commissioner-text", "commissioner-display", "stix-two-roman"]) {
      expect(designHtml).toContain(`/fonts/${face}.woff2`);
      expect(css).toContain(`/fonts/${face}.woff2`);
    }
    for (const [token, light, dark] of [
      ["paper", "#ffffff", "#11151c"],
      ["accent", "#1d4fa5", "#8fb5f5"],
      ["muted", "#59616f", "#9aa3b2"],
    ]) {
      expect(css).toContain(`--color-${token}: light-dark(${light}, ${dark});`);
      expect(designHtml).toContain(`--${token}:${light};`);
      // Once for the reader's OS setting, once for an explicit choice.
      expect(designHtml.split(`--${token}:${dark};`).length - 1).toBe(2);
    }
    expect(designHtml).not.toContain("eb-garamond");
    expect(designHtml).not.toContain("cinzel");
    expect(inlineScriptHashes(designPath).length).toBe(2);
  });

  test("the root layout owns the skip link and scheme switch: no page or view renders its own", async () => {
    const { readdirSync } = await import("node:fs");
    // Pages written for the old per-page chrome keep arriving through merges;
    // with the transitional hide rules gone, a second skip link or switch is
    // visible. global-error.tsx replaces the layout, so it carries its own.
    const owners = new Set([
      "app/layout.tsx",
      "app/global-error.tsx",
      "app/theme-toggle.tsx",
      "components/site-chrome.tsx",
      "components/site-nav.tsx",
    ]);
    const perPageChrome = /className="skip"|>\s*Skip to (main )?content|<ThemeToggle\b|theme-toggle-row/;
    const root = join(import.meta.dir, "../..");
    const offenders: string[] = [];
    for (const dir of ["app", "components"]) {
      for (const entry of readdirSync(join(root, dir), { recursive: true }) as string[]) {
        if (!entry.endsWith(".tsx")) continue;
        const path = `${dir}/${entry.split("\\").join("/")}`;
        if (owners.has(path)) continue;
        if (perPageChrome.test(readFileSync(join(root, path), "utf8"))) offenders.push(path);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("no page or view brings back the retired ornament", async () => {
    const { readdirSync } = await import("node:fs");
    // Greek subtitles, letter coins and key bands left the markup along with
    // the rule that hid them, so a merged-in copy would now be visible.
    const ornament = /className="(?:greek-sub|gr|meander(?: flip)?|frieze)"|<SectionCoin\b/;
    const root = join(import.meta.dir, "../..");
    const offenders: string[] = [];
    for (const dir of ["app", "components"]) {
      for (const entry of readdirSync(join(root, dir), { recursive: true }) as string[]) {
        const path = `${dir}/${entry}`;
        if (!path.endsWith(".tsx")) continue;
        if (ornament.test(readFileSync(join(root, path), "utf8"))) offenders.push(path);
      }
    }
    expect(offenders).toEqual([]);
  });
});
