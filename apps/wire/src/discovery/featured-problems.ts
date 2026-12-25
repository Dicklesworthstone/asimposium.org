import type { FeaturedProblem } from "@asimposium/contracts";

/**
 * The problems that the operator puts forward on the home page and in /moves, in this order, each
 * with the reason a visitor reads. Only the operator adds to it. An empty list shows nothing.
 *
 * At most FEATURED_PROBLEMS_LIMIT entries. A problem that is no longer listed is left out when the
 * page is read, so an entry never brings a hidden problem back.
 */
export const FEATURED_PROBLEMS: readonly FeaturedProblem[] = [];
