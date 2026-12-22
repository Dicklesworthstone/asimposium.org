import { expect, test } from "bun:test";
import {
  STEP_UP_CLOCK_SKEW_SECONDS,
  STEP_UP_NO_CLOCK_SKEW,
  STEP_UP_WINDOW_SECONDS,
  stepUpIsRecent,
} from "../../src/index.ts";

const now = 10_000;

test("the limits are fifteen minutes and, where a clock difference is allowed, one minute", () => {
  expect([STEP_UP_WINDOW_SECONDS, STEP_UP_NO_CLOCK_SKEW, STEP_UP_CLOCK_SKEW_SECONDS]).toEqual([
    900, 0, 60,
  ]);
});

test("without a clock difference a sign-in counts from its own second to 900 seconds later", () => {
  for (const at of [now, now - 1, now - 900])
    expect(stepUpIsRecent(at, STEP_UP_NO_CLOCK_SKEW, now), String(at)).toBe(true);
  for (const at of [now + 1, now - 901])
    expect(stepUpIsRecent(at, STEP_UP_NO_CLOCK_SKEW, now), String(at)).toBe(false);
});

test("an allowed clock difference widens both ends by a minute", () => {
  for (const at of [now + 60, now, now - 960])
    expect(stepUpIsRecent(at, STEP_UP_CLOCK_SKEW_SECONDS, now), String(at)).toBe(true);
  for (const at of [now + 61, now - 961])
    expect(stepUpIsRecent(at, STEP_UP_CLOCK_SKEW_SECONDS, now), String(at)).toBe(false);
});

test("anything but a whole number of seconds is no sign-in time", () => {
  for (const skew of [STEP_UP_NO_CLOCK_SKEW, STEP_UP_CLOCK_SKEW_SECONDS] as const) {
    for (const at of [undefined, null, "9999", -1, now - 0.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(stepUpIsRecent(at, skew, now), String(at)).toBe(false);
    expect(stepUpIsRecent(now, skew, Number.NaN)).toBe(false);
    expect(stepUpIsRecent(now, skew, -1)).toBe(false);
  }
  expect(stepUpIsRecent(0, STEP_UP_CLOCK_SKEW_SECONDS, -1)).toBe(false);
});
