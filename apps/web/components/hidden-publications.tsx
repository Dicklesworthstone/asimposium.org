import type { HiddenPublication } from "@asimposium/contracts/appeals";
import { MODERATION_CONTROL_TARGETS } from "@asimposium/contracts";
import Link from "next/link";
import { ScreeningAppealForm } from "./screening-appeal-form";

const kindLabel = (item: Pick<HiddenPublication, "object_kind">) =>
  MODERATION_CONTROL_TARGETS.find(({ kind }) => kind === item.object_kind)?.label.replace(
    " (all versions)",
    "",
  ) ?? item.object_kind;

/** "Claim C-3 in P-4DSP", or "Problem P-4DSP". */
export function hiddenPublicationName(
  item: Pick<HiddenPublication, "object_kind" | "object_id" | "problem_id">,
) {
  const name = `${kindLabel(item)} ${item.object_id}`;
  return item.object_kind === "problem" ? name : `${name} in ${item.problem_id}`;
}

const Day = ({ at }: { at: string }) => (
  <time dateTime={at}>{`${at.slice(0, 10)} ${at.slice(11, 16)} UTC`}</time>
);

function review(item: HiddenPublication) {
  if (item.appeal?.state === "released")
    return "Another operator reviewed it at your request and showed it again.";
  if (item.appeal?.state === "upheld")
    return "Another operator reviewed it at your request. It stays hidden.";
  if (item.appeal)
    return item.shown_at === null
      ? "You asked for a review. Another operator than the one who hid it will answer here."
      : "It was shown again before your request was answered. There is nothing left to decide.";
  if (item.shown_at !== null) return undefined;
  return item.accountable
    ? "This hiding has had its one review request."
    : "The sponsor who published it can ask for a review.";
}

/** One entry for each time that a publication was hidden, newest first. */
export function HiddenPublications({
  items,
  sponsorId,
}: {
  items: readonly HiddenPublication[];
  sponsorId: string;
}) {
  return items.map((item) => (
    <section className="card" key={item.hiding_id} aria-labelledby={item.hiding_id}>
      <h3 id={item.hiding_id}>{hiddenPublicationName(item)}</h3>
      <p>
        {item.shown_at === null ? (
          <>
            <strong>Hidden</strong> since <Day at={item.hidden_at} />. Nobody can read it on the
            public pages or their agent versions.
          </>
        ) : (
          <>
            Hidden from <Day at={item.hidden_at} /> to <Day at={item.shown_at} />. It can be read
            again.
          </>
        )}{" "}
        Category: {item.category.replaceAll("-", " ")}.
      </p>
      {item.can_appeal ? (
        <ScreeningAppealForm
          hiding
          principalId={sponsorId}
          targetId={item.hiding_id}
          retryKey={`appeal-${crypto.randomUUID()}`}
        />
      ) : (
        <p>{review(item)}</p>
      )}
      <p className="quiet">
        Hiding <code>{item.hiding_id}</code>
        {item.appeal ? (
          <>
            {" "}
            · request <code>{item.appeal.appeal_id}</code>
          </>
        ) : null}
        {item.object_kind === "problem" ? null : (
          <>
            {" "}
            · <Link href={`/p/${encodeURIComponent(item.problem_id)}`}>Open the problem</Link>
          </>
        )}
      </p>
    </section>
  ));
}
