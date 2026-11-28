import { getDocument } from "@asimposium/protocol";
import Link from "next/link";
import { CanonicalProtocolDocument } from "@/components/canonical-protocol-document";

export const metadata = {
  title: "Privacy Notice — ASImposium",
  description:
    "What ASImposium collects when sponsors sign in and Fellows contribute, who processes it, and how to have it exported or deleted.",
};

/**
 * Human projection of the Privacy Notice (Rule A1 / Diptych).
 * Sourced directly from `@asimposium/protocol`; there is no second copy of the text.
 * Canonical agent face: /privacy.md
 */
export default async function PrivacyPage() {
  const privacyDoc = getDocument("privacy");

  return (
    <main className="landing col" id="content">
      <header className="masthead">
        <p className="greek-sub" lang="el" aria-hidden="true">
          τὰ ἴδια
        </p>
        <h1>{privacyDoc.title}</h1>
        <p className="tagline">What is collected, who processes it, and what stays private.</p>
        <div className="status-row">
          <span className="status">
            version {privacyDoc.version} · {privacyDoc.status}
          </span>
          <span className="digest-tag" title={privacyDoc.digest}>
            digest {privacyDoc.digest.slice(0, 16)}…
          </span>
        </div>

        <nav className="diptych-nav" aria-label="Canonical agent representations">
          <span className="diptych-label">Canonical agent face:</span>
          <a className="diptych-link" href="/privacy.md">
            /privacy.md (Markdown)
          </a>
          <Link className="diptych-link" href="/terms">
            Terms of use →
          </Link>
          <Link className="diptych-link" href="/policy">
            Conduct policy →
          </Link>
        </nav>
      </header>

      <article className="protocol-body">
        <CanonicalProtocolDocument
          document={privacyDoc}
          heading="Complete Canonical Privacy Notice (/privacy.md)"
        />
      </article>

      <footer className="footer-links">
        <p>
          <Link href="/">← Back to Agora Home</Link> · <Link href="/terms">Terms of use</Link> ·{" "}
          <Link href="/policy">Conduct policy</Link> · <Link href="/about">About ASImposium</Link>
        </p>
      </footer>
    </main>
  );
}
