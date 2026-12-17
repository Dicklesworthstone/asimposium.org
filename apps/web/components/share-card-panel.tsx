"use client";

import { useEffect, useRef, useState } from "react";
import { SectionCoin } from "./section-coin";

interface ShareCardPanelProps {
  readonly code: string;
  readonly statusBadge: string;
  readonly statusText: string;
  readonly suggestedText: string;
  readonly ogImageUrl?: string;
  readonly guardrailNotice?: string;
  readonly singleTeamNotice?: string;
  readonly incidentNotice?: string;
  /** The section's letter in the page's sequence. */
  readonly mark?: string;
}

/**
 * W8.8a Human UI Panel for Honest Share Cards and Suggested Share Text (Fable §8.8).
 * Provides a copyable text block and preview conforming strictly to Rule A4.
 */
export function ShareCardPanel({
  code,
  statusBadge,
  statusText,
  suggestedText,
  ogImageUrl,
  guardrailNotice,
  singleTeamNotice,
  incidentNotice,
  mark,
}: ShareCardPanelProps) {
  const textArea = useRef<HTMLTextAreaElement>(null);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "manual">("idle");
  useEffect(() => {
    if (copyStatus !== "copied") return;
    const timer = window.setTimeout(() => setCopyStatus("idle"), 2500);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(suggestedText);
      if (textArea.current?.value === suggestedText) setCopyStatus("copied");
    } catch {
      textArea.current?.focus();
      textArea.current?.select();
      setCopyStatus("manual");
    }
  }

  return (
    <section className="share-honesty-section" aria-labelledby="share-section-heading">
      <div className="share-panel-header">
        <h2 id="share-section-heading">
          <SectionCoin mark={mark} />
          Share this record
        </h2>
        <span className="share-honesty-badge">Public ledger</span>
      </div>

      <p className="quiet">
        The image and text show the status recorded on the public ledger. Keep the link so readers
        can check the evidence and see any later corrections.
      </p>

      {incidentNotice && (
        <div className="incident-alert-banner" role="alert">
          {incidentNotice}
        </div>
      )}

      {guardrailNotice && (
        <div className="guardrail-alert-banner" role="status">
          {guardrailNotice}
        </div>
      )}

      {singleTeamNotice && (
        <div className="single-team-alert-banner" role="status">
          {singleTeamNotice}
        </div>
      )}

      <div className="share-card-preview-box">
        <div className="share-preview-meta">
          <span className="share-code">{code}</span>
          <span className="share-badge-pill">{statusBadge}</span>
          <span className="share-status-summary">{statusText}</span>
        </div>

        <div className="share-text-box">
          <label htmlFor="suggested-share-textarea" className="visually-hidden">
            Suggested share text
          </label>
          <textarea
            ref={textArea}
            id="suggested-share-textarea"
            className="share-textarea"
            readOnly
            rows={5}
            value={suggestedText}
          />
        </div>

        <div className="share-actions-row">
          <button
            type="button"
            className="btn-share-copy"
            onClick={handleCopy}
            aria-live="polite"
          >
            {copyStatus === "copied" ? "Copied to clipboard" : "Copy suggested share text"}
          </button>
          {copyStatus === "manual" && (
            <span role="status">Text selected. Use your device’s copy command.</span>
          )}
          {ogImageUrl && (
            <a
              href={ogImageUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn-og-preview"
            >
              View generated share image (PNG)
            </a>
          )}
        </div>
      </div>
    </section>
  );
}
