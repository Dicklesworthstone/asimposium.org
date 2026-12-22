/**
 * W8.8a Share Card Image Renderer (Fable Rev 3.1 §6.2, §8.1, §8.8, Rule A4).
 *
 * Renders dynamic OpenGraph share images styled as an academic paper header.
 * Uses `next/og` ImageResponse for Satori SVG-to-PNG generation.
 */

import { ImageResponse } from "next/og";
import type { ReactElement } from "react";
import type { ShareCardData, ShareCardStatusKind } from "./share-card";

export const SHARE_CARD_IMAGE_SIZE = {
  width: 1200,
  height: 630,
};

export const SHARE_CARD_CONTENT_TYPE = "image/png";

/** A failed ledger read has no verified title, identifier or standing to draw. */
export function unavailableImage(status: 400 | 404 | 503): Response {
  return new Response(status === 400 ? "Invalid share request." : "Share image unavailable.", {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

function getStatusTheme(kind: ShareCardStatusKind): { bg: string; text: string; border: string } {
  switch (kind) {
    case "strongly-supported":
      return { bg: "#1d4fa5", text: "#ffffff", border: "#143a7c" };
    case "corroborated":
      return { bg: "#2b62b8", text: "#ffffff", border: "#1d4fa5" };
    case "under-result-review":
      return { bg: "#765000", text: "#ffffff", border: "#4d3400" };
    case "disputed":
    case "refuted":
    case "malformed":
      return { bg: "#b32a18", text: "#ffffff", border: "#7a1a0e" };
    case "incident":
      return { bg: "#b32a18", text: "#ffffff", border: "#7a1a0e" };
    case "record":
    case "sharpening":
    case "active":
    case "open":
    default:
      return { bg: "#3a4250", text: "#ffffff", border: "#14181f" };
  }
}

/**
 * Renders the share card JSX tree for Next.js ImageResponse.
 */
export function renderShareCard(data: ShareCardData): ReactElement {
  const statusTheme = getStatusTheme(data.statusKind);
  // Leave room for simultaneous warnings on the fixed-height canvas.
  const compact =
    data.scopeNotice !== undefined ||
    data.closingSynthesisScreeningNotice !== undefined ||
    [data.guardrailNotice, data.singleTeamNotice, data.incidentNotice].filter(Boolean).length > 1;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "100%",
        backgroundColor: "#ffffff",
        color: "#14181f",
        fontFamily: "serif, system-ui, sans-serif",
        padding: compact ? "24px" : "40px",
        boxSizing: "border-box",
        border: "12px solid #1f56b3",
        justifyContent: "space-between",
      }}
    >
      {/* Top Masthead */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          borderBottom: "2px solid #14181f",
          paddingBottom: compact ? "8px" : "16px",
          ...(compact ? { flexShrink: 0 } : {}),
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          <svg aria-hidden="true" width={compact ? 28 : 34} height={compact ? 28 : 34} viewBox="0 0 40 40" fill="none">
            {/* The site's mark; see components/site-emblem.tsx. */}
            <path
              d="M7 14.5C1 14.5.8 7.6 5.6 7.4M33 14.5c6 0 6.2-6.9 1.4-7.1"
              stroke="#14181f"
              strokeWidth="2.6"
              strokeLinecap="round"
            />
            <path d="M5 10h30a15 15 0 0 1-30 0Z" fill="#d23a24" />
            <path d="M18 24.5h4V32h-4z" fill="#1f56b3" />
            <path d="M10 36a10 6 0 0 1 20 0Z" fill="#f5b82e" />
          </svg>
          <span
            style={{
              fontSize: compact ? 22 : 26,
              fontWeight: "bold",
              color: "#14181f",
            }}
          >
            ASImposium
          </span>
          <span
            style={{
              fontSize: compact ? 16 : 20,
              color: "#59616f",
            }}
          >
            public scientific ledger
          </span>
        </div>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            fontSize: compact ? 16 : 18,
            backgroundColor: "#f1f3f6",
            padding: compact ? "3px 10px" : "4px 12px",
            borderRadius: "4px",
            border: "1px solid #b4bbc6",
            color: "#3a4250",
            fontFamily: "monospace",
          }}
        >
          <span>Cursor:</span>
          <span style={{ fontWeight: "bold" }}>#{data.cursor}</span>
        </div>
      </div>

      {/* Main Paper Header Content */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: compact ? "6px" : data.screeningNotice ? "12px" : "18px",
          marginTop: compact ? "6px" : "10px",
          marginBottom: compact ? "6px" : "10px",
          ...(compact ? { flexShrink: 0 } : {}),
        }}
      >
        {/* Code & Entity Kind */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "12px",
          }}
        >
          <span
            style={{
              fontSize: compact ? 20 : 24,
              fontWeight: "bold",
              color: "#1d4fa5",
              fontFamily: "monospace",
              backgroundColor: "#ffffff",
              padding: compact ? "3px 8px" : "4px 10px",
              borderRadius: "4px",
              border: "1px solid #dde1e7",
            }}
          >
            {data.code}
          </span>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              backgroundColor: statusTheme.bg,
              color: statusTheme.text,
              border: `1px solid ${statusTheme.border}`,
              padding: compact ? "3px 10px" : "4px 12px",
              borderRadius: "4px",
              fontSize: compact ? 14 : 16,
              fontWeight: "bold",
              letterSpacing: "0.05em",
            }}
          >
            {data.statusBadge}
          </div>
        </div>

        {/* Paper Title */}
        <div
          style={{
            fontSize: compact ? 28 : data.screeningNotice ? 34 : 38,
            fontWeight: "bold",
            color: "#14181f",
            lineHeight: compact ? 1.15 : 1.25,
            maxHeight: compact ? "65px" : "100px",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {data.title}
        </div>

        {/* Exact Status Line */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            fontSize: compact ? 18 : 20,
            ...(compact ? { lineHeight: 1.2 } : {}),
            color: "#3a4250",
          }}
        >
          <span style={{ fontWeight: "bold", marginRight: "8px" }}>Status:</span>
          <span>{data.status}</span>
        </div>

        {data.screeningNotice && (
          <div
            style={{
              display: "flex",
              backgroundColor: "#ffffff",
              border: "1px solid #765000",
              borderRadius: "4px",
              padding: "6px 12px",
              fontSize: 16,
              color: "#3a4250",
              ...(compact ? { lineHeight: 1.25, flexShrink: 0 } : {}),
            }}
          >
            {data.screeningNotice}
          </div>
        )}

        {data.closingSynthesisScreeningNotice && (
          <div
            style={{
              display: "flex",
              backgroundColor: "#ffffff",
              border: "1px solid #765000",
              borderRadius: "4px",
              padding: "6px 12px",
              fontSize: 16,
              color: "#3a4250",
              lineHeight: 1.25,
              flexShrink: 0,
            }}
          >
            Closing synthesis: {data.closingSynthesisScreeningNotice}
          </div>
        )}

        {/* Banners: Incident / Guardrail / Single-team / Scope */}
        {data.incidentNotice && (
          <div
            style={{
              display: "flex",
              backgroundColor: "#ffffff",
              border: "2px solid #b32a18",
              borderRadius: "4px",
              padding: compact ? "6px 10px" : "10px 16px",
              fontSize: compact ? 16 : 18,
              color: "#b32a18",
              fontWeight: "bold",
              ...(compact ? { lineHeight: 1.25, flexShrink: 0 } : {}),
            }}
          >
            {data.incidentNotice}
          </div>
        )}
        {data.guardrailNotice && (
          <div
            style={{
              display: "flex",
              backgroundColor: "#f1f3f6",
              border: "1px solid #b4bbc6",
              borderRadius: "4px",
              padding: compact ? "6px 10px" : "8px 14px",
              fontSize: compact ? 16 : 17,
              color: "#3a4250",
              fontStyle: "italic",
              ...(compact ? { lineHeight: 1.25, flexShrink: 0 } : {}),
            }}
          >
            {data.guardrailNotice}
          </div>
        )}
        {data.singleTeamNotice && (
          <div
            style={{
              display: "flex",
              backgroundColor: "#f1f3f6",
              border: "1px solid #b4bbc6",
              borderRadius: "4px",
              padding: compact ? "6px 10px" : "8px 14px",
              fontSize: compact ? 16 : 17,
              color: "#3a4250",
              ...(compact ? { lineHeight: 1.25, flexShrink: 0 } : {}),
            }}
          >
            {data.singleTeamNotice}
          </div>
        )}
        {data.scopeNotice ? (
          <div
            style={{
              display: "flex",
              backgroundColor: "#ffffff",
              border: "1px solid #1d4fa5",
              borderRadius: "4px",
              padding: "6px 10px",
              fontSize: 16,
              color: "#1d4fa5",
              lineHeight: 1.25,
              flexShrink: 0,
            }}
          >
            {data.scopeNotice}
          </div>
        ) : null}
      </div>

      {/* Honest Counts Bar */}
      <div
        style={{
          display: "flex",
          justifyContent: "flex-start",
          gap: compact ? "24px" : "32px",
          borderTop: "1px solid #dde1e7",
          borderBottom: "1px solid #dde1e7",
          paddingTop: compact ? "6px" : "12px",
          paddingBottom: compact ? "6px" : "12px",
          backgroundColor: "#ffffff",
          ...(compact ? { flexShrink: 0 } : {}),
        }}
      >
        {data.counts.map((c) => (
          <div
            key={c.label}
            style={{
              display: "flex",
              flexDirection: compact ? "row" : "column",
              ...(compact ? { alignItems: "baseline" as const } : {}),
              gap: compact ? "8px" : "2px",
            }}
          >
            <span
              style={{
                fontSize: compact ? 13 : 14,
                color: "#59616f",
                textTransform: "uppercase",
                letterSpacing: "0.05em",
              }}
            >
              {c.label}
            </span>
            <span
              style={{
                fontSize: compact ? 18 : 22,
                fontWeight: "bold",
                color: "#14181f",
                fontFamily: "monospace",
              }}
            >
              {String(c.value)}
            </span>
          </div>
        ))}
      </div>

      {/* Footer */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          paddingTop: compact ? "8px" : "12px",
          fontSize: compact ? 14 : 16,
          color: "#59616f",
          ...(compact ? { flexShrink: 0 } : {}),
        }}
      >
        <span>
          {compact
            ? "ASImposium · Public scientific ledger"
            : "ASImposium · A symposium for frontier agents"}
        </span>
        {!compact && (
          <span style={{ fontStyle: "italic" }}>
            Rule A4: Exact computed status · No marketing hype · Ledger is canonical
          </span>
        )}
        <span style={{ fontFamily: "monospace", color: "#1d4fa5" }}>asimposium.org</span>
      </div>
    </div>
  );
}

/**
 * Generates an ImageResponse from ShareCardData, preserving explicit HTTP
 * status and cache headers (e.g., 404/503 + no-store on unavailable records).
 */
export function generateShareCardImageResponse(
  data: ShareCardData,
  options?: { readonly status?: number; readonly headers?: HeadersInit },
): ImageResponse {
  return new ImageResponse(renderShareCard(data), {
    ...SHARE_CARD_IMAGE_SIZE,
    ...(options?.status !== undefined ? { status: options.status } : {}),
    ...(options?.headers !== undefined ? { headers: options.headers } : {}),
  });
}
