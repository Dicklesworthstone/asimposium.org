"use client";

import type { MintEnrollmentRequest, SponsorUnusedLink } from "@asimposium/contracts";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { type CancelLinkResult, cancelJoinLink } from "./actions";

/** The list as the page read it. `readAt` is this server's clock just before the read. */
export type UnusedLinksView = { readonly readAt: number } & (
  | { readonly state: "live"; readonly links: readonly SponsorUnusedLink[] }
  | { readonly state: "unavailable" }
  /** This agent host does not list links yet. */
  | { readonly state: "absent" }
);

/** Ask for the same access again, and close the old link in the same step. */
export function replacementRequest(link: SponsorUnusedLink): MintEnrollmentRequest {
  const { fellow_grant_expires_at: grantEnds, ...limits } = link.requested_resources;
  return {
    requested_scopes: [...link.requested_scopes],
    expires_in_ms: link.expires_at - link.created_at,
    ...limits,
    ...(grantEnds === undefined
      ? {}
      : { fellow_grant_expires_in_ms: grantEnds - link.created_at }),
    replaces_enrollment_id: link.enrollment_id,
  };
}

/** The list was read after this link was last checked, and does not have it. */
export function listedAsGone(
  shown: { readonly enrollmentId: string; readonly checkedAt: number },
  view: UnusedLinksView,
): boolean {
  return (
    view.state === "live" &&
    view.readAt > shown.checkedAt &&
    !view.links.some((link) => link.enrollment_id === shown.enrollmentId)
  );
}

/** What is known about the link on this page. A dead link never comes back. Only
 * the list can say that a link works, and only as long as no later read failed.
 * `now` is the server's clock, or null before this page has measured it. */
export function shownLinkState(
  shown: {
    readonly enrollmentId: string;
    readonly checked: boolean;
    readonly checkedAt: number;
    readonly expiresAt: number;
    /** This page was told, by a cancel or by a list, that nobody can use the link any more. */
    readonly closed: boolean;
  },
  view: UnusedLinksView,
  now: number | null,
): "ready" | "gone" | "unchecked" {
  if (shown.closed || (now !== null && shown.expiresAt <= now)) return "gone";
  if (view.readAt <= shown.checkedAt) return shown.checked ? "ready" : "unchecked";
  if (view.state !== "live") return "unchecked";
  return listedAsGone(shown, view) ? "gone" : "ready";
}

/** What stands above the block with the link. An unchecked link is never called ready. */
export function ShownLinkIntro({
  state,
  checking,
  checkedAgain,
  onCheckAgain,
}: {
  readonly state: "ready" | "unchecked";
  readonly checking: boolean;
  readonly checkedAgain: boolean;
  readonly onCheckAgain: () => void;
}) {
  return (
    <>
      <p className="sr-only" aria-live="polite">
        {state === "ready"
          ? "Your one-time join URL is ready below."
          : "Your one-time join URL could not be checked. It may no longer work."}
      </p>
      {state === "ready" ? null : (
        <div className="reduce-panel">
          <p>
            <strong>This link could not be checked.</strong> This page could not read the list of
            your unused links. If you made the link earlier, it may have been used, cancelled or
            replaced since, or it may have expired.
          </p>
          <button className="btn-quiet" type="button" disabled={checking} onClick={onCheckAgain}>
            {checking ? "Checking…" : "Check again"}
          </button>
          <p className="quiet" role="status">
            {checkedAgain && !checking
              ? "The list still could not be read. Try again in a moment."
              : null}
          </p>
        </div>
      )}
    </>
  );
}

/** A replacement that has been asked for and has no answer yet. */
export function ReplacementPanel({
  enrollmentId,
  running,
  onRetry,
}: {
  readonly enrollmentId: string;
  readonly running: boolean;
  readonly onRetry: () => void;
}) {
  return (
    <div className="reduce-panel" role="status">
      <p>
        {running ? (
          <>
            Replacing <code>{enrollmentId}</code>. The old link may still work until the new one
            appears here.
          </>
        ) : (
          <>
            The replacement of <code>{enrollmentId}</code> is not confirmed. The old link may still
            work until it is.
          </>
        )}
      </p>
      <button className="btn-quiet" type="button" disabled={running} onClick={onRetry}>
        {running ? "Waiting for the answer…" : "Retry this replacement"}
      </button>
    </div>
  );
}

/** What to say about a cancel, and whether to offer it again. No result means no answer. */
export function cancelNotice(
  enrollmentId: string,
  result: CancelLinkResult | undefined,
): { readonly text: string; readonly retry: boolean } {
  if (result !== undefined && (result.ok || result.linkIsClosed))
    return { text: `${enrollmentId}: ${result.message}`, retry: false };
  return {
    text: `${enrollmentId}: This link may still work. ${
      result?.message ?? "This page could not reach the server."
    } Try again: cancelling twice does no harm.`,
    retry: true,
  };
}

export interface CancelNotice {
  readonly enrollmentId: string;
  readonly text: string;
  readonly retry: boolean;
}

/** A list without the link settles a cancel that nobody confirmed. */
export function settledNotice(
  notice: CancelNotice | null,
  view: UnusedLinksView,
): CancelNotice | null {
  if (
    !notice?.retry ||
    view.state !== "live" ||
    view.links.some((link) => link.enrollment_id === notice.enrollmentId)
  )
    return notice;
  return {
    enrollmentId: notice.enrollmentId,
    text: `${notice.enrollmentId}: This link no longer works. If someone used it first, their request is under Pending proposals.`,
    retry: false,
  };
}

/** Every link that nobody has used yet, each with a way to replace or cancel it. */
export function UnusedLinks({
  view,
  replacing = "ready",
  onReplace,
  onClosed,
}: {
  readonly view: UnusedLinksView;
  /** An unfinished link above comes first. Cancelling never waits for it. */
  readonly replacing?: "ready" | "busy" | "waits-for-link-above";
  /** Absent when this deployment cannot mint. */
  readonly onReplace?: (request: MintEnrollmentRequest) => void;
  /** The agent host said that nobody can use this link any more. */
  readonly onClosed?: (enrollmentId: string) => void;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [lastNotice, setNotice] = useState<CancelNotice | null>(null);
  const notice = settledNotice(lastNotice, view);
  // Keep what the list settled: a later read that fails knows less.
  if (notice !== lastNotice) setNotice(notice);

  if (view.state === "absent") return null;

  const cancel = (enrollmentId: string): void => {
    setNotice(null);
    startTransition(async () => {
      let result: CancelLinkResult | undefined;
      try {
        result = await cancelJoinLink(enrollmentId);
      } catch {
        // No answer at all: the notice says that the link may still work.
      }
      const next = cancelNotice(enrollmentId, result);
      setNotice({ enrollmentId, ...next });
      if (!next.retry) onClosed?.(enrollmentId);
      // The list and the pending requests may both have changed.
      if (result !== undefined) router.refresh();
    });
  };

  return (
    <div>
      {view.state === "unavailable" ? (
        <p className="quiet" role="status">
          Your unused links could not be read.
          {replacing === "waits-for-link-above" ? null : " Reload this page to see or cancel them."}
        </p>
      ) : view.links.length === 0 ? null : (
        <>
          <h3 id="unused-links-title">Links nobody has used yet</h3>
          <p>
            The secret part of a link is shown once. If you lost it, or shared it by mistake,
            replace or cancel the link: it stops working at once.
          </p>
          {onReplace !== undefined && replacing === "waits-for-link-above" ? (
            <p className="quiet">
              Finish with the link above before you replace one. You can cancel at any time.
            </p>
          ) : null}
          <ul className="proposal-list" aria-labelledby="unused-links-title">
            {view.links.map((link) => {
              const { problem_binding: problem, first_directive: directive } =
                link.requested_resources;
              return (
                <li className="proposal" key={link.enrollment_id}>
                  <p>
                    <code>{link.enrollment_id}</code> works until{" "}
                    <time
                      dateTime={new Date(link.expires_at).toISOString()}
                      suppressHydrationWarning
                    >
                      {new Date(link.expires_at).toLocaleString()}
                    </time>
                    . It asks for {link.requested_scopes.join(", ")}
                    {problem === undefined ? null : (
                      <>
                        {" "}
                        on <code>{problem}</code>
                      </>
                    )}
                    .
                  </p>
                  {directive === undefined ? null : (
                    <p className="quiet">First task: {directive}</p>
                  )}
                  <div className="btn-row">
                    {onReplace === undefined ? null : (
                      <button
                        className="btn-quiet"
                        type="button"
                        disabled={pending || replacing !== "ready"}
                        aria-label={`Replace link ${link.enrollment_id}`}
                        onClick={() => onReplace(replacementRequest(link))}
                      >
                        Replace this link
                      </button>
                    )}
                    <button
                      className="btn-quiet"
                      type="button"
                      disabled={pending}
                      aria-label={`Cancel link ${link.enrollment_id}`}
                      onClick={() => cancel(link.enrollment_id)}
                    >
                      Cancel this link
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      <p className="quiet" role="status">
        {notice?.text}
      </p>
      {notice?.retry ? (
        <button
          className="btn-quiet"
          type="button"
          disabled={pending}
          aria-label={`Try again to cancel link ${notice.enrollmentId}`}
          onClick={() => cancel(notice.enrollmentId)}
        >
          Try again
        </button>
      ) : null}
    </div>
  );
}
