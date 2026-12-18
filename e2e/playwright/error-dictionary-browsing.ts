import assert from "node:assert/strict";
import type { Page } from "@playwright/test";
import {
  ERROR_DEFINITIONS,
  ERROR_DICTIONARY_SCHEMA_ID,
  ErrorDictionaryResponseSchema,
  ErrorDocumentationResponseSchema,
} from "../../packages/contracts/src/error-dictionary.ts";
import { ERROR_DICTIONARY } from "../../packages/contracts/src/error-documentation.ts";
import {
  OPAQUE_PROBLEM_CODES,
  PROBLEM_TYPE_PREFIX,
  ProblemDocumentSchema,
} from "../../packages/contracts/src/problem.ts";

const USER_AGENT = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
export async function errorDictionaryBrowsing({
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
  const read = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("user-agent", USER_AGENT);
    headers.set("accept-encoding", "identity");
    return fetch(target.origin + path, {
      ...init,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  };
  // This actual mounted refusal names its documentation; no fixture supplies
  // the error code or a successful page in place of the running product.
  const rejected = await read("/projects.json?format=not-supported");
  assert.equal(rejected.status, 400);
  const refusal = ProblemDocumentSchema.parse(await rejected.json());
  assert.equal(refusal.code, "UNKNOWN_FORMAT");
  assert.equal(refusal.type, PROBLEM_TYPE_PREFIX + refusal.code);
  const humanUrl = new URL(new URL(refusal.type).pathname, agora.origin).href;
  const response = await page.goto(humanUrl);
  assert.ok(response);
  assert.equal(response.status(), 200);
  assert.equal(page.url(), humanUrl);
  const expected = ERROR_DICTIONARY.errors.find((entry) => entry.code === refusal.code);
  assert.ok(expected);
  assert.equal(
    await page
      .locator("article.error-reference h2")
      .filter({ hasText: /^Meaning$/ })
      .evaluate((element) => element.nextElementSibling?.textContent),
    expected.meaning,
  );
  assert.equal(
    await page
      .locator("article.error-reference dt")
      .filter({ hasText: /^Recoverable$/ })
      .evaluate((element) => element.nextElementSibling?.textContent),
    String(expected.recoverable),
  );
  record("error type: a real refusal reaches the meaningful shared Agora human reference", true);

  const json = await read("/errors.json");
  assert.equal(json.status, 200);
  const dictionary = ErrorDictionaryResponseSchema.parse(await json.json());
  assert.equal(
    dictionary.errors.length,
    ERROR_DICTIONARY.errors.length,
    "served error dictionary count matches the canonical @asimposium/contracts dictionary",
  );
  assert.ok(
    dictionary.errors.length >= 250,
    "canonical error dictionary retains all registered codes including FELLOW_CLAIM_RATE_LIMITED",
  );
  assert.ok(dictionary.errors.some((entry) => entry.code === "ARTIFACT_PARTS_MISSING"));
  assert.ok(dictionary.errors.some((entry) => entry.code === "FELLOW_CLAIM_RATE_LIMITED"));
  assert.deepEqual(dictionary, ERROR_DICTIONARY);
  const capabilities = await read("/capabilities");
  assert.equal(capabilities.status, 200);
  const capability = await capabilities.json();
  assert.equal(capability.error_dictionary, target.origin + "/errors.json");
  assert.deepEqual(capability.error_definitions, ERROR_DEFINITIONS);
  const schema = await read("/schemas/error-dictionary.v1.json");
  assert.equal(schema.status, 200);
  assert.equal((await schema.json()).$id, ERROR_DICTIONARY_SCHEMA_ID);
  record(
    `error dictionary: all ${dictionary.errors.length} registered codes and served schema agree with capabilities`,
    true,
  );

  for (const suffix of ["json", "md"]) {
    await page.goto(humanUrl);
    const edition = await page
      .getByRole("link", { name: suffix === "json" ? "JSON" : "Markdown", exact: true })
      .getAttribute("href");
    assert.equal(edition, "/errors/UNKNOWN_FORMAT." + suffix);
    const [navigated] = await Promise.all([
      page.waitForNavigation({ waitUntil: "load" }),
      page
        .getByRole("link", { name: suffix === "json" ? "JSON" : "Markdown", exact: true })
        .click(),
    ]);
    assert.ok(navigated);
    assert.equal(navigated.status(), 200);
    const redirected = navigated.request().redirectedFrom();
    assert.ok(redirected);
    assert.equal((await redirected.response())?.status(), 308);
    assert.equal(page.url(), target.origin + edition);
    const result = await read(edition);
    assert.equal(result.status, 200);
    if (suffix === "json") {
      const document = ErrorDocumentationResponseSchema.parse(await result.json());
      assert.equal(document.code, expected.code);
      assert.equal(document.meaning, expected.meaning);
      assert.equal(document.recoverable, expected.recoverable);
    } else {
      const markdown = await result.text();
      assert.ok(markdown.includes(expected.meaning));
      assert.ok(markdown.includes("Recoverable: true"));
    }
    const etag = result.headers.get("etag");
    assert.ok(etag);
    const head = await read(edition, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("etag"), etag);
    assert.equal(await head.text(), "");
    const conditional = await read(edition, { headers: { "if-none-match": etag } });
    assert.equal(conditional.status, 304);
    assert.equal(await conditional.text(), "");
  }
  record("error editions: actual links reach typed JSON/Markdown with HEAD and304 support", true);

  for (const code of ["__proto__", "UNKNOWN_CODE", "MISSING_FALSIFIER.js"]) {
    const unknown = await read("/errors/" + code + ".json");
    assert.equal(unknown.status, 404);
  }
  const opaque = dictionary.errors.filter((entry) => entry.transparency === "opaque");
  assert.equal(opaque.length, OPAQUE_PROBLEM_CODES.length + 1);
  assert.ok(opaque.some((entry) => entry.code === "POLICY_DENIED"));
  assert.ok(opaque.length >= 49);
  assert.equal(new Set(opaque.map((entry) => entry.meaning)).size, 1);
  assert.ok(opaque.every((entry) => entry.recoverable === false));
  record("error negatives: unknown codes stay404 and opaque codes share one explanation", true);
}
