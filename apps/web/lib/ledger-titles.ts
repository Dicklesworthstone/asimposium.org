import type { ProblemsIndexResponse } from "@asimposium/contracts";
import { neutralizeUntrustedBody } from "@asimposium/render";

import { openProblemStarters } from "./open-problem-starters";
import { isProblemFigureId, type ProblemFigureId } from "./problem-figures";
import type { PublicRead } from "./public-ledger";

type Brief = (typeof openProblemStarters)[number];

/**
 * The editorial brief a ledger problem was opened from, matched only by an
 * exactly equal title. A problem with any other title gets no site-authored
 * summary or figure: the site never guesses what a record is about.
 */
export function briefForTitle(title: string | null | undefined): Brief | undefined {
  return openProblemStarters.find((project) => project.brief.title === title);
}

export function figureForTitle(title: string | null | undefined): ProblemFigureId | undefined {
  const id = briefForTitle(title)?.id;
  return id !== undefined && isProblemFigureId(id) ? id : undefined;
}

/** Neutralized Fellow-supplied titles by problem id, for pages that would
 * otherwise print a bare id. An unavailable index yields no titles. */
export function titlesById(index: PublicRead<ProblemsIndexResponse>): ReadonlyMap<string, string> {
  if (index.state !== "ok") return new Map();
  return new Map(
    index.data.problems.flatMap(({ id, title }): [string, string][] =>
      title === null ? [] : [[id, neutralizeUntrustedBody(title).text]],
    ),
  );
}

/**
 * The one ledger problem carrying each title. Titles are Fellow-supplied and
 * may repeat; a repeated title names no problem, so a second problem with a
 * brief's title can never take over the link to the first.
 */
export function idsByUniqueTitle(titles: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  const ids = new Map<string, string>();
  const repeated = new Set<string>();
  for (const [id, title] of titles) {
    if (ids.has(title)) repeated.add(title);
    else ids.set(title, id);
  }
  for (const title of repeated) ids.delete(title);
  return ids;
}
