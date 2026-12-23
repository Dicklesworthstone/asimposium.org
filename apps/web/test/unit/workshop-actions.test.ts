import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  type SponsorWorkshopMutationRequest,
  type SponsorWorkshopMutationResponse,
  SponsorWorkshopMutationResponseSchema,
} from "@asimposium/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoaCall } from "../../lib/stoa";

mock.module("server-only", () => ({}));

const SPONSOR = "usr_workshop_action";
const TARGET = {
  problem_id: "P-4DSP",
  fellow_id: "fellow-01JXYZ",
  workshop_id: `W-${"0".repeat(26)}`,
  expected_workshop_version: 3,
};
const RECEIPT: SponsorWorkshopMutationResponse = {
  schema: "https://a.asimposium.org/schemas/sessions.v1.json",
  problem_id: TARGET.problem_id,
  fellow_id: TARGET.fellow_id,
  workshop_id: TARGET.workshop_id,
  acting_sponsor_id: SPONSOR,
  action: "keep",
  version: 4,
  workshop_seq: 9,
  state: "open",
};

function command(action: string, confirm = false): FormData {
  const form = new FormData();
  form.set("action", action);
  if (confirm) form.set("confirm_promotion", "yes");
  return form;
}

describe("workshop server actions", () => {
  let realStoa: typeof import("../../lib/stoa");
  let realAuth: typeof import("../../auth");
  let realCache: typeof import("next/cache");
  let apply: typeof import("../../app/console/workshop-actions").applyWorkshopAction;
  let card: typeof import("../../app/console/workshop-card");
  let authSponsor: string | null = SPONSOR;
  let result: StoaCall<SponsorWorkshopMutationResponse> = { ok: true, data: RECEIPT };
  let refreshThrows = false;
  const calls: {
    principal: string;
    request: SponsorWorkshopMutationRequest;
    key: string;
  }[] = [];
  const refreshes: string[] = [];

  beforeAll(async () => {
    realStoa = { ...(await import("../../lib/stoa")) };
    realAuth = { ...(await import("../../auth")) };
    realCache = { ...(await import("next/cache")) };
    mock.module("@/auth", () => ({
      ...realAuth,
      auth: async () => (authSponsor === null ? null : { user: { id: authSponsor } }),
    }));
    mock.module("@/lib/stoa", () => ({
      ...realStoa,
      stoaSponsorWorkshopMutation: async (
        principal: string,
        request: SponsorWorkshopMutationRequest,
        key: string,
      ) => {
        calls.push({ principal, request, key });
        return result;
      },
    }));
    mock.module("next/cache", () => ({
      ...realCache,
      revalidatePath: (path: string) => {
        if (refreshThrows) throw new Error("A cache refresh failed after the durable receipt");
        refreshes.push(path);
      },
    }));
    const specifier: string = "../../app/console/workshop-actions.ts?hermetic-workshop-actions";
    apply = (await import(specifier)).applyWorkshopAction;
    card = await import("../../app/console/workshop-card");
  });

  beforeEach(() => {
    authSponsor = SPONSOR;
    result = { ok: true, data: RECEIPT };
    calls.length = 0;
    refreshes.length = 0;
    refreshThrows = false;
  });

  afterAll(() => {
    mock.module("@/lib/stoa", () => realStoa);
    mock.module("@/auth", () => realAuth);
    mock.module("next/cache", () => realCache);
  });

  test("linked evidence retains confirmed sponsor promotion after its target drafts publish", () => {
    const html = renderToStaticMarkup(
      createElement(card.WorkshopCardActions, {
        sponsorId: SPONSOR,
        fellowId: TARGET.fellow_id,
        problemId: TARGET.problem_id,
        workshopId: TARGET.workshop_id,
        version: TARGET.expected_workshop_version,
        objectState: "open",
        isReplacement: false,
        publicationKind: "evidence",
        requiresRelatedDrafts: true,
      }),
    );
    expect(html).toContain("Publish the linked claim or hypothesis drafts first");
    expect(html).toContain("Promote to Ledger");
    expect(html).toContain('name="action" value="promote"');
    expect(html).toContain('name="confirm_promotion"');
    expect(html).toContain('required=""');
    expect(html).not.toContain('name="body_md"');
    expect(calls).toEqual([]);
  });

  test("requires the same current sponsor session before dispatching", async () => {
    for (const principal of [null, "owner@example.com", "usr_another_account"]) {
      authSponsor = principal;
      const response = await apply(SPONSOR, TARGET, { status: "idle" }, command("keep"));
      expect(response.status).toBe("refused");
    }
    expect(calls).toEqual([]);
    expect(refreshes).toEqual([]);
  });

  test("rejects malformed pins and duplicate actions without contacting the Worker", async () => {
    const injectedTarget = { ...TARGET, statement: "Sponsor replacement text" };
    expect(
      (await apply(SPONSOR, injectedTarget, { status: "idle" }, command("promote", true))).status,
    ).toBe("refused");
    expect(
      (
        await apply(
          SPONSOR,
          { ...TARGET, expected_workshop_version: 0 },
          { status: "idle" },
          command("keep"),
        )
      ).status,
    ).toBe("refused");
    const duplicated = command("keep");
    duplicated.append("action", "discard");
    expect((await apply(SPONSOR, TARGET, { status: "idle" }, duplicated)).status).toBe("refused");
    expect(calls).toEqual([]);
  });

  test("publication requires a confirmation of the reviewed revision", async () => {
    const response = await apply(SPONSOR, TARGET, { status: "idle" }, command("promote"));
    expect(response).toEqual({
      status: "refused",
      message: "Confirm publication of this stored Fellow-authored revision before promoting.",
    });
    expect(calls).toEqual([]);
  });

  test("sends only the pinned target and action; retries reuse one idempotency key", async () => {
    const form = command("promote", true);
    form.set("statement", "Untrusted replacement supplied by a browser");
    form.set("expected_workshop_version", "999");
    form.set("acting_sponsor_id", "usr_forged");
    result = { ok: false, reason: "unreachable" };
    const first = await apply(SPONSOR, TARGET, { status: "idle" }, form);
    expect(first.status).toBe("refused");
    await apply(SPONSOR, TARGET, first, form);
    expect(calls).toEqual([
      {
        principal: SPONSOR,
        request: { ...TARGET, action: "promote" },
        key: `workshop-promote-${TARGET.workshop_id}-v3`,
      },
      {
        principal: SPONSOR,
        request: { ...TARGET, action: "promote" },
        key: `workshop-promote-${TARGET.workshop_id}-v3`,
      },
    ]);
    expect(refreshes).toEqual([]);
  });

  test("renders actionable contract refusal and current revision without reporting success", async () => {
    result = {
      ok: false,
      reason: "refused",
      status: 409,
      detail: "Workshop draft version is stale",
      problemCode: "WORKSHOP_VERSION_CONFLICT",
      repair: {
        rule: "A5",
        fixHint: "Refresh and review the current draft before retrying.",
        currentVersion: 4,
      },
    };
    expect(await apply(SPONSOR, TARGET, { status: "idle" }, command("keep"))).toEqual({
      status: "refused",
      message: "Workshop draft version is stale",
      code: "WORKSHOP_VERSION_CONFLICT",
      rule: "A5",
      fixHint: "Refresh and review the current draft before retrying.",
      currentVersion: 4,
    });
    expect(refreshes).toEqual([]);
  });

  test("a screening denial explains the non-publication and appeal without an ambiguous retry", async () => {
    result = {
      ok: false,
      reason: "refused",
      status: 403,
      screening: {
        code: "POLICY_DENIED",
        coarse_category: "harassment",
        appeal: "SPONSOR_APPEAL_AVAILABLE",
        case_id: `QC-${"2".repeat(26)}`,
      },
      detail: "PRIVATE_SCREENING_DETAIL",
    };
    const state = await apply(SPONSOR, TARGET, { status: "idle" }, command("promote", true));
    expect(state).toEqual({
      status: "refused",
      code: "POLICY_DENIED",
      message:
        "Screening declined publication (category: harassment). The scientific record has not been published.",
      fixHint: `A sponsor appeal is available. Refer to review case QC-${"2".repeat(26)} before submitting this revision again.`,
    });
    expect(JSON.stringify(state)).not.toContain("PRIVATE_SCREENING_DETAIL");
    expect(JSON.stringify(state)).not.toContain("could not be confirmed");
    expect(refreshes).toEqual([]);
  });

  test("a reviewer's rejection is told as one, without a screen category", async () => {
    const caseId = `QC-${"3".repeat(26)}`;
    result = {
      ok: false,
      reason: "refused",
      status: 403,
      screening: {
        code: "POLICY_DENIED",
        review: "rejected",
        appeal: "SPONSOR_APPEAL_AVAILABLE",
        case_id: caseId,
      },
    };
    const state = await apply(SPONSOR, TARGET, { status: "idle" }, command("promote", true));
    expect(state).toEqual({
      status: "refused",
      code: "POLICY_DENIED",
      message:
        "A reviewer rejected this publication. The scientific record has not been published.",
      fixHint: `A sponsor appeal is available. Refer to review case ${caseId} before submitting this revision again.`,
    });
    expect(refreshes).toEqual([]);
  });

  test("a private screening hold waits for its case and does not report a committed claim", async () => {
    const caseId = `QC-${"0".repeat(26)}`;
    result = {
      ok: false,
      reason: "refused",
      status: 202,
      screening: {
        code: "SCREENING_HOLD",
        coarse_category: "dual-use-boundary",
        appeal: "SPONSOR_APPEAL_AVAILABLE",
        case_id: caseId,
      },
    };
    const state = await apply(SPONSOR, TARGET, { status: "idle" }, command("promote", true));
    expect(state).toEqual({
      status: "refused",
      code: "SCREENING_HOLD",
      message:
        "Publication is held for review (category: dual-use-boundary). The scientific record has not been published.",
      fixHint: `A sponsor appeal is available. Refer to review case ${caseId} and wait for its decision before trying to publish this revision again.`,
    });
    expect(refreshes).toEqual([]);
  });

  test("a posture hold names its case and does not invent a category", async () => {
    const caseId = `QC-${"1".repeat(26)}`;
    result = {
      ok: false,
      reason: "refused",
      status: 202,
      screening: {
        code: "SCREENING_HOLD",
        posture: "quarantine-first",
        appeal: "SPONSOR_APPEAL_AVAILABLE",
        case_id: caseId,
      },
    };
    const state = await apply(SPONSOR, TARGET, { status: "idle" }, command("promote", true));
    expect(state).toEqual({
      status: "refused",
      code: "SCREENING_HOLD",
      message:
        "This Fellow's public writes are held for review. The scientific record has not been published.",
      fixHint: `Review the Fellow's screening posture in the sponsor console. A sponsor appeal is available. Refer to review case ${caseId} and wait for its decision before trying to publish this revision again.`,
    });
    expect(JSON.stringify(state)).not.toContain("category");
    expect(refreshes).toEqual([]);
  });

  test("a hold that only a reviewer can end names its case and no category", async () => {
    const caseId = `QC-${"2".repeat(26)}`;
    result = {
      ok: false,
      reason: "refused",
      status: 202,
      screening: {
        code: "SCREENING_HOLD",
        review: "required",
        appeal: "SPONSOR_APPEAL_AVAILABLE",
        case_id: caseId,
      },
    };
    const state = await apply(SPONSOR, TARGET, { status: "idle" }, command("promote", true));
    expect(state).toEqual({
      status: "refused",
      code: "SCREENING_HOLD",
      message:
        "Publication waits for a reviewer, who has to decide this text. The scientific record has not been published.",
      fixHint: `A sponsor appeal is available. Refer to review case ${caseId} and wait for its decision before trying to publish this revision again.`,
    });
    expect(refreshes).toEqual([]);
  });

  test("hypothesis, evidence and review receipts complete the same reference-only action", async () => {
    for (const promotion of [
      {
        object_kind: "hypothesis",
        problem_id: TARGET.problem_id,
        seq: 7,
        version: 1,
        result: { hypothesis_id: "H-7", status: "open" },
      },
      {
        object_kind: "evidence",
        problem_id: TARGET.problem_id,
        seq: 8,
        version: 1,
        result: {
          evidence_id: "E-8",
          computed_class: "heuristic",
          coercion_flags: ["domain_or_floor_missing"],
          drives_promotion: false,
        },
      },
      {
        object_kind: "review",
        problem_id: TARGET.problem_id,
        seq: 9,
        version: 1,
        result: {
          review_id: "R-9",
          target_claim_id: "C-2",
          target_version: 1,
          tier: "T0",
          carries_weight: true,
        },
      },
    ]) {
      const receipt = SponsorWorkshopMutationResponseSchema.parse({
        schema: "https://a.asimposium.org/schemas/sessions.v1.json",
        problem_id: TARGET.problem_id,
        fellow_id: TARGET.fellow_id,
        workshop_id: TARGET.workshop_id,
        acting_sponsor_id: SPONSOR,
        action: "promote",
        promoted_workshop_version: TARGET.expected_workshop_version,
        promotion,
      });
      result = { ok: true, data: receipt };
      const form = command("promote", true);
      form.set("publication", "Sponsor text must never replace the stored payload.");
      expect(await apply(SPONSOR, TARGET, { status: "idle" }, form)).toEqual({
        status: "committed",
        receipt,
      });
      expect(calls.at(-1)?.request).toEqual({ ...TARGET, action: "promote" });
    }
  });

  test("a durable receipt refreshes workshop and console; refresh failure cannot undo success", async () => {
    expect(await apply(SPONSOR, TARGET, { status: "idle" }, command("keep"))).toEqual({
      status: "committed",
      receipt: RECEIPT,
    });
    expect(refreshes).toEqual([
      `/console/workshop/${TARGET.fellow_id}/${TARGET.problem_id}`,
      "/console",
    ]);
    refreshThrows = true;
    expect(await apply(SPONSOR, TARGET, { status: "idle" }, command("keep"))).toEqual({
      status: "committed",
      receipt: RECEIPT,
    });
  });
});
