import { STEP_UP_CLOCK_SKEW_SECONDS, stepUpIsRecent } from "@asimposium/contracts/step-up";

/**
 * Freshness of Google's signed authentication time for sponsor decisions,
 * where the Worker allows a minute of clock difference. Operator controls
 * allow none and do not use this.
 */
export function recentAuthOk(
  authIssuedAt: number | undefined,
  nowSeconds = Math.floor(Date.now() / 1_000),
): boolean {
  return stepUpIsRecent(authIssuedAt, STEP_UP_CLOCK_SKEW_SECONDS, nowSeconds);
}
