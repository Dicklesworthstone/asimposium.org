import type { ProblemResolutionRecord } from "@asimposium/contracts";

const RESULT_QUALIFICATIONS = {
  supported: {
    label: "Strong support retained",
    summary: "The pinned result retains strong scientific support at this snapshot.",
    detail:
      "The pinned result retains strong scientific support at this snapshot. This does not revalidate the recorded resolution or its external reviews.",
  },
  "needs-review": {
    label: "Result needs review",
    summary: "The pinned result needs renewed scientific review at this snapshot.",
    detail:
      "The pinned result no longer retains strong scientific support at this snapshot. The scope below remains the original recorded declaration.",
  },
  changed: {
    label: "Result version changed",
    summary: "A newer result version exists; this resolution retains its earlier pin.",
    detail:
      "A newer version of the result claim exists at this snapshot. The recorded resolution remains pinned to the earlier version.",
  },
  unavailable: {
    label: "Current result unverified",
    summary: "Current scientific support for the pinned result is unverified in this digest.",
    detail:
      "This digest does not establish the pinned result's current scientific support. Inspect its exact claim and evidence before relying on the recorded scope.",
  },
} as const;

/** Only this face's ledger cut can qualify its recorded resolution. An older
 * response without an assessment remains readable, with unknown current support. */
export function resolutionResultView(
  resolution: ProblemResolutionRecord | undefined,
  cursor: number,
) {
  const result = resolution?.current_result;
  const status = result !== undefined && result.through === cursor ? result.status : "unavailable";
  return { status, ...RESULT_QUALIFICATIONS[status] };
}
