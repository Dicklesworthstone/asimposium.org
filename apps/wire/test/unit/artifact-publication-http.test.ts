import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ArtifactPublicationRetryRequestSchema } from "@asimposium/contracts/artifact-publications";
import type { FellowCredentialBinding } from "../../src/enrollment/service.ts";
import {
  artifactPublicationRoute,
  handleArtifactPublicationHttp,
  PUBLICATION_BODY_BYTES,
  PublicationHttpError,
  type PublicationHttpOperations,
  readPublicationRequestBody,
} from "../../src/krater/artifact-publication-http.ts";

const upload = `AU-${"a".repeat(32)}`,
  publication = `AP-${"b".repeat(32)}`;
const publishPath = `/v1/artifacts/${upload}/publish`,
  statusPath = `/v1/artifact-publications/${publication}`;
const retryPath = `${statusPath}/retry`;
const manifestPath = `/p/P-DEMO/artifacts/${publication}.json`,
  listPath = "/p/P-DEMO/evidence/E-1/artifacts.json";
const input = {
  session_id: `S-${"A".repeat(26)}`,
  evidence_id: "E-1",
  evidence_digest: `sha256:${"c".repeat(64)}`,
  publish: true as const,
  license: "CC-BY-4.0" as const,
};
const actor = { fellowId: "fellow-one", credentialProfile: "bearer" } as FellowCredentialBinding;
const receipt = {
  publication_id: publication,
  status_path: statusPath,
  initial_delivery: "queued",
  verification: "bytes-only",
};
const retryInput = { session_id: input.session_id, expected_retry_generation: 0 };
const retryReceipt = {
  schema: "https://a.asimposium.org/schemas/artifact-publications.v1.json",
  publication_id: publication,
  problem_id: "P-DEMO",
  retry_id: `APR-${"d".repeat(32)}`,
  retry_generation: 1,
  requeued_at: 100,
  initial_delivery: "queued",
  status_path: statusPath,
};
const request = (path = publishPath, init: RequestInit = {}) =>
  new Request(`https://a.asimposium.org${path}`, init);
const post = (body: unknown = input, extra: Record<string, string> = {}) =>
  request(publishPath, {
    method: "POST",
    headers: {
      authorization: "Bearer TEST-TOKEN",
      "content-type": "application/json",
      "idempotency-key": "publish-1",
      ...extra,
    },
    body: JSON.stringify(body),
  });
const retryPost = (body: unknown = retryInput, extra: Record<string, string> = {}) =>
  request(retryPath, {
    method: "POST",
    headers: {
      authorization: "Bearer TEST-TOKEN",
      "content-type": "application/json",
      "idempotency-key": "retry-1",
      ...extra,
    },
    body: JSON.stringify(body),
  });
function fixture() {
  const calls: unknown[][] = [];
  const ops: PublicationHttpOperations = {
    async authenticate(token) {
      calls.push(["auth", token]);
      return actor;
    },
    // This port tests transport success/refusal plumbing, not Zod acceptance.
    // The shared contract has separate native contract tests.
    decodeRequest(value) {
      calls.push(["decode"]);
      return value && typeof value === "object" && "publish" in value && value.publish === true
        ? input
        : undefined;
    },
    decodeRetryRequest(value) {
      calls.push(["decodeRetry"]);
      const parsed = ArtifactPublicationRetryRequestSchema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    },
    problem(value) {
      calls.push(["problem", value.code]);
      return new Response(
        JSON.stringify({
          type: `https://asimposium.org/errors/${value.code}`,
          title: value.title,
          code: value.code,
          status: value.status,
          detail: value.detail,
          fix_hint: value.fixHint,
          ...(value.rule ? { rule: value.rule } : {}),
          ...value.extensions,
        }),
        {
          status: value.status,
          headers: { "content-type": "application/problem+json", ...value.headers },
        },
      );
    },
    async publish(...args) {
      calls.push(["publish", ...args]);
      return receipt;
    },
    async inventory(...args) {
      calls.push(["inventory", ...args]);
      return { items: [], next_after: null, next_path: null };
    },
    async retry(...args) {
      calls.push(["retry", ...args]);
      return retryReceipt;
    },
    async status(...args) {
      calls.push(["status", ...args]);
      return { ...receipt, delivery: "queued", download_url: null, recovery: null };
    },
    async manifest(...args) {
      calls.push(["manifest", ...args]);
      return { face: { publication_id: publication, verification: "bytes-only" }, unlisted: false };
    },
    async evidence(...args) {
      calls.push(["evidence", ...args]);
      return {
        unlisted: false,
        face: {
          artifacts: [],
          after: args[2],
          through: args[3] ?? 100,
          next_after: null,
          next_path: null,
          poll_path: `${listPath}?after=${args[3] ?? 100}`,
        },
      };
    },
  };
  return { calls, ops };
}
async function response(req: Request, f = fixture()) {
  const result = await handleArtifactPublicationHttp(req, f.ops);
  assert.ok(result);
  return { result, ...f };
}

test("publication inventory authenticates, preserves its bounded query and never caches private metadata", async () => {
  const path = `/v1/artifact-publications?after=${publication}&upload_id=${upload}&limit=2`;
  const { result, calls } = await response(
    request(path, { headers: { authorization: "Bearer TEST-TOKEN" } }),
  );
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "private, no-store");
  assert.equal(result.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(result.headers.get("etag"), null);
  assert.deepEqual(calls, [
    ["auth", "TEST-TOKEN"],
    ["inventory", actor, { after: publication, upload_id: upload, limit: "2" }],
  ]);
});

test("publication inventory refuses unauthenticated callers and ambiguous or principal-selecting queries", async () => {
  const absent = await response(request("/v1/artifact-publications"));
  assert.equal(absent.result.status, 401);
  for (const query of [
    "limit=0",
    "limit=51",
    "limit=01",
    "limit=1%0A",
    "fellow_id=another",
    `upload_id=${upload}&upload_id=${upload}`,
    `after=${publication}&after=${publication}`,
    `after=${publication}%0A`,
    `upload_id=${upload}%0A`,
    "upload_id=AU-%2Fprivate",
  ]) {
    const { result, calls } = await response(
      request(`/v1/artifact-publications?${query}`, {
        headers: { authorization: "Bearer TEST-TOKEN" },
      }),
    );
    assert.equal(result.status, 400, query);
    const problem = (await result.json()) as {
      code: string;
      example: { method: string; path: string };
    };
    assert.equal(problem.code, "SCHEMA_INVALID");
    assert.equal(problem.example.method, "GET");
    assert.equal(problem.example.path, "/v1/artifact-publications?limit=20");
    assert.ok(!calls.some((call) => call[0] === "inventory"));
  }
  const wrong = await response(
    request("/v1/artifact-publications", {
      method: "POST",
      headers: { authorization: "Bearer TEST-TOKEN" },
    }),
  );
  assert.equal(wrong.result.status, 405);
  assert.equal(wrong.result.headers.get("allow"), "GET");
  const service = await response(
    request("/v1/artifact-publications", {
      headers: { authorization: "Bearer TEST-TOKEN", "asimp-service-envelope": "not-a-fellow" },
    }),
  );
  assert.equal(service.result.status, 401);
});

test("POST accepts consent through the service and reports acceptance, not delivery", async () => {
  const { result, calls } = await response(post());
  assert.equal(result.status, 202);
  assert.equal(result.headers.get("location"), statusPath);
  assert.equal(result.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await result.json(), receipt);
  assert.deepEqual(calls, [
    ["auth", "TEST-TOKEN"],
    ["decode"],
    ["publish", actor, upload, input, "publish-1"],
  ]);
});
test("POST retry returns the exact recovery receipt and original private status location", async () => {
  const { result, calls } = await response(retryPost());
  assert.equal(result.status, 202);
  assert.equal(result.headers.get("location"), statusPath);
  assert.equal(result.headers.get("cache-control"), "private, no-store");
  assert.equal(result.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(result.headers.get("referrer-policy"), "no-referrer");
  assert.equal(result.headers.get("x-content-type-options"), "nosniff");
  assert.equal(result.headers.get("etag"), null);
  assert.deepEqual(await result.json(), retryReceipt);
  assert.deepEqual(calls, [
    ["auth", "TEST-TOKEN"],
    ["decodeRetry"],
    ["retry", actor, publication, retryInput, "retry-1"],
  ]);
});
test("retry receipt replays freshly authenticate before the recovery service can run", async () => {
  const f = fixture();
  const first = await response(retryPost(), f);
  const replay = await response(retryPost(), f);
  assert.equal(await first.result.text(), await replay.result.text());
  f.ops = {
    ...f.ops,
    authenticate: async (token) => {
      f.calls.push(["auth", token]);
      return undefined;
    },
  };
  const refused = await response(retryPost(), f);
  assert.equal(refused.result.status, 401);
  assert.equal(f.calls.filter((call) => call[0] === "auth").length, 3);
  assert.equal(f.calls.filter((call) => call[0] === "retry").length, 2);
});
test("every private request freshly authenticates, including status and replays", async () => {
  const f = fixture();
  await response(post(), f);
  await response(post(), f);
  const { result } = await response(
    request(statusPath, { headers: { authorization: "Bearer TEST-TOKEN" } }),
    f,
  );
  assert.equal(result.status, 200);
  assert.equal(f.calls.filter((c) => c[0] === "auth").length, 3);
});
const nonFellowHeaders: Array<Record<string, string>> = [
  {},
  { cookie: "sponsor=sentinel" },
  { "x-sponsor-id": "sponsor-sentinel" },
  { authorization: "Bearer bad, Bearer other" },
  { authorization: "Bearer x y" },
  { authorization: `Bearer ${"x".repeat(257)}` },
  { authorization: "Basic dGVzdA==" },
  { authorization: "Bearer TEST-TOKEN", "asimp-service-envelope": "sentinel" },
];
for (const headers of nonFellowHeaders) {
  test(`refuses non-Fellow identity ${JSON.stringify(headers).slice(0, 65)}`, async () => {
    for (const path of [statusPath, retryPath]) {
      const { result, calls } = await response(
        request(path, { method: path === retryPath ? "POST" : "GET", headers }),
      );
      assert.equal(result.status, 401);
      assert.equal(
        calls.some((c) => c[0] === "auth" || c[0] === "status" || c[0] === "retry"),
        false,
      );
      assert.ok(!(await result.text()).includes("sentinel"));
    }
  });
}
for (const identity of [
  undefined,
  { ...actor, credentialProfile: "dpop" } as FellowCredentialBinding,
]) {
  test(`refuses missing or incompatible verified binding ${identity?.credentialProfile}`, async () => {
    for (const write of [post, retryPost]) {
      const f = fixture();
      f.ops = { ...f.ops, authenticate: async () => identity };
      const { result } = await response(write(), f);
      assert.equal(result.status, 401);
      assert.equal(
        f.calls.some((c) => ["publish", "decode", "retry", "decodeRetry"].includes(String(c[0]))),
        false,
      );
    }
  });
}
test("authorization dependency failure is opaque and cannot call the writer", async () => {
  const f = fixture();
  f.ops = {
    ...f.ops,
    authenticate: async () => {
      throw new Error("PRIVATE-EXCEPTION");
    },
  };
  const { result } = await response(post(), f);
  assert.equal(result.status, 503);
  assert.ok(!(await result.text()).includes("PRIVATE-EXCEPTION"));
  assert.ok(!f.calls.some((c) => c[0] === "publish"));
});
for (const [method, path] of [
  ["GET", publishPath],
  ["PUT", publishPath],
  ["POST", statusPath],
  ["POST", manifestPath],
  ["GET", retryPath],
  ["HEAD", retryPath],
  ["PUT", retryPath],
]) {
  test(`refuses ${method} on ${path}`, async () => {
    const { result, calls } = await response(request(path, { method }));
    assert.equal(result.status, 405);
    assert.ok(result.headers.get("allow"));
    assert.equal(calls.length, 1);
  });
}
for (const [headers, expected] of [
  [{ "content-type": "text/plain" }, 415],
  [{ "idempotency-key": "" }, 400],
  [{ "idempotency-key": "x y" }, 400],
  [{ "idempotency-key": "x".repeat(129) }, 400],
] as const) {
  test(`refuses malformed write headers ${JSON.stringify(headers).slice(0, 55)}`, async () => {
    for (const req of [post(input, headers), retryPost(retryInput, headers)]) {
      const { result, calls } = await response(req);
      assert.equal(result.status, expected);
      assert.ok(
        !calls.some((c) => ["decode", "publish", "decodeRetry", "retry"].includes(String(c[0]))),
      );
    }
  });
}
test("decoder rejection never reaches publication", async () => {
  const { result, calls } = await response(post({ publish: false }));
  assert.equal(result.status, 422);
  assert.ok(!calls.some((c) => c[0] === "publish"));
});
test("retry decoding rejects replacement consent and invalid generations before the service", async () => {
  for (const body of [
    input,
    null,
    [],
    { session_id: input.session_id },
    { ...retryInput, expected_retry_generation: 9 },
    { ...retryInput, expected_retry_generation: "0" },
    { ...retryInput, publish: true },
    { ...retryInput, reset_screen_attempts: true },
  ]) {
    const { result, calls } = await response(retryPost(body));
    assert.equal(result.status, 422);
    assert.deepEqual(calls, [
      ["auth", "TEST-TOKEN"],
      ["decodeRetry"],
      ["problem", "SCHEMA_INVALID"],
    ]);
  }
});
test("malformed UTF-8 and malformed JSON cannot be accepted", async () => {
  for (const body of [new Uint8Array([0xff]), new TextEncoder().encode('{"publish":')]) {
    for (const path of [publishPath, retryPath]) {
      const { result, calls } = await response(
        request(path, {
          method: "POST",
          body,
          headers: {
            authorization: "Bearer TEST-TOKEN",
            "content-type": "application/json",
            "idempotency-key": "key",
          },
        }),
      );
      assert.equal(result.status, 400);
      assert.ok(!calls.some((c) => ["publish", "retry", "decodeRetry"].includes(String(c[0]))));
    }
  }
});
test("all private and manifest routes reject query-string authority", async () => {
  for (const path of [publishPath, retryPath, statusPath, manifestPath]) {
    const { result, calls } = await response(
      request(`${path}?token=PRIVATE-SENTINEL`, {
        method: path === publishPath || path === retryPath ? "POST" : "GET",
      }),
    );
    assert.equal(result.status, 400);
    assert.equal(calls.length, 1);
    assert.ok(!(await result.text()).includes("PRIVATE-SENTINEL"));
  }
});
for (const query of [
  "after=-1",
  "after=1.5",
  "after=1e3",
  "after=01",
  "after=9007199254740992",
  "after=1&after=2",
  "through=1&through=1",
  "availability_generation=1&availability_generation=1",
  "availability_generation=-1",
  "availability_generation=01",
  "availability_generation=9007199254740992",
  "evidence_digest=sha256:invalid",
  `evidence_digest=sha256:${"a".repeat(64)}&evidence_digest=sha256:${"b".repeat(64)}`,
  "after=2%0A",
  "after=4&through=3",
  "token=sentinel",
  "limit=100",
]) {
  test(`refuses ambiguous pagination ${query}`, async () => {
    const { result, calls } = await response(request(`${listPath}?${query}`));
    assert.equal(result.status, 400);
    assert.ok(!calls.some((c) => c[0] === "evidence"));
  });
}
test("public listing preserves the pinned delivery cut and never authenticates supplied cookies", async () => {
  const { result, calls } = await response(
    request(`${listPath}?after=3&through=15&availability_generation=2`, {
      headers: { cookie: "ignored", authorization: "Bearer ignored" },
    }),
  );
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(calls, [["evidence", "P-DEMO", "E-1", 3, 15, undefined, 2]]);
  assert.deepEqual(await result.json(), {
    artifacts: [],
    after: 3,
    through: 15,
    next_after: null,
    next_path: null,
    poll_path: `${listPath}?after=15`,
  });
});
test("Markdown public artifact faces share source pins, bodyless conditions and live refusal with JSON", async () => {
  const f = fixture();
  const manifest = {
    ...JSON.parse(
      readFileSync(
        new URL(
          "../../../../packages/contracts/test/fixtures/valid/artifact-publication-evidence-warning.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ),
    publication_id: publication,
  };
  const digest: string = manifest.evidence.digest;
  const page = {
    schema: manifest.schema,
    problem_id: "P-DEMO",
    evidence_id: "E-1",
    evidence_event_id: manifest.evidence.event_id,
    evidence_digest: digest,
    after: 0,
    through: 10,
    availability_generation: 2,
    restarted: false,
    artifacts: [manifest],
    next_after: null,
    next_path: null,
    poll_path: `${listPath}?after=10&availability_generation=2&evidence_digest=${digest}`,
  };
  let unlisted = false;
  let publicPage = page;
  f.ops = {
    ...f.ops,
    manifest: async (...args) => {
      f.calls.push(["manifest", ...args]);
      return { face: manifest, unlisted };
    },
    evidence: async (...args) => {
      f.calls.push(["evidence", ...args]);
      return { face: publicPage, unlisted };
    },
  };
  const mdPath = listPath.replace(".json", ".md");
  const pinned = `${mdPath}?after=0&through=10&availability_generation=2&evidence_digest=${encodeURIComponent(digest)}`;
  const listing = await response(request(pinned), f);
  assert.equal(listing.result.status, 200);
  assert.equal(listing.result.headers.get("content-type"), "text/markdown; charset=utf-8");
  const markdown = await listing.result.text();
  assert.ok(markdown.includes(manifest.artifact.download_url));
  assert.ok(markdown.includes("not this problem's ledger sequence"));
  assert.ok(markdown.includes("screening context notice"));
  assert.deepEqual(f.calls, [["evidence", "P-DEMO", "E-1", 0, 10, digest, 2]]);
  const etag = listing.result.headers.get("etag")!;
  const head = await response(request(pinned, { method: "HEAD" }), f);
  assert.equal(head.result.headers.get("etag"), etag);
  assert.equal(await head.result.text(), "");
  const unchanged = await response(request(pinned, { headers: { "if-none-match": etag } }), f);
  assert.equal(unchanged.result.status, 304);
  assert.equal(await unchanged.result.text(), "");
  assert.equal(f.calls.filter((call) => call[0] === "evidence").length, 3);
  const json = await response(request(`${listPath}?evidence_digest=${digest}`), f);
  assert.deepEqual(await json.result.json(), page);
  assert.notEqual(json.result.headers.get("etag"), etag);
  const provenance = await response(request(manifestPath.replace(".json", ".md")), f);
  assert.equal(provenance.result.status, 200);
  assert.ok((await provenance.result.text()).includes("Current files for this evidence"));
  unlisted = true;
  for (const empty of [false, true]) {
    publicPage = { ...page, artifacts: empty ? [] : page.artifacts };
    for (const path of [pinned, listPath, manifestPath, manifestPath.replace(".json", ".md")]) {
      const get = await response(request(path), f);
      assert.equal(get.result.status, 200);
      assert.equal(get.result.headers.get("x-robots-tag"), "noindex, nofollow");
      const currentEtag = get.result.headers.get("etag");
      assert.ok(currentEtag);
      for (const init of [
        { method: "HEAD" },
        { headers: { "if-none-match": currentEtag } },
        { method: "HEAD", headers: { "if-none-match": currentEtag } },
      ]) {
        const read = await response(request(path, init), f);
        assert.equal(read.result.status, init.headers === undefined ? 200 : 304);
        assert.equal(read.result.headers.get("x-robots-tag"), "noindex, nofollow");
        assert.equal(await read.result.text(), "");
      }
    }
  }
  unlisted = false;
  const restored = await response(request(pinned, { method: "HEAD" }), f);
  assert.equal(restored.result.headers.get("x-robots-tag"), null);
  f.ops = {
    ...f.ops,
    evidence: async () => {
      throw new PublicationHttpError("NOT_FOUND");
    },
  };
  const withdrawn = await response(
    request(pinned, { method: "HEAD", headers: { "if-none-match": etag } }),
    f,
  );
  assert.equal(withdrawn.result.status, 404);
  assert.equal(withdrawn.result.headers.get("etag"), null);
  assert.equal(await withdrawn.result.text(), "");
});
test("conditional public reads still resolve current visibility before 304", async () => {
  const f = fixture(),
    first = await response(request(manifestPath), f);
  const etag = first.result.headers.get("etag")!;
  const second = await response(
    request(manifestPath, { headers: { "if-none-match": `W/${etag}` } }),
    f,
  );
  assert.equal(second.result.status, 304);
  assert.equal(await second.result.text(), "");
  assert.equal(f.calls.filter((c) => c[0] === "manifest").length, 2);
  f.ops = {
    ...f.ops,
    manifest: async () => {
      throw new PublicationHttpError("NOT_FOUND");
    },
  };
  const hidden = await response(request(manifestPath, { headers: { "if-none-match": etag } }), f);
  assert.equal(hidden.result.status, 404);
});
test("HEAD public reads and refusals have no response body", async () => {
  for (const path of [manifestPath, listPath, `${listPath}?after=oops`, `${manifestPath}?bad=1`]) {
    const { result } = await response(request(path, { method: "HEAD" }));
    assert.equal(await result.text(), "");
  }
});
for (const [code, status] of [
  ["AUTH", 401],
  ["DENIED", 403],
  ["NOT_FOUND", 404],
  ["CONFLICT", 409],
  ["BUSY", 409],
  ["THROTTLED", 429],
  ["UNAVAILABLE", 503],
] as const) {
  test(`projects safe ${code} service failure`, async () => {
    const f = fixture();
    f.ops = {
      ...f.ops,
      publish: async () => {
        throw new PublicationHttpError(code, 5);
      },
      retry: async () => {
        throw new PublicationHttpError(code, 5);
      },
    };
    for (const write of [post, retryPost]) {
      const { result } = await response(write(), f);
      assert.equal(result.status, status);
      assert.equal(result.headers.get("cache-control"), "private, no-store");
      assert.equal(result.headers.get("x-robots-tag"), "noindex, nofollow");
      if ([429, 503].includes(status) || code === "BUSY")
        assert.equal(result.headers.get("retry-after"), "5");
    }
  });
}
test("a missing setting names its operator and promises no waiting time", async () => {
  const f = fixture();
  const missing = async () => {
    throw new PublicationHttpError("NOT_CONFIGURED");
  };
  f.ops = { ...f.ops, publish: missing, retry: missing, manifest: missing };
  for (const sent of [post(), retryPost(), request(manifestPath)]) {
    const { result } = await response(sent, f);
    assert.equal(result.status, 503);
    assert.equal(result.headers.get("retry-after"), null);
    assert.equal(result.headers.get("cache-control"), "private, no-store");
    assert.match(await result.text(), /Waiting will not help/);
  }
});
test("recovery dependency exceptions remain opaque and cannot fall through to publication", async () => {
  const f = fixture();
  f.ops = {
    ...f.ops,
    retry: async () => {
      throw new Error("PRIVATE-RECOVERY-EXCEPTION");
    },
  };
  const { result } = await response(retryPost(), f);
  assert.equal(result.status, 503);
  assert.equal(result.headers.get("cache-control"), "private, no-store");
  assert.equal(result.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.ok(!(await result.text()).includes("PRIVATE-RECOVERY-EXCEPTION"));
  assert.ok(!f.calls.some((c) => c[0] === "publish" || c[0] === "status"));
});
test("neighboring and noncanonical routes remain outside the publication adapter", async () => {
  const f = fixture();
  for (const path of [
    "/v1/artifacts",
    `/v1/artifacts/${upload}/complete`,
    `/v1/artifacts/${upload}/content`,
    `${publishPath}/extra`,
    `/v1/artifacts/AU-${"A".repeat(32)}/publish`,
    "/p/P--DEMO/evidence/E-1/artifacts.json",
    "/p/P-DEMO/evidence/E-1%2Fsecret/artifacts.json",
    `/v1/artifact-publications/${publication}/private`,
    `${retryPath}/extra`,
    `/v1/artifact-publications/AP-${"B".repeat(32)}/retry`,
    `/v1/artifact-publications/${publication}/%72etry`,
    `/v1/artifact-publications/${publication}%2Fretry`,
  ]) {
    assert.equal(artifactPublicationRoute(path), undefined);
    assert.equal(await handleArtifactPublicationHttp(request(path), f.ops), undefined);
  }
  assert.deepEqual(f.calls, []);
});
test("retry enforces the streamed body budget before decoding or recovering a publication", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(PUBLICATION_BODY_BYTES + 1));
    },
    cancel() {
      cancelled = true;
    },
  });
  const { result, calls } = await response(
    request(retryPath, {
      method: "POST",
      headers: {
        authorization: "Bearer TEST-TOKEN",
        "content-type": "application/json",
        "idempotency-key": "retry-1",
      },
      body,
      duplex: "half",
    } as RequestInit),
  );
  assert.equal(result.status, 400);
  assert.equal(cancelled, true);
  assert.deepEqual(calls, [
    ["auth", "TEST-TOKEN"],
    ["problem", "SCHEMA_INVALID"],
  ]);
});
test("does not consume a body for an unrelated route", async () => {
  const f = fixture(),
    r = request("/v1/artifacts", { method: "POST", body: "untouched" });
  assert.equal(await handleArtifactPublicationHttp(r, f.ops), undefined);
  assert.equal(await r.text(), "untouched");
});
test("conflicting publication consent is refused before decoding or queuing", async () => {
  const { calls, result } = await response(
    request(publishPath, {
      method: "POST",
      headers: post().headers,
      body: `{"publish":false,${JSON.stringify(input).slice(1)}`,
    }),
  );
  assert.equal(result.status, 400);
  assert.deepEqual(calls, [
    ["auth", "TEST-TOKEN"],
    ["problem", "SCHEMA_INVALID"],
  ]);
});
test("body budget counts streamed bytes, not a missing Content-Length", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(PUBLICATION_BODY_BYTES + 1));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(() =>
    readPublicationRequestBody(
      request(publishPath, { method: "POST", body: stream, duplex: "half" } as RequestInit),
    ),
  );
  assert.equal(cancelled, true);
});
test("slow body is cancelled without waiting for the source to cooperate", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
      return new Promise(() => {});
    },
  });
  await assert.rejects(() =>
    readPublicationRequestBody(
      request(publishPath, { method: "POST", body: stream, duplex: "half" } as RequestInit),
      5,
    ),
  );
  assert.equal(cancelled, true);
});
test("abort interrupts a pending read and cannot accept cancellation as EOF", async () => {
  let cancelled = false;
  const controller = new AbortController();
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(JSON.stringify(input)));
    },
    cancel() {
      cancelled = true;
    },
  });
  const reading = readPublicationRequestBody(
    request(publishPath, {
      method: "POST",
      signal: controller.signal,
      body: stream,
      duplex: "half",
    } as RequestInit),
    100,
  );
  controller.abort();
  await assert.rejects(() => reading);
  assert.equal(cancelled, true);
});
test("declared length and compressed JSON are refused exactly", async () => {
  const badHeaders: Array<Record<string, string>> = [
    { "content-length": "01" },
    { "content-length": "100" },
    { "content-length": "999999999999999999999" },
    { "content-encoding": "gzip" },
  ];
  for (const headers of badHeaders) {
    await assert.rejects(() =>
      readPublicationRequestBody(request(publishPath, { method: "POST", body: "{}", headers })),
    );
  }
  assert.deepEqual(
    await readPublicationRequestBody(
      request(publishPath, { method: "POST", body: "{}", headers: { "content-length": "2" } }),
    ),
    {},
  );
});
