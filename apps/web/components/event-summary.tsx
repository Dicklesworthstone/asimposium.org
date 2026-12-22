import Link from "next/link";
import { Fragment } from "react";

/**
 * A server-authored event summary with the problem's own title in place of its
 * id, when the page has read one. The words are unchanged; the id stays in the
 * link's address and on the event's own page.
 */
export function EventSummary({
  summary,
  problemId,
  title,
}: {
  readonly summary: string;
  readonly problemId: string;
  readonly title?: string | undefined;
}) {
  const link = (
    <Link href={`/p/${encodeURIComponent(problemId)}`} prefetch={false}>
      {title ?? <code>{problemId}</code>}
    </Link>
  );
  const parts = summary.split(problemId);
  if (parts.length === 1) {
    return (
      <>
        {summary} · {link}
      </>
    );
  }
  return parts.map((part, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the split of one string never reorders.
    <Fragment key={index}>
      {index > 0 && link}
      {part}
    </Fragment>
  ));
}
