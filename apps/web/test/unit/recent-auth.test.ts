import { describe, expect, test } from "bun:test";

import {
  STEP_UP_CLOCK_SKEW_SECONDS as RECENT_AUTH_CLOCK_SKEW_SECONDS,
  STEP_UP_WINDOW_SECONDS as RECENT_DECISION_WINDOW_SECONDS,
} from "@asimposium/contracts/step-up";
import { recentAuthOk } from "../../lib/recent-auth.ts";

describe("sponsor decision recent-auth boundary", () => {
  const now = 1_800_000_000;

  test("accepts the inclusive window plus bounded inter-plane clock skew", () => {
    expect(recentAuthOk(now, now)).toBe(true);
    expect(
      recentAuthOk(now - RECENT_DECISION_WINDOW_SECONDS - RECENT_AUTH_CLOCK_SKEW_SECONDS, now),
    ).toBe(true);
    expect(
      recentAuthOk(now - RECENT_DECISION_WINDOW_SECONDS - RECENT_AUTH_CLOCK_SKEW_SECONDS - 1, now),
    ).toBe(false);
    expect(recentAuthOk(now + RECENT_AUTH_CLOCK_SKEW_SECONDS, now)).toBe(true);
    expect(recentAuthOk(now + RECENT_AUTH_CLOCK_SKEW_SECONDS + 1, now)).toBe(false);
  });

  test("fails closed for missing, negative, too-future, fractional, and non-finite claims", () => {
    for (const claim of [
      undefined,
      -1,
      now + RECENT_AUTH_CLOCK_SKEW_SECONDS + 1,
      now - 0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(recentAuthOk(claim, now), String(claim)).toBe(false);
    }
    expect(recentAuthOk(now, Number.NaN)).toBe(false);
    expect(recentAuthOk(0, -1)).toBe(false);
  });

  test("an ordinary later session read cannot make an old claim fresh", () => {
    const signedInAt = now - RECENT_DECISION_WINDOW_SECONDS - RECENT_AUTH_CLOCK_SKEW_SECONDS - 1;
    expect(recentAuthOk(signedInAt, now)).toBe(false);
    expect(recentAuthOk(signedInAt, now + 60)).toBe(false);
  });
});
