import "server-only";

import { STEP_UP_NO_CLOCK_SKEW, stepUpIsRecent } from "@asimposium/contracts/step-up";
import { auth } from "@/auth";
import { isCanonicalSponsorId } from "./sponsor-id";
import { operatorPrincipalIsAllowed } from "./stoa";

export type SlowModeAudience = "operator" | "sponsor";

/** Match this command's Worker gate exactly, including future-time refusal. */
export function slowModeAuthIsRecent(
  issuedAt: number | undefined,
  now = Math.floor(Date.now() / 1_000),
): issuedAt is number {
  return stepUpIsRecent(issuedAt, STEP_UP_NO_CLOCK_SKEW, now);
}

/** Identity and authority are resolved again for every read or mutation. */
export async function problemSlowModeSession(audience: SlowModeAudience) {
  if (audience !== "operator" && audience !== "sponsor") {
    return { state: "forbidden" as const };
  }
  const session = await auth();
  const principalId = session?.user?.id;
  if (!isCanonicalSponsorId(principalId)) {
    return { state: "unauthenticated" as const };
  }
  if (audience === "operator" && !operatorPrincipalIsAllowed(principalId)) {
    return { state: "forbidden" as const };
  }
  return {
    state: "authorized" as const,
    principalId,
    authIssuedAt: session?.authIssuedAt,
  };
}
