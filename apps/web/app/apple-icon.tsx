import { ImageResponse } from "next/og";

/**
 * iOS home-screen face: the ASImposium kylix on white, matching
 * `app/icon.svg` and `components/site-emblem.tsx`.
 */
export const size = { width: 180, height: 180 };
export const contentType = "image/png";

export default function AppleIcon() {
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "#ffffff",
      }}
    >
      <svg width="132" height="132" viewBox="0 0 40 40" fill="none">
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
    </div>,
    size,
  );
}
