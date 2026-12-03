export type WaveActivity = "idle" | "hover" | "active";
export type WaveColorRole = "teal" | "cyan" | "indigo";

export interface WaveStrand {
  baseYRatio: number;
  amp1Ratio: number;
  amp2Ratio: number;
  freq1: number;
  freq2: number;
  speed1: number;
  speed2: number;
  phase1: number;
  phase2: number;
  colorRole: WaveColorRole;
  lineWidth: number;
  alpha: number;
}

export interface WaveParticle {
  /** Index into DEFAULT_WAVE_STRANDS, or null for ambient floating nodes. */
  strandIndex: number | null;
  /** Initial horizontal normalized coordinate [0, 1]. */
  initialU: number;
  /** Vertical normalized anchor [0, 1] used when strandIndex is null. */
  anchorV: number;
  /** Horizontal drift speed in normalized width units per second. */
  speedU: number;
  /** Core radius in CSS pixels. */
  radius: number;
  /** Initial phase for subtle luminance breathing. */
  pulsePhase: number;
  /** Pulse frequency in rad/s. */
  pulseSpeed: number;
  /** Base opacity [0, 1]. */
  baseAlpha: number;
}

export interface WavePointerState {
  /** Normalized x in [0, 1]. */
  xNorm: number;
  /** Normalized y in [0, 1]. */
  yNorm: number;
  active: boolean;
  /** Smoothly interpolated influence [0, 1]. */
  strength: number;
}

export interface WavePalette {
  teal: string;
  cyan: string;
  indigo: string;
  dotCore: string;
  dotHalo: string;
}

const DARK_PALETTE: WavePalette = {
  teal: "45, 212, 191",
  cyan: "56, 189, 248",
  indigo: "129, 140, 248",
  dotCore: "204, 251, 241",
  dotHalo: "94, 234, 212",
};

const LIGHT_PALETTE: WavePalette = {
  teal: "13, 148, 136",
  cyan: "2, 132, 199",
  indigo: "79, 70, 229",
  dotCore: "15, 118, 110",
  dotHalo: "45, 212, 191",
};

export function resolveWavePalette(isDark: boolean): WavePalette {
  return isDark ? DARK_PALETTE : LIGHT_PALETTE;
}

export function resolveActivitySpeedMultiplier(activity: WaveActivity): number {
  if (activity === "active") return 2.25;
  if (activity === "hover") return 1.45;
  return 1.0;
}

/**
 * Seven organic multi-harmonic wave strands modeled after layered telemetry streams:
 * teal, cyan, and soft indigo lines flowing across the viewport with subtle crossings.
 */
export const DEFAULT_WAVE_STRANDS: readonly WaveStrand[] = [
  {
    baseYRatio: 0.2,
    amp1Ratio: 0.075,
    amp2Ratio: 0.032,
    freq1: 1.55,
    freq2: 3.15,
    speed1: 0.42,
    speed2: 0.27,
    phase1: 0.3,
    phase2: 1.4,
    colorRole: "teal",
    lineWidth: 1.35,
    alpha: 0.34,
  },
  {
    baseYRatio: 0.28,
    amp1Ratio: 0.085,
    amp2Ratio: 0.038,
    freq1: 1.85,
    freq2: 3.6,
    speed1: 0.36,
    speed2: -0.22,
    phase1: 1.9,
    phase2: 0.6,
    colorRole: "cyan",
    lineWidth: 1.4,
    alpha: 0.32,
  },
  {
    baseYRatio: 0.39,
    amp1Ratio: 0.09,
    amp2Ratio: 0.04,
    freq1: 1.45,
    freq2: 2.85,
    speed1: 0.31,
    speed2: 0.24,
    phase1: 3.1,
    phase2: 2.2,
    colorRole: "indigo",
    lineWidth: 1.45,
    alpha: 0.34,
  },
  {
    baseYRatio: 0.5,
    amp1Ratio: 0.08,
    amp2Ratio: 0.035,
    freq1: 1.75,
    freq2: 3.45,
    speed1: 0.48,
    speed2: -0.29,
    phase1: 4.4,
    phase2: 0.9,
    colorRole: "teal",
    lineWidth: 1.5,
    alpha: 0.38,
  },
  {
    baseYRatio: 0.62,
    amp1Ratio: 0.078,
    amp2Ratio: 0.03,
    freq1: 1.35,
    freq2: 2.7,
    speed1: 0.33,
    speed2: 0.21,
    phase1: 0.8,
    phase2: 3.7,
    colorRole: "cyan",
    lineWidth: 1.3,
    alpha: 0.28,
  },
  {
    baseYRatio: 0.76,
    amp1Ratio: 0.07,
    amp2Ratio: 0.035,
    freq1: 1.65,
    freq2: 3.25,
    speed1: 0.39,
    speed2: -0.25,
    phase1: 2.5,
    phase2: 4.8,
    colorRole: "indigo",
    lineWidth: 1.35,
    alpha: 0.3,
  },
  {
    baseYRatio: 0.9,
    amp1Ratio: 0.045,
    amp2Ratio: 0.022,
    freq1: 1.9,
    freq2: 3.8,
    speed1: 0.29,
    speed2: 0.19,
    phase1: 5.1,
    phase2: 1.2,
    colorRole: "teal",
    lineWidth: 1.15,
    alpha: 0.22,
  },
];

/**
 * Luminous packet nodes riding along wave paths + subtle ambient constellation nodes.
 */
export const DEFAULT_WAVE_PARTICLES: readonly WaveParticle[] = [
  {
    strandIndex: 0,
    initialU: 0.32,
    anchorV: 0.2,
    speedU: 0.024,
    radius: 2.2,
    pulsePhase: 0.4,
    pulseSpeed: 1.6,
    baseAlpha: 0.72,
  },
  {
    strandIndex: 1,
    initialU: 0.42,
    anchorV: 0.28,
    speedU: 0.03,
    radius: 2.4,
    pulsePhase: 1.8,
    pulseSpeed: 1.4,
    baseAlpha: 0.75,
  },
  {
    strandIndex: 2,
    initialU: 0.5,
    anchorV: 0.39,
    speedU: 0.021,
    radius: 2.8,
    pulsePhase: 2.7,
    pulseSpeed: 1.8,
    baseAlpha: 0.8,
  },
  {
    strandIndex: 3,
    initialU: 0.59,
    anchorV: 0.5,
    speedU: 0.034,
    radius: 3.4,
    pulsePhase: 0.9,
    pulseSpeed: 1.5,
    baseAlpha: 0.88,
  },
  {
    strandIndex: 3,
    initialU: 0.16,
    anchorV: 0.5,
    speedU: 0.034,
    radius: 2.5,
    pulsePhase: 3.5,
    pulseSpeed: 1.5,
    baseAlpha: 0.68,
  },
  {
    strandIndex: 4,
    initialU: 0.77,
    anchorV: 0.62,
    speedU: 0.026,
    radius: 3.1,
    pulsePhase: 4.1,
    pulseSpeed: 1.7,
    baseAlpha: 0.82,
  },
  {
    strandIndex: 5,
    initialU: 0.25,
    anchorV: 0.76,
    speedU: 0.028,
    radius: 2.4,
    pulsePhase: 2.1,
    pulseSpeed: 1.3,
    baseAlpha: 0.68,
  },
  {
    strandIndex: null,
    initialU: 0.68,
    anchorV: 0.52,
    speedU: 0.011,
    radius: 3.6,
    pulsePhase: 1.1,
    pulseSpeed: 1.2,
    baseAlpha: 0.76,
  },
  {
    strandIndex: null,
    initialU: 0.86,
    anchorV: 0.55,
    speedU: 0.009,
    radius: 3.4,
    pulsePhase: 2.9,
    pulseSpeed: 1.1,
    baseAlpha: 0.74,
  },
];

export function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

export function wrapUnit(val: number): number {
  const m = val % 1;
  return m < 0 ? m + 1 : m;
}

export function evaluateWaveY(
  strand: WaveStrand,
  xNorm: number,
  height: number,
  phaseTime: number,
  pointer?: WavePointerState,
): number {
  const tau = Math.PI * 2;
  const amp1 = clamp(height * strand.amp1Ratio, 8, 34);
  const amp2 = clamp(height * strand.amp2Ratio, 3, 16);

  const primary = Math.sin(xNorm * tau * strand.freq1 + phaseTime * strand.speed1 + strand.phase1);
  const harmonic = Math.sin(xNorm * tau * strand.freq2 + phaseTime * strand.speed2 + strand.phase2);
  let y = height * strand.baseYRatio + primary * amp1 + harmonic * amp2;

  if (pointer && pointer.strength > 0.002) {
    const dx = xNorm - pointer.xNorm;
    const dyNorm = strand.baseYRatio - pointer.yNorm;
    const distSq = dx * dx * 2.2 + dyNorm * dyNorm * 3.4;
    const influence = Math.exp(-distSq * 14) * pointer.strength;
    const direction = dyNorm >= 0 ? 1 : -1;
    const lift = clamp(height * 0.065, 6, 22) * influence * direction;
    y += lift;
  }

  return y;
}

export function evaluateParticlePosition(
  particle: WaveParticle,
  strands: readonly WaveStrand[],
  width: number,
  height: number,
  travelTime: number,
  phaseTime: number,
  pointer?: WavePointerState,
): { x: number; y: number; alpha: number } {
  const u = wrapUnit(particle.initialU + travelTime * particle.speedU);
  const x = u * width;

  let y: number;
  if (particle.strandIndex !== null && strands[particle.strandIndex]) {
    y = evaluateWaveY(strands[particle.strandIndex], u, height, phaseTime, pointer);
  } else {
    const drift = Math.sin(phaseTime * 0.65 + particle.pulsePhase) * clamp(height * 0.03, 4, 12);
    y = particle.anchorV * height + drift;
  }

  const pulse = 0.78 + 0.22 * Math.sin(phaseTime * particle.pulseSpeed + particle.pulsePhase);
  let alpha = clamp(particle.baseAlpha * pulse, 0.2, 1);

  if (pointer && pointer.strength > 0.01) {
    const dx = u - pointer.xNorm;
    const dy = y / Math.max(1, height) - pointer.yNorm;
    const proximity = Math.exp(-(dx * dx + dy * dy) * 20) * pointer.strength;
    alpha = clamp(alpha + proximity * 0.25, 0.2, 1);
  }

  return { x, y, alpha };
}
