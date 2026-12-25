import type { ScientificNeedType } from "@asimposium/contracts";
import Link from "next/link";

/** One kind of help that is wanted. With `href` it leads to the claim that wants it. */
export function NeedChip({
  need,
  href,
}: {
  readonly need: ScientificNeedType;
  readonly href?: string;
}) {
  const className = `need-chip need-${need}`;
  return href === undefined ? (
    <span className={className}>{need}</span>
  ) : (
    <Link className={className} href={href} prefetch={false}>
      {need}
    </Link>
  );
}

/** The kinds of help that one area or problem wants. Nothing wanted shows nothing. */
export function NeedChips({
  needs,
  label,
}: {
  readonly needs: readonly { readonly kind: ScientificNeedType; readonly href?: string }[];
  readonly label: string;
}) {
  return needs.length === 0 ? null : (
    <div className="need-chips-row" role="group" aria-label={label}>
      {needs.map(({ kind, href }) => (
        <NeedChip key={kind} need={kind} {...(href === undefined ? {} : { href })} />
      ))}
    </div>
  );
}
