import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";
import { retainWranglerBuilder } from "./wrangler-builder-lifecycle.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const origin = "http://127.0.0.1:8787";
const userAgent = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
const server = createTestHarness({
  root,
  workers: [
    {
      config: {
        name: "asimposium-error-reference-proof",
        main: `${root}/apps/wire/src/index.ts`,
        compatibility_date: "2026-08-13",
        compatibility_flags: ["nodejs_compat"],
        rules: [{ type: "Text", globs: ["**/*.md", "**/*.txt"], fallthrough: true }],
        vars: { STOA_ORIGIN: origin, AGORA_ORIGIN: "https://staging.asimposium.org" },
      },
    },
  ],
});

const releaseWranglerBuilder = retainWranglerBuilder();
try {
  await server.listen();
  const worker = server.getWorker();
  const fetch = (path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("user-agent", userAgent);
    return worker.fetch(`${origin}${path}`, { ...init, headers });
  };
  const indexResponse = await fetch("/errors.json");
  assert.equal(
    indexResponse.status,
    200,
    "production entrypoint serves the dictionary without storage bindings",
  );
  const dictionary = await indexResponse.json();
  const codes = dictionary.errors.map((entry) => entry.code);
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(codes.includes("MISSING_FALSIFIER") && codes.includes("POLICY_DENIED"));

  const fixture = JSON.parse(
    await readFile(
      `${root}/packages/contracts/test/fixtures/valid/problem-missing-falsifier.json`,
      "utf8",
    ),
  );
  const reference = await fetch("/errors/MISSING_FALSIFIER.json");
  assert.equal(reference.status, 200);
  const jsonTag = reference.headers.get("etag");
  assert.ok(jsonTag);
  assert.match(reference.headers.get("cache-control") ?? "", /public/);
  assert.match(reference.headers.get("vary") ?? "", /Accept/);
  const document = await reference.json();
  assert.deepEqual(
    document.specimen,
    fixture,
    "bundled specimen matches the independently read corpus",
  );
  assert.equal(document.specimen.detail, fixture.detail);
  assert.ok(
    document.meaning.includes("refute"),
    "general meaning is not a diagnosis from one specimen",
  );
  assert.equal(document.recoverable, true);
  assert.equal(document.fix_hint, fixture.fix_hint);
  assert.equal(new URL(document.type).pathname, "/errors/MISSING_FALSIFIER");

  const markdown = await fetch("/errors/MISSING_FALSIFIER.md");
  assert.equal(markdown.status, 200);
  assert.match(markdown.headers.get("content-type") ?? "", /text\/markdown/);
  const markdownBody = await markdown.text();
  assert.ok(markdownBody.includes(fixture.detail) && markdownBody.includes(fixture.fix_hint));
  assert.notEqual(markdown.headers.get("etag"), jsonTag);

  const human = await fetch("/errors/MISSING_FALSIFIER", { headers: { accept: "text/html" } });
  assert.equal(human.status, 200);
  assert.match(human.headers.get("content-type") ?? "", /text\/html/);
  assert.ok((await human.text()).includes("Published specimen"));

  const head = await fetch("/errors/MISSING_FALSIFIER.json", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("etag"), jsonTag);
  assert.equal(await head.text(), "");
  for (const method of ["GET", "HEAD"]) {
    const conditional = await fetch("/errors/MISSING_FALSIFIER.json", {
      method,
      headers: { "if-none-match": `"unrelated", W/${jsonTag}` },
    });
    assert.equal(conditional.status, 304);
    assert.equal(conditional.headers.get("etag"), jsonTag);
    assert.equal(await conditional.text(), "");
  }

  const unauthorized = await (await fetch("/errors/UNAUTHORIZED.json")).json();
  const policy = await (await fetch("/errors/POLICY_DENIED.json")).json();
  const { code: _a, type: _b, ...unauthorizedHelp } = unauthorized;
  const { code: _c, type: _d, ...policyHelp } = policy;
  assert.deepEqual(
    policyHelp,
    unauthorizedHelp,
    "opaque codes share one non-diagnostic help block",
  );
  assert.equal(policy.specimen, undefined);
  const credentialed = await (
    await fetch("/errors/POLICY_DENIED.json?secret=PRIVATE_SENTINEL", {
      headers: { authorization: "Bearer PRIVATE_SENTINEL", cookie: "session=PRIVATE_SENTINEL" },
    })
  ).json();
  assert.deepEqual(credentialed, policy);

  for (const suffix of [".json", ".md"]) {
    const unknown = await fetch(`/errors/PRIVATE_SENTINEL${suffix}`, {
      headers: { "if-none-match": "*" },
    });
    assert.equal(unknown.status, 404);
    assert.match(unknown.headers.get("cache-control") ?? "", /no-store/);
    assert.ok(!(await unknown.text()).includes("PRIVATE_SENTINEL"));
    const unknownHead = await fetch(`/errors/PRIVATE_SENTINEL${suffix}`, { method: "HEAD" });
    assert.equal(unknownHead.status, 404);
    assert.equal(await unknownHead.text(), "");
  }
  const capabilitiesResponse = await fetch("/capabilities");
  assert.equal(capabilitiesResponse.status, 200);
  const capabilities = await capabilitiesResponse.json();
  assert.equal(capabilities.error_dictionary, `${origin}/errors.json`);
  assert.equal(capabilities.error_definitions.errors.length, codes.length);
  assert.equal(
    capabilities.error_definitions.errors.find((entry) => entry.code === "MISSING_FALSIFIER")
      .recoverable,
    true,
  );
  assert.equal(
    (await worker.fetch(capabilities.error_dictionary, { headers: { "User-Agent": userAgent } }))
      .status,
    200,
  );

  console.log(
    JSON.stringify({
      kind: "error-documentation-real-bindings",
      status: "pass",
      runtime: `node ${process.version}`,
      references: codes.length,
      boundary:
        "production entrypoint in local Workerd; static references need no storage or authorization bindings; no hosted deployment claim",
    }),
  );
} finally {
  try {
    await server.close();
  } finally {
    await releaseWranglerBuilder();
  }
}
