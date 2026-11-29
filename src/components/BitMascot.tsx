import React from "react";

const INK = "#29352d";

/** Curved 4-point sparkle centred on (cx, cy). */
function sparklePath(cx: number, cy: number, r: number): string {
  return `M${cx} ${cy - r} Q${cx} ${cy} ${cx + r} ${cy} Q${cx} ${cy} ${cx} ${cy + r} Q${cx} ${cy} ${cx - r} ${cy} Q${cx} ${cy} ${cx} ${cy - r} Z`;
}

interface BitMascotProps {
  /** "full" = whole robot with stars; "head" = cropped head used as the logo mark. */
  variant?: "full" | "head";
  className?: string;
  /** Accessible label; omit for decorative use. */
  title?: string;
}

/**
 * "Bit" — the clubhouse robot mascot, drawn as inline SVG (viewBox 0 0 320 290).
 * Pure presentation: no state, no side effects.
 */
export const BitMascot: React.FC<BitMascotProps> = ({ variant = "full", className, title }) => {
  const isHead = variant === "head";
  const labelled = Boolean(title);

  return (
    <svg
      viewBox={isHead ? "52 0 216 184" : "0 0 320 290"}
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      role={labelled ? "img" : undefined}
      aria-label={labelled ? title : undefined}
      aria-hidden={labelled ? undefined : true}
      focusable="false"
      fill="none"
      stroke={INK}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {!isHead && (
        <>
          {/* Decorations */}
          <path d={sparklePath(40, 46, 17)} fill="#ed805d" strokeWidth={3} />
          <path d={sparklePath(286, 236, 14)} fill="#6c94c5" strokeWidth={3} />

          {/* Arms (raised, waving) */}
          <path d="M108 204 L64 158" strokeWidth={15} />
          <path d="M212 204 L256 158" strokeWidth={15} />

          {/* Legs */}
          <path d="M140 256 L128 280" strokeWidth={20} />
          <path d="M180 256 L192 280" strokeWidth={20} />

          {/* Body */}
          <rect x={102} y={180} width={116} height={79} rx={25} fill="#8dcbb0" strokeWidth={5} />
          <path d="M141 207 L129 219.5 L141 232" strokeWidth={5} />
          <path d="M179 207 L191 219.5 L179 232" strokeWidth={5} />
          <path d="M166 203 L154 236" strokeWidth={5} />
        </>
      )}

      {/* Antenna */}
      <path d="M160 40 L160 18" strokeWidth={5} />
      <circle cx={160} cy={14} r={9} fill="#ed805d" strokeWidth={4} />

      {/* Head */}
      <rect x={59} y={40} width={202} height={137} rx={42} fill="#ffcf56" strokeWidth={5} />

      {/* Face screen */}
      <rect x={81} y={67} width={158} height={83} rx={27} fill="#fffdf3" strokeWidth={4} />

      {/* Cheeks */}
      <ellipse cx={111} cy={124} rx={11} ry={6.5} fill="#f6a38a" stroke="none" />
      <ellipse cx={209} cy={124} rx={11} ry={6.5} fill="#f6a38a" stroke="none" />

      {/* Happy eyes ^ ^ */}
      <path d="M115 107 Q128 88 141 107" strokeWidth={6} />
      <path d="M179 107 Q192 88 205 107" strokeWidth={6} />

      {/* Smile */}
      <path d="M145 119 Q160 134 175 119" strokeWidth={6} />
    </svg>
  );
};

interface BitFigureProps {
  caption?: React.ReactNode;
  className?: string;
  svgClassName?: string;
}

/** The full mascot with its little bold caption underneath. */
export const BitFigure: React.FC<BitFigureProps> = ({
  caption = "Bit ngồi đây chờ bạn.",
  className = "",
  svgClassName = "w-48",
}) => (
  <figure className={`flex flex-col items-center gap-2 ${className}`}>
    <BitMascot className={`cc-mascot h-auto ${svgClassName}`} />
    {caption && <figcaption className="cc-mascot-caption text-center">{caption}</figcaption>}
  </figure>
);

export default BitMascot;
