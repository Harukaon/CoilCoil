import { useId } from "react";

/**
 * The CoilCoil mark: overlapping triangles under a blurred mask, so the shape
 * reads as one ink blob rather than as its parts.
 *
 * This is the design source (`apps/desktop/build/logo.svg`) copied as-is — the
 * geometry and the blur are unchanged, and they live in `styles.css` next to the
 * rest of the app's visual detail. Two things had to move: the CSS hooks are
 * classes instead of ids, and the ids the mask and gradient are referenced by are
 * per-instance, because a screen renders the mark more than once and duplicate
 * ids would collide.
 *
 * The mark no longer animates. The design source spins six of the triangles under
 * a pulsing contrast filter; that filter chain has to be recomputed every frame
 * and measurably drained the battery (the numbers are in `ui/idle-motion.ts`), so
 * the user asked for a static mark instead. The rotations left in `styles.css` are
 * the ones the animation held at its first frame, so the shape is the same one the
 * app has always shown — it just stopped moving.
 *
 * The effect is CSS, so it only exists where CSS runs: Chromium renders it, and
 * a static rasterizer (macOS Quick Look, an exported PNG) shows the unblurred
 * triangles instead.
 */
export function CoilLogo({ size = 34 }: { size?: number }): React.JSX.Element {
  const instance = useId().replace(/[^a-zA-Z0-9]/g, "");
  const upperId = `spark-logo-upper-${instance}`;
  const lowerId = `spark-logo-lower-${instance}`;
  return (
    <svg
      className="coil-logo"
      viewBox="0 0 120 120"
      width={size}
      height={size}
      role="img"
      aria-label="Spark Agent"
    >
      <defs>
        <linearGradient id={upperId} x1="0" y1="0" x2="1" y2="1">
          <stop className="coil-logo-ink-1" offset="0%" stopColor="currentColor" />
          <stop className="coil-logo-ink-2" offset="100%" stopColor="currentColor" stopOpacity="0.82" />
        </linearGradient>
        <linearGradient id={lowerId} x1="0" y1="0" x2="1" y2="1">
          <stop className="coil-logo-ink-3" offset="0%" stopColor="currentColor" stopOpacity="0.52" />
          <stop className="coil-logo-ink-3" offset="100%" stopColor="currentColor" stopOpacity="0.34" />
        </linearGradient>
      </defs>
      <path d="M96 24 Q63 51 24 46 Q47 64 36 84 Q56 73 74 96 Q69 57 96 24 Z" fill={`url(#${lowerId})`} />
      <path d="M96 24 Q63 51 24 46 Q47 64 36 84 Z" fill={`url(#${upperId})`} />
    </svg>
  );
}
