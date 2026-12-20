// ============================================================================
// FlowWaveSurface.tsx — Khung nền "bề mặt sóng tín hiệu" bọc nội dung bất kỳ.
// Kết hợp lớp scanline, canvas sóng động (FlowWaveCanvas), watermark góc phải
// và badge biểu tượng góc trái; tự theo dõi con trỏ chuột để tăng hiệu ứng hover.
// ============================================================================
import React, { useCallback, useState } from "react";
import type { WaveActivity } from "../lib/flow-wave";
import { FlowWaveCanvas } from "./FlowWaveCanvas";

// Props của FlowWaveSurface: mở rộng toàn bộ thuộc tính div chuẩn của React.
export interface FlowWaveSurfaceProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Ambient flow ("idle"), pointer hover ("hover"), or active transfer ("active"). */
  activity?: WaveActivity;
  /** Icon rendered inside the top-left dashed-ring badge. */
  badgeIcon?: React.ReactNode;
  /** Large faint watermark icon rendered in the top-right background. */
  watermarkIcon?: React.ReactNode;
  /** How the badge is laid out relative to children ("inline" stacks above children; "corner" pins top-left). */
  badgeLayout?: "inline" | "corner";
  /** Opacity multiplier for the canvas waves/particles. */
  densityOpacity?: number;
  /** Nội dung chính hiển thị phía trên lớp hiệu ứng. */
  children: React.ReactNode;
}

/**
 * Signal-wave surface inspired by Antigravity's Collaborative Artifact Steering card:
 * deep layered atmosphere, subtle scanline texture, interactive flowing multi-harmonic
 * telemetry waves with luminous packet nodes, top-left dashed-ring icon badge, and
 * subtle top-right watermark.
 */
export const FlowWaveSurface: React.FC<FlowWaveSurfaceProps> = ({
  activity = "idle",
  badgeIcon,
  watermarkIcon,
  badgeLayout = "inline",
  densityOpacity = 1,
  className = "",
  children,
  onPointerMove,
  onPointerLeave,
  ...rest
}) => {
  // --------------------------------------------------------------------------
  // PHẦN 1: State & handler theo dõi con trỏ trong khung (chuẩn hóa [0,1]).
  // --------------------------------------------------------------------------
  const [pointer, setPointer] = useState<{
    xNorm: number;
    yNorm: number;
    active: boolean;
  }>({
    xNorm: 0.5,
    yNorm: 0.5,
    active: false,
  });

  // Bước 1: Tính tọa độ con trỏ tương đối so với khung, kẹp trong [0,1].
  // Bước 2: Cập nhật state để canvas phản ứng; Bước 3: chuyển tiếp callback cha nếu có.
  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const xNorm = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
        const yNorm = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
        setPointer({ xNorm, yNorm, active: true });
      }
      onPointerMove?.(e);
    },
    [onPointerMove],
  );

  // Khi chuột rời khung: tắt cờ active (giữ tọa độ cuối để sóng lắng dần) rồi gọi callback cha.
  const handlePointerLeave = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      setPointer((prev) => ({ ...prev, active: false }));
      onPointerLeave?.(e);
    },
    [onPointerLeave],
  );

  // Mức hoạt động hiệu dụng: "active" luôn thắng; nếu không thì hover khi con trỏ đang trong khung.
  const effectiveActivity: WaveActivity =
    activity === "active" ? "active" : pointer.active ? "hover" : activity;

  // Badge biểu tượng (vòng nét đứt bao ngoài + ô biểu tượng bên trong), chỉ dựng nếu có badgeIcon.
  const badgeNode = badgeIcon ? (
    <div
      aria-hidden="true"
      className="inline-flex rounded-[18px] border border-dashed border-[var(--cf-wave-badge-ring)] p-1.5 transition-transform duration-300 group-hover/wave:scale-[1.03]"
    >
      <div className="flex h-10 w-10 items-center justify-center rounded-[12px] border border-[var(--cf-wave-badge-border)] bg-[var(--cf-wave-badge-bg)] text-[var(--cf-wave-badge-fg)] shadow-[0_0_24px_rgba(45,212,191,0.14)] backdrop-blur-xs">
        {badgeIcon}
      </div>
    </div>
  ) : null;

  // ==========================================================================
  // PHẦN 2: Render — các lớp trang trí phía sau và nội dung ở lớp trên cùng.
  // ==========================================================================
  return (
    <div
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      className={`group/wave cf-wave-surface rounded-2xl border ${className}`}
      {...rest}
    >
      {/* Lớp 1: họa tiết scanline ngang chìm */}
      <div
        aria-hidden="true"
        className="cf-wave-scanlines pointer-events-none absolute inset-0"
      />

      {/* Lớp 2: canvas sóng & hạt dữ liệu tương tác (không nhận sự kiện chuột) */}
      <div className="pointer-events-none absolute inset-0">
        <FlowWaveCanvas
          activity={effectiveActivity}
          pointer={pointer}
          densityOpacity={densityOpacity}
        />
      </div>

      {/* Lớp 3: watermark biểu tượng mờ ở góc trên bên phải */}
      {watermarkIcon && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute right-4 top-2 rotate-[-14deg] select-none text-[var(--cf-wave-watermark)] transition-transform duration-500 group-hover/wave:rotate-[-10deg] group-hover/wave:scale-105 sm:right-7 sm:top-3"
        >
          {watermarkIcon}
        </div>
      )}

      {/* Lớp 4: nội dung tiền cảnh */}
      {/* Biến thể "corner": ghim badge cố định ở góc trên bên trái */}
      {badgeNode && badgeLayout === "corner" && (
        <div className="pointer-events-none absolute left-4 top-4 z-10 hidden sm:block">
          {badgeNode}
        </div>
      )}

      <div className="relative z-10">
        {/* Biến thể "inline": badge xếp phía trên nội dung con */}
        {badgeNode && badgeLayout === "inline" && (
          <div className="mb-3.5">{badgeNode}</div>
        )}
        {children}
      </div>
    </div>
  );
};
