/** Compare actual Agora pages and PNGs with the anonymous Stoa responses
 * captured from the same disposable Worker. No sponsor credentials enter the browser. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SITE } from "../../apps/web/lib/site.ts";
import { parseUnambiguousJson } from "../../packages/contracts/src/canonical-json.ts";
import { FAMOUS_PROBLEM_GUARDRAIL_NOTICE } from "../../packages/contracts/src/ledger.ts";
import { statementVersionPath } from "../../packages/contracts/src/statements.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function checkShare(page, agora, face) {
  const field = page.locator("#suggested-share-textarea");
  const suggested = await field.inputValue();
  assert.ok(suggested.includes(FAMOUS_PROBLEM_GUARDRAIL_NOTICE));
  assert.ok(suggested.includes(`#${face.cursor}`));
  assert.ok(suggested.includes(await page.locator(".share-status-summary").innerText()));
  const meta = (property) =>
    page.locator(`meta[property="og:${property}"]`).first().getAttribute("content");
  assert.ok((await meta("description")) === suggested);
  await page.locator(".btn-share-copy").click();
  await page.locator('.share-actions-row [role="status"]').waitFor({ timeout: 5_000 });
  assert.ok(
    await field.evaluate(
      (el) =>
        document.activeElement === el &&
        el.selectionStart === 0 &&
        el.selectionEnd === el.value.length,
    ),
  );

  const declared = await meta("image");
  assert.ok(declared);
  const preview = await page.locator(".btn-og-preview").getAttribute("href");
  const imageUrl = new URL(declared, agora);
  assert.ok([agora, SITE.agora].includes(imageUrl.origin));
  assert.ok(!imageUrl.username && !imageUrl.password);
  assert.equal(imageUrl.pathname, preview);
  assert.equal(preview, `/p/${face.problem}/opengraph-image`);
  // Resolve the declared path against this run's Agora, even with production metadataBase.
  const image = await page.request.get(agora + preview + imageUrl.search, {
    maxRedirects: 0,
    timeout: 60_000,
  });
  assert.equal(image.status(), 200);
  assert.match(image.headers()["content-type"], /^image\/png/);
  const bytes = await image.body();
  const expected = parseUnambiguousJson(
    execFileSync("bun", ["scripts/suite/share-cards-e2e.ts", "--problem-face"], {
      cwd: root,
      input: JSON.stringify(face),
      encoding: "utf8",
      timeout: 30_000,
    }),
  );
  assert.equal(sha256(suggested), expected.text_sha256);
  const digest = sha256(bytes);
  assert.equal(digest, expected.image_sha256);
  const size = await page.evaluate(async (url) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    return [img.naturalWidth, img.naturalHeight];
  }, preview);
  assert.deepEqual(size, [1200, 630]);
  return digest;
}

async function checkNavigation(page, agora, stoa, { face, dossier, version, moves }) {
  const path = `/p/${face.problem}`;
  const formulation = page.locator('section[aria-labelledby="formulation-heading"]');
  assert.ok((await formulation.innerText()).includes(`Cite formulation S@${version}`));
  const scope = await formulation.locator('article[aria-label="Scope"]').innerText();
  assert.ok(scope.includes(dossier.scope));
  for (const format of ["json", "md"]) {
    const link = page.locator(`a[href="${stoa}${path}.${format}"]`).first();
    assert.ok(await link.isVisible(), "Missing canonical agent link");
  }
  const snapshot = { through: face.cursor };
  const statement = statementVersionPath(face.problem, version, "human", snapshot);
  const readStatement = formulation.getByRole("link", {
    name: "Read the full statement at this snapshot",
  });
  assert.equal(await readStatement.getAttribute("href"), statement);
  await readStatement.click();
  await page.waitForURL(agora + statement);
  assert.equal(await page.locator("main h1").innerText(), `Statement S@${version}`);
  const canonical = statementVersionPath(face.problem, version, "json", snapshot);
  assert.ok(face.next_actions.some(({ url }) => url === canonical));
  assert.ok(await page.locator(`a[href="${stoa}${canonical}"]`).isVisible());

  await page.getByRole("link", { name: "Read the current problem", exact: true }).click();
  await page.waitForURL(agora + path);
  await page.getByRole("link", { name: `Inspect current moves for ${face.problem}` }).click();
  await page.waitForURL(`${agora}${path}/moves`);
  const section = page.locator(`section[data-problem="${face.problem}"]`);
  assert.ok((await section.innerText()).includes(`Captured public cursor: ${face.cursor}.`));
  const headings = await section.locator("h3").allTextContents();
  assert.deepEqual(
    headings,
    [moves.primary_move, ...moves.alternatives]
      .filter(Boolean)
      .map((item, index) => `${index === 0 ? "Primary" : `Alternative ${index}`}: ${item.move}`),
  );
  assert.ok(await page.locator(`a[href="${stoa}${path}/moves.json"]`).isVisible());
}

export async function runFrontierBrowser({ startAgora, stopChild, launch, userAgent }) {
  const run = randomUUID();
  const revision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const start = performance.now();
  let phase = "worker";
  try {
    const { runFrontierJourney } = await import(
      "../../apps/wire/test/integration/seed-frontier-real-bindings.mjs"
    );
    await runFrontierJourney(async (stoa, problems) => {
      phase = "start-agora";
      assert.match(stoa, /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/);
      const agora = await startAgora(stoa, {});
      let browser;
      try {
        browser = await launch();
        const page = await browser.newPage({ userAgent });
        await page.context().grantPermissions([], { origin: agora.origin });
        const images = new Set();
        for (const item of problems) {
          const { face, version } = item;
          const started = performance.now();
          phase = "problem";
          const response = await page.goto(`${agora.origin}/p/${face.problem}`, {
            timeout: 120_000,
          });
          assert.equal(response?.status(), 200);
          assert.equal(await page.locator(".problem-id-chip").innerText(), face.problem);
          const status = await page.locator(".problem-status-chip strong").textContent();
          assert.equal(status, face.problem_status);
          assert.equal(
            await page.locator(".masthead .guardrail-alert-banner").textContent(),
            FAMOUS_PROBLEM_GUARDRAIL_NOTICE,
          );
          phase = "share";
          const digest = await checkShare(page, agora.origin, face);
          assert.ok(!images.has(digest), "Distinct problems must not share a fallback image");
          images.add(digest);
          phase = "navigation";
          await checkNavigation(page, agora.origin, stoa, item);
          console.log(
            JSON.stringify({
              stage: "seed-frontier-browser",
              environment: "local-next-dev",
              problem: face.problem,
              run_id: run,
              correlation_id: `${run}-${face.problem}`,
              version,
              cursor: face.cursor,
              lifecycle: status,
              image_sha256: digest,
              duration_ms: Math.round(performance.now() - started),
            }),
          );
        }
        assert.equal(images.size, 2);
        phase = "rebuild-and-cleanup";
      } finally {
        try {
          await browser?.close();
        } finally {
          await stopChild(agora.child);
        }
      }
    });
    phase = "complete";
  } catch (error) {
    // Assertion and Playwright errors can quote whole records. Retain only the
    // failing phase and a source location, including for dependency failures.
    const location = /\/(seed-frontier-(?:browsing|real-bindings)\.mjs:\d+:\d+)/.exec(
      error?.stack ?? "",
    );
    process.exitCode = 1;
    console.error(JSON.stringify({ phase, first_difference: location?.[1] ?? phase }));
  }
  console.log(
    JSON.stringify({
      stage: "seed-frontier-summary",
      phase,
      run_id: run,
      correlation_id: `${run}-summary`,
      base_revision: revision,
      version: process.versions.node,
      duration_ms: Math.round(performance.now() - start),
      expected: "pass",
      observed: phase === "complete" ? "pass" : "fail",
      retries: 0,
    }),
  );
}
