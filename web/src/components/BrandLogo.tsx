import type { CSSProperties } from "react";

const WORDMARK_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 9,
  fontFamily: "var(--display)",
  fontSize: 17,
  lineHeight: 1,
  letterSpacing: "-0.015em",
  whiteSpace: "nowrap",
};

export function BrandMark({ size = 20, className = "logo-mark" }: { size?: number; className?: string }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 32 32"
      shapeRendering="crispEdges"
      style={{ width: size, height: size, display: "block", flexShrink: 0 }}
      aria-hidden
    >
      <rect x="16" y="6" width="11" height="4" fill="#22D3EE" />
      <rect x="16" y="14" width="7" height="4" fill="#4ADE80" />
      <rect x="5" y="14" width="11" height="4" fill="#A855F7" />
      <rect x="9" y="22" width="7" height="4" fill="#818CF8" />
      <rect x="15" y="4" width="2" height="24" fill="#F8FAFC" />
    </svg>
  );
}

export default function BrandLogo() {
  return (
    <span className="logo" style={WORDMARK_STYLE}>
      <BrandMark size={20} />
      <span>
        <span style={{ color: "#22D3EE", fontWeight: 700 }}>Edge</span>{" "}
        <span style={{ color: "#FFFFFF", fontWeight: 700 }}>Greeks</span>{" "}
        <span style={{ color: "#94A3B8", fontWeight: 500 }}>Lab</span>
      </span>
    </span>
  );
}
