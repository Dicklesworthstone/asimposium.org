import { expect, test } from "bun:test";
import { errorDictionary, errorDocumentation } from "@asimposium/contracts";
import { escapeHtml } from "@asimposium/render";
import { renderToStaticMarkup } from "react-dom/server";
import ErrorPage, { generateMetadata, generateStaticParams } from "../../app/errors/[code]/page.tsx";
import ErrorsPage from "../../app/errors/page.tsx";
import config from "../../next.config.ts";

test("Agora displays the same contract meaning, repair guidance and specimen boundary", async () => {
  const document = errorDocumentation("MISSING_FALSIFIER")!;
  const props = { params: Promise.resolve({ code: document.code }) };
  const html = renderToStaticMarkup(await ErrorPage(props));
  for (const text of [document.code, document.meaning, document.fix_hint, document.recovery_guidance, document.specimen_notice!]) {
    expect(html).toContain(escapeHtml(text));
  }
  expect(html).toContain('href="/errors/MISSING_FALSIFIER.md"');
  expect(html).toContain('href="/errors/MISSING_FALSIFIER.json"');
  expect((await generateMetadata(props)).title).toContain(document.code);
});

test("Agora registers every reference, renders the index and rejects unknown codes", async () => {
  expect(generateStaticParams().map((entry) => entry.code)).toEqual(errorDictionary().errors.map((entry) => entry.code));
  const html = renderToStaticMarkup(ErrorsPage());
  expect(html).toContain("Error dictionary");
  expect(html).toContain('href="/errors/POLICY_DENIED"');
  await expect(ErrorPage({ params: Promise.resolve({ code: "NOT_A_PUBLIC_CODE" }) })).rejects.toThrow();
  expect((await generateMetadata({ params: Promise.resolve({ code: "NOT_A_PUBLIC_CODE" }) })).robots).toEqual({ index: false });
});

test("opaque human references keep the shared help and never render a specimen", async () => {
  const html = renderToStaticMarkup(await ErrorPage({ params: Promise.resolve({ code: "POLICY_DENIED" }) }));
  expect(html).toContain(escapeHtml(errorDocumentation("POLICY_DENIED")!.meaning));
  expect(html).not.toContain("Published specimen");
});

test("Agora machine faces permanently redirect to the configured Stoa origin", async () => {
  const previous = process.env.STOA_ORIGIN;
  try {
    process.env.STOA_ORIGIN = "https://a-staging.asimposium.org";
    const redirects = await config.redirects!();
    for (const suffix of ["md", "json"]) {
      for (const path of [`/errors.${suffix}`, `/errors/:code.${suffix}`]) {
        expect(redirects.find((entry) => entry.source === path)).toEqual({
          source: path, destination: `https://a-staging.asimposium.org${path}`, permanent: true,
        });
      }
    }
    expect(redirects.some((entry) => entry.source === "/errors/:code")).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.STOA_ORIGIN;
    else process.env.STOA_ORIGIN = previous;
  }
});
