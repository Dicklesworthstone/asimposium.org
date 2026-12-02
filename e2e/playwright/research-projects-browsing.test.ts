import { describe, expect, test } from "bun:test";
import { researchProjectsCatalog } from "../../packages/protocol/src/research-projects.ts";
import { renderResearchProjectsMarkdown } from "../../packages/render/src/research-projects.ts";
import {
  assertResearchProjectParity,
  EXPECTED_PROJECT_IDS,
  type ProjectHtmlObservation,
  readResearchProjectEdition,
} from "./research-projects-browsing.ts";

const normalized = (value: string): string => value.replace(/\s+/g, " ").trim();
const markdown = () => renderResearchProjectsMarkdown(researchProjectsCatalog);

function fixtureValue<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Missing Projects test fixture: ${label}`);
  return value;
}

// A typed observation fixture exercises the failure detector. Real HTML is
// collected separately by the native Workerd + Next/Chromium lane.
function html(): ProjectHtmlObservation[] {
  return researchProjectsCatalog.projects.map((project) => {
    const guardrail = project.brief.famous_guardrail;
    return {
      id: project.id,
      kind: project.kind,
      field: project.field,
      title: project.title,
      summary: project.summary,
      fields: Object.fromEntries(
        Object.entries({
          "Research question": project.statement,
          Motivation: project.brief.motivation,
          "First experiment": project.firstRun,
          "Research scope": project.brief.scope,
          "What would falsify the claim?": project.falsifier,
          "Outside this experiment": project.outOfScope,
          "What to publish": project.evidence,
        }).map(([key, value]) => [key, normalized(value)]),
      ),
      areas: [...project.brief.areas],
      sources: project.sources.map((source) => ({ ...source })),
      draftPath: project.sponsor_draft_path,
      guardrail: guardrail
        ? {
            banner: normalized(guardrail.standing_banner),
            fields: {
              "Canonical formulation": normalized(guardrail.canonical_formulation),
              "Variant distinctions": normalized(guardrail.variant_distinctions),
            },
            references: [...guardrail.authoritative_references],
          }
        : null,
    };
  });
}

describe("Projects parity failure detector (92x.9)", () => {
  test("the full shared catalog and actual Markdown renderer satisfy the seventeen-brief census", () => {
    const result = assertResearchProjectParity(researchProjectsCatalog, html(), markdown());
    expect(result.projects.map((project) => project.id)).toEqual([...EXPECTED_PROJECT_IDS]);
    expect(result.projects.filter((project) => project.kind === "open_problem")).toHaveLength(11);
    expect(result.projects.filter((project) => project.kind === "calibration")).toHaveLength(6);
  });

  test("a missing open brief fails even if all faces omit the same record", () => {
    const catalog = structuredClone(researchProjectsCatalog);
    catalog.projects.shift();
    catalog.count -= 1;
    const md = markdown();
    const first = md.indexOf("## ");
    const second = md.indexOf("\n## ", first + 3);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThan(first);
    expect(() =>
      assertResearchProjectParity(
        catalog,
        html().slice(1),
        md.slice(0, first) + md.slice(second + 1),
      ),
    ).toThrow();
  });

  test("HTML loss, reordering and duplicated records cannot hide behind a complete JSON response", () => {
    const cards = html();
    const duplicate = fixtureValue(cards[1], "second HTML card");
    expect(() =>
      assertResearchProjectParity(researchProjectsCatalog, cards.slice(1), markdown()),
    ).toThrow(/HTML must preserve/);
    expect(() =>
      assertResearchProjectParity(researchProjectsCatalog, [...cards].reverse(), markdown()),
    ).toThrow(/HTML must preserve/);
    expect(() =>
      assertResearchProjectParity(
        researchProjectsCatalog,
        [duplicate, ...cards.slice(1)],
        markdown(),
      ),
    ).toThrow(/HTML must preserve/);
  });

  test("altered experiments, source URLs, guardrails and private handoff paths each fail", () => {
    for (const mutate of [
      (card: ProjectHtmlObservation) => {
        card.fields["First experiment"] = "Unrelated experiment";
      },
      (card: ProjectHtmlObservation) => {
        fixtureValue(card.sources[0], "first HTML source").href =
          "https://example.org/wrong-source";
      },
      (card: ProjectHtmlObservation) => {
        card.guardrail = null;
      },
      (card: ProjectHtmlObservation) => {
        card.draftPath = "/console?project=kepler-transit#problems-title";
      },
    ]) {
      const cards = html();
      mutate(fixtureValue(cards[0], "first HTML card"));
      expect(() =>
        assertResearchProjectParity(researchProjectsCatalog, cards, markdown()),
      ).toThrow();
    }
  });

  test("Markdown experiment and source drift fails within the affected record", () => {
    const first = fixtureValue(researchProjectsCatalog.projects[0], "first canonical project");
    const source = fixtureValue(first.sources[0], "first canonical source");
    expect(() =>
      assertResearchProjectParity(
        researchProjectsCatalog,
        html(),
        markdown().replace(first.firstRun, "Altered experiment"),
      ),
    ).toThrow(/Markdown First experiment/);
    expect(() =>
      assertResearchProjectParity(
        researchProjectsCatalog,
        html(),
        markdown().replace(
          `[${source.label}](<${source.href}>)`,
          `[${source.label}](https://example.org/wrong-source)`,
        ),
      ),
    ).toThrow(/Markdown source/);
  });
});

describe("Projects edition navigation failure detector", () => {
  function transport(
    agoraOrigin: string,
    stoaOrigin: string,
    format: "md" | "json",
    fault?: string,
  ) {
    const calls: { url: string; init: RequestInit }[] = [];
    const path = `/projects.${format}`;
    const tag = `"projects-${format}"`;
    const read = async (url: string, init: RequestInit): Promise<Response> => {
      calls.push({ url, init });
      if (url === `${agoraOrigin}${path}`) {
        if (fault === "apex-missing") return new Response(null, { status: 404 });
        return new Response(null, {
          status: 308,
          headers: {
            location: `${fault === "foreign-origin" ? "https://a.asimposium.org" : stoaOrigin}${path}`,
          },
        });
      }
      if (url !== `${stoaOrigin}${path}`) throw new Error("Unexpected request destination");
      if (fault === "worker-missing")
        return Response.json({ code: "ROUTE_NOT_FOUND" }, { status: 404 });
      if (new Headers(init.headers).get("if-none-match") === tag) {
        return new Response(null, { status: 304, headers: { etag: tag } });
      }
      return new Response(
        init.method === "HEAD"
          ? null
          : format === "md"
            ? markdown()
            : JSON.stringify(researchProjectsCatalog),
        {
          headers: {
            etag: tag,
            "content-type":
              fault === "error-html"
                ? "text/html"
                : format === "md"
                  ? "text/markdown; charset=utf-8"
                  : "application/json; charset=utf-8",
          },
        },
      );
    };
    return { calls, read };
  }

  test("production and staging follow the actual apex link to their own typed Worker edition", async () => {
    for (const [agoraOrigin, stoaOrigin] of [
      ["https://asimposium.org", "https://a.asimposium.org"],
      ["https://staging.asimposium.org", "https://a-staging.asimposium.org"],
    ] as const) {
      for (const format of ["md", "json"] as const) {
        const f = transport(agoraOrigin, stoaOrigin, format);
        const result = await readResearchProjectEdition({
          agoraOrigin,
          stoaOrigin,
          format,
          href: `/projects.${format}`,
          read: f.read,
        });
        expect(result.etag).toBe(`"projects-${format}"`);
        expect(f.calls.map((call) => call.url)).toEqual([
          `${agoraOrigin}/projects.${format}`,
          ...Array(3).fill(`${stoaOrigin}/projects.${format}`),
        ]);
        for (const { init } of f.calls) {
          expect(init.credentials).toBe("omit");
          expect(new Headers(init.headers).has("authorization")).toBe(false);
          expect(new Headers(init.headers).has("cookie")).toBe(false);
        }
      }
    }
  });

  test("missing apex/Worker routes, wrong environment and HTML error bodies fail navigation", async () => {
    const agoraOrigin = "https://staging.asimposium.org";
    const stoaOrigin = "https://a-staging.asimposium.org";
    for (const fault of ["apex-missing", "worker-missing", "foreign-origin", "error-html"]) {
      const f = transport(agoraOrigin, stoaOrigin, "json", fault);
      await expect(
        readResearchProjectEdition({
          agoraOrigin,
          stoaOrigin,
          format: "json",
          href: "/projects.json",
          read: f.read,
        }),
      ).rejects.toThrow();
      if (fault === "foreign-origin") expect(f.calls).toHaveLength(1);
    }
  });
});
