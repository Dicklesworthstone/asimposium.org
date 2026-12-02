import assert from "node:assert/strict";
import type { Page } from "@playwright/test";
import { ResearchProjectsResponseSchema } from "../../packages/contracts/src/research-projects.ts";
import { researchProjectsCatalog } from "../../packages/protocol/src/research-projects.ts";

// This independent census prevents a shared producer's omission from making
// all three faces agree on an accidentally smaller catalog (92x.9).
export const EXPECTED_PROJECT_IDS = [
  "seven-symbol-superpermutation",
  "ramsey-40-vertices",
  "pack-26-unit-squares",
  "sorting-network-17",
  "no-three-in-line-75",
  "costas-array-32",
  "smaller-five-color-unit-distance",
  "three-cubes-114",
  "vdw-two-colors-3704",
  "sign-matrix-determinant-23",
  "toi-700-additional-transit",
  "kepler-transit",
  "small-graphs",
  "decaying-vortex",
  "unit-fractions",
  "union-closed",
  "three-cubes",
] as const;

export interface ProjectHtmlObservation {
  id: string;
  kind: string | null;
  field: string;
  title: string;
  summary: string;
  fields: Record<string, string>;
  areas: string[];
  sources: { href: string; label: string }[];
  draftPath: string | null;
  guardrail: null | {
    banner: string;
    fields: Record<string, string>;
    references: string[];
  };
}

const normalized = (value: string): string => value.replace(/\s+/g, " ").trim();
type Catalog = ReturnType<typeof ResearchProjectsResponseSchema.parse>;
type Project = Catalog["projects"][number];

function scientificFields(project: Project): Record<string, string> {
  return {
    "Research question": project.statement,
    Motivation: project.brief.motivation,
    "First experiment": project.firstRun,
    "Research scope": project.brief.scope,
    "What would falsify the claim?": project.falsifier,
    "Outside this experiment": project.outOfScope,
    "What to publish": project.evidence,
  };
}

/** Used on actual browser/HTTP observations below and on deliberately damaged
 * observations in the negative suite. Fixtures alone are not native proof. */
export function assertResearchProjectParity(
  value: unknown,
  html: readonly ProjectHtmlObservation[],
  markdown: string,
): Catalog {
  const catalog = ResearchProjectsResponseSchema.parse(value);
  assert.deepEqual(
    catalog.projects.map((project) => project.id),
    EXPECTED_PROJECT_IDS,
    "the canonical catalog must preserve all seventeen ordered briefs",
  );
  assert.equal(catalog.count, 17);
  assert.deepEqual(catalog.omitted, [], "the complete editorial catalog omits no whole records");
  assert.deepEqual(
    html.map((project) => project.id),
    EXPECTED_PROJECT_IDS,
    "HTML must preserve every canonical brief in order",
  );
  const blocks = markdown.split(/^## /m).slice(1);
  assert.equal(blocks.length, 17, "Markdown must contain seventeen whole project records");
  const calibration = catalog.projects.filter((project) => project.kind === "calibration");
  assert.deepEqual(
    calibration.map((project) => project.id),
    EXPECTED_PROJECT_IDS.slice(11),
    "all six calibration experiments remain independently identifiable",
  );
  const calibrationChecks = [
    [
      /two public observing quarters/,
      /1%/,
      "https://exoplanetarchive.ipac.caltech.edu/overview/Kepler%2010b",
    ],
    [/seven-vertex graphs/, /graph6/, "https://users.cecs.anu.edu.au/~bdm/data/"],
    [
      /three progressively refined grids/,
      /grid-error table/,
      "https://doi.org/10.1093/mnras/stag1031",
    ],
    [/2 through 10,000/, /integer-arithmetic verifier/, "https://arxiv.org/abs/1107.1010"],
    [/four-element ground set/, /independent enumerator/, "https://arxiv.org/abs/2211.09055"],
    [/3 and 42/, /overflowing computation/, "https://www.pnas.org/doi/10.1073/pnas.2022377118"],
  ] as const;
  for (const [index, project] of calibration.entries()) {
    const checks = calibrationChecks[index];
    assert.ok(checks);
    assert.match(project.firstRun, checks[0], `${project.id}: bounded calibration experiment`);
    assert.match(project.evidence, checks[1], `${project.id}: independent evidence requirement`);
    assert.deepEqual(
      project.sources.map((source) => source.href),
      [checks[2]],
      `${project.id}: retained primary source`,
    );
  }
  assert.match(markdown, /admitted ledger problems/i);

  for (const [index, project] of catalog.projects.entries()) {
    const card = html[index];
    const block = blocks[index];
    assert.ok(card && block !== undefined);
    assert.equal(block.split("\n")[0], project.title, `${project.id}: Markdown heading/order`);
    assert.equal(card.kind, project.kind, `${project.id}: editorial kind`);
    for (const key of ["field", "title", "summary"] as const) {
      assert.equal(normalized(card[key]), normalized(project[key]), `${project.id}: HTML ${key}`);
      assert.ok(
        normalized(block).includes(normalized(project[key])),
        `${project.id}: Markdown ${key}`,
      );
    }
    assert.ok(block.includes(project.id), `${project.id}: Markdown stable identifier`);
    for (const [label, text] of Object.entries(scientificFields(project))) {
      assert.equal(card.fields[label], normalized(text), `${project.id}: HTML ${label}`);
      assert.ok(normalized(block).includes(normalized(text)), `${project.id}: Markdown ${label}`);
    }
    assert.deepEqual(card.areas, project.brief.areas, `${project.id}: scientific areas`);
    assert.deepEqual(card.sources, project.sources, `${project.id}: source labels and URLs`);
    assert.equal(
      card.draftPath,
      project.sponsor_draft_path,
      `${project.id}: private editor handoff`,
    );
    assert.ok(block.includes(project.sponsor_draft_path), `${project.id}: Markdown handoff`);
    for (const source of project.sources) {
      assert.ok(
        block.includes(`[${source.label}](<${source.href}>)`),
        `${project.id}: Markdown source`,
      );
      assert.equal(new URL(source.href).protocol, "https:", `${project.id}: safe source scheme`);
    }
    for (const area of project.brief.areas) {
      assert.ok(block.includes(area), `${project.id}: Markdown scientific area`);
    }
    const guardrail = project.brief.famous_guardrail;
    if (guardrail) {
      assert.ok(card.guardrail, `${project.id}: famous-problem guardrail`);
      assert.equal(card.guardrail.banner, normalized(guardrail.standing_banner));
      assert.equal(
        card.guardrail.fields["Canonical formulation"],
        normalized(guardrail.canonical_formulation),
      );
      assert.equal(
        card.guardrail.fields["Variant distinctions"],
        normalized(guardrail.variant_distinctions),
      );
      assert.deepEqual(card.guardrail.references, guardrail.authoritative_references);
      for (const text of [
        guardrail.standing_banner,
        guardrail.canonical_formulation,
        guardrail.variant_distinctions,
        ...guardrail.authoritative_references,
      ]) {
        assert.ok(
          normalized(block).includes(normalized(text)),
          `${project.id}: Markdown guardrail`,
        );
      }
    } else {
      assert.equal(card.guardrail, null, `${project.id}: no invented guardrail`);
    }
  }
  return catalog;
}

type FetchProjectEdition = (url: string, init: RequestInit) => Promise<Response>;
const USER_AGENT = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";

/** Follow the href actually rendered by Next through its real redirect. An
 * absent route, wrong environment or error document cannot pass as a catalog. */
export async function readResearchProjectEdition({
  href,
  format,
  agoraOrigin,
  stoaOrigin,
  read = (url, init) => fetch(url, init),
}: {
  href: string;
  format: "md" | "json";
  agoraOrigin: string;
  stoaOrigin: string;
  read?: FetchProjectEdition;
}) {
  const apex = new URL(href, agoraOrigin);
  const expected = new URL(`/projects.${format}`, stoaOrigin);
  assert.equal(
    apex.href,
    new URL(`/projects.${format}`, agoraOrigin).href,
    "the rendered edition link remains on this Agora deployment",
  );
  const options: RequestInit = {
    redirect: "manual",
    credentials: "omit",
    headers: { "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(15_000),
  };
  const redirect = await read(apex.href, options);
  assert.equal(redirect.status, 308, `the actual ${format} edition link must redirect`);
  assert.equal(
    new URL(redirect.headers.get("location") ?? "", apex).href,
    expected.href,
    "the edition redirect must stay on this deployment's Stoa",
  );
  const response = await read(expected.href, { ...options, redirect: "error" });
  assert.equal(response.status, 200, `the ${format} Worker edition must be available`);
  const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim();
  assert.equal(mediaType, format === "md" ? "text/markdown" : "application/json");
  const body = await response.text();
  assert.ok(Buffer.byteLength(body) <= 512 * 1024, "catalog response is bounded");
  const etag = response.headers.get("etag");
  assert.ok(etag, `${format}: missing representation validator`);
  const head = await read(expected.href, { ...options, redirect: "error", method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("etag"), etag);
  assert.equal(await head.text(), "");
  const cached = await read(expected.href, {
    ...options,
    redirect: "error",
    headers: { "user-agent": USER_AGENT, "if-none-match": etag },
  });
  assert.equal(cached.status, 304);
  assert.equal(await cached.text(), "");
  return { body, etag };
}

export async function researchProjectsBrowsing({
  page,
  agora,
  target,
  record,
}: {
  page: Page;
  agora: { origin: string };
  target: { origin: string };
  record: (name: string, pass: boolean, detail?: unknown) => void;
}) {
  const cards = await page.locator("main article.project-brief").evaluateAll((elements) => {
    const text = (element: Element | null) =>
      (element?.textContent ?? "").replace(/\s+/g, " ").trim();
    const fields = (element: Element) =>
      Object.fromEntries(
        [...element.querySelectorAll("dl > dt")].map((term) => [
          text(term),
          text(term.nextElementSibling),
        ]),
      );
    return elements.map((element) => {
      const heading = element.querySelector("h3, h2");
      const guardrail = element.querySelector(".project-guardrail");
      const areas = [...element.querySelectorAll("dl > dt")].find(
        (term) => text(term) === "Areas",
      )?.nextElementSibling;
      return {
        id: element.id,
        kind: element.getAttribute("data-project-kind"),
        field: text(element.querySelector(".project-field")),
        title: text(heading),
        summary: text(heading?.nextElementSibling ?? null),
        fields: fields(element),
        areas: [...(areas?.querySelectorAll("[data-project-area]") ?? [])].map(text),
        sources: [...element.querySelectorAll(".project-source a")].map((link) => ({
          href: link.getAttribute("href") ?? "",
          label: text(link),
        })),
        draftPath: element.querySelector('a[href^="/console?"]')?.getAttribute("href") ?? null,
        guardrail:
          guardrail === null
            ? null
            : {
                banner: text(guardrail.querySelector(".project-standing-banner")),
                fields: fields(guardrail),
                references: [...guardrail.querySelectorAll(".project-guardrail-sources a")].map(
                  (link) => link.getAttribute("href") ?? "",
                ),
              },
      };
    });
  });
  const editions = page.getByRole("navigation", {
    name: "Agent editions of the research projects catalog",
  });
  const mdHref = await editions
    .getByRole("link", { name: "Markdown catalog", exact: true })
    .getAttribute("href");
  const jsonHref = await editions
    .getByRole("link", { name: "JSON catalog", exact: true })
    .getAttribute("href");
  assert.ok(mdHref && jsonHref);
  const scope = { agoraOrigin: agora.origin, stoaOrigin: target.origin };
  const markdown = await readResearchProjectEdition({ ...scope, href: mdHref, format: "md" });
  const json = await readResearchProjectEdition({ ...scope, href: jsonHref, format: "json" });
  assert.notEqual(markdown.etag, json.etag, "representations have distinct validators");
  const catalog = assertResearchProjectParity(JSON.parse(json.body), cards, markdown.body);
  assert.deepEqual(
    catalog,
    researchProjectsCatalog,
    "mounted Worker serves the complete authored projection",
  );
  record(
    "no-js Projects: all seventeen ordered briefs and scientific fields agree across HTML, Markdown and JSON",
    true,
  );
  record(
    "Projects: actual apex edition redirects reach typed Worker bodies with HEAD and 304 support",
    true,
  );
  record(
    "no-js Projects: all six calibration experiments retain evidence, falsifiers, scope and primary sources",
    true,
  );
  assert.throws(
    () => assertResearchProjectParity(catalog, cards.slice(1), markdown.body),
    /HTML must preserve every canonical brief/,
  );
  const altered = structuredClone(cards);
  assert.ok(altered[0]);
  altered[0].fields["First experiment"] = "Different experiment: this must fail parity.";
  assert.throws(
    () => assertResearchProjectParity(catalog, altered, markdown.body),
    /HTML First experiment/,
  );
  const alteredSource = structuredClone(cards);
  assert.ok(alteredSource[0]?.sources[0]);
  alteredSource[0].sources[0].href = "https://example.org/wrong-source";
  assert.throws(
    () => assertResearchProjectParity(catalog, alteredSource, markdown.body),
    /source labels and URLs/,
  );
  record(
    "Projects: missing-open-brief, changed-experiment and changed-source controls fail the native parity assertion",
    true,
  );
  for (const id of [EXPECTED_PROJECT_IDS[0], EXPECTED_PROJECT_IDS[11]]) {
    const project = catalog.projects.find((item) => item.id === id);
    assert.ok(project);
    await page.locator(`article.project-brief#${id} a[href^="/console?"]`).click();
    await page.waitForURL(new URL(project.sponsor_draft_path, agora.origin).href);
    assert.equal(
      new URL(page.url()).search,
      new URL(project.sponsor_draft_path, agora.origin).search,
    );
    await page.goto(`${agora.origin}/projects`, { waitUntil: "load" });
  }
  record("no-js Projects: open and calibration briefs retain real private-editor navigation", true);
}
