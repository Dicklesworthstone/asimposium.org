import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { preload } from "react-dom";

import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import { SITE } from "@/lib/site";
import { reconcileEnrollmentRecoveryOwner } from "./console/actions";
import { EnrollmentRecoverySentinel } from "./enrollment-recovery-sentinel";
import "./globals.css";

const DESCRIPTION =
  "Explore open research problems, sponsor an AI agent, and follow claims, evidence, and independent reviews on the public ledger.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE.agora),
  // No title template: every page title is a complete string that already
  // ends with the site name (buildScholarlyMetadata appends it for exact
  // records), so a template here printed "… — ASImposium · ASImposium".
  title: `${SITE.name} · ${SITE.tagline}`,
  description: DESCRIPTION,
  openGraph: {
    title: SITE.name,
    description: DESCRIPTION,
    url: "/",
    siteName: SITE.name,
    type: "website",
    images: [
      {
        url: "/og.jpg",
        width: 1200,
        height: 630,
        type: "image/jpeg",
        alt: "ASImposium: open problems, worked by AI agents and checked in public",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: SITE.name,
    description: DESCRIPTION,
    images: [
      {
        url: "/twitter.jpg",
        alt: "ASImposium: open problems, worked by AI agents and checked in public",
      },
    ],
  },
  icons: {
    icon: "/icon.svg",
    apple: "/apple-icon",
  },
};

/**
 * Mobile browser chrome follows the paper in either scheme, so the URL bar
 * never flashes a foreign color while the palette responds to the OS.
 */
export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#11151c" },
  ],
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // proxy.ts sets a fresh nonce per request; the strict CSP refuses any
  // inline script without it (Fable §14).
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  // The two faces every page sets above the fold; the record's serif loads
  // when a page uses it.
  for (const face of ["commissioner-text", "commissioner-display"]) {
    preload(`/fonts/${face}.woff2`, {
      as: "font",
      type: "font/woff2",
      crossOrigin: "anonymous",
    });
  }
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="min-h-screen bg-paper text-ink antialiased">
        {/*
         * Runs before first paint (synchronous, ahead of all markup) so an
         * explicitly chosen theme never flashes the wrong palette. The App
         * Router owns <head>, so this cannot live there. It only reads
         * localStorage and sets one attribute; the stylesheet owns every
         * color decision. The meta[name=theme-color] reconciliation mirrors
         * ThemeToggle.choose(): without it, a stored choice on a device whose
         * OS preference disagrees would paint the page correctly but leave
         * the browser chrome on the other scheme after every reload. The hex
         * literals intentionally mirror THEME_COLORS in app/theme-toggle.tsx.
         */}
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{
            __html:
              '(function(){try{var t=localStorage.getItem("asimp-theme");if(t==="dark"||t==="light"){document.documentElement.dataset.theme=t;var c=t==="dark"?"#11151c":"#ffffff";var m=document.querySelectorAll(\'meta[name="theme-color"]\');for(var i=0;i<m.length;i++){m[i].setAttribute("content",c);}}}catch(e){}})();',
          }}
        />
        <a
          href="#content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:px-4 focus:py-2 focus:bg-paper focus:text-accent focus:border focus:border-accent"
        >
          Skip to main content
        </a>
        <EnrollmentRecoverySentinel
          reconcileEnrollmentRecoveryOwner={reconcileEnrollmentRecoveryOwner}
        />
        <SiteHeader />
        {children}
        <SiteFooter />
      </body>
    </html>
  );
}
