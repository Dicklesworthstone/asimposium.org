import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import {
  type EnrollmentLinkState,
  type MintEnrollmentRequest,
  MintEnrollmentRequestSchema,
  MintEnrollmentResponseSchema,
  type SponsorUnusedLink,
  SponsorUnusedLinksResponseSchema,
  stoaJoinUrl,
} from "@asimposium/contracts";
import { renderToStaticMarkup } from "react-dom/server";

import {
  enrollmentRecoveryFingerprint,
  sealEnrollmentRecoveryPayload,
} from "../../lib/enrollment-recovery.ts";

// What the console says about a join link. The Worker's part is proved on real
// D1 in apps/wire/test/integration/join-links-real-bindings.mjs.

const SPONSOR = "usr_01JXYZSPONSOR0000000000";
const OWNER = "a".repeat(64);
const ROOT = "a".repeat(64);
const KEY = "console-01JXYZJOINLINKS";
const LINK = "ASIMP-EN-01JXYZ4K6QRSTV";
const OLD = "ASIMP-EN-01JXYZ4K6QRSTA";
const SECRET = `v1.${"A".repeat(43)}`;
const MINUTE = 60_000;

const link = (id: string, resources: SponsorUnusedLink["requested_resources"] = {}) =>
  SponsorUnusedLinksResponseSchema.parse({
    links: [
      {
        enrollment_id: id,
        created_at: 1_786_000_000_000,
        expires_at: 1_786_000_000_000 + 30 * MINUTE,
        requested_scopes: ["promote", "review"],
        requested_resources: resources,
      },
    ],
  }).links[0] as SponsorUnusedLink;

type Refused = { ok: false; reason: string; [field: string]: unknown };
const refused = (problemCode: string, linkState?: EnrollmentLinkState): Refused => ({
  ok: false,
  reason: "refused",
  status: 409,
  detail: "This link was already used",
  problemCode,
  ...(linkState === undefined ? {} : { linkState }),
});

const priorEnv = {
  ENROLLMENT_RECOVERY_HMAC_KEY_HEX: process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX,
  SERVICE_ENVELOPE_PRIVATE_KEY_HEX: process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX,
};
process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX = ROOT;
process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX = "b".repeat(64);

const answer: { mint: unknown; list: unknown; cancel: unknown } = {
  mint: undefined,
  list: undefined,
  cancel: undefined,
};
let cancelled: unknown[] = [];

// mock.module is process-global: take the real modules first and give them back.
mock.module("server-only", () => ({}));
const realStoa = { ...(await import("../../lib/stoa.ts")) };
const realCache = { ...(await import("next/cache")) };
const realAuth = { ...(await import("../../auth.ts")) };
const realNavigation = { ...(await import("next/navigation")) };
mock.module("next/cache", () => ({ ...realCache, revalidatePath: () => {} }));
mock.module("next/navigation", () => ({ ...realNavigation, useRouter: () => ({ refresh() {} }) }));
mock.module("@/auth", () => ({ auth: async () => ({ user: { id: SPONSOR } }) }));
mock.module("@/lib/stoa", () => ({
  ...realStoa,
  stoaEnrollmentRecoveryOwner: async () => OWNER,
  stoaMintEnrollment: async () => answer.mint,
  stoaUnusedLinks: async () => answer.list,
  stoaCancelLink: async (...call: unknown[]) => {
    cancelled.push(call);
    return answer.cancel;
  },
}));
const actionsPath = "../../app/console/actions.ts?join-links";
const actions = (await import(actionsPath)) as typeof import("../../app/console/actions.ts");
const links = await import("../../app/console/join-links.tsx");

afterAll(() => {
  mock.module("@/lib/stoa", () => realStoa);
  mock.module("next/cache", () => realCache);
  mock.module("next/navigation", () => realNavigation);
  mock.module("@/auth", () => realAuth);
  for (const [name, value] of Object.entries(priorEnv))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});

const minted = MintEnrollmentResponseSchema.parse({
  enrollment_id: LINK,
  join_url: stoaJoinUrl("https://a.asimposium.org", LINK, SECRET),
  secret: SECRET,
  expires_at: 1_786_000_000,
});

beforeEach(() => {
  answer.mint = { ok: true, data: minted };
  answer.list = { ok: true, data: { links: [link(LINK)] } };
  answer.cancel = { ok: true, data: { enrollment_id: OLD, outcome: "cancelled" } };
  cancelled = [];
});

async function mint(extra: Partial<MintEnrollmentRequest> = {}) {
  const request = MintEnrollmentRequestSchema.parse({ requested_scopes: ["review"], ...extra });
  const payload = await sealEnrollmentRecoveryPayload(ROOT, {
    sponsorId: SPONSOR,
    scope: "mint",
    fingerprint: await enrollmentRecoveryFingerprint(ROOT, SPONSOR, "mint", request),
    idempotencyKey: KEY,
    expiresAt: Date.now() + 10 * MINUTE,
    request,
  });
  return actions.mintJoinUrl(payload, KEY, OWNER);
}

test("a link is shown as ready only when the list still has it", async () => {
  const before = Date.now();
  const live = await mint();
  expect(live).toMatchObject({ ok: true, enrollmentId: LINK, checked: true });
  if (live.ok) expect(live.checkedAt).toBeGreaterThanOrEqual(before);

  // The Worker repeats its answer for 24 hours, also for a link that is dead by now.
  answer.list = { ok: true, data: { links: [link(OLD)] } };
  const dead = await mint();
  expect(dead).toMatchObject({ ok: false, recovery: "clear" });
  expect(JSON.stringify(dead)).not.toContain(SECRET);

  // An unreadable list proves nothing: the link is shown, and marked as unchecked.
  answer.list = { ok: false, reason: "unreachable" };
  expect(await mint()).toMatchObject({ ok: true, checked: false });
});

test("a refused replacement says what became of the old link", async () => {
  const replacement = { replaces_enrollment_id: OLD };
  const cases: [EnrollmentLinkState, string, true | undefined][] = [
    ["claimed-waiting", "Pending proposals", true],
    ["claimed-decided", "you have decided", undefined],
    ["inactive", "had already stopped working", undefined],
  ];
  for (const [state, text, proposalWaiting] of cases) {
    answer.mint = refused("ENROLLMENT_LINK_NOT_ACTIVE", state);
    const result = await mint(replacement);
    // Asking again cannot succeed, so the console must not keep the request.
    expect(result).toMatchObject({ ok: false, recovery: "clear" });
    if (result.ok) throw new Error("a refused replacement minted a link");
    expect(result.message).toContain(text);
    expect(result.proposalWaiting).toBe(proposalWaiting);
  }

  answer.mint = refused("SPONSOR_ENROLLMENT_RATE_LIMITED");
  const limited = await mint(replacement);
  if (limited.ok) throw new Error("a refused replacement minted a link");
  expect(limited.message).toContain("nothing was replaced");
  expect(limited.message).toContain("cancelling is never limited");

  // Without a link to replace, the ordinary refusal text stays.
  const ordinary = await mint();
  if (ordinary.ok) throw new Error("a refused mint returned a link");
  expect(ordinary.message).toBe("This link was already used");
});

test("cancelling names exactly the chosen link and reports what happened", async () => {
  expect(await actions.cancelJoinLink(OLD)).toEqual({
    ok: true,
    message: "Cancelled. The link no longer works.",
  });
  expect(cancelled).toEqual([[SPONSOR, OLD]]);
  expect((await actions.cancelJoinLink("not a link")).ok).toBe(false);
  expect(cancelled).toHaveLength(1);

  answer.cancel = { ok: true, data: { enrollment_id: OLD, outcome: "already-inactive" } };
  expect(await actions.cancelJoinLink(OLD)).toMatchObject({
    ok: true,
    message: "The link had already stopped working.",
  });

  const failed: [Refused, string, boolean][] = [
    [refused("ENROLLMENT_LINK_NOT_ACTIVE", "claimed-waiting"), "deny it", true],
    [refused("ENROLLMENT_LINK_NOT_ACTIVE", "claimed-decided"), "you have decided", true],
    [{ ok: false, reason: "unreachable" }, "did not confirm", false],
    [{ ...refused("INTERNAL_ERROR"), detail: "Please wait." }, "Please wait.", false],
  ];
  for (const [outcome, text, linkIsClosed] of failed) {
    answer.cancel = outcome;
    const result = await actions.cancelJoinLink(OLD);
    expect(result).toMatchObject({ ok: false, linkIsClosed });
    expect(result.message).toContain(text);
    const notice = links.cancelNotice(OLD, result);
    expect(notice.text).toContain(text);
    expect(notice.retry).toBe(!linkIsClosed);
    expect(notice.text.includes("may still work")).toBe(!linkIsClosed);
  }
  // Not even this page's own server answered.
  const silent = links.cancelNotice(OLD, undefined);
  expect(silent.retry).toBe(true);
  expect(silent.text).toContain(`${OLD}: This link may still work.`);
  expect(links.cancelNotice(OLD, { ok: true, message: "Cancelled." })).toEqual({
    text: `${OLD}: Cancelled.`,
    retry: false,
  });
});

test("a replacement asks for the same access and lifetime, and names the old link", () => {
  const old = link(OLD, {
    problem_binding: "P-01JXYZ4K6QRSTV",
    first_directive: "Read the open questions first.",
    fellow_grant_expires_at: 1_786_000_000_000 + 7 * 24 * 60 * MINUTE,
  });
  const request = links.replacementRequest(old);
  expect(MintEnrollmentRequestSchema.parse(request)).toEqual(request);
  expect(request).toEqual({
    requested_scopes: ["promote", "review"],
    expires_in_ms: 30 * MINUTE,
    problem_binding: "P-01JXYZ4K6QRSTV",
    first_directive: "Read the open questions first.",
    fellow_grant_expires_in_ms: 7 * 24 * 60 * MINUTE,
    replaces_enrollment_id: OLD,
  });
});

const listOf = (readAt: number, ids: string[]) =>
  ({ readAt, state: "live", links: ids.map((id) => link(id)) }) as const;

test("a shown link is ready only while the last read of the list says so", () => {
  for (const [checked, before] of [
    [true, "ready"],
    [false, "unchecked"],
  ] as const) {
    const shown = {
      enrollmentId: LINK,
      checked,
      checkedAt: 1_000,
      expiresAt: 5_000,
      closed: false,
    };
    const state = (...rest: [Parameters<typeof links.shownLinkState>[1], number | null]) =>
      links.shownLinkState(shown, ...rest);
    expect(state(listOf(1_001, [OLD]), null)).toBe("gone");
    expect(state(listOf(1_001, [OLD, LINK]), null)).toBe("ready");
    // The page was rendered before the link existed.
    expect(state(listOf(999, []), null)).toBe(before);
    for (const failed of ["unavailable", "absent"] as const) {
      expect(state({ readAt: 999, state: failed }, null)).toBe(before);
      // The link was ready first. Since this read failed, nobody knows any more.
      expect(state({ readAt: 1_001, state: failed }, null)).toBe("unchecked");
    }
    // Its time is over, or this page was told that it is closed: no list is needed,
    // and one that was read just before knows less.
    for (const view of [
      listOf(1_001, [LINK]),
      listOf(999, []),
      { readAt: 1_001, state: "unavailable" },
    ] as const) {
      expect(state(view, 4_999)).not.toBe("gone");
      expect(state(view, 5_000)).toBe("gone");
      expect(links.shownLinkState({ ...shown, closed: true }, view, null)).toBe("gone");
    }
  }
});

test("only a later list without the link says that it is gone for good", () => {
  const shown = { enrollmentId: LINK, checkedAt: 1_000 };
  expect(links.listedAsGone(shown, listOf(1_001, [OLD]))).toBe(true);
  expect(links.listedAsGone(shown, listOf(1_001, [OLD, LINK]))).toBe(false);
  // Read before the link was checked, or not read at all: that says nothing.
  expect(links.listedAsGone(shown, listOf(1_000, [OLD]))).toBe(false);
  expect(links.listedAsGone(shown, { readAt: 1_001, state: "unavailable" })).toBe(false);
  expect(links.listedAsGone(shown, { readAt: 1_001, state: "absent" })).toBe(false);
});

test("a list without the link settles a cancel that nobody confirmed", () => {
  const open = { enrollmentId: OLD, ...links.cancelNotice(OLD, undefined) };
  expect(links.settledNotice(open, listOf(1, [LINK, OLD]))).toBe(open);
  expect(links.settledNotice(open, { readAt: 1, state: "unavailable" })).toBe(open);
  const settled = links.settledNotice(open, listOf(1, [LINK]));
  expect(settled?.retry).toBe(false);
  expect(settled?.text).toContain(`${OLD}: This link no longer works.`);
  expect(settled?.text).toContain("Pending proposals");
  // A confirmed cancel keeps its own words.
  const done = { enrollmentId: OLD, text: `${OLD}: Cancelled.`, retry: false };
  expect(links.settledNotice(done, listOf(1, []))).toBe(done);
  expect(links.settledNotice(null, listOf(1, []))).toBeNull();
});

test("a link that could not be checked is never called ready", () => {
  type Props = Parameters<typeof links.ShownLinkIntro>[0];
  const render = (props: Partial<Props>) =>
    renderToStaticMarkup(
      <links.ShownLinkIntro
        state="unchecked"
        checking={false}
        checkedAgain={false}
        onCheckAgain={() => {}}
        {...props}
      />,
    );
  const unchecked = render({});
  expect(unchecked).not.toMatch(/ready/i);
  // Also the line for screen readers, which comes first.
  expect(unchecked).toMatch(/^<p class="sr-only"[^>]*>[^<]*could not be checked/);
  expect(unchecked).toContain("Check again");
  expect(unchecked).not.toContain("still could not be read");
  expect(render({ checking: true, checkedAgain: true })).toMatch(/disabled=""[^>]*>Checking…/);
  expect(render({ checkedAgain: true })).toContain("The list still could not be read.");

  const ready = render({ state: "ready" });
  expect(ready).toContain("Your one-time join URL is ready below.");
  expect(ready).not.toContain("Check again");
});

test("a running replacement is not called unconfirmed", () => {
  const render = (running: boolean) =>
    renderToStaticMarkup(
      <links.ReplacementPanel enrollmentId={OLD} running={running} onRetry={() => {}} />,
    );
  expect(render(true)).toContain(`Replacing <code>${OLD}</code>`);
  expect(render(true)).not.toContain("not confirmed");
  expect(render(true)).toMatch(/<button[^>]*disabled/);
  expect(render(false)).toContain("is not confirmed");
  expect(render(false)).toContain("Retry this replacement");
  expect(render(false)).not.toContain("disabled");
  for (const running of [true, false]) expect(render(running)).toContain("may still");
});

test("every unused link has its own replace and cancel button", () => {
  type Props = Parameters<typeof links.UnusedLinks>[0];
  const render = (view: Props["view"], replacing?: Props["replacing"]) =>
    renderToStaticMarkup(
      <links.UnusedLinks view={view} replacing={replacing} onReplace={() => {}} />,
    );
  const html = render(listOf(1, [LINK, OLD]));
  for (const id of [LINK, OLD]) {
    expect(html).toContain(`aria-label="Replace link ${id}"`);
    expect(html).toContain(`aria-label="Cancel link ${id}"`);
  }
  expect(html).not.toContain("disabled");

  // An unfinished mint blocks another one, but never the way to close a leaked link.
  const one = listOf(1, [OLD]);
  const locked = render(one, "waits-for-link-above");
  expect(locked.match(/<button[^>]*disabled[^>]*>/g)).toHaveLength(1);
  expect(locked).toMatch(/<button[^>]*disabled[^>]*aria-label="Replace link/);
  expect(locked).toContain("Finish with the link above");
  expect(render(one, "busy")).not.toContain("Finish with the link above");

  // A deployment that cannot mint can still cancel.
  const cancelOnly = renderToStaticMarkup(<links.UnusedLinks view={one} />);
  expect(cancelOnly).not.toContain("Replace link");
  expect(cancelOnly).toContain(`aria-label="Cancel link ${OLD}"`);

  // An agent host without the list shows nothing; a failed read says so.
  expect(render({ readAt: 1, state: "absent" })).toBe("");
  expect(render({ readAt: 1, state: "unavailable" })).toContain("Reload this page");
  // A reload would take the link above off the page; its "Check again" reads the list too.
  const besideALink = render({ readAt: 1, state: "unavailable" }, "waits-for-link-above");
  expect(besideALink).toContain("could not be read");
  expect(besideALink).not.toContain("Reload");
});
