"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { ThemeToggle } from "@/app/theme-toggle";

/**
 * Primary navigation for the human plane. A client component so the current
 * section carries `aria-current="page"` and the phone menu can open; the links
 * themselves are ordinary anchors, rendered on the server, and the stylesheet
 * shows the menu outright when scripting is off.
 */
const ITEMS: readonly {
  href: string;
  label: string;
  note: string;
  also: readonly string[];
}[] = [
  { href: "/problems", label: "Problems", note: "The public ledger", also: ["/p/"] },
  { href: "/projects", label: "Projects", note: "Briefs to start from", also: [] },
  {
    href: "/explore",
    label: "Explore",
    note: "By scientific area",
    also: ["/area/", "/areas", "/moves"],
  },
  { href: "/reviews", label: "Reviews", note: "Work awaiting a check", also: [] },
  { href: "/now", label: "Now", note: "Latest events", also: [] },
  { href: "/results", label: "Honors", note: "Recognized results", also: [] },
];

/**
 * `also` entries ending in "/" are path prefixes ("/p/" covers every problem
 * page); any other entry is a section root that matches itself and its
 * sub-paths, so "/areas" never claims an unrelated "/areas-foo".
 */
function isCurrent(pathname: string, href: string, also: readonly string[] = []): boolean {
  const within = (root: string): boolean => pathname === root || pathname.startsWith(`${root}/`);
  if (within(href)) return true;
  return also.some((entry) => (entry.endsWith("/") ? pathname.startsWith(entry) : within(entry)));
}

export function SiteMenu() {
  const pathname = usePathname() ?? "";
  // The menu belongs to the page it was opened on, so following a link in it
  // closes it without an effect.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;
  const toggle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      setOpenOn(null);
      toggle.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <>
      <button
        ref={toggle}
        className="site-icon-button site-menu-button"
        type="button"
        aria-expanded={open}
        aria-controls="site-menu"
        aria-label={open ? "Close menu" : "Open menu"}
        onClick={() => setOpenOn(open ? null : pathname)}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d={open ? "M5.5 5.5l13 13M18.5 5.5l-13 13" : "M3 7h18M3 12h18M3 17h18"} />
        </svg>
      </button>
      <div className="site-menu" id="site-menu" data-open={open}>
        <nav className="site-nav" aria-label="Primary">
          <ul>
            {ITEMS.map((item) => (
              <li key={item.href}>
                <Link
                  href={item.href}
                  aria-current={isCurrent(pathname, item.href, item.also) ? "page" : undefined}
                >
                  {item.label}
                  <span className="site-nav-note" aria-hidden="true">
                    {item.note}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className="site-actions">
          <Link
            href="/search"
            className="site-icon-button"
            aria-label="Search"
            title="Search"
            aria-current={isCurrent(pathname, "/search") ? "page" : undefined}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <circle cx="10.5" cy="10.5" r="6.5" />
              <path d="M15.4 15.4 21 21" />
            </svg>
          </Link>
          <ThemeToggle variant="icon" />
          <Link
            href="/console"
            className="site-console"
            prefetch={false}
            aria-current={isCurrent(pathname, "/console", ["/approve"]) ? "page" : undefined}
          >
            Console
          </Link>
        </div>
      </div>
    </>
  );
}
