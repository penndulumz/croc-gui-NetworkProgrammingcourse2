// ============================================================================
// FlowWaveCanvas.tsx — Bộ vẽ Canvas động cho sóng telemetry nhiều hài và hạt dữ liệu.
// Chỉ import các hàm/toán tử xác định hình học & bảng màu từ ../lib/flow-wave;
// component này chịu trách nhiệm quản lý vòng lặp requestAnimationFrame, DPR,
// theme sáng/tối, góc nhìn (viewport) và tùy chọn giảm chuyển động.
// ============================================================================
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

// Props đầu vào của FlowWaveCanvas.
export interface FlowWaveCanvasProps {
  /** Ambient flow ("idle"), pointer hover ("hover"), or live transfer boost ("active"). */
  activity?: WaveActivity;
  /** Optional pointer position in container-normalized [0, 1] coordinates. */
  pointer?: { xNorm: number; yNorm: number; active: boolean };
  /** Extra strand opacity multiplier (e.g. 0.75 for compact headers). */
  densityOpacity?: number;
  /** Class CSS bổ sung truyền từ component cha (phần class lõi vẫn giữ nguyên). */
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
  // --------------------------------------------------------------------------
  // PHẦN 1: Refs giữ giá trị mới nhất cho vòng lặp animation (tránh re-create effect)
  // --------------------------------------------------------------------------
  // Ref tới phần tử <canvas> thật trong DOM để lấy context 2D và kích thước.
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // Refs lưu prop mới nhất; effect chính chạy một lần (deps []) nên đọc qua ref.
  const activityRef = useRef<WaveActivity>(activity);
  const densityOpacityRef = useRef<number>(densityOpacity);
  // Vị trí con trỏ mục tiêu (chuẩn hóa [0,1]); canvas tự làm mượt dần về giá trị này.
  const targetPointerRef = useRef<{ xNorm: number; yNorm: number; active: boolean }>({
    xNorm: 0.5,
    yNorm: 0.5,
    active: false,
  });

  // Đồng bộ prop vào ref ngay trong lúc render để frame kế tiếp dùng giá trị mới.
  activityRef.current = activity;
  densityOpacityRef.current = densityOpacity;
  if (pointer) {
    targetPointerRef.current = pointer;
  }

  // ==========================================================================
  // PHẦN 2: Effect khởi tạo renderer Canvas và toàn bộ vòng đời animation.
  // Chạy đúng một lần khi mount; mọi thay đổi prop được đọc qua ref.
  // ==========================================================================
  useEffect(() => {
    // Bước 1: Lấy canvas và context 2D; nếu thiếu thì dừng sớm.
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // Bước 2: Khai báo biến trạng thái nội bộ của renderer.
    let rafId: number | null = null;
    let isDark = document.documentElement.classList.contains("dark");
    let width = 0;
    let height = 0;
    let dpr = 1;
    let isVisible = true;
    let isTabVisible = typeof document === "undefined" ? true : !document.hidden;

    // Phát hiện tùy chọn hệ điều hành "giảm chuyển động" để vẽ tĩnh thay vì loop.
    const motionQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let reducedMotion = motionQuery?.matches ?? false;

    // Bước 3: Biến thời gian animation và tốc độ hiện tại (có nội suy mượt).
    let phaseTime = 1.6;
    let travelTime = 0;
    let currentSpeedMult = resolveActivitySpeedMultiplier(activityRef.current);
    let lastTs: number | null = null;

    // Trạng thái con trỏ đã làm mượt, dùng khi tính đường cong sóng & hạt.
    const smoothPointer: WavePointerState = {
      xNorm: 0.5,
      yNorm: 0.5,
      active: false,
      strength: 0,
    };

    // ------------------------------------------------------------------------
    // Hàm đồng bộ kích thước backing store theo CSS size * devicePixelRatio
    // (giới hạn DPR <= 2 để tiết kiệm bộ nhớ/pin trên màn hình mật độ cao).
    // ------------------------------------------------------------------------
    const syncCanvasSize = () => {
      const rect = canvas.getBoundingClientRect();
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      // Chỉ gán lại kích thước khi thực sự thay đổi để tránh reset canvas vô ích.
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    };

    // ------------------------------------------------------------------------
    // Hàm vẽ một frame: xóa nền, vẽ các dải sóng (strands) rồi vẽ hạt (particles).
    // ------------------------------------------------------------------------
    const drawFrame = () => {
      // Bỏ qua khi canvas chưa có kích thước hợp lệ.
      if (width <= 1 || height <= 1) return;
      // Chọn bảng màu theo theme sáng/tối hiện tại.
      const palette = resolveWavePalette(isDark);
      // Hệ số mờ bổ sung và hệ số tăng cường khi đang truyền dữ liệu ("active").
      const opacityBoost = densityOpacityRef.current;
      const activeBoost = activityRef.current === "active" ? 1.22 : 1;

      // Lưu trạng thái context, áp scale DPR rồi xóa toàn bộ vùng vẽ.
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      // Số đoạn thẳng để xấp xỉ mỗi đường sóng (tăng theo chiều rộng, có chặn trên/dưới).
      const segments = Math.max(48, Math.min(180, Math.ceil(width / 6)));

      // --- Vẽ từng dải sóng nhiều hài ---
      for (const strand of DEFAULT_WAVE_STRANDS) {
        const rgb = palette[strand.colorRole];
        const strokeAlpha = Math.min(0.75, strand.alpha * opacityBoost * activeBoost);

        // Gradient ngang: mờ dần ở hai đầu mút, đậm hơn ở giữa.
        const grad = ctx.createLinearGradient(0, 0, width, 0);
        grad.addColorStop(0, `rgba(${rgb}, 0)`);
        grad.addColorStop(0.08, `rgba(${rgb}, ${strokeAlpha.toFixed(3)})`);
        grad.addColorStop(0.5, `rgba(${rgb}, ${Math.min(0.85, strokeAlpha * 1.15).toFixed(3)})`);
        grad.addColorStop(0.92, `rgba(${rgb}, ${strokeAlpha.toFixed(3)})`);
        grad.addColorStop(1, `rgba(${rgb}, 0)`);

        // Lấy mẫu y(u) tại các điểm chia đều rồi nối thành path.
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

      // --- Vẽ các hạt dữ liệu phát sáng trôi dọc theo sóng ---
      for (const particle of DEFAULT_WAVE_PARTICLES) {
        // Tính vị trí hiện tại của hạt từ tham số chuyển động & con trỏ đã làm mượt.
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

        // Quầng sáng radial bao quanh lõi hạt.
        const halo = ctx.createRadialGradient(pos.x, pos.y, 0, pos.x, pos.y, haloRadius);
        halo.addColorStop(0, `rgba(${palette.dotHalo}, ${(alpha * 0.48).toFixed(3)})`);
        halo.addColorStop(0.45, `rgba(${palette.dotHalo}, ${(alpha * 0.16).toFixed(3)})`);
        halo.addColorStop(1, `rgba(${palette.dotHalo}, 0)`);

        ctx.beginPath();
        ctx.arc(pos.x, pos.y, haloRadius, 0, Math.PI * 2);
        ctx.fillStyle = halo;
        ctx.fill();

        // Lõi hạt sáng đặc.
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, particle.radius, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${palette.dotCore}, ${alpha.toFixed(3)})`;
        ctx.fill();
      }

      // Khôi phục transform/trạng thái context.
      ctx.restore();
    };

    // ------------------------------------------------------------------------
    // Dừng vòng lặp animation và reset mốc thời gian (để frame sau tính dt đúng).
    // ------------------------------------------------------------------------
    const stopLoop = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      lastTs = null;
    };

    // ------------------------------------------------------------------------
    // Một nhịp animation: cập nhật thời gian, nội suy tốc độ/con trỏ rồi vẽ.
    // Tự dừng khi reduced motion, ngoài viewport hoặc tab bị ẩn.
    // ------------------------------------------------------------------------
    const tick = (now: number) => {
      if (reducedMotion || !isVisible || !isTabVisible) {
        rafId = null;
        lastTs = null;
        return;
      }

      // Bước 1: Tính dt (giây), kẹp trong [0, 0.05] để tránh nhảy vọt khi tab treo.
      const dt = lastTs === null ? 0.016 : Math.min(0.05, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;

      // Bước 2: Nội suy tốc độ theo mức hoạt động mục tiêu (idle/hover/active).
      const targetMult = resolveActivitySpeedMultiplier(activityRef.current);
      currentSpeedMult += (targetMult - currentSpeedMult) * Math.min(1, dt * 4.5);

      // Bước 3: Nội suy vị trí + cường độ con trỏ về giá trị mục tiêu.
      const tp = targetPointerRef.current;
      smoothPointer.active = tp.active;
      const targetStrength = tp.active ? 1 : 0;
      smoothPointer.strength += (targetStrength - smoothPointer.strength) * Math.min(1, dt * 6);
      smoothPointer.xNorm += (tp.xNorm - smoothPointer.xNorm) * Math.min(1, dt * 10);
      smoothPointer.yNorm += (tp.yNorm - smoothPointer.yNorm) * Math.min(1, dt * 10);

      // Bước 4: Tích lũy thời gian pha sóng & thời gian di chuyển của hạt.
      phaseTime += dt * currentSpeedMult;
      travelTime += dt * currentSpeedMult;

      // Bước 5: Vẽ frame và lên lịch frame kế tiếp.
      drawFrame();
      rafId = requestAnimationFrame(tick);
    };

    // ------------------------------------------------------------------------
    // Khởi động: đồng bộ kích thước, vẽ ngay 1 frame tĩnh, rồi chạy loop nếu đủ điều kiện.
    // ------------------------------------------------------------------------
    const startOrDrawStatic = () => {
      syncCanvasSize();
      drawFrame();
      if (!reducedMotion && isVisible && isTabVisible && rafId === null) {
        rafId = requestAnimationFrame(tick);
      }
    };

    startOrDrawStatic();

    // ========================================================================
    // PHẦN 3: Các observer / listener giữ canvas luôn đồng bộ với môi trường.
    // ========================================================================

    // ResizeObserver: vẽ lại khi vùng chứa đổi kích thước.
    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            syncCanvasSize();
            drawFrame();
          })
        : null;
    resizeObserver?.observe(canvas);

    // IntersectionObserver: tạm dừng loop khi cuộn khỏi màn hình, chạy lại khi quay lại.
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

    // MutationObserver: theo dõi class trên <html> để nhận biết chuyển theme sáng/tối.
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

    // visibilitychange: dừng/tiếp tục khi người dùng chuyển tab hoặc thu nhỏ trình duyệt.
    const handleVisibilityChange = () => {
      isTabVisible = !document.hidden;
      if (isTabVisible && isVisible && !reducedMotion) {
        startOrDrawStatic();
      } else {
        stopLoop();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    // change trên media query: phản ứng khi người dùng bật/tắt prefers-reduced-motion.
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

    // Bước dọn dẹp: hủy loop, ngắt mọi observer và gỡ listener khi unmount.
    return () => {
      stopLoop();
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      themeObserver?.disconnect();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      motionQuery?.removeEventListener?.("change", handleMotionChange);
    };
  }, []);

  // ==========================================================================
  // PHẦN 4: Markup — canvas trang trí (aria-hidden), phủ kín container cha.
  // ==========================================================================
  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`pointer-events-none block h-full w-full ${className}`}
    />
  );
};
