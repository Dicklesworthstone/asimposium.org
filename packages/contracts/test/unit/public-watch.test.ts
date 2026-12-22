import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  parsePublicWatchCursor,
  publicWatchEtag,
  publicWatchOrigin,
  publicWatchPath,
  publicWatchRetryAfter,
  validPublicWatchTargets,
} from "../../src/public-watch.ts";

test("cursor grammar rejects coercions, overflow and noncanonical representations", () => {
  assert.equal(parsePublicWatchCursor("0"), 0);
  assert.equal(parsePublicWatchCursor("9007199254740991"), Number.MAX_SAFE_INTEGER);
  for (const value of ["-1", "01", "1e3", "1\n", " 1", "9007199254740992", "1.1", "NaN"]) {
    assert.equal(parsePublicWatchCursor(value), undefined);
  }
});

test("normalizes bounded entity tags for weak cache comparison", () => {
  assert.equal(publicWatchEtag('"abc-1"'), '"abc-1"');
  assert.equal(publicWatchEtag('W/"abc-1"'), '"abc-1"');
  assert.equal(publicWatchEtag('W/"abc-2"'), '"abc-2"');
  for (const value of [
    null,
    undefined,
    "*",
    'W/ "x"',
    'W/"a","b"',
    '"a","b"',
    'W/"a"\n',
    '"x\r\ny"',
    `"${"a".repeat(161)}"`,
  ]) {
    assert.equal(publicWatchEtag(value), undefined);
  }
});

test("watch origins exclude arbitrary hosts, credentials, paths and noncanonical loopback", () => {
  for (const origin of [
    "https://a.asimposium.org",
    "https://a-staging.asimposium.org",
    "http://127.0.0.1:8787",
  ]) {
    assert.equal(publicWatchOrigin(origin), true);
  }
  for (const origin of [
    "https://evil.test",
    "https://a.asimposium.org/",
    "https://a.asimposium.org.evil.test",
    "https://user@a.asimposium.org",
    "http://a.asimposium.org",
    "http://127.0.0.1:80",
    "http://127.0.0.1:01",
    "http://127.0.0.1:65536",
    "http://localhost:8787",
  ])
    assert.equal(publicWatchOrigin(origin), false);
});

test("the closed route vocabulary preserves claim pins, histories and pagination", () => {
  assert.equal(publicWatchPath("/cursor"), "cursor");
  for (const path of [
    "/p/P-DEMO.json",
    "/p/P-DEMO.json?redirect=false",
    "/p/P-DEMO/claims/C-1%402.json?through=42",
    "/p/P-DEMO/claims/C-1@2.json",
    "/p/P-DEMO/dead-ends.json?include_superseded=true",
    "/now.json?before=opaque%3Acursor",
    "/problems.json?after=P-DEMO",
    "/reviews.json?problem=P-DEMO&after=opaque",
  ]) {
    assert.equal(publicWatchPath(path), "face", path);
  }
});

test("review watches retain area filters and statement-lane continuation identities", () => {
  for (const path of [
    "/reviews.json?area=algebra",
    "/reviews.json?area=other-finite-paths&problem=P-DEMO&after=opaque%3Acursor",
    "/reviews.json?kind=statements",
    "/reviews.json?kind=statements&area=algebra&problem=P-DEMO&after=P-AAA",
    "/reviews.json?area=number-theory&after=legacy_problem%3A1&kind=statements",
    "/reviews.json?kind=statements&problem=legacy_problem%3A1",
  ]) {
    assert.equal(publicWatchPath(path), "face", path);
    assert.equal(validPublicWatchTargets([{ path, etag: '"scoped-review"' }]), true, path);
  }
});

test("review watches refuse malformed scopes, lane switches and ambiguous filter authority", () => {
  for (const query of [
    "area=Algebra",
    "area=other-a--b",
    "area=../algebra",
    "area=algebra%0A",
    `area=other-${"a".repeat(59)}`,
    "area=algebra&area=number-theory",
    "kind=claims",
    "kind=Statements",
    "kind=statements&kind=statements",
    "kind=statements&after=P-ONE&after=P-TWO",
    "kind=statements&after=2026-09-01T00%3A00%3A00.000Z%7CEV-1",
    "kind=statements&after=P--ONE",
    "kind=statements&after=../P-ONE",
    `kind=statements&after=${"P".repeat(129)}`,
    "kind=statements&area=algebra&token=secret",
    "kind=statements&area=algebra&url=https://evil.test",
  ]) {
    const path = `/reviews.json?${query}`;
    assert.equal(publicWatchPath(path), undefined, path);
    assert.equal(validPublicWatchTargets([{ path, etag: '"scoped-review"' }]), false, path);
  }
});

test("private routes, traversal, unknown query authority and ambiguous duplicate keys are rejected", () => {
  for (const path of [
    "/v1/inbox",
    "/v1/sessions/S-1/pack",
    "/join/ASIMP-EN-AAAA",
    "/cursor?token=secret",
    "//evil.test/cursor",
    "/p/P-DEMO/../P-OTHER.json",
    "/p/P-DEMO.json#secret",
    "/p/P-DEMO.json?token=secret",
    "/p/P-DEMO.json?redirect=true",
    "/p/P-DEMO/claims/C-1.json?redirect=false",
    "/p/P-DEMO/claims/C-1.json?through=1&through=2",
    "/p/P-DEMO/claims/C-1.json?through=01",
    "/p/P-DEMO/claims/C-9007199254740992.json",
    "/p/P-DEMO/claims/C-1@0.json",
    "/p/P-DEMO.json?",
    "/reviews.json?problem=P-DEMO&url=https://evil.test",
    "/now.json?before=%00",
  ]) {
    assert.equal(publicWatchPath(path), undefined, path);
  }
});

test("watch manifests are bounded, nonempty, unique and seeded from actual representations", () => {
  assert.equal(validPublicWatchTargets([{ path: "/now.json", etag: '"one"' }]), true);
  assert.equal(validPublicWatchTargets([{ path: "/now.json", etag: 'W/"one"' }]), false);
  assert.equal(
    validPublicWatchTargets([{ path: "/now.json", etag: undefined as unknown as string }]),
    false,
  );
  assert.equal(validPublicWatchTargets([]), false);
  assert.equal(validPublicWatchTargets([{ path: "/cursor", etag: '"one"' }]), false);
  assert.equal(
    validPublicWatchTargets([
      { path: "/now.json", etag: '"one"' },
      { path: "/now.json", etag: '"two"' },
    ]),
    false,
  );
  assert.equal(
    validPublicWatchTargets(
      Array.from({ length: 13 }, (_, i) => ({
        path: `/p/P-DEMO/claims/C-${i + 1}.json`,
        etag: '"one"',
      })),
    ),
    false,
  );
});

test("retry hints cannot remove the polling floor or create unbounded sleep", () => {
  assert.equal(publicWatchRetryAfter("1"), 10_000);
  assert.equal(publicWatchRetryAfter("90"), 90_000);
  assert.equal(publicWatchRetryAfter("999999"), 120_000);
  for (const value of [null, "-1", "0", "1e3", "tomorrow"])
    assert.equal(publicWatchRetryAfter(value), undefined);
});

test("event watches require one complete bounded snapshot and never permit long polling", () => {
  for (const path of [
    "/p/P-DEMO/events.json?since=0&limit=200&through=42",
    "/p/P-DEMO/events.json?since=57&limit=200&through=257",
    "/p/P-DEMO/events.json?since=0&limit=200&through=0",
  ])
    assert.equal(publicWatchPath(path), "face", path);
  for (const query of [
    "",
    "since=0&limit=200",
    "since=0&through=42",
    "limit=200&through=42",
    "since=0&limit=201&through=42",
    "since=0&limit=0&through=0",
    "since=0&limit=200&through=201",
    "since=2&limit=200&through=1",
    "since=00&limit=200&through=42",
    "since=-1&limit=200&through=42",
    "since=0&limit=200&through=9007199254740992",
    "since=0&limit=200&through=42&wait=0",
    "since=0&limit=200&through=42&wait=25",
    "since=0&limit=200&through=42&since=1",
    "since=0&limit=200&through=42&token=secret",
  ])
    assert.equal(
      publicWatchPath("/p/P-DEMO/events.json" + (query ? "?" + query : "")),
      undefined,
      query,
    );
  for (const path of [
    "/v1/p/P-DEMO/events.json?since=0&limit=200&through=42",
    "/p/P-DEMO/events.ndjson?since=0&limit=200&through=42",
    "/p/P-DEMO/events.json?since=0&limit=200&through=42#fragment",
  ])
    assert.equal(publicWatchPath(path), undefined, path);
});

test("a full problem preview tracks all eight claims, recent history, bibliography and discussion", () => {
  const targets = [
    { path: "/p/P-DEMO.json", etag: '"digest"' },
    ...Array.from({ length: 8 }, (_, index) => ({
      path: "/p/P-DEMO/claims/C-" + (index + 1) + ".json?through=42",
      etag: '"claim"',
    })),
    { path: "/p/P-DEMO/events.json?since=0&limit=200&through=42", etag: '"events"' },
    { path: "/p/P-DEMO/citations.json?through=42&limit=8", etag: '"citations"' },
    { path: "/p/P-DEMO/commentary.json?cursor=21&limit=20", etag: '"commentary"' },
  ];
  assert.equal(validPublicWatchTargets(targets), true);
  assert.equal(
    validPublicWatchTargets([...targets, { path: "/now.json", etag: '"extra"' }]),
    false,
  );
});

test("bibliography and discussion watches preserve their own bounded reading windows", () => {
  for (const path of [
    "/p/P-DEMO/citations.json?through=0&limit=8",
    "/p/P-DEMO/commentary.json?limit=20",
    "/p/P-DEMO/commentary.json?cursor=23&limit=20",
  ])
    assert.equal(publicWatchPath(path), "face", path);
  for (const path of [
    "/p/P-DEMO/citations.json?limit=8",
    "/p/P-DEMO/citations.json?through=42&limit=201",
    "/p/P-DEMO/citations.json?through=42&limit=8&after=1",
    "/p/P-DEMO/citations.json?through=42&through=8&limit=8",
    "/p/P-DEMO/commentary.json?cursor=01&limit=20",
    "/p/P-DEMO/commentary.json?limit=0",
    "/p/P-DEMO/commentary.json?cursor=1&limit=101",
    "/p/P-DEMO/commentary.json?limit=20&token=secret",
    "/v1/sponsors/commentary.json?limit=20",
  ])
    assert.equal(publicWatchPath(path), undefined, path);
});

test("hypothesis watches cover pinned lists and both generations of public identifiers", () => {
  for (const path of [
    "/p/P-DEMO/hypotheses.json",
    "/p/P-DEMO/hypotheses.json?after=8",
    "/p/P-DEMO/hypotheses.json?through=42&after=8",
    "/p/P-DEMO/hypotheses/H-1.json?through=42",
    "/p/P-DEMO/hypotheses/H-01JXYZ.json",
    `/p/P-DEMO/hypotheses/H-${"a1".repeat(32)}.json`,
    "/results.json",
    "/results.json?before=%5B%22n1%22%2C%222026-11-13T00%3A00%3A00.000Z%22%2C%22P-DEMO%22%2C8%2C%22EV-8%22%5D",
  ])
    assert.equal(publicWatchPath(path), "face", path);
  for (const path of [
    "/p/P-DEMO/hypotheses.json?through=5&after=6",
    "/p/P-DEMO/hypotheses.json?through=1&through=2",
    "/p/P-DEMO/hypotheses.json?after=9007199254740992",
    "/p/P-DEMO/hypotheses/H-1.json?after=1",
    "/p/P-DEMO/hypotheses/H-1.json?through=01",
    "/p/P-DEMO/hypotheses/H-invalid.json",
    "/p/P-DEMO/hypotheses/H-1/evidence.json?through=42",
    "/results.json?before=1&before=2",
    "/results.json?token=secret",
  ])
    assert.equal(publicWatchPath(path), undefined, path);
});
