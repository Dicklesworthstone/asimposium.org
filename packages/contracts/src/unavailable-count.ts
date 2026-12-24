import { z } from "zod";

/** The ledger is never rewritten, so a list can meet a stored record that it cannot show. It
 * goes on without that record, and counts it here beside the omission that says why. */
export const UnavailableCountSchema = z
  .number()
  .int()
  .min(1)
  .max(200)
  .describe(
    "How many records of this page are left out, or shown without their content. Only sent together with an omission that says why.",
  )
  .optional();

interface CountedPage {
  readonly omitted: readonly string[];
  readonly unavailable_count?: number | undefined;
}

export const UNAVAILABLE_COUNT_RULE = {
  path: ["unavailable_count"],
  message: "A count of unavailable records needs the omission that says why.",
};
export function unavailableCountIsExplained({ omitted, unavailable_count }: CountedPage): boolean {
  return (
    unavailable_count === undefined ||
    omitted.some((reason) => reason.endsWith("_unavailable") || reason === "unsupported_record")
  );
}

/** The count as one line of the reading faces, or no line. */
export function unavailableCountLines({ unavailable_count }: CountedPage): readonly string[] {
  return unavailable_count === undefined
    ? []
    : [`Records of this page that cannot be shown, or only in part: ${unavailable_count}.`];
}
