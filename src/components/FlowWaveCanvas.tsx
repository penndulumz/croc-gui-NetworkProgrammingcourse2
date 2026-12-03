import React, { useEffect, useRef } from "react";
import {
  DEFAULT_WAVE_PARTICLES,
  DEFAULT_WAVE_STRANDS,
  evaluateParticlePosition,
  evaluateWaveY,
  resolveActivitySpeedMultiplier,
  resolveWavePalette,
  type WaveActivity,
  type WavePointerState,
} from "../lib/flow-wave";

export interface FlowWaveCanvasProps {
  /** Ambient flow ("idle"), pointer hover ("hover"), or live transfer boost ("active"). */
  activity?: WaveActivity;
  /** Optional pointer position in container-normalized [0, 1] coordinates. */
  pointer?: { xNorm: number; yNorm: number; active: boolean };
  /** Extra strand opacity multiplier (e.g. 0.75 for compact headers). */
  densityOpacity?: number;
  className?: string;
}

/**
 * High-DPI HTML5 Canvas renderer for flowing multi-harmonic telemetry waves and
 * luminous data-packet nodes. Respects `prefers-reduced-motion`, pauses when
 * off-screen or backgrounded, and reacts smoothly to theme and pointer changes.
 */
export const FlowWaveCanvas: React.FC<FlowWaveCanvasProps> = ({
  activity = "idle",
  pointer,
  densityOpacity = 1,
  className = "",
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activityRef = useRef<WaveActivity>(activity);
  const densityOpacityRef = useRef<number>(densityOpacity);
  const targetPointerRef = useRef<{ xNorm: number; yNorm: number; active: boolean }>({
    xNorm: 0.5,
    yNorm: 0.5,
    active: false,
  });

  activityRef.current = activity;
  densityOpacityRef.current = densityOpacity;
  if (pointer) {
    targetPointerRef.current = pointer;
  }

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let rafId: number | null = null;
    let isDark = document.documentElement.classList.contains("dark");
    let width = 0;
    let height = 0;
    let dpr = 1;
    let isVisible = true;
    let isTabVisible = typeof document === "undefined" ? true : !document.hidden;

    const motionQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let reducedMotion = motionQuery?.matches ?? false;

    let phaseTime = 1.6;
    let travelTime = 0;
    let currentSpeedMult = resolveActivitySpeedMultiplier(activityRef.current);
    let lastTs: number | null = null;

    const smoothPointer: WavePointerState = {
      xNorm: 0.5,
      yNorm: 0.5,
      active: false,
      strength: 0,
    };

    const syncCanvasSize = () => {
      const rect = canvas.getBoundingClientRect();
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    };

    const drawFrame = () => {
      if (width <= 1 || height <= 1) return;
      const palette = resolveWavePalette(isDark);
      const opacityBoost = densityOpacityRef.current;
      const activeBoost = activityRef.current === "active" ? 1.22 : 1;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const segments = Math.max(48, Math.min(180, Math.ceil(width / 6)));

      for (const strand of DEFAULT_WAVE_STRANDS) {
        const rgb = palette[strand.colorRole];
        const strokeAlpha = Math.min(0.75, strand.alpha * opacityBoost * activeBoost);

        const grad = ctx.createLinearGradient(0, 0, width, 0);
        grad.addColorStop(0, `rgba(${rgb}, 0)`);
        grad.addColorStop(0.08, `rgba(${rgb}, ${strokeAlpha.toFixed(3)})`);
        grad.addColorStop(0.5, `rgba(${rgb}, ${Math.min(0.85, strokeAlpha * 1.15).toFixed(3)})`);
        grad.addColorStop(0.92, `rgba(${rgb}, ${strokeAlpha.toFixed(3)})`);
        grad.addColorStop(1, `rgba(${rgb}, 0)`);

        ctx.beginPath();
        for (let i = 0; i <= segments; i++) {
          const u = i / segments;
          const x = u * width;
          const y = evaluateWaveY(strand, u, height, phaseTime, smoothPointer);
          if (i === 0) {
            ctx.moveTo(x, y);
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.strokeStyle = grad;
        ctx.lineWidth = strand.lineWidth;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.stroke();
      }

      for (const particle of DEFAULT_WAVE_PARTICLES) {
        const pos = evaluateParticlePosition(
          particle,
          DEFAULT_WAVE_STRANDS,
          width,
          height,
          travelTime,
          phaseTime,
          smoothPointer,
        );
        const alpha = Math.min(1, pos.alpha * opacityBoost);
        const haloRadius = particle.radius * (activityRef.current === "active" ? 4.4 : 3.6);

        const halo = ctx.createRadialGradient(pos.x, pos.y, 0, pos.x, pos.y, haloRadius);
        halo.addColorStop(0, `rgba(${palette.dotHalo}, ${(alpha * 0.48).toFixed(3)})`);
        halo.addColorStop(0.45, `rgba(${palette.dotHalo}, ${(alpha * 0.16).toFixed(3)})`);
        halo.addColorStop(1, `rgba(${palette.dotHalo}, 0)`);

        ctx.beginPath();
        ctx.arc(pos.x, pos.y, haloRadius, 0, Math.PI * 2);
        ctx.fillStyle = halo;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(pos.x, pos.y, particle.radius, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${palette.dotCore}, ${alpha.toFixed(3)})`;
        ctx.fill();
      }

      ctx.restore();
    };

    const stopLoop = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      lastTs = null;
    };

    const tick = (now: number) => {
      if (reducedMotion || !isVisible || !isTabVisible) {
        rafId = null;
        lastTs = null;
        return;
      }

      const dt = lastTs === null ? 0.016 : Math.min(0.05, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;

      const targetMult = resolveActivitySpeedMultiplier(activityRef.current);
      currentSpeedMult += (targetMult - currentSpeedMult) * Math.min(1, dt * 4.5);

      const tp = targetPointerRef.current;
      smoothPointer.active = tp.active;
      const targetStrength = tp.active ? 1 : 0;
      smoothPointer.strength += (targetStrength - smoothPointer.strength) * Math.min(1, dt * 6);
      smoothPointer.xNorm += (tp.xNorm - smoothPointer.xNorm) * Math.min(1, dt * 10);
      smoothPointer.yNorm += (tp.yNorm - smoothPointer.yNorm) * Math.min(1, dt * 10);

      phaseTime += dt * currentSpeedMult;
      travelTime += dt * currentSpeedMult;

      drawFrame();
      rafId = requestAnimationFrame(tick);
    };

    const startOrDrawStatic = () => {
      syncCanvasSize();
      drawFrame();
      if (!reducedMotion && isVisible && isTabVisible && rafId === null) {
        rafId = requestAnimationFrame(tick);
      }
    };

    startOrDrawStatic();

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            syncCanvasSize();
            drawFrame();
          })
        : null;
    resizeObserver?.observe(canvas);

    const intersectionObserver =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              const entry = entries[0];
              if (!entry) return;
              isVisible = entry.isIntersecting;
              if (isVisible && isTabVisible && !reducedMotion) {
                startOrDrawStatic();
              } else if (!isVisible) {
                stopLoop();
              }
            },
            { threshold: 0.01 },
          )
        : null;
    intersectionObserver?.observe(canvas);

    const themeObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            const nextDark = document.documentElement.classList.contains("dark");
            if (nextDark !== isDark) {
              isDark = nextDark;
              drawFrame();
            }
          })
        : null;
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });

    const handleVisibilityChange = () => {
      isTabVisible = !document.hidden;
      if (isTabVisible && isVisible && !reducedMotion) {
        startOrDrawStatic();
      } else {
        stopLoop();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const handleMotionChange = (ev: MediaQueryListEvent) => {
      reducedMotion = ev.matches;
      if (reducedMotion) {
        stopLoop();
        drawFrame();
      } else {
        startOrDrawStatic();
      }
    };
    motionQuery?.addEventListener?.("change", handleMotionChange);

    return () => {
      stopLoop();
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      themeObserver?.disconnect();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      motionQuery?.removeEventListener?.("change", handleMotionChange);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`pointer-events-none block h-full w-full ${className}`}
    />
  );
};
