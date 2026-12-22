/**
 * The ASImposium mark: a kylix, the shallow two-handled cup passed around a
 * symposium, built from the flat shapes the figures use. A red half-disc is
 * the bowl, a blue bar the stem, a yellow segment the foot. `app/icon.svg`
 * and `app/apple-icon.tsx` draw the same shapes.
 */
export function SiteEmblem({ className = "site-emblem" }: { readonly className?: string }) {
  return (
    <svg className={className} viewBox="0 0 40 40" aria-hidden="true" focusable="false">
      <path
        className="fig-line-ink"
        strokeWidth="2.6"
        strokeLinecap="round"
        d="M7 14.5C1 14.5.8 7.6 5.6 7.4M33 14.5c6 0 6.2-6.9 1.4-7.1"
      />
      <path className="fig-red" d="M5 10h30a15 15 0 0 1-30 0Z" />
      <path className="fig-blue" d="M18 24.5h4V32h-4z" />
      <path className="fig-yellow" d="M10 36a10 6 0 0 1 20 0Z" />
    </svg>
  );
}
