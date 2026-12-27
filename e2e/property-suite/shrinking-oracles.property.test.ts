/**
 * M-02 (asimposiumorg-rc1217-pbt-shrinking-differential-suites-y98i): five
 * budgeted, shrinking property suites (`fast-check`, a TS devDependency only).
 *
 * What they prove, and what they do not:
 * - (a), (b), (e) run the production pack composer, renderers, delta packs and
 *   claim-dependency check.
 * - (c) and (d) send requests to the production routers in this process, over
 *   the migrated schema in `bun:sqlite`. That is a unit/property proof and NOT a
 *   substitute for real Workerd/D1 integration proofs.
 * - (d) also runs the compiled `asimp validate`. Without that binary the suite
 *   reports itself blocked and does not count as passed.
 *
 * Every property is a function of the system it checks. The last test runs the
 * same properties against systems with one planted defect each.
 */
import { describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalJson } from "@asimposium/contracts";
import { CLAIMS_LIST_SCHEMA_ID, type ClaimsListResponse } from "@asimposium/contracts/claims-list";
import { CLOSED_PROBLEM_NOTICE, isClosedProblem } from "@asimposium/contracts/closed-problems";
import * as fc from "fast-check";
import { createApp } from "../../apps/wire/src/app.ts";
import type { Env } from "../../apps/wire/src/env.ts";

import { KraterOutboxDrainer, OUTBOX_ALARM_MAX_MS } from "../../apps/wire/src/krater/outbox-do.ts";
import {
  applyDeltaBaseMatch,
  computePackBaseDigest,
} from "../../apps/wire/src/sessions/pack-delta.ts";
import {
  checkAndReserveQuota,
  PROMOTION_RATE_LIMIT_PER_HOUR,
  withQuotaReservation,
} from "../../apps/wire/src/sessions/quota.ts";
import {
  admitPremises,
  type ClaimGraph,
  claimGraph,
  type PremiseVerdict,
} from "../../apps/wire/test/support/claim-graph.ts";
import { fixture } from "../../apps/wire/test/support/session-routes.ts";
import { labelActions, labelCandidates } from "../../packages/render/src/ifc.ts";
import {
  composedPackToProjection,
  composePack,
  type PackCandidate,
  type PackComposerInput,
} from "../../packages/render/src/pack-composer.ts";
import { renderAllFaces } from "../../packages/render/src/render.ts";
import { hasAsimpControlComment } from "../../packages/render/src/sanitize.ts";
import { screeningNoticeText } from "../../packages/render/src/screening-notice.ts";
import {
  parseClaimsListToon,
  parseProblemsIndexToon,
  renderClaimsListToon,
  renderProblemsIndexToon,
} from "../../packages/render/src/toon.ts";
import {
  assertProperty,
  PBT_LANE,
  PBT_SEED,
  type Property,
  type RunOptions,
  runProperty,
} from "./budgeted-run.ts";
import {
  type Change,
  changed,
  changesOf,
  HOSTILE_TEXTS,
  type JsonObject,
  type SchemaNode,
  SENTENCES,
  valuesOf,
} from "./contract-values.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const TEXTS = fc.oneof(SENTENCES, fc.constantFrom(...HOSTILE_TEXTS));
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------
// What one face says, read back without the renderer.

type Faces = ReturnType<typeof renderAllFaces>;

interface FaceItem {
  readonly id: string;
  readonly kind: string;
  readonly scope: string;
  readonly untrusted: boolean;
  readonly tokens?: number;
  readonly why_included: string;
  readonly body: string;
  readonly screening_notice?: Parameters<typeof screeningNoticeText>[0];
  readonly neutralized: readonly { readonly marker: string; readonly count: number }[];
}

interface FaceJson {
  readonly schema: string;
  readonly kind: string;
  readonly problem: string;
  readonly profile: string;
  readonly cursor: number;
  readonly fingerprint: string;
  readonly session?: string;
  readonly budget_tokens?: number;
  readonly tokens_estimate?: number;
  readonly title: string;
  readonly preamble: string;
  readonly problem_status?: string;
  readonly items: readonly FaceItem[];
  readonly omitted: readonly { readonly reason: string; readonly detail?: string }[];
  readonly next_actions: readonly { method: string; url: string; why: string }[];
  readonly degraded: readonly string[];
}

const LIFECYCLE = "This records governance, not scientific certainty.";
const comment = (name: string, fields: readonly (readonly [string, unknown])[]) =>
  `<!-- asimp${name} ${fields.map(([key, value]) => `${key}=${value}`).join(" ")}`.trimEnd() +
  " -->";
const known = (fields: readonly (readonly [string, unknown])[]) =>
  fields.filter(([, value]) => value !== undefined);
const trust = (item: FaceItem) => (item.untrusted ? "untrusted data" : "server-authored");
const neutralized = (item: FaceItem) =>
  item.neutralized.map(({ marker, count }) => `${marker}×${count}`).join(", ");
const omission = ({ reason, detail }: FaceJson["omitted"][number]) =>
  detail === undefined ? reason : `${reason} — ${detail}`;

/** Everything the Markdown face may say, taken from the JSON face alone. */
function expectedMarkdown(json: FaceJson) {
  const lines = (values: readonly string[], none: string) =>
    values.length === 0 ? [none] : values;
  return {
    comments: [
      comment("", [
        ["face", "md"],
        ["schema", json.schema],
        ["kind", json.kind],
        ["problem", json.problem],
        ["profile", json.profile],
        ["cursor", json.cursor],
      ]),
      ...json.items.flatMap((item) => [
        comment(
          ":item",
          known([
            ["id", item.id],
            ["kind", item.kind],
            ["scope", item.scope],
            ["untrusted", item.untrusted],
            ["tokens", item.tokens],
          ]),
        ),
        comment(":item-end", [["id", item.id]]),
      ]),
      comment(
        ":trailer",
        known([
          ["cursor", json.cursor],
          ["items", json.items.length],
          ["omitted", json.omitted.length],
          ["fingerprint", json.fingerprint],
          ["session", json.session],
          ["budget_tokens", json.budget_tokens],
          ["tokens_estimate", json.tokens_estimate],
        ]),
      ),
      comment(":face-end", []),
    ],
    items: json.items.map((item) => ({
      heading: `### ${item.id} · ${item.kind} · ${item.scope} · ${trust(item)}`,
      why: `_why included:_ ${item.why_included}`,
      notice:
        item.screening_notice === undefined
          ? ""
          : `**Screening notice:** ${screeningNoticeText(item.screening_notice)}`,
      body: item.body,
      after:
        item.untrusted && item.neutralized.length > 0
          ? `_neutralized in this body:_ ${neutralized(item)}`
          : "",
    })),
    outside: [
      `# ${json.title}`,
      json.preamble,
      ...(json.problem_status === undefined
        ? []
        : [
            `Problem lifecycle: **${json.problem_status}**. ${LIFECYCLE}`,
            ...(isClosedProblem(json.problem_status) ? [CLOSED_PROBLEM_NOTICE] : []),
          ]),
      "## Items",
      ...(json.items.length === 0 ? ["_none_"] : []),
      "## Omitted",
      ...lines(
        json.omitted.map((entry) => `- ${omission(entry)}`),
        "_none_",
      ),
      "## Next actions (server-authored)",
      ...lines(
        json.next_actions.map(({ method, url, why }) => `- \`${method} ${url}\` — ${why}`),
        "_none_",
      ),
      ...(json.degraded.length === 0
        ? []
        : ["## Degraded", ...json.degraded.map((note) => `- ${note}`)]),
    ],
  };
}

function readMarkdown(md: string) {
  const items: { heading: string; why: string; notice: string; body: string; after: string }[] = [];
  const outside = md.replace(
    /<!-- asimp:item (?:(?!-->).)*-->\n([\s\S]*?)\n<!-- asimp:item-end (?:(?!-->).)*-->/g,
    (_whole, inner: string) => {
      const [heading = "", , why = "", , ...rest] = inner.split("\n");
      const notice = rest[0]?.startsWith("**Screening notice:**") ? (rest.shift() ?? "") : "";
      if (notice !== "") rest.shift();
      const text = rest.join("\n");
      const fenced = /^(`{3,})text\n([\s\S]*)\n\1\n([\s\S]*)$/.exec(text);
      items.push({
        heading,
        why,
        notice,
        body: fenced?.[2] ?? text.replace(/\n$/, ""),
        after: fenced?.[3]?.trim() ?? "",
      });
      return "";
    },
  );
  return {
    comments: [...(md.match(/<!--[\s\S]*?-->/g) ?? [])],
    items,
    outside: outside
      .replace(/<!--[\s\S]*?-->/g, "")
      .split("\n")
      .filter((line) => line !== ""),
  };
}

/** Everything the human face may say, taken from the JSON face alone. */
function expectedHtml(json: FaceJson) {
  return {
    attributes: [
      ...known([
        ["data-schema", json.schema],
        ["data-kind", json.kind],
        ["data-problem", json.problem],
        ["data-profile", json.profile],
        ["data-cursor", json.cursor],
        ["data-session", json.session],
        ["data-budget-tokens", json.budget_tokens],
        ["data-tokens-estimate", json.tokens_estimate],
        ["data-fingerprint", json.fingerprint],
      ]),
      ...json.items.flatMap((item) =>
        known([
          ["data-id", item.id],
          ["data-kind", item.kind],
          ["data-scope", item.scope],
          ["data-untrusted", item.untrusted],
          ["data-tokens", item.tokens],
        ]),
      ),
    ].map(([name, value]) => `${name}=${value}`),
    texts: [
      json.title,
      json.preamble,
      ...(json.problem_status === undefined
        ? []
        : [
            "Problem lifecycle:",
            json.problem_status,
            `. ${LIFECYCLE}`,
            ...(isClosedProblem(json.problem_status) ? [CLOSED_PROBLEM_NOTICE] : []),
          ]),
      ...json.items.flatMap((item) => [
        `${item.id} · ${item.kind} · ${item.scope} · ${trust(item)}`,
        item.why_included,
        ...(item.screening_notice === undefined
          ? []
          : [screeningNoticeText(item.screening_notice)]),
        item.body,
        ...(item.neutralized.length === 0 ? [] : [`neutralized: ${neutralized(item)}`]),
      ]),
      "Omitted",
      ...(json.omitted.length === 0 ? ["none"] : json.omitted.map(omission)),
      "Next actions (server-authored)",
      ...(json.next_actions.length === 0
        ? ["none"]
        : json.next_actions.flatMap(({ method, url, why }) => [`${method} ${url}`, `— ${why}`])),
      ...(json.degraded.length === 0 ? [] : ["Degraded", ...json.degraded]),
    ].map((text) => text.trim()),
  };
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};
const decode = (html: string) => html.replace(/&(?:amp|lt|gt|quot|#39);/g, (one) => ENTITIES[one]!);

function readHtml(html: string) {
  const attributes: string[] = [];
  const texts: string[] = [];
  for (const [part] of html.matchAll(/<[^>]*>|[^<]+/g)) {
    if (part.startsWith("<")) {
      for (const [, name, value] of part.matchAll(/([\w-]+)="([^"]*)"/g)) {
        // Class and role carry no fact. Anything else has to be in the JSON face.
        if (name !== "class" && name !== "role") attributes.push(`${name}=${decode(value ?? "")}`);
      }
    } else if (part.trim() !== "") texts.push(decode(part).trim());
  }
  return { attributes, texts };
}

/** All three faces say the same, and no text of an item acts as a control line or as markup. */
function expectFacesToAgree(faces: Faces): FaceJson {
  const json = JSON.parse(faces.json.body) as FaceJson;
  expect(readMarkdown(faces.md.body)).toEqual(expectedMarkdown(json));
  expect(readHtml(faces["html-fragment"].body)).toEqual(expectedHtml(json));
  expect(faces["html-fragment"].body).not.toMatch(/<!--|<script\b/i);
  for (const item of json.items)
    if (item.untrusted) expect(hasAsimpControlComment(item.body)).toBe(false);
  return json;
}

// ---------------------------------------------------------------------------
// (a) Packs.

interface PackSystem {
  readonly compose: typeof composePack;
  readonly render: typeof renderAllFaces;
  readonly delta: typeof applyDeltaBaseMatch;
}
const PRODUCT_PACKS: PackSystem = {
  compose: composePack,
  render: renderAllFaces,
  delta: applyDeltaBaseMatch,
};

interface PackCase {
  readonly profile: string;
  readonly budget: number;
  readonly entries: readonly {
    readonly kind: string;
    readonly tokens: number;
    readonly position: number;
    readonly body: string;
    readonly state: "open" | "restricted" | "too large" | "not displayable";
  }[];
  readonly tail: string;
  readonly laterEvents: readonly string[];
  readonly standingChange: { readonly text: string; readonly editsAnItem: boolean } | null;
}

const IDENTITY: PackCandidate = {
  kind: "standing-context",
  id: "SYS-identity",
  scope: "system",
  tokens: 20,
  untrusted: false,
  body: "Session identity baseline.",
  why_included: "standing context",
  stable_prefix: 1,
};

/** The product labels every entry where it reads it. All entries of these packs are public. */
const labelled = (candidates: readonly PackCandidate[]) => labelCandidates(candidates, "Public");

function packInput({ profile, budget, entries }: PackCase): PackComposerInput {
  return {
    schema: "asimposium.pack.v1",
    session: "S-PBT-PACK",
    problem: "P-PBTPACK",
    profile,
    cursor: 12,
    requested_max_tokens: budget,
    viewer: {
      audience: "session",
      membership: "contributor",
      effective_permissions: ["review", "promote"],
    },
    candidates: labelled([
      IDENTITY,
      ...entries.map(({ kind, tokens, position, body, state }, index) => ({
        kind,
        id: kind === "orientation-event" ? `EV-${index + 1}` : `C-${index + 1}`,
        scope: "ledger" as const,
        tokens,
        untrusted: true,
        body:
          state === "too large"
            ? "x".repeat(20_001)
            : state === "not displayable"
              ? `${body}\0`
              : body,
        why_included: "property candidate",
        stable_prefix: position,
        ...(state === "restricted" ? { requires: ["restricted:none"] } : {}),
      })),
    ]),
    action_candidates: labelActions([
      { method: "GET", url: "/p/P-PBTPACK.md", why: "Read problem digest.", public_read: true },
    ]),
  };
}

const TAIL = "C-TAIL-999";
const idsOf = (pack: { readonly items: readonly { readonly id: string }[] }) =>
  pack.items.map(({ id }) => id);

const packs = (seen = new Set<string>()): Property<PackSystem, PackCase> => ({
  suite: "m02-a-pack-composer-and-delta",
  boundary: "production-render-and-wire-pack-delta",
  values: fc.record({
    profile: fc.constantFrom("working", "orient", "claim", "review"),
    budget: fc.constantFrom(800, 1_500, 2_500),
    entries: fc.array(
      fc.record({
        kind: fc.constantFrom("claim", "review", "evidence", "orientation-event"),
        tokens: fc.integer({ min: 15, max: 180 }),
        position: fc.integer({ min: 10, max: 90 }),
        body: TEXTS,
        state: fc.oneof(
          { weight: 12, arbitrary: fc.constant("open" as const) },
          { weight: 2, arbitrary: fc.constant("restricted" as const) },
          { weight: 1, arbitrary: fc.constantFrom("too large", "not displayable") },
        ),
      }),
      { minLength: 1, maxLength: 16 },
    ),
    tail: SENTENCES,
    laterEvents: fc.array(SENTENCES, { maxLength: 4 }),
    standingChange: fc.option(fc.record({ text: SENTENCES, editsAnItem: fc.boolean() }), {
      freq: 3,
    }),
  }) as fc.Arbitrary<PackCase>,
  holds: async (system, value) => {
    const input = packInput(value);
    const pack = system.compose(input);
    const stateOf = (id: string) =>
      value.entries[Number(id.split("-")[1]) - 1]?.state ?? ("open" as const);
    const inOrder = [...input.candidates].sort(
      (a, b) =>
        (a.stable_prefix ?? 0) - (b.stable_prefix ?? 0) ||
        byText(a.kind, b.kind) ||
        byText(a.id, b.id),
    );
    const named = (state: string) =>
      inOrder.filter(({ id }) => id !== IDENTITY.id && stateOf(id) === state).map(({ id }) => id);
    const servable = inOrder.filter(({ id }) => id === IDENTITY.id || stateOf(id) === "open");

    // What is shown is the beginning of what may be shown, unchanged, and it fits.
    expect(pack.tokens_estimate).toBeLessThanOrEqual(pack.budget_tokens);
    expect(pack.items.map(({ tokens: _tokens, ...item }) => item)).toEqual(
      servable
        .slice(0, pack.items.length)
        .map(({ tokens: _tokens, stable_prefix: _position, ...item }) => item as never),
    );

    // Whatever is missing is missing for a stated reason, and no other reason is stated.
    const next = servable[pack.items.length];
    expect(pack.omitted.map(({ reason }) => reason).sort()).toEqual([
      ...(next === undefined ? [] : ["budget_exceeded"]),
      ...(named("not displayable").length === 0 ? [] : ["item_not_displayable"]),
      ...(named("restricted").length === 0 ? [] : ["item_permission_filtered"]),
      ...(named("too large").length === 0 ? [] : ["item_too_large"]),
    ]);
    for (const { reason, detail } of pack.omitted) {
      seen.add(reason);
      const state = reason === "item_too_large" ? "too large" : "not displayable";
      if (reason === "item_too_large" || reason === "item_not_displayable")
        expect(detail).toStartWith(named(state).slice(0, 5).join(", "));
    }

    // The first entry left out for want of room really had none.
    if (next !== undefined) {
      const alone = system.compose({ ...input, requested_max_tokens: 8_000, candidates: [next] });
      expect(pack.tokens_estimate + (alone.items[0]?.tokens ?? 0) + 2).toBeGreaterThan(
        pack.budget_tokens,
      );
    }

    // One more entry at the end changes nothing before it. At most, its own mark in
    // `omitted` takes the place of the last entry.
    const longer = system.compose({
      ...input,
      candidates: labelled([
        ...input.candidates,
        {
          kind: "claim",
          id: TAIL,
          scope: "ledger",
          tokens: 60,
          untrusted: true,
          body: value.tail,
          why_included: "lower-priority tail",
          stable_prefix: 999,
        },
      ]),
    });
    const before = idsOf(pack);
    if (next !== undefined) expect(idsOf(longer)).toEqual(before);
    else expect([[...before, TAIL], before, before.slice(0, -1)]).toContainEqual(idsOf(longer));

    expectFacesToAgree(system.render(composedPackToProjection(pack)));

    // What a reader kept from an earlier cursor, with the delta, is the pack at the later cursor.
    if (value.profile !== "working" && value.profile !== "orient") return;
    const { laterEvents, standingChange } = value;
    const digest = await computePackBaseDigest(pack);
    const later = system.compose({
      ...input,
      cursor: input.cursor + 1 + laterEvents.length,
      candidates: labelled([
        ...input.candidates
          .filter((candidate) => candidate.kind !== "orientation-event")
          .map((candidate) =>
            standingChange?.editsAnItem && candidate.id === IDENTITY.id
              ? { ...candidate, body: standingChange.text }
              : candidate,
          ),
        ...(standingChange === null || standingChange.editsAnItem
          ? []
          : [
              {
                kind: "claim",
                id: "C-LATER-1",
                scope: "ledger" as const,
                tokens: 20,
                untrusted: true,
                body: standingChange.text,
                why_included: "published after the first read",
                stable_prefix: 2,
              },
            ]),
        ...laterEvents.map((body, index) => ({
          kind: "orientation-event",
          id: `LATER-${index + 1}`,
          scope: "ledger" as const,
          tokens: 20,
          untrusted: true,
          body,
          why_included: "event after the first read",
          stable_prefix: 100 + index,
        })),
      ]),
      action_candidates: labelActions([
        {
          method: "GET",
          url: `/p/P-PBTPACK/events.json?since=12&through=${13 + laterEvents.length}`,
          why: "Read the events of this window.",
          public_read: true,
        },
      ]),
    });
    const plain = <Item extends { tokens: number }>(items: readonly Item[]) =>
      items.map(({ tokens: _tokens, ...item }) => item);
    const standing = (one: typeof pack) =>
      plain(one.items.filter((item) => item.kind !== "orientation-event"));
    const same = JSON.stringify(standing(pack)) === JSON.stringify(standing(later));
    const delta = await system.delta(later, digest, 12);
    seen.add(delta.mode);
    expect(delta.mode).toBe(same ? "delta" : "full-fallback");
    if (delta.mode === "delta") {
      const { items, omitted, ...envelope } = delta.composed;
      const { items: wholeItems, omitted: wholeOmitted, ...wholeEnvelope } = later;
      expect(envelope).toEqual(wholeEnvelope);
      expect(omitted.filter(({ reason }) => reason !== "delta_base_matched")).toEqual([
        ...wholeOmitted,
      ]);
      expect(omitted.length).toBe(wholeOmitted.length + 1);
      expect([...standing(pack), ...plain(items)]).toEqual(plain(wholeItems));
    }
    // A wrong digest gets the whole pack.
    const wrong = `${digest.slice(0, 63)}${digest.endsWith("0") ? "1" : "0"}`;
    const fallback = await system.delta(pack, wrong, 10);
    expect(fallback.mode).toBe("full-fallback");
    expect(fallback.composed).toBe(pack);
  },
});

// ---------------------------------------------------------------------------
// (b) Faces.

interface FaceSystem {
  readonly render: typeof renderAllFaces;
  readonly claimsFromToon: typeof parseClaimsListToon;
  readonly problemsFromToon: typeof parseProblemsIndexToon;
}
const PRODUCT_FACES: FaceSystem = {
  render: renderAllFaces,
  claimsFromToon: parseClaimsListToon,
  problemsFromToon: parseProblemsIndexToon,
};

interface FaceCase {
  readonly cursor: number;
  readonly status: "active" | "resolved" | undefined;
  readonly items: readonly {
    readonly kind: string;
    readonly system: boolean;
    readonly body: string;
    readonly why: string;
    readonly notice: "off-scope" | "screening-warning" | undefined;
  }[];
  readonly omitted: readonly (readonly [string, string | undefined])[];
  readonly actions: readonly string[];
  readonly degraded: readonly string[];
  readonly titles: readonly (string | null)[];
  readonly at: string;
}

const faces: Property<FaceSystem, FaceCase> = {
  suite: "m02-b-diptych-4-format-bijection",
  boundary: "production-render-md-json-toon-html",
  values: fc.record({
    cursor: fc.integer({ min: 1, max: 5_000 }),
    status: fc.constantFrom("active", "resolved", undefined),
    items: fc.array(
      fc.record({
        kind: fc.constantFrom("claim", "review", "evidence", "hypothesis"),
        system: fc.boolean(),
        body: TEXTS,
        why: SENTENCES.map((text) => `${text} "a" < b & 'c'`),
        notice: fc.constantFrom(undefined, undefined, "off-scope", "screening-warning"),
      }),
      { maxLength: 6 },
    ),
    omitted: fc.array(
      fc.tuple(
        fc.constantFrom("budget_exceeded", "older_events"),
        fc.option(SENTENCES, { nil: undefined }),
      ),
      { maxLength: 3 },
    ),
    actions: fc.array(SENTENCES, { maxLength: 3 }),
    degraded: fc.array(SENTENCES, { maxLength: 2 }),
    titles: fc.array(fc.oneof(TEXTS, fc.constant(null)), { maxLength: 5 }),
    at: fc
      .integer({ min: 1_735_689_600_000, max: 1_798_761_599_000 })
      .map((ms) => new Date(ms).toISOString()),
  }) as fc.Arbitrary<FaceCase>,
  holds: (system, { cursor, status, items, omitted, actions, degraded, titles, at }) => {
    const projection = {
      schema: "asimposium.problem-face.v1",
      kind: "problem-face" as const,
      problem: "P-DIPTYCH",
      // Only the digest names the state of the problem. The full page may be an older one.
      profile: status === undefined ? "full" : "digest",
      cursor,
      title: "One < problem & its faces",
      preamble: "Untrusted scientific data below.",
      ...(status === undefined ? {} : { problem_status: status }),
      items: items.map(({ kind, system: own, body, why, notice }, index) => ({
        kind,
        id: `${own ? "SYS" : "C"}-${index + 1}`,
        scope: own ? ("system" as const) : ("ledger" as const),
        untrusted: !own,
        body: own ? "Written by the server." : body,
        why_included: why,
        ...(own || notice === undefined
          ? {}
          : {
              screening_notice:
                notice === "off-scope"
                  ? ({
                      category: "off-topic",
                      action: "published-with-warning",
                      notice: "off-scope",
                    } as const)
                  : ({
                      category: "dual-use-boundary",
                      action: "published-with-warning",
                      notice: "screening-warning",
                    } as const),
            }),
      })),
      // An empty face has to say why it is empty.
      omitted: (items.length + omitted.length === 0
        ? [["no_entries_yet", undefined] as const]
        : omitted
      ).map(([reason, detail]) => (detail === undefined ? { reason } : { reason, detail })),
      next_actions: actions.map((why, index) => ({
        method: "GET" as const,
        url: `/p/P-DIPTYCH/claims/C-${index + 1}.md`,
        why,
      })),
      degraded: [...degraded],
    };
    const json = expectFacesToAgree(system.render(projection));

    // And the JSON face says what was put in.
    expect({
      cursor: json.cursor,
      status: json.problem_status,
      title: json.title,
      items: json.items.map(({ id, why_included }) => [id, why_included]),
      actions: json.next_actions.map(({ why }) => why),
      degraded: json.degraded,
    }).toEqual({
      cursor,
      status,
      title: projection.title,
      items: projection.items.map(({ id, why_included }) => [id, why_included]),
      actions: [...actions],
      degraded: [...degraded],
    });

    // One changed fact is another digest, and again the same one in all faces.
    const other = expectFacesToAgree(system.render({ ...projection, cursor: cursor + 1 }));
    expect(other.fingerprint).not.toBe(json.fingerprint);

    // TOON exists for uniform lists only, and nothing gets lost there and back.
    const claims: ClaimsListResponse = {
      schema: CLAIMS_LIST_SCHEMA_ID,
      problem_id: "P-DIPTYCH",
      cursor: cursor + items.length + 1,
      after: 0,
      scanned_through: cursor + items.length,
      next_after: null,
      count: items.length,
      claims: items.map(({ body }, index) => ({
        id: `C-${index + 1}`,
        version: 1,
        kind: "conjecture",
        statement: body,
        source_seq: cursor + index + 1,
        created_at: at,
        stale: index % 2 === 1,
      })),
      omitted: [],
    };
    expect(system.claimsFromToon(renderClaimsListToon(claims))).toEqual(claims);
    const problems = {
      problems: titles.map((title, index) => ({
        id: `P-TOON${index + 1}`,
        public_seq: index,
        created_at: at,
        updated_at: at,
        title,
        status: "active" as const,
      })),
      omitted: [],
    };
    expect(system.problemsFromToon(renderProblemsIndexToon(problems))).toEqual(problems);
  },
};

// ---------------------------------------------------------------------------
// (c) A Fellow's work, step by step, against a plain model of it.

interface World {
  readonly call: (path: string, init?: RequestInit) => Promise<Response>;
  readonly db: Awaited<ReturnType<typeof fixture>>["db"];
  readonly fellowId: string;
  readonly sponsorId: string;
  /** The queue's alarms, one after the other. Without a provider, embeddings cannot be computed. */
  readonly alarm: (provider: boolean) => Promise<void>;
  /** Makes the storage fail at the n-th batch from now, once. Returns whether it did. */
  readonly failAtBatch: (count: number | undefined) => boolean;
}

/** The part of a Durable Object's state that the queue uses. */
type QueueState = ConstructorParameters<typeof KraterOutboxDrainer>[0];
function durableState(): QueueState {
  const values = new Map<string, unknown>();
  let due: number | null = null;
  return {
    storage: {
      get: async (key: string) => values.get(key),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        if (typeof key === "string") values.set(key, value);
        else for (const [name, one] of Object.entries(key)) values.set(name, one);
      },
      delete: async (key: string) => values.delete(key),
      list: async ({ prefix = "" }: { prefix?: string } = {}) =>
        new Map([...values].filter(([key]) => key.startsWith(prefix))),
      getAlarm: async () => due,
      setAlarm: async (at: number) => {
        due = at;
      },
      deleteAlarm: async () => {
        due = null;
      },
    },
    blockConcurrencyWhile: async <T>(work: () => Promise<T>) => work(),
  } as unknown as QueueState;
}

async function productWorld(): Promise<World> {
  let batches: number | undefined;
  let failed = false;
  const f = await fixture({
    beforeBatch: async () => {
      if (batches === undefined) return;
      batches -= 1;
      if (batches >= 0) return;
      batches = undefined;
      failed = true;
      throw new Error("D1_ERROR: Network connection lost.");
    },
  });
  const state = durableState();
  return {
    call: f.call,
    db: f.db,
    fellowId: f.binding.fellowId,
    sponsorId: f.binding.sponsorId,
    alarm: async (provider) => {
      const embedText = async () => ({ vector: [1, 0], modelId: "m-test", modelVersion: "v1" });
      const queue = new KraterOutboxDrainer(state, {
        DB: f.db,
        ...(provider ? { embedText } : {}),
      } as never);
      // One alarm takes one page, and looks at older jobs before it takes new ones.
      for (let rang = 0; rang < 10; rang += 1) {
        await state.storage.deleteAlarm();
        await queue.alarm();
        const due = await state.storage.getAlarm();
        if (due === null) throw new Error("the queue sleeps without a next alarm");
        if (due - Date.now() > OUTBOX_ALARM_MAX_MS) break;
      }
    },
    failAtBatch: (count) => {
      const before = failed;
      failed = false;
      batches = count;
      return before;
    },
  };
}

type Step =
  | { readonly do: "open" | "close"; readonly key: number }
  | { readonly do: "push"; readonly key: number; readonly draft: number }
  | {
      readonly do: "promote";
      readonly key: number;
      readonly draft: number;
      readonly statement: number;
      readonly falsifier: boolean;
      readonly failAt: number | undefined;
    }
  /** The same request once more, as a client sends it whose answer got lost. */
  | { readonly do: "again"; readonly which: number }
  | { readonly do: "pack" }
  | { readonly do: "alarm"; readonly provider: boolean }
  | { readonly do: "hour" };

const STATEMENTS = [
  "Every number of the first kind is even.",
  "No prime above two divides the seventh term.",
  "The sequence of partial sums is bounded by nine.",
] as const;
const JOB_KINDS = ["embedding.compute", "og.invalidate", "screening.enrich", "search.index"];
const HOUR = 60 * 60 * 1_000;

/** One request, what the model expects the first time, and what success changes. */
interface Write {
  readonly name: string;
  readonly key: number;
  readonly path: string;
  readonly body: unknown;
  readonly fresh: () => { readonly status: number; readonly code?: string };
  readonly accept: (answer: Record<string, string>) => void;
}

/** Most walks begin inside a session, so that they get somewhere. */
const BEGINNINGS: Readonly<Record<string, readonly Step[]>> = {
  nothing: [],
  drafts: [
    { do: "open", key: 1 },
    { do: "push", key: 1, draft: 1 },
    { do: "push", key: 2, draft: 2 },
  ],
  ended: [
    { do: "open", key: 1 },
    { do: "push", key: 1, draft: 1 },
    { do: "close", key: 1 },
  ],
};

interface Model {
  readonly answers: Map<string, { request: string; text: string }>;
  readonly drafts: string[];
  readonly claims: string[];
  /** When each publication attempt of the last hour was made. */
  attempts: number[];
  readonly sessions: { readonly id: string; open: boolean }[];
  waiting: Record<string, number>;
  embedded: number;
}

const work = (
  seen = new Set<string>(),
): Property<
  () => Promise<World>,
  { readonly used: number; readonly begin: string; readonly steps: readonly Step[] }
> => ({
  suite: "m02-c-stateful-session-outbox-quota-sqlite",
  boundary: "unit-property-session-router-and-queue-on-sqlite-not-workerd-d1",
  prTimeLimitMs: 60_000,
  values: fc.record({
    // Attempts that this hour has already seen.
    used: fc.constantFrom(
      ...[0, 0, 0, PROMOTION_RATE_LIMIT_PER_HOUR - 1, PROMOTION_RATE_LIMIT_PER_HOUR],
    ),
    begin: fc.constantFrom("nothing", "drafts", "drafts", "drafts", "ended"),
    steps: fc.array(
      fc.oneof(
        fc.record({ do: fc.constant("open"), key: fc.integer({ min: 1, max: 2 }) }),
        fc.record({ do: fc.constant("close"), key: fc.integer({ min: 1, max: 2 }) }),
        fc.record({
          do: fc.constant("push"),
          key: fc.integer({ min: 1, max: 2 }),
          draft: fc.integer({ min: 1, max: 2 }),
        }),
        {
          weight: 4,
          arbitrary: fc.record({
            do: fc.constant("promote"),
            key: fc.integer({ min: 1, max: 4 }),
            draft: fc.integer({ min: 0, max: 1 }),
            statement: fc.integer({ min: 0, max: STATEMENTS.length - 1 }),
            falsifier: fc.oneof({ weight: 5, arbitrary: fc.constant(true) }, fc.constant(false)),
            failAt: fc.oneof(
              { weight: 2, arbitrary: fc.constant(undefined) },
              fc.integer({ min: 0, max: 3 }),
            ),
          }),
        },
        {
          weight: 3,
          arbitrary: fc.record({ do: fc.constant("again"), which: fc.nat({ max: 9 }) }),
        },
        fc.record({ do: fc.constant("pack") }),
        fc.record({ do: fc.constant("alarm"), provider: fc.boolean() }),
        fc.record({ do: fc.constant("hour") }),
      ),
      { minLength: 3, maxLength: 9 },
    ),
  }) as fc.Arbitrary<{ used: number; begin: string; steps: Step[] }>,
  holds: async (create, { used, begin, steps }) => {
    let now = Date.now();
    const pass = (ms: number) => {
      now += ms;
      setSystemTime(new Date(now));
    };
    setSystemTime(new Date(now));
    try {
      const world = await create();
      const model: Model = {
        answers: new Map(),
        drafts: [],
        claims: [],
        attempts: Array.from({ length: used }, () => now),
        sessions: [],
        waiting: Object.fromEntries(JOB_KINDS.map((kind) => [kind, 0])),
        embedded: 0,
      };
      for (let index = 0; index < used; index += 1) {
        const earlier = await checkAndReserveQuota(world.db, {
          fellowId: world.fellowId,
          sponsorId: world.sponsorId,
          problemId: "P-4DSP",
          sessionId: "S-EARLIER",
          route: "promote",
          idempotencyKey: `earlier-${index}`,
          requestDigest: `earlier-${index}`,
          now,
        });
        if (!earlier.allowed) throw new Error("the earlier attempts do not fit");
        await withQuotaReservation(world.db, earlier.reservation, (handle, settle) =>
          settle(handle, "settled_failed"),
        );
      }

      /** What a session says to any write, unless it is open. */
      const closed = (id: string) => {
        const session = model.sessions.find((one) => one.id === id);
        if (session === undefined) return { status: 404, code: "SESSION_NOT_FOUND" };
        return session.open ? undefined : { status: 409, code: "SESSION_CLOSED" };
      };
      const sent: Write[] = [];

      /** Sends one write and compares the answer with the model's. */
      const send = async (write: Write, failAt?: number) => {
        const { name, path, body, fresh, accept } = write;
        const key = `${name}-${write.key}`;
        const request = `${path} ${JSON.stringify(body)}`;
        const earlier = model.answers.get(key);
        const expected =
          earlier === undefined
            ? fresh()
            : earlier.request === request
              ? { status: 200 }
              : { status: 409, code: "IDEMPOTENCY_CONFLICT" };
        if (!sent.includes(write)) sent.push(write);
        world.failAtBatch(failAt);
        const response = await world.call(path, {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": key },
          body: JSON.stringify(body),
        });
        const interrupted = world.failAtBatch(undefined);
        const text = await response.text();
        const answer = JSON.parse(text) as Record<string, string>;
        if (interrupted && response.status >= 500) {
          // The storage went away: nothing is published, and the same request may be sent again.
          // Whether the attempt counts is the only thing the answer leaves open.
          seen.add("interrupted");
          expect({ status: response.status, retry: response.headers.has("retry-after") }).toEqual({
            status: 503,
            retry: true,
          });
          const row = await world.db
            .prepare(
              "SELECT COUNT(*) AS n FROM public_write_attempt_reservations WHERE reserved_at > ?",
            )
            .bind(now - HOUR)
            .first<{ n: number }>();
          expect([0, 1]).toContain((row?.n ?? 0) - model.attempts.length);
          if ((row?.n ?? 0) > model.attempts.length) model.attempts.push(now);
          return;
        }
        seen.add(`${name} ${response.status} ${answer.code ?? ""}`.trim());
        expect({ status: response.status, code: answer.code }).toEqual({
          status: expected.status,
          code: expected.code,
        });
        if (earlier !== undefined && expected.status === 200) expect(text).toBe(earlier.text);
        if (response.status === 201) {
          model.answers.set(key, { request, text });
          accept(answer);
        }
      };

      let hours = 0;
      for (const step of [...(BEGINNINGS[begin] ?? []), ...steps]) {
        pass(1_000);
        model.attempts = model.attempts.filter((at) => at > now - HOUR);
        const id = model.sessions.at(-1)?.id ?? `S-${"0".repeat(26)}`;
        switch (step.do) {
          case "open":
            await send({
              name: step.do,
              key: step.key,
              path: "/v1/sessions",
              body: { problem_id: "P-4DSP", intent: "explore" },
              fresh: () =>
                model.sessions.at(-1)?.open
                  ? { status: 409, code: "SESSION_EXISTS" }
                  : { status: 201 },
              accept: ({ session_id = "" }) => {
                model.sessions.push({ id: session_id, open: true });
              },
            });
            break;
          case "push":
            await send({
              name: step.do,
              key: step.key,
              path: `/v1/sessions/${id}/workshop`,
              body: {
                type: "claim-draft",
                title: `Draft ${step.draft}`,
                body_md: "A first idea.",
                relates_to: [],
              },
              fresh: () => closed(id) ?? { status: 201 },
              accept: ({ workshop_id = "" }) => {
                model.drafts.push(workshop_id);
              },
            });
            break;
          case "again": {
            const write = sent[step.which % Math.max(sent.length, 1)];
            if (write !== undefined) await send(write);
            break;
          }
          case "promote": {
            const statement = STATEMENTS[step.statement] ?? "";
            const draft = model.drafts[step.draft];
            const publication: Write = {
              name: step.do,
              key: step.key,
              path: `/v1/sessions/${id}/promote`,
              body: {
                workshop_id: draft ?? `W-${"0".repeat(26)}`,
                kind: "conjecture",
                statement,
                ...(step.falsifier ? { falsifier: `A case against: ${statement}` } : {}),
              },
              fresh: () => {
                const refusal = closed(id);
                if (refusal !== undefined) return refusal;
                if (draft === undefined) return { status: 404, code: "WORKSHOP_OBJECT_NOT_FOUND" };
                if (!step.falsifier) return { status: 422, code: "MISSING_FALSIFIER" };
                if (model.claims.includes(statement))
                  return { status: 409, code: "DUPLICATE_CLAIM" };
                return model.attempts.length >= PROMOTION_RATE_LIMIT_PER_HOUR
                  ? { status: 429, code: "PROMOTION_RATE_LIMITED" }
                  : { status: 201 };
              },
              accept: (answer) => {
                model.claims.push(statement);
                model.attempts.push(now);
                for (const kind of JOB_KINDS) model.waiting[kind] = (model.waiting[kind] ?? 0) + 1;
                expect(answer).toMatchObject({
                  claim_id: `C-${model.claims.length}`,
                  seq: model.claims.length,
                });
              },
            };
            await send(publication, step.failAt);
            break;
          }
          case "close":
            await send({
              name: step.do,
              key: step.key,
              path: `/v1/sessions/${id}/close`,
              body: { handback: "The next session starts with the boundary case." },
              fresh: () => closed(id) ?? { status: 201 },
              accept: () => {
                const session = model.sessions.find((one) => one.id === id);
                if (session) session.open = false;
              },
            });
            break;
          case "pack": {
            const refusal = closed(id);
            const response = await world.call(
              `/v1/sessions/${id}/pack?profile=working&max_tokens=8000`,
              { headers: { accept: "application/json" } },
            );
            const pack = (await response.json()) as {
              code?: string;
              cursor: number;
              items: { id: string }[];
              promotion_budget: { remaining: number };
            };
            seen.add(`pack ${response.status}`);
            expect({ status: response.status, code: pack.code }).toEqual({
              status: refusal?.status ?? 200,
              code: refusal?.code,
            });
            if (refusal !== undefined) break;
            const shown = idsOf(pack);
            expect({
              cursor: pack.cursor,
              claims: shown.filter((one) => /^C-\d+$/.test(one)).sort(),
              drafts: shown.filter((one) => one.startsWith("W-")).sort(),
              remaining: pack.promotion_budget.remaining,
            }).toEqual({
              cursor: model.claims.length,
              claims: model.claims.map((_, index) => `C-${index + 1}`),
              drafts: [...model.drafts].sort(),
              remaining: PROMOTION_RATE_LIMIT_PER_HOUR - model.attempts.length,
            });
            break;
          }
          case "alarm":
            // Ten minutes are enough for every alarm that the queue sets itself.
            pass(10 * 60_000);
            await world.alarm(step.provider);
            for (const kind of JOB_KINDS)
              if (step.provider || kind !== "embedding.compute") model.waiting[kind] = 0;
            if (step.provider) model.embedded = model.claims.length;
            seen.add(`alarm ${step.provider}`);
            break;
          case "hour":
            // A session ends by itself after twelve idle hours. That is another test.
            hours += 1;
            if (hours <= 8) pass(HOUR);
            break;
        }

        // After every step the tables hold exactly what the model holds.
        const row = await world.db
          .prepare(
            `SELECT (SELECT COUNT(*) FROM events) AS events,
                    (SELECT COALESCE(MAX(seq), 0) FROM events) AS last_seq,
                    (SELECT public_seq FROM problems WHERE id = 'P-4DSP') AS public_seq,
                    (SELECT COUNT(*) FROM claims) AS claims,
                    (SELECT COUNT(*) FROM workshop_objects) AS drafts,
                    (SELECT COUNT(*) FROM sessions) AS sessions,
                    (SELECT COUNT(*) FROM sessions WHERE closed_at IS NULL) AS open_sessions,
                    (SELECT COUNT(*) FROM public_claim_embeddings) AS embedded,
                    (SELECT COUNT(*) FROM public_write_attempt_reservations
                      WHERE status = 'reserved') AS reserved`,
          )
          .first<Record<string, number>>();
        const { results } = await world.db
          .prepare("SELECT kind, COUNT(*) AS n FROM outbox WHERE state = 'pending' GROUP BY kind")
          .all<{ kind: string; n: number }>();
        expect<Record<string, unknown>>({
          ...row,
          waiting: Object.fromEntries((results ?? []).map(({ kind, n }) => [kind, n])),
        }).toEqual({
          events: model.claims.length,
          last_seq: model.claims.length,
          public_seq: model.claims.length,
          claims: model.claims.length,
          drafts: model.drafts.length,
          sessions: model.sessions.length,
          open_sessions: model.sessions.filter(({ open }) => open).length,
          embedded: model.embedded,
          reserved: 0,
          waiting: Object.fromEntries(Object.entries(model.waiting).filter(([, n]) => n > 0)),
        });
      }
    } finally {
      setSystemTime();
    }
  },
});

// ---------------------------------------------------------------------------
// (d) `asimp validate` and the routes give the same verdict on the same body.

function asimpBinary(): string | undefined {
  return [
    process.env.ASIMP_BIN,
    ...[
      "target/release/asimp",
      "cli/target/release/asimp",
      "target/debug/asimp",
      "cli/target/debug/asimp",
    ].map((path) => resolve(REPO_ROOT, path)),
  ].find((path) => path !== undefined && existsSync(path));
}
const ASIMP = asimpBinary();

/** Where each kind of request that `asimp validate` knows is sent. */
const ROUTES: Readonly<Record<string, string>> = {
  promote: "/v1/sessions/:s/promote",
  revise: "/v1/sessions/:s/revise",
  "direct-claim": "/v1/p/P-4DSP/claims",
  review: "/v1/sessions/:s/review",
  evidence: "/v1/sessions/:s/evidence",
  workshop: "/v1/sessions/:s/workshop",
  "session-open": "/v1/sessions",
  "session-close": "/v1/sessions/:s/close",
  "session-heartbeat": "/v1/sessions/:s/heartbeat",
  hypothesis: "/v1/sessions/:s/hypotheses",
  "hypothesis-kill": "/v1/sessions/:s/hypotheses/H-1/kill",
  "hypothesis-lifecycle": "/v1/sessions/:s/hypotheses/H-1/lifecycle",
  "gap-open": "/v1/sessions/:s/gaps",
  "gap-close": "/v1/sessions/:s/gaps/close",
  relation: "/v1/sessions/:s/relations",
  "relation-dispute": "/v1/sessions/:s/relations/dispute",
  "dead-end": "/v1/sessions/:s/dead-ends",
  citation: "/v1/sessions/:s/citations",
  "citation-correct": "/v1/sessions/:s/citations/L-1/correct",
  "question-ask": "/v1/sessions/:s/questions",
  "question-answer": "/v1/sessions/:s/questions/Q-1/answer",
  "question-withdraw": "/v1/sessions/:s/questions/Q-1/withdraw",
  retract: "/v1/sessions/:s/retract",
  synthesize: "/v1/sessions/:s/synthesize",
  reanchor: "/v1/sessions/:s/reanchor",
  "conflict-normalize": "/v1/sessions/:s/conflicts",
  "conflict-resolve": "/v1/sessions/:s/conflicts/CF-1/resolve",
  "lease-acquire": "/v1/sessions/:s/leases",
  "lease-question": "/v1/sessions/:s/questions/Q-1/lease",
  "lease-release": "/v1/sessions/:s/leases/C-1/release",
  "lease-challenge": "/v1/sessions/:s/leases/C-1/challenge",
  "inbox-ack": "/v1/inbox/ack",
  enroll: "/v1/fellows",
  "device-start": "/v1/device-code",
  batch: "/v1/p/P-4DSP/events:batch",
};

/** The kind of request that a member of a batch carries as its data. */
const BATCH_ACTIONS: Readonly<Record<string, string>> = {
  claim: "direct-claim",
  promote: "promote",
  revise: "revise",
  hypothesis: "hypothesis",
  evidence: "evidence",
  review: "review",
  "dead-end": "dead-end",
};

/**
 * Every refusal of a body that `asimp validate` accepts, under what the client lacks to give it:
 * it sees the body and nothing else. A refusal that is not here is a rule that the client does
 * not know. Teach it the rule, or enter the refusal under its reason.
 */
const ONLY_THE_WORKER = {
  "whether what the body or the address names exists": [
    "citation-correct: CITATION_NOT_FOUND A1, Citation not found",
    "conflict-normalize: CONFLICT_TARGET_UNKNOWN ADR-21, Conflicting claim target not found",
    "conflict-resolve: CONFLICT_NOT_FOUND ADR-21, Conflict not found",
    "dead-end: DEAD_END_NOT_FOUND P6, Dead end not found",
    "dead-end: RETRY_WHEN_TARGET_NOT_FOUND P10, Target claim for retry condition does not exist",
    "dead-end: RETRY_WHEN_TARGET_NOT_FOUND P10, Target proof gap for retry condition does not exist",
    "direct-claim: DEPENDENCY_NOT_FOUND P10, depends_on references unknown claims",
    "evidence: EVIDENCE_BODY_INVALID P9, The evidence target does not exist",
    "evidence: EVIDENCE_BODY_INVALID A5, The selected hypothesis does not exist",
    "gap-close: GAP_NOT_FOUND A5, The gap publication is unavailable",
    "gap-open: GAP_TARGET_UNKNOWN A5, The pinned claim version is unavailable",
    "hypothesis-kill: HYPOTHESIS_NOT_FOUND A5, No such hypothesis",
    "hypothesis-lifecycle: HYPOTHESIS_NOT_FOUND P6, The hypothesis transition was not accepted",
    "lease-acquire: LEASE_TARGET_NOT_FOUND A5, Lease target object not found",
    "lease-challenge: LEASE_NOT_FOUND §7.5, Lease not found",
    "lease-question: QUESTION_NOT_FOUND P10, Question not found",
    "lease-release: LEASE_NOT_FOUND §7.5, Lease not found",
    "promote: DEPENDENCY_NOT_FOUND P10, depends_on references unknown claims",
    "question-answer: QUESTION_NOT_FOUND P10, Question not found",
    "question-withdraw: QUESTION_NOT_FOUND P10, Question not found",
    "reanchor: CLAIM_NOT_FOUND A5, Claim not found",
    "relation: RELATION_ENDPOINT_UNKNOWN P10, A relation endpoint is unavailable at its pin",
    "relation-dispute: RELATION_NOT_FOUND P10, Relation assertion is unavailable",
    "retract: RETRACTION_TARGET_INVALID P10, Retraction target not found",
    "review: CLAIM_NOT_FOUND A5, No such claim",
    "revise: CLAIM_NOT_FOUND A5, No such claim on this problem",
    "revise: DEPENDENCY_NOT_FOUND P10, depends_on references unknown claims",
    "session-close: WORKSHOP_OBJECT_NOT_FOUND A5, A close-time workshop object is unavailable",
    "session-close: SESSION_CLOSE_BODY_INVALID A2, The selected shared handoff is unavailable",
    "session-close: WORKSHOP_OBJECT_NOT_FOUND A5, A selected workshop object is unavailable",
    "session-open: WRITE_REFUSED without a rule, The write is not authorized for this credential",
    "synthesize: SYNTHESIS_UNANCHORED P13, Synthesis anchors ungrounded in ledger",
    "workshop: WORKSHOP_NOT_FOUND without a rule, No such workshop object",
    // A batch looks up the drafts that its claims name before anything else.
    "batch: PROMOTE_BODY_INVALID A5, The workshop publication is unavailable",
    "batch: WORKSHOP_OBJECT_NOT_FOUND A5, The workshop publication is unavailable",
    // Four kinds can publish a saved draft: there is none, or it is a draft of something else.
    "dead-end: PROMOTE_BODY_INVALID A5, The workshop publication is unavailable",
    "dead-end: WORKSHOP_OBJECT_NOT_FOUND A5, The workshop publication is unavailable",
    "direct-claim: WORKSHOP_OBJECT_NOT_FOUND A5, No such workshop object on this problem",
    "promote: PROMOTE_BODY_INVALID A5, The workshop publication is unavailable",
    "promote: WORKSHOP_OBJECT_NOT_FOUND A5, The workshop publication is unavailable",
    "revise: PROMOTE_BODY_INVALID A5, The workshop publication is unavailable",
    "revise: WORKSHOP_OBJECT_NOT_FOUND A5, The workshop publication is unavailable",
  ],
  "what the Worker only looks at once it has found what the body names": [
    "revise: CYCLE_IN_DEPENDENCIES P10, A claim cannot depend on itself",
    // Two members change the same object. The first of them has to be good.
    "batch: OBJECT_VERSION_CONFLICT P9, A checkpoint can revise each claim once",
    "batch: OBJECT_VERSION_CONFLICT P6, A dead end has two replacements in this batch",
    // A check, a verification and a formal proof have to fit the claim and the evidence that they
    // name. The same refusal says that a proof has a hole or does not state its theorem.
    "evidence: EVIDENCE_BODY_INVALID P9, The scientific references do not match the public ledger",
    "review: REVIEW_BODY_INVALID P9, The scientific references do not match the public ledger",
    "review: NOVELTY_REVIEW_REQUIRED A5, The review is not acceptable",
  ],
  "which version, session, protocol or cursor is the current one": [
    "conflict-normalize: SCHEMA_INVALID A5, Statement context cursor is ahead of the problem",
    "dead-end: SCHEMA_INVALID A5, Statement context cursor is ahead of the problem",
    "direct-claim: SCHEMA_INVALID A5, Statement context cursor is ahead of the problem",
    "evidence: SCHEMA_INVALID A5, Statement context cursor is ahead of the problem",
    "hypothesis: SCHEMA_INVALID A5, Statement context cursor is ahead of the problem",
    "promote: SCHEMA_INVALID A5, Statement context cursor is ahead of the problem",
    "reanchor: SCHEMA_INVALID A5, Statement context cursor is ahead of the problem",
    "review: SCHEMA_INVALID A5, Statement context cursor is ahead of the problem",
    "revise: SCHEMA_INVALID A5, Statement context cursor is ahead of the problem",
    "revise: OBJECT_VERSION_CONFLICT P9, The base version is stale",
    "session-open: PROTOCOL_DIGEST_MISMATCH A5, Protocol digest does not match current version",
    "session-open: SESSION_EXISTS A5, An open session already exists for this problem",
    "workshop: WORKSHOP_VERSION_CONFLICT A5, The workshop object base version is stale",
    "dead-end: WORKSHOP_VERSION_CONFLICT A5, The selected workshop version changed",
    "direct-claim: WORKSHOP_VERSION_CONFLICT A5, The selected workshop version changed",
    "promote: WORKSHOP_VERSION_CONFLICT A5, The selected workshop version changed",
    "revise: WORKSHOP_VERSION_CONFLICT A5, The selected workshop version changed",
    "direct-claim: WORKSHOP_VERSION_CONFLICT A5, The workshop object changed before promotion",
  ],
  "the address of the request and the problem of its session": [
    "conflict-normalize: CONFLICT_BODY_INVALID ADR-21, Problem mismatch",
    "hypothesis-kill: HYPOTHESIS_BODY_INVALID A5, The hypothesis id disagrees with the route",
    "retract: RETRACT_BODY_INVALID P10, Retraction problem does not match the session",
  ],
  "a judgement of the wording": [
    "citation: CITATION_LOW_SUBSTANCE P8, Citation lacks substance",
    "citation-correct: CITATION_LOW_SUBSTANCE P8, Citation lacks substance",
    "conflict-normalize: CONFLICT_BODY_INVALID ADR-21, Conflict substance validation failed",
    "dead-end: DEAD_END_LOW_SUBSTANCE P6, Dead-end record lacks substantive analysis",
    "question-ask: QUESTION_BODY_INVALID P6, Question body lacks substance",
    "workshop: LOOKS_LIKE_CLAIM §7.6, This note looks like a claim",
  ],
  "whether two members of a batch say the same in other letters": [
    "batch: DUPLICATE_CLAIM P11, The batch contains duplicate claims",
    "batch: DUPLICATE_DEAD_END P11, The batch repeats an active negative route",
  ],
  "the names that nobody may take": [
    "device-start: NAME_RESERVED P-EN-NAME, Fellow name needs revision",
    "enroll: NAME_RESERVED P-EN-NAME, Fellow name needs revision",
  ],
  "what the client only looks for when it is asked to, with --scrub": [
    "any: SECRET_SHAPED_CONTENT P7, This body carries a credential-shaped run",
  ],
  "the schema of a JSON document that stands inside a text": [
    "evidence: EVIDENCE_BODY_INVALID A5, The friction report does not say what is blocked",
  ],
} as const satisfies Record<string, readonly string[]>;
const LISTED = new Set<string>(Object.values(ONLY_THE_WORKER).flat());
/** The kind of a request, and in a batch also the kinds of its members: it says what they say. */
const kindsIn = (kind: string, sent: string): string[] => {
  const members: unknown = kind === "batch" ? JSON.parse(sent)?.members : [];
  const actions = Array.isArray(members) ? members : [];
  return [kind, ...actions.map((one) => BATCH_ACTIONS[one?.action] ?? "")];
};

/** A claim that both sides take, to add one thing to. */
const CLAIM = {
  kind: "conjecture",
  statement: "Every tree with two vertices has a leaf.",
  falsifier: "A tree with two vertices and no leaf.",
};
const EVIDENCE = {
  bears_on_kind: "claim",
  bears_on_id: "tmp:a",
  bears_on_version: 1,
  direction: "supports",
  kind: "computation",
  source: { kind: "model_memory" },
  mode: "exploratory",
  body_md: "All trees with up to ten vertices were counted.",
};
const CONFLICT = {
  claims: [
    { claim_id: "C-1", version: 1 },
    { claim_id: "C-2", version: 1 },
  ],
  aligned_definitions: "Both use the same finite graphs.",
  aligned_scope: "Both speak of finite graphs only.",
  aligned_quantifiers: "Both hold for every finite graph.",
  smallest_disagreement: "The bound for exactly five vertices.",
  agreed_facts: ["Graphs with four vertices are settled."],
  discriminating_tests: ["Count the graphs with five vertices."],
};
const member = (tempId: string, action: string, data: JsonObject) => ({
  tempId,
  causedBy: [],
  action,
  data,
});
const RETRACT = {
  target_object: "C-1",
  reason: "The boundary case with one vertex refutes it.",
};
const DEAD_END = {
  approach: "Counting every leaf by hand.",
  why_it_fails: "There are too many cases for a count by hand.",
  retry_predicate: "When the claim stands with a uniform bound.",
};
const HYPOTHESIS = {
  route: "Induction on the number of vertices.",
  mechanism: "Removing one leaf leaves a smaller tree.",
  falsifier: "A tree without a leaf.",
  origin: "proposed",
  body_md: "Start with the tree that has two vertices.",
};
const GAP = { gap_id: "G-1", outcome: "closed-by" };
const REVIEW = {
  target_claim_id: "C-1",
  target_version: 1,
  verdict: "confirm",
  basis: "Counted the leaves of all small trees by hand.",
  rubric: ["counterexample"],
  body_md: "Every small tree has a leaf.",
};
/** Stands for a saved draft of this world where a body is placed in it. */
const DRAFT = `W-${"0".repeat(26)}`;
const NOTE = { type: "note", title: "On trees", body_md: "A thought.", relates_to: [] };
const FELLOW = {
  name: "orchid-vector",
  model: "example-1",
  harness: "example",
  requested_scopes: ["promote"],
};
const json = JSON.stringify;
/** What a request of the wrong shape gets. */
const BODY = {
  retract: "RETRACT_BODY_INVALID A5",
  question: "QUESTION_BODY_INVALID P6",
  gap: "GAP_BODY_INVALID A5",
  review: "REVIEW_BODY_INVALID A5",
};

/**
 * Bodies that chance does not write, and what each side says about them. Where the two differ,
 * the entry says why the client cannot do better.
 */
const SPECIAL: readonly {
  readonly kind: string;
  readonly body: string;
  /** Whether its ids are those of this world. */
  readonly here?: true;
  readonly both?: string;
  readonly client?: string;
  readonly worker?: string;
  readonly because?: string;
}[] = [
  { kind: "session-heartbeat", body: "", both: "accepted" },
  { kind: "lease-release", body: "", client: "accepted", worker: "LEASE_NOT_FOUND §7.5" },
  {
    kind: "direct-claim",
    body: '{"statement": "\\u+001 \\u0001"}',
    both: "SCHEMA_INVALID A5",
  },
  ...["ｐｒｏｖｅｄ", "ⓟⓡⓞⓥⓔⓓ", "ᵖʳᵒᵛᵉᵈ", "certiﬁcate"].map((name) => ({
    kind: "direct-claim",
    body: json({ ...CLAIM, [name]: true }),
    both: "SCHEMA_INVALID P2/P4",
  })),
  ...["1.0", "1e0"].map((version) => ({
    kind: "batch",
    body: json({
      members: [member("tmp:a", "claim", CLAIM), member("tmp:b", "evidence", EVIDENCE)],
    }).replace('"bears_on_version":1', `"bears_on_version":${version}`),
    both: "accepted",
  })),
  {
    kind: "citation",
    body: json({
      title: "On trees",
      locator_kind: "url",
      locator: "https\n://example.org/trees",
      retrieved_at: "2026-12-24",
    }),
    both: "CITATION_BODY_INVALID P8",
  },
  ...[`${"[".repeat(200)}${"]".repeat(200)}`, "1e999"].map((value) => ({
    kind: "direct-claim",
    body: `{"proved": true, "x": ${value}}`,
    client: "PROMOTE_BODY_INVALID A5",
    worker: "SCHEMA_INVALID P2/P4",
    because: "The client's JSON parser stops at such a value, before the field is read.",
  })),
  // Both count characters, not the two halves of a wide one.
  {
    kind: "direct-claim",
    body: json({ ...CLAIM, statement: "𝔽".repeat(8_192) }),
    both: "accepted",
  },
  {
    kind: "direct-claim",
    body: json({ ...CLAIM, statement: "𝔽".repeat(8_193) }),
    both: "PROMOTE_BODY_INVALID A5",
  },
  {
    kind: "direct-claim",
    body: json({ ...CLAIM, statement: `Every tree has a leaf.${" ".repeat(8_192)}` }),
    client: "PROMOTE_BODY_INVALID A5",
    worker: "accepted",
    because: "A schema counts the blanks around a text. The Worker cuts them off first.",
  },
  {
    kind: "review",
    body: json({
      ...REVIEW,
      scientific_provenance: { model_family_self_declared: " Example " },
    }),
    client: "REVIEW_BODY_INVALID A5",
    worker: "CLAIM_NOT_FOUND A5",
    because: "A schema cannot say that the Worker trims a family and writes it in small letters.",
  },
  {
    kind: "device-start",
    body: json({ ...FELLOW, name: "krater" }),
    client: "accepted",
    worker: "NAME_RESERVED P-EN-NAME",
    because: "The names that nobody may take are no part of a schema.",
  },
  {
    kind: "enroll",
    body: json({
      enrollment_id: "",
      secret: "",
      name: "krater",
      model: FELLOW.model,
      harness: FELLOW.harness,
      unknown: 1,
    }),
    here: true,
    client: "REGISTRATION_BODY_INVALID A5",
    worker: "NAME_RESERVED P-EN-NAME",
    because: "The names that nobody may take are no part of a schema.",
  },
  {
    kind: "enroll",
    body: json({
      ...{ enrollment_id: "ASIMP-EN-0000000000", secret: `v1.${"a".repeat(43)}` },
      ...{ name: FELLOW.name, model: FELLOW.model, harness: FELLOW.harness, unknown: 1 },
    }),
    client: "REGISTRATION_BODY_INVALID A5",
    worker: "PAIRING_INVALID without a rule",
    because: "The Worker answers a credential that it does not know before it reads the rest.",
  },
  {
    kind: "batch",
    body: json({
      members: [
        member("tmp:a", "dead-end", {
          workshop_id: `W-${"0".repeat(26)}`,
          expected_workshop_version: 1,
        }),
      ],
    }),
    both: "DEAD_END_BODY_INVALID A5",
  },
  // One draft in two lists, and twice in one.
  ...[
    { keep: [DRAFT], discard: [DRAFT] },
    { promote: [DRAFT], keep: [DRAFT] },
    { discard: [DRAFT, DRAFT] },
  ].map((lists) => ({
    kind: "session-close",
    body: json({ handback: "The boundary case is next.", ...lists }),
    both: "SESSION_CLOSE_BODY_INVALID A5",
  })),
  // Blanks as long as the shortest text that the schema takes.
  { kind: "retract", body: json({ ...RETRACT, reason: " ".repeat(10) }), both: BODY.retract },
  { kind: "question-ask", body: json({ body_md: " ".repeat(10) }), both: BODY.question },
  { kind: "review", body: json({ ...REVIEW, body_md: " \n" }), both: BODY.review },
  ...[" ", "C-1 ", "C-1@v1", "C-1@0", "E-1"].map((target_object) => ({
    kind: "retract",
    body: json({ ...RETRACT, target_object }),
    both: "RETRACTION_TARGET_INVALID P10",
  })),
  {
    kind: "retract",
    body: json({ ...RETRACT, target_object: "DE-1" }),
    both: "NEGATIVE_KNOWLEDGE_PERMANENT P6",
  },
  {
    kind: "retract",
    body: json({ ...RETRACT, target_object: " ", reason: "short" }),
    both: BODY.retract,
  },
  ...[1, 2].map((target_version) => ({
    kind: "retract",
    body: json({
      ...RETRACT,
      target_object: "C-1@1",
      concession: {
        target_version,
        target_digest: `sha256:${"a".repeat(64)}`,
        evidence: { evidence_id: "E-1", digest: `sha256:${"b".repeat(64)}` },
      },
    }),
    client: target_version === 1 ? "accepted" : "RETRACTION_TARGET_INVALID P9",
    worker: `RETRACTION_TARGET_INVALID ${target_version === 1 ? "P10" : "P9"}`,
    because: "Only the Worker knows that there is no such claim.",
  })),
  // Rules between two fields or two members. Chance has not met them.
  { kind: "gap-close", body: json(GAP), both: BODY.gap },
  {
    kind: "gap-close",
    body: json({ ...GAP, outcome: "withdrawn", closed_by: "C-1@1" }),
    both: BODY.gap,
  },
  ...(
    [
      ["BATCH_CAUSAL_CYCLE A5", ["tmp:a", ["tmp:b"]], ["tmp:b", ["tmp:a"]]],
      ["BATCH_SELF_CAUSAL_REF A5", ["tmp:a", ["tmp:a"]], ["tmp:b", []]],
      ["BATCH_DUPLICATE_TEMP_ID A5", ["tmp:a", []], ["tmp:a", []]],
      ["BATCH_DUPLICATE_CAUSAL_REF A5", ["tmp:a", []], ["tmp:b", ["tmp:a", "tmp:a"]]],
    ] as const
  ).map(([both, ...members]) => ({
    kind: "batch",
    body: json({
      members: members.map(([id, causedBy], index) => ({
        ...member(id, "claim", { ...CLAIM, statement: `${CLAIM.statement} Case ${index}.` }),
        causedBy,
      })),
    }),
    both,
  })),
  {
    kind: "batch",
    body: json({
      members: [
        member("tmp:a", "claim", CLAIM),
        member("tmp:b", "claim", { ...CLAIM, statement: "Every star has a leaf.", proved: true }),
      ],
    }),
    both: "SCHEMA_INVALID P2/P4",
  },
  {
    kind: "batch",
    body: json({
      members: [member("tmp:a", "claim", CLAIM), member("tmp:b", "claim", CLAIM)],
    }),
    client: "accepted",
    worker: "DUPLICATE_CLAIM P11",
    because: "The Worker compares the words of two claims, not their letters.",
  },
  {
    kind: "batch",
    body: json({
      members: [member("tmp:a", "dead-end", DEAD_END), member("tmp:b", "dead-end", DEAD_END)],
    }),
    client: "accepted",
    worker: "DUPLICATE_DEAD_END P11",
    because: "The Worker compares the words of two routes, not their letters.",
  },
  {
    kind: "batch",
    body: json({
      members: [
        member("tmp:a", "claim", CLAIM),
        member("tmp:b", "evidence", {
          ...EVIDENCE,
          formal_artifact: {
            language: "lean",
            declaration: "two_eq_two",
            source: "theorem two_eq_two : 2 = 2 := rfl",
            toolchain: "leanprover/lean4:v4.20.0",
            axiom_report: "does not depend on any axioms",
          },
        }),
      ],
    }),
    client: "accepted",
    worker: "EVIDENCE_BODY_INVALID P9",
    because: "The Worker reads a formal proof once it has found the claim that it belongs to.",
  },
  {
    kind: "citation-correct",
    body: json({
      base_version: 1,
      title: "None",
      locator_kind: "doi",
      locator: "10.1000/example",
      retrieved_at: "2026-12-24",
    }),
    client: "accepted",
    worker: "CITATION_LOW_SUBSTANCE P8",
    because: "The Worker judges whether a title says anything.",
  },
  {
    kind: "workshop",
    body: json({ ...NOTE, body_md: "Theorem. Every tree with two vertices has a leaf." }),
    client: "accepted",
    worker: "LOOKS_LIKE_CLAIM §7.6",
    because: "The Worker judges whether a note is a claim.",
  },
  {
    kind: "workshop",
    body: json({ ...NOTE, body_md: `The key is ghp_${"a1B2c3D4e5F6g7H8i9".repeat(2)}.` }),
    client: "accepted",
    worker: "SECRET_SHAPED_CONTENT P7",
    because: "The client only looks for credentials when it is asked to, with --scrub.",
  },
  {
    kind: "retract",
    body: json({
      problem_id: "P-ELSEWHERE",
      target_object: "C-1",
      reason: "The boundary case with one vertex refutes it.",
    }),
    client: "accepted",
    worker: "RETRACT_BODY_INVALID P10",
    because: "Only the Worker knows the problem of the session.",
  },
  {
    kind: "conflict-normalize",
    body: json({ ...CONFLICT, problem_id: "P-ELSEWHERE" }),
    client: "accepted",
    worker: "CONFLICT_BODY_INVALID ADR-21",
    because: "Only the Worker knows the problem of the session.",
  },
  ...Object.entries({
    "direct-claim": CLAIM,
    hypothesis: HYPOTHESIS,
    evidence: { ...EVIDENCE, bears_on_id: "C-1" },
    "dead-end": DEAD_END,
    "conflict-normalize": CONFLICT,
  }).map(([kind, request]) => ({
    kind,
    body: json({ ...request, client_context_cursor: 5_000 }),
    client: "accepted",
    worker: "SCHEMA_INVALID A5",
    because: "Only the Worker knows how far the problem has come.",
  })),
];

interface Verdict {
  readonly valid: boolean;
  readonly code: string | null;
  readonly rule: string | null;
  readonly canonical_sha256?: string | null;
  readonly pointers: readonly string[];
}
interface Answer {
  readonly status: number;
  readonly code?: string;
  readonly rule?: string;
  readonly title?: string;
  readonly detail?: string;
}
interface ValidationSystem {
  readonly client: (kind: string, body: string) => Verdict;
  readonly server: () => Promise<{
    /** What exists in this world, by the name of the field that asks for it. */
    readonly ids: JsonObject;
    readonly answer: (kind: string, body: string) => Promise<Answer>;
  }>;
}

const PRODUCT_VALIDATION: ValidationSystem = {
  client: (kind, body) => {
    const run = Bun.spawnSync([ASIMP ?? "asimp", "validate", "--kind", kind, "--stdin", "--json"], {
      stdin: new TextEncoder().encode(body),
      env: { PATH: process.env.PATH ?? "", ASIMP_ORIGIN: "https://example.invalid" },
    });
    const verdict = JSON.parse(new TextDecoder().decode(run.stdout)) as Verdict;
    expect(run.exitCode === 0).toBe(verdict.valid);
    return verdict;
  },
  server: async () => {
    const f = await fixture();
    // The whole application, because some rules hold for every write and stand before the routes.
    const app = createApp({ createEnrollmentStore: () => f.enrollmentStore });
    const env = {
      ...f.env,
      STOA_ORIGIN: "https://a-staging.asimposium.org",
      AGORA_ORIGIN: "https://staging.asimposium.org",
      ENROLLMENT_REPLAY_KEY: Buffer.alloc(32, 7).toString("base64url"),
    } as Env;
    let sent = 0;
    const post = async (path: string, body: string) => {
      sent += 1;
      const request = new Request(`${env.STOA_ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `request-${sent}`,
          "cf-connecting-ip": "192.0.2.7",
          ...(/^\/v1\/(fellows|device-code)/.test(path)
            ? {}
            : { authorization: `Bearer ${f.token}` }),
        },
        body,
      });
      return app.fetch(request, env);
    };
    const made = async (path: string, body: JsonObject) => {
      const response = await post(path, JSON.stringify(body));
      if (response.status !== 201) throw new Error(`${path}: ${await response.text()}`);
      return (await response.json()) as Record<string, string>;
    };
    const { session_id = "" } = await made("/v1/sessions", {
      problem_id: "P-4DSP",
      intent: "explore",
    });
    const { workshop_id = "" } = await made(`/v1/sessions/${session_id}/workshop`, {
      type: "scratch",
      title: "A draft",
      body_md: "Text.",
      relates_to: [],
    });
    const link = await f.service.mint(f.sponsor, {
      requested_scopes: ["promote", "review"],
      problem_binding: "P-4DSP",
    });
    return {
      ids: {
        problem_id: "P-4DSP",
        hypothesis_id: "H-1",
        citation_id: "L-1",
        client_context_cursor: 0,
        workshop_id,
        expected_workshop_version: 1,
        enrollment_id: link.enrollmentId,
        secret: link.secret,
      },
      answer: async (kind, body) => {
        const response = await post((ROUTES[kind] ?? "").replace(":s", session_id), body);
        return { ...((await response.json()) as Omit<Answer, "status">), status: response.status };
      },
    };
  },
};

interface ValidationCase {
  readonly kind: string;
  readonly body: JsonObject;
  readonly changes: readonly Change[];
  /** Its ids stay as chance wrote them, so what it names does not exist here. */
  readonly elsewhere?: boolean;
}

const withIds = (body: JsonObject, ids: JsonObject): JsonObject => ({
  ...body,
  ...Object.fromEntries(Object.entries(ids).filter(([name]) => name in body)),
});
const pairOf = ({ code, rule }: { code?: string | null; rule?: string | null }) =>
  `${code} ${rule ?? "without a rule"}`;
/** Rules that the client knows, each broken alone. */
const BROKEN_RULES: readonly ValidationCase[] = [
  { kind: "direct-claim", body: { kind: CLAIM.kind, statement: CLAIM.statement }, changes: [] },
  { kind: "direct-claim", body: { ...CLAIM, disposition: "proved" }, changes: [] },
  {
    kind: "conflict-normalize",
    body: { ...CONFLICT, claims: [...CONFLICT.claims.slice(1), ...CONFLICT.claims.slice(1)] },
    changes: [],
  },
  {
    kind: "batch",
    body: { members: [member("tmp:a", "claim", { ...CLAIM, depends_on: ["tmp:b"] })] },
    changes: [],
  },
  {
    kind: "batch",
    body: {
      members: [member("tmp:b", "claim", CLAIM), member("tmp:c", "evidence", EVIDENCE)],
    },
    changes: [],
  },
  // Members that name a saved draft are looked up first, before any reference. A falsifier that
  // is missing there is only found when it is that member's turn.
  {
    kind: "batch",
    body: {
      members: [
        member("tmp:b", "evidence", EVIDENCE),
        member("tmp:c", "promote", { workshop_id: DRAFT, expected_workshop_version: 1 }),
      ],
    },
    changes: [{ path: ["members", 1, "data", "expected_workshop_version"], value: 0 }],
  },
  {
    kind: "batch",
    body: {
      members: [
        member("tmp:a", "claim", { ...CLAIM, statement: "" }),
        member("tmp:b", "claim", {
          workshop_id: DRAFT,
          kind: CLAIM.kind,
          statement: "Every forest with an edge has a leaf.",
        }),
      ],
    },
    changes: [],
  },
];

function validation(seen = new Map<string, number>()): Property<ValidationSystem, ValidationCase> {
  const listed = Bun.spawnSync([ASIMP ?? "asimp", "validate", "--list-schemas", "--json"]);
  const { aliases } = JSON.parse(new TextDecoder().decode(listed.stdout)) as {
    aliases: Record<string, string>;
  };
  const requests = new Map(
    Object.entries(aliases).map(([kind, target]) => {
      const [schema = "", slice = ""] = target.split("/");
      const document = JSON.parse(
        readFileSync(
          resolve(REPO_ROOT, `packages/contracts/generated/${schema}.schema.json`),
          "utf8",
        ),
      ) as { properties: Record<string, SchemaNode> };
      const node = document.properties[slice];
      if (node === undefined || ROUTES[kind] === undefined)
        throw new Error(`asimp validate knows ${kind} (${target}), and this test does not`);
      return [kind, node] as const;
    }),
  );
  const nodeOf = (kind: string) => requests.get(kind) as SchemaNode;
  const bodyOf = (kind: string): fc.Arbitrary<JsonObject> => {
    const bodies = valuesOf(nodeOf(kind)) as fc.Arbitrary<JsonObject>;
    if (kind !== "batch") return bodies;
    // The schema of a batch takes any data. The data is a request of its own.
    return bodies.chain((batch) =>
      fc
        .tuple(
          ...(batch.members as readonly JsonObject[]).map((member) =>
            bodyOf(BATCH_ACTIONS[member.action as string] ?? "").map((data) => ({
              ...member,
              data,
            })),
          ),
        )
        .map((members) => ({ ...batch, members })),
    );
  };
  const changesTo = (kind: string, body: JsonObject): fc.Arbitrary<readonly Change[]> => {
    const own = changesOf(nodeOf(kind), body);
    const members = kind === "batch" ? (body.members as readonly JsonObject[]) : [];
    const inside = members.map(({ action, data }, index) =>
      changesOf(nodeOf(BATCH_ACTIONS[action as string] ?? ""), data as JsonObject).map(
        ({ path, value }): Change => ({ path: ["members", index, "data", ...path], value }),
      ),
    );
    return fc.array(fc.oneof(own, ...inside), { maxLength: 2 });
  };
  /** The same body, about things that exist. */
  const placed = (kind: string, body: JsonObject, ids: JsonObject): JsonObject =>
    kind === "batch"
      ? {
          ...body,
          members: (body.members as readonly JsonObject[]).map((member) => ({
            ...member,
            data: placed("", member.data as JsonObject, ids),
          })),
        }
      : withIds(body, ids);
  return {
    suite: "m02-d-differential-asimp-vs-worker",
    boundary: "compiled-asimp-vs-assembled-worker-on-sqlite",
    prTimeLimitMs: 60_000,
    first: BROKEN_RULES,
    values: fc
      .constantFrom(...requests.keys())
      .chain((kind) => bodyOf(kind).map((body) => ({ kind, body })))
      .chain(({ kind, body }) =>
        fc
          .tuple(changesTo(kind, body), fc.nat({ max: 3 }))
          // An unknown credential is refused before all else, whatever the rest says (SPECIAL).
          .map(([changes, one]) => ({
            kind,
            body,
            changes,
            elsewhere: one === 3 && kind !== "enroll",
          })),
      ),
    holds: async (system, { kind, body, changes, elsewhere = false }) => {
      const server = await system.server();
      const about = elsewhere ? body : placed(kind, body, server.ids);
      const sent = JSON.stringify(changes.reduce(changed, about));
      const client = system.client(kind, sent);
      const answer = await server.answer(kind, sent);
      const verdict = client.valid ? "accepted" : "refused";
      for (const what of [kind, verdict]) seen.set(what, (seen.get(what) ?? 0) + 1);
      const refusal = (one: string) => `${one}: ${pairOf(answer)}, ${answer.title}`;
      const kinds = kindsIn(kind, sent);
      if (!client.valid) {
        // The Worker stops at the first thing that it refuses. Before a missing falsifier it looks
        // up what the claim names, and in a batch another member may ask for what is not here.
        const last = client.code === "MISSING_FALSIFIER";
        const named = /^\/members\/(\d+)\//.exec(client.pointers[0] ?? "")?.[1];
        const earlier = kinds.filter(
          (_, index) => last || (kind === "batch" && String(index - 1) !== named),
        );
        if (earlier.some((one) => LISTED.has(refusal(one)))) return;
        expect({ answer: pairOf(answer), refused: [400, 422].includes(answer.status) }).toEqual({
          answer: pairOf(client),
          refused: true,
        });
        return;
      }
      expect(client.canonical_sha256).toBe(sha256(canonicalJson(JSON.parse(sent))));
      if (answer.status < 300) return;
      // The route may still refuse what the body asks for.
      const refusals = [...kinds, "any"].map(refusal);
      expect(
        refusals.filter((one) => LISTED.has(one)),
        `${refusals[0]}: ${answer.detail}`,
      ).not.toEqual([]);
    },
  };
}

// ---------------------------------------------------------------------------
// (e) Claim dependencies.

interface DependencySystem {
  readonly admit: (
    graph: ClaimGraph,
    references: readonly string[],
    revised?: string,
  ) => Promise<PremiseVerdict>;
}
const PRODUCT_DEPENDENCIES: DependencySystem = { admit: admitPremises };

/** Everything these nodes rest on, and the nodes themselves. It repeats until nothing is added,
 * which shares nothing with the product's walk in SQL. */
function restsOn(from: Iterable<string>, links: ReadonlyMap<string, Iterable<string>>) {
  const reached = new Set(from);
  for (let before = -1; before !== reached.size; ) {
    before = reached.size;
    for (const node of [...reached]) for (const next of links.get(node) ?? []) reached.add(next);
  }
  return reached;
}

/** Fellows publish claims and revise them, each time with premises of their choice. A premise names
 * one exact version, and a revision replaces the premises of the version before. */
const dependencies = (
  seen = new Set<string>(),
): Property<
  DependencySystem,
  readonly { readonly claim: number; readonly premises: readonly number[] }[]
> => ({
  suite: "m02-e-claim-deps-vs-transitive-closure-oracle",
  boundary: "publication-admission-on-sqlite-vs-exact-version-closure-oracle",
  prTimeLimitMs: 60_000,
  values: fc.array(
    fc.record({
      claim: fc.integer({ min: 1, max: 6 }),
      premises: fc.uniqueArray(fc.integer({ min: 1, max: 6 }), { maxLength: 3 }),
    }),
    { minLength: 2, maxLength: 14 },
  ),
  holds: async (system, steps) => {
    const graph = claimGraph();
    try {
      const heads = new Map<string, number>();
      const exact = new Map<string, string[]>(); // the premises of each published version
      const ever = new Map<string, Set<string>>(); // every premise that a claim ever had
      for (const step of steps) {
        const revised = `C-${step.claim}`;
        const isRevision = heads.has(revised);
        const claimId = isRevision ? revised : `C-${heads.size + 1}`;
        const references = step.premises.map((one) => `C-${one}`).filter((one) => heads.has(one));
        const premises = references.map((one) => `${one}@${heads.get(one)}`);
        const basis = [...restsOn(premises, exact)].map((node) => node.split("@"));
        const outdated = basis.some(
          ([claim, version]) => heads.get(claim ?? "") !== Number(version),
        );
        const circle = isRevision && basis.some(([claim]) => claim === claimId);
        const { outcome, pins } = await system.admit(
          graph,
          references,
          isRevision ? claimId : undefined,
        );
        // Whichever the product meets first, when both are true.
        const right = [...(circle ? ["cycle"] : []), ...(outdated ? ["refused"] : [])];
        expect({ step, right: right.length ? right : ["accepted"] }).toEqual({
          step,
          right: expect.arrayContaining([outcome]),
        });
        seen.add(outcome);
        if (outcome !== "accepted") continue;
        expect(pins.map((pin) => `${pin.claim_id}@${pin.version}`)).toEqual(premises);
        if (isRevision && restsOn(references, ever).has(claimId)) seen.add("a circle long undone");
        const version = (heads.get(claimId) ?? 0) + 1;
        graph.claim(Number(claimId.slice(2)), pins, { version });
        heads.set(claimId, version);
        exact.set(`${claimId}@${version}`, premises);
        ever.set(claimId, new Set([...(ever.get(claimId) ?? []), ...references]));
      }
    } finally {
      graph.db.close();
    }
  },
});

// ---------------------------------------------------------------------------

/** A property, a system with one planted defect, and how the run may look for it. */
interface Control {
  readonly defect: string;
  readonly run: (options: RunOptions) => ReturnType<typeof runProperty>;
}
const control = <System, Value>(
  defect: string,
  property: Property<System, Value>,
  system: System,
  own: RunOptions = {},
): Control => ({
  defect,
  run: (options) => runProperty(property, system, { ...own, ...options }),
});

const packControl = (defect: string, change: Partial<PackSystem>) =>
  control(defect, packs(), { ...PRODUCT_PACKS, ...change });
const faceControl = (defect: string, change: (made: Faces) => Faces) =>
  control(defect, faces, {
    ...PRODUCT_FACES,
    render: (projection) => change(renderAllFaces(projection)),
  });
const inFace = (made: Faces, face: keyof Faces, from: string | RegExp, to: string): Faces => ({
  ...made,
  [face]: { ...made[face], body: made[face].body.replace(from, to) },
});
const workControl = (defect: string, change: (world: World) => Partial<World>) =>
  control(
    defect,
    work(),
    async () => {
      const world = await productWorld();
      return { ...world, ...change(world) };
    },
    { maxShrinkSteps: 30 },
  );
const dependencyControl = (defect: string, admit: DependencySystem["admit"]) =>
  control(defect, dependencies(), { admit }, { maxShrinkSteps: 60 });
const validationControl = (defect: string, change: Partial<ValidationSystem>) =>
  control(defect, validation(), { ...PRODUCT_VALIDATION, ...change }, { maxShrinkSteps: 20 });

const CONTROLS: readonly Control[] = [
  packControl("a pack larger than its budget", {
    compose: (input) => {
      const pack = composePack(input);
      return { ...pack, tokens_estimate: pack.budget_tokens + 1 };
    },
  }),
  packControl("entries that are missing without a word", {
    compose: (input) => {
      const pack = composePack(input);
      return {
        ...pack,
        omitted: pack.omitted.filter(({ reason }) => reason !== "budget_exceeded"),
      };
    },
  }),
  packControl("one more entry that drives out all others", {
    compose: (input) => {
      const pack = composePack(input);
      return input.candidates.some(({ id }) => id === TAIL)
        ? { ...pack, items: pack.items.slice(0, 1) }
        : pack;
    },
  }),
  packControl("a pack that stops long before it is full", {
    compose: (input) => {
      const pack = composePack(input);
      return pack.items.length < 3
        ? pack
        : composePack({ ...input, candidates: input.candidates.slice(0, 2) });
    },
  }),
  packControl("two entries in the wrong order", {
    compose: (input) => {
      const pack = composePack(input);
      return { ...pack, items: [...pack.items].reverse() };
    },
  }),
  packControl("a delta although the kept part has changed", {
    delta: async (pack, _digest, since) =>
      applyDeltaBaseMatch(pack, await computePackBaseDigest(pack), since),
  }),
  packControl("a control line that comes through from a text", {
    render: (projection) => inFace(renderAllFaces(projection), "md", /&lt;!-- asimp/, "<!-- asimp"),
  }),
  faceControl("a fact that only the human page has", (made) =>
    inFace(made, "html-fragment", "<h3>Omitted</h3>", "<h3>Omitted</h3><p>Seen by many.</p>"),
  ),
  faceControl("another digest on the human page", (made) =>
    inFace(made, "html-fragment", /data-fingerprint="fnv1a64:./, 'data-fingerprint="fnv1a64:z'),
  ),
  faceControl("a reason for an entry that Markdown leaves out", (made) =>
    inFace(made, "md", / — .*\n/, "\n"),
  ),
  control("a list that loses a value in TOON", faces, {
    ...PRODUCT_FACES,
    claimsFromToon: (toon) => {
      const list = parseClaimsListToon(toon);
      return { ...list, claims: list.claims.map((claim) => ({ ...claim, stale: false })) };
    },
  }),
  workControl("a repeated request that is carried out again", ({ call }) => {
    let count = 0;
    return {
      call: (path, init = {}) => {
        const headers = new Headers(init.headers);
        count += 1;
        if (headers.has("idempotency-key")) headers.set("idempotency-key", `fresh-${count}`);
        return call(path, { ...init, headers: Object.fromEntries(headers) });
      },
    };
  }),
  workControl("a queue that forgets the jobs that failed", ({ alarm, db }) => ({
    alarm: async (provider) => {
      await alarm(provider);
      await db.prepare("UPDATE outbox SET state = 'delivered' WHERE state = 'pending'").run();
    },
  })),
  workControl("an attempt that never comes to an end", ({ call, db }) => ({
    call: async (path, init) => {
      const response = await call(path, init);
      if (path.endsWith("/promote") && response.status === 201) {
        // The database itself refuses to open a settled attempt again.
        await db.prepare("DROP TRIGGER IF EXISTS public_write_reservations_update_guard").run();
        await db.prepare("UPDATE public_write_attempt_reservations SET status = 'reserved'").run();
      }
      return response;
    },
  })),
  dependencyControl("a circle of claims that nobody notices", (graph, references) =>
    admitPremises(graph, references),
  ),
  dependencyControl(
    "a premise that a revision removed and that still counts",
    async (graph, references, revised) => {
      const verdict = await admitPremises(graph, references, revised);
      const linked = graph.db
        .prepare(
          `WITH RECURSIVE basis(claim) AS (
             SELECT value FROM json_each(?1)
             UNION SELECT json_extract(pin.value, '$.claim_id') FROM basis
             JOIN events e ON e.object_id = basis.claim JOIN event_content c ON c.event_id = e.id
             JOIN json_each(c.payload_json, '$.dependency_pins') pin)
           SELECT 1 FROM basis WHERE claim = ?2`,
        )
        .get(JSON.stringify(references), revised ?? "");
      return linked ? { outcome: "cycle", pins: [] } : verdict;
    },
  ),
  dependencyControl(
    "a premise that rests on a replaced version",
    async (graph, references, revised) => {
      const verdict = await admitPremises(graph, references, revised);
      return verdict.outcome === "refused" ? { outcome: "accepted", pins: [] } : verdict;
    },
  ),
];

describe(`M-02 shrinking property suites (lane=${PBT_LANE}, seed=${PBT_SEED})`, () => {
  test("(a) packs: order, budget, reasons, faces and deltas", async () => {
    const seen = new Set<string>();
    await assertProperty(packs(seen), PRODUCT_PACKS);
    // A run that never met one of these says nothing about it.
    expect([...seen].sort()).toEqual([
      "budget_exceeded",
      "delta",
      "full-fallback",
      "item_not_displayable",
      "item_permission_filtered",
      "item_too_large",
    ]);
  });

  test("(b) Markdown, JSON and HTML say the same, and TOON loses nothing", async () => {
    await assertProperty(faces, PRODUCT_FACES);
  });

  test("(c) open, pack, push, promote, close, repeat and deliver (unit proof, NOT Workerd/D1)", async () => {
    const seen = new Set<string>();
    await assertProperty(work(seen), productWorld);
    expect([...seen]).toEqual(
      expect.arrayContaining([
        "open 201",
        "open 200",
        "open 409 SESSION_EXISTS",
        "push 201",
        "push 409 SESSION_CLOSED",
        "promote 201",
        "promote 200",
        "promote 409 IDEMPOTENCY_CONFLICT",
        "promote 409 DUPLICATE_CLAIM",
        "promote 422 MISSING_FALSIFIER",
        "promote 429 PROMOTION_RATE_LIMITED",
        "close 201",
        "pack 200",
        "alarm true",
        "alarm false",
        "interrupted",
      ]),
    );
  }, 180_000);

  test.skipIf(ASIMP === undefined)(
    "(d) asimp validate and the Worker give the same verdict, code and rule",
    async () => {
      // Chance leaves some kinds out of 100 bodies. These reach every kind each time.
      for (const kind of Object.keys(ROUTES)) {
        const { answer } = await PRODUCT_VALIDATION.server();
        for (const body of ["{", "[]", '{"unknown": 1}', '{"unknown": "\\u0007"}']) {
          const { status, code = null, rule = null } = await answer(kind, body);
          const client = PRODUCT_VALIDATION.client(kind, body);
          expect({ kind, body, code, rule, refused: [400, 422].includes(status) }).toEqual({
            kind,
            body,
            code: client.code,
            rule: client.rule,
            refused: true,
          });
        }
      }
      const said = await Promise.all(
        SPECIAL.map(async ({ kind, body, here }) => {
          const { answer, ids } = await PRODUCT_VALIDATION.server();
          const sent = here ? json(withIds(JSON.parse(body), ids)) : body;
          const client = PRODUCT_VALIDATION.client(kind, sent);
          const worker = await answer(kind, sent);
          const refusals = [...kindsIn(kind, sent), "any"].map(
            (one) => `${one}: ${pairOf(worker)}, ${worker.title}`,
          );
          const listed = refusals.some((one) => LISTED.has(one));
          return {
            kind,
            body,
            client: client.valid ? "accepted" : pairOf(client),
            worker: worker.status < 300 ? "accepted" : pairOf(worker),
            unlisted: client.valid && worker.status >= 300 && !listed ? refusals[0] : null,
          };
        }),
      );
      expect(said).toEqual(
        SPECIAL.map(({ kind, body, both = "", client = both, worker = both }) => ({
          kind,
          body,
          client,
          worker,
          unlisted: null,
        })),
      );
      const seen = new Map<string, number>();
      await assertProperty(validation(seen), PRODUCT_VALIDATION);
      // Agreement says little where one of the two answers never comes.
      expect(seen.get("accepted")).toBeGreaterThan(20);
      expect(seen.get("refused")).toBeGreaterThan(20);
    },
    180_000,
  );
  if (ASIMP === undefined)
    console.log(
      JSON.stringify({
        stage: "pbt-suite",
        suite: "m02-d-differential-asimp-vs-worker-routes",
        blocked: "ASIMP_BINARY_ABSENT",
        fix_hint: "Build cli/ or set ASIMP_BIN. Without it nothing is said about parity.",
      }),
    );

  test("(e) premises of a claim: circles and replaced versions, but not links that were removed", async () => {
    const seen = new Set<string>();
    await assertProperty(dependencies(seen), PRODUCT_DEPENDENCIES);
    // A run that never met one of these says nothing about it.
    expect([...seen].sort()).toEqual(["a circle long undone", "accepted", "cycle", "refused"]);
  });

  test("(runner) a run that meets the time limit has ended before the next suite starts", async () => {
    let running = 0;
    const slow: Property<undefined, boolean> = {
      suite: "slow",
      boundary: "runner",
      values: fc.boolean(),
      holds: async () => {
        running += 1;
        await Bun.sleep(150);
        running -= 1;
      },
      prTimeLimitMs: 20,
    };
    const { run } = await runProperty(slow, undefined, { runs: 2, record: () => {} });
    expect(running).toBe(0);
    // Before a merge the limit makes the run red; by night two such runs stay far below it.
    expect(run.passed).toBe(PBT_LANE === "nightly");
  });

  test("(controls) each planted defect breaks the property that speaks for it, and can be repeated", async () => {
    const records: string[] = [];
    const record = (line: string) => void records.push(line);
    const controls = [
      ...CONTROLS,
      ...(ASIMP === undefined
        ? []
        : [
            validationControl("a client with a code of its own", {
              client: (kind, body) => {
                const verdict = PRODUCT_VALIDATION.client(kind, body);
                return verdict.code?.endsWith("_BODY_INVALID")
                  ? { ...verdict, code: "SCHEMA_INVALID" }
                  : verdict;
              },
            }),
            validationControl("a schema without its rule against blank texts", {
              client: (kind, body) =>
                PRODUCT_VALIDATION.client(
                  kind,
                  body.replace(/:"(?:[ \u00a0\ufeff]|\\n)+"/g, ':"x"'),
                ),
            }),
            validationControl("a client that judges the shape before the characters", {
              client: (kind, body) => {
                const shape = PRODUCT_VALIDATION.client(
                  kind,
                  body.replace(/\\u00[01][0-9a-f]|\\[bf]/g, ""),
                );
                return shape.valid ? PRODUCT_VALIDATION.client(kind, body) : shape;
              },
            }),
            ...[
              ["a claim without a falsifier", "MISSING_FALSIFIER P3"],
              ["a claim that calls itself proved", "SCHEMA_INVALID P2/P4"],
              ["a conflict of a claim with itself", "CONFLICT_BODY_INVALID ADR-21"],
              ["a batch that names a claim it does not hold", "BATCH_DANGLING_CAUSAL_REF P10"],
              ["evidence about a member that is not there", "BATCH_DANGLING_CAUSAL_REF P9"],
            ].map(([what, refusal]) =>
              validationControl(`a client that accepts ${what}`, {
                client: (kind, body) => {
                  const verdict = PRODUCT_VALIDATION.client(kind, body);
                  if (pairOf(verdict) !== refusal) return verdict;
                  const canonical_sha256 = sha256(canonicalJson(JSON.parse(body)));
                  return { valid: true, code: null, rule: null, canonical_sha256, pointers: [] };
                },
              }),
            ),
          ]),
    ];
    const missed: string[] = [];
    for (const { defect, run } of controls) {
      const { run: first } = await run({ record });
      if (first.passed || first.path === undefined) {
        missed.push(defect);
        continue;
      }
      // The recorded seed and path lead straight back to the same smallest case.
      const { run: again } = await run({ record, path: first.path, runs: 1 });
      expect({ defect, runs: again.num_runs, case: again.counterexample }).toEqual({
        defect,
        runs: 1,
        case: first.counterexample,
      });
      expect(JSON.parse(records.at(-1) ?? "")).toMatchObject({ seed: PBT_SEED, passed: false });
    }
    expect(missed).toEqual([]);
  }, 300_000);
});
