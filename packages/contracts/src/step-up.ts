import { z } from "zod";

/** A Google sign-in authorizes a sensitive change for fifteen minutes. */
export const STEP_UP_WINDOW_SECONDS = 15 * 60;

/**
 * How far Agora's and the Worker's clocks may differ. Operator controls allow
 * no difference, and for slow mode, suspension and area names the database
 * refuses one too. Problem hiding and enrollment commands allow a minute.
 */
export const STEP_UP_NO_CLOCK_SKEW = 0;
export const STEP_UP_CLOCK_SKEW_SECONDS = 60;
export type StepUpClockSkew = typeof STEP_UP_NO_CLOCK_SKEW | typeof STEP_UP_CLOCK_SKEW_SECONDS;

/**
 * The one test of a sign-in's age, for both planes. Both ends of the window
 * count as recent. Anything but a whole, safe number of seconds is not a
 * sign-in time.
 */
export function stepUpIsRecent(
  authenticatedAt: unknown,
  clockSkewSeconds: StepUpClockSkew,
  nowSeconds = Math.floor(Date.now() / 1000),
): authenticatedAt is number {
  if (
    typeof authenticatedAt !== "number" ||
    !Number.isSafeInteger(authenticatedAt) ||
    !Number.isSafeInteger(nowSeconds) ||
    authenticatedAt < 0 ||
    nowSeconds < 0
  )
    return false;
  const age = nowSeconds - authenticatedAt;
  return age >= -clockSkewSeconds && age <= STEP_UP_WINDOW_SECONDS + clockSkewSeconds;
}

/** Agora writes this from the signed-in session. A form never supplies it. */
export const StepUpAuthenticatedAtSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
