import assert from "node:assert/strict";
import type { Page } from "@playwright/test";
import {
  ERROR_DICTIONARY,
  ERROR_DICTIONARY_SCHEMA_ID,
  ErrorDictionaryResponseSchema,
  ErrorDocumentationResponseSchema,
} from "../../packages/contracts/src/error-dictionary.ts";
import { PROBLEM_TYPE_PREFIX, ProblemDocumentSchema } from "../../packages/contracts/src/problem.ts";

const USER_AGENT = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
export async function errorDictionaryBrowsing({ page, agora, target, record }: {
  page: Page;
  agora: { origin: string };
  target: { origin: string };
  record: (name: string, pass: boolean, detail?: unknown) => void;
}) {
  const read = (path: string, init: RequestInit = {}) => fetch(target.origin + path, {
    ...init,
    headers: { "user-agent": USER_AGENT, "accept-encoding": "identity", ...init.headers },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  // This actual mounted refusal names its documentation; no fixture supplies
  // the error code or a successful page in place of the running product.
  const rejected = await read("/projects.json?format=not-supported");
  assert.equal(rejected.status, 400);
  const refusal = ProblemDocumentSchema.parse(await rejected.json());
  assert.equal(refusal.code, "UNKNOWN_FORMAT");
  assert.equal(refusal.type, PROBLEM_TYPE_PREFIX + refusal.code);
  const response = await page.goto(new URL(new URL(refusal.type).pathname, agora.origin).href);
  assert.ok(response);
  assert.equal(response.status(), 200);
  const previous = response.request().redirectedFrom();
  assert.ok(previous, "the advertised type path must actually traverse the Agora redirect");
  assert.equal((await previous.response())?.status(), 308);
  assert.equal(page.url(), target.origin + "/errors/UNKNOWN_FORMAT.html");
  const expected = ERROR_DICTIONARY.errors.find((entry) => entry.code === refusal.code);
  assert.ok(expected);
  assert.equal(await page.locator("main section p").first().textContent(), expected.meaning);
  assert.equal(await page.locator("dd").first().textContent(), String(expected.recoverable));
  record("error type: a real refusal navigates through Agora308 to meaningful Worker HTML", true);

  const json = await read("/errors.json");
  assert.equal(json.status, 200);
  const dictionary = ErrorDictionaryResponseSchema.parse(await json.json());
  assert.deepEqual(dictionary, ERROR_DICTIONARY);
  const capabilities = await read("/capabilities");
  assert.equal(capabilities.status, 200);
  assert.deepEqual((await capabilities.json()).error_dictionary, dictionary);
  const schema = await read("/schemas/error-dictionary.v1.json");
  assert.equal(schema.status, 200);
  assert.equal((await schema.json()).$id, ERROR_DICTIONARY_SCHEMA_ID);
  record("error dictionary: all235 declared codes and served schema agree with capabilities", true);

  for (const suffix of ["json", "md"]) {
    const edition = await page.getByRole("link", { name: suffix === "json" ? "JSON" : "Markdown", exact: true }).getAttribute("href");
    assert.equal(edition, "/errors/UNKNOWN_FORMAT." + suffix);
    const result = await read(edition);
    assert.equal(result.status, 200);
    if (suffix === "json") {
      assert.deepEqual(ErrorDocumentationResponseSchema.parse(await result.json()).error, expected);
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
  assert.equal(opaque.length, 39);
  assert.equal(new Set(opaque.map((entry) => entry.meaning)).size, 1);
  assert.ok(opaque.every((entry) => entry.recoverable === false));
  record("error negatives: unknown codes stay404 and opaque codes share one explanation", true);
}
