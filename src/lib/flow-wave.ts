/**
 * Mô hình toán học & dữ liệu cho hiệu ứng "sóng dòng chảy" (Flow Wave) của CrocFlow.
 * File thuần logic, không phụ thuộc React/DOM: định nghĩa kiểu dữ liệu, bộ tham số
 * các dải sóng (strand) và hạt sáng (particle), bảng màu theo theme, cùng các hàm
 * tính tọa độ/độ mờ để canvas render mỗi khung hình.
 */

// Trạng thái tương tác của hiệu ứng sóng: rảnh, rê chuột, hoặc đang hoạt động (gửi/nhận).
export type WaveActivity = "idle" | "hover" | "active";
// Vai trò màu của dải sóng, ánh xạ sang bảng màu theme tương ứng.
export type WaveColorRole = "teal" | "cyan" | "indigo";

/**
 * Tham số hình học & chuyển động của một dải sóng.
 * Tọa độ Y được chuẩn hóa theo chiều cao canvas (ratio), biên độ cũng theo ratio
 * để hiệu ứng co giãn đồng đều ở mọi kích thước màn hình.
 */
export interface WaveStrand {
  /** Vị trí Y gốc theo tỉ lệ chiều cao [0, 1]. */
  baseYRatio: number;
  /** Biên độ sóng hài chính theo tỉ lệ chiều cao. */
  amp1Ratio: number;
  /** Biên độ sóng hài phụ (harmonic 2) theo tỉ lệ chiều cao. */
  amp2Ratio: number;
  /** Số chu kỳ của sóng chính theo chiều ngang. */
  freq1: number;
  /** Số chu kỳ của sóng phụ theo chiều ngang. */
  freq2: number;
  /** Tốc độ pha của sóng chính (rad/s). Có thể âm để chạy ngược. */
  speed1: number;
  /** Tốc độ pha của sóng phụ (rad/s). */
  speed2: number;
  /** Pha ban đầu của sóng chính (rad). */
  phase1: number;
  /** Pha ban đầu của sóng phụ (rad). */
  phase2: number;
  /** Màu của dải sóng trong bảng màu. */
  colorRole: WaveColorRole;
  /** Độ dày nét vẽ (px CSS). */
  lineWidth: number;
  /** Độ mờ gốc của dải sóng [0, 1]. */
  alpha: number;
}

/**
 * Một hạt sáng trong hiệu ứng sóng: có thể bám theo dải sóng (strandIndex)
 * hoặc trôi tự do như nút chòm sao (strandIndex = null).
 */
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

/**
 * Trạng thái con trỏ chuột/cảm ứng đã chuẩn hóa theo kích thước canvas.
 * Dùng để bẻ cong dải sóng và tăng sáng hạt gần con trỏ.
 */
export interface WavePointerState {
  /** Normalized x in [0, 1]. */
  xNorm: number;
  /** Normalized y in [0, 1]. */
  yNorm: number;
  /** Con trỏ có đang hoạt động trong vùng canvas hay không. */
  active: boolean;
  /** Smoothly interpolated influence [0, 1]. */
  strength: number;
}

/**
 * Bảng màu cho hiệu ứng sóng. Các màu sóng/hạt halo lưu dạng "R, G, B"
 * để ghép với alpha khi tô canvas; dotCore/dotHalo là màu lõi và quầng hạt.
 */
export interface WavePalette {
  teal: string;
  cyan: string;
  indigo: string;
  dotCore: string;
  dotHalo: string;
}

// Bảng màu cho theme tối: tông sáng, độ tương phản cao trên nền xanh đen.
const DARK_PALETTE: WavePalette = {
  teal: "45, 212, 191",
  cyan: "56, 189, 248",
  indigo: "129, 140, 248",
  dotCore: "204, 251, 241",
  dotHalo: "94, 234, 212",
};

// Bảng màu cho theme sáng: tông đậm hơn để đủ tương phản trên nền trắng.
const LIGHT_PALETTE: WavePalette = {
  teal: "13, 148, 136",
  cyan: "2, 132, 199",
  indigo: "79, 70, 229",
  dotCore: "15, 118, 110",
  dotHalo: "45, 212, 191",
};

/**
 * Chọn bảng màu sóng theo theme hiện tại.
 * @param isDark - true nếu đang ở theme tối.
 * @returns Bảng màu tương ứng.
 */
export function resolveWavePalette(isDark: boolean): WavePalette {
  return isDark ? DARK_PALETTE : LIGHT_PALETTE;
}

/**
 * Hệ số nhân tốc độ chuyển động theo trạng thái tương tác.
 * Rảnh = 1x, rê chuột = 1.45x, đang truyền = 2.25x.
 * @param activity - Trạng thái hiện tại của hiệu ứng.
 * @returns Hệ số nhân tốc độ pha.
 */
export function resolveActivitySpeedMultiplier(activity: WaveActivity): number {
  if (activity === "active") return 2.25;
  if (activity === "hover") return 1.45;
  return 1.0;
}

/**
 * Seven organic multi-harmonic wave strands modeled after layered telemetry streams:
 * teal, cyan, and soft indigo lines flowing across the viewport with subtle crossings.
 * Bảy dải sóng được rải đều theo chiều dọc (baseYRatio 0.2 → 0.9), mỗi dải có
 * tần số, pha, tốc độ và màu khác nhau để tạo cảm giác nhiều lớp chuyển động.
 */
export const DEFAULT_WAVE_STRANDS: readonly WaveStrand[] = [
  // Dải 1: gần đỉnh, màu teal, biên độ vừa.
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
  // Dải 2: màu cyan, sóng phụ chạy ngược (speed2 âm).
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
  // Dải 3: màu indigo, nằm ở phần trên giữa.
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
  // Dải 4: giữa canvas, teal, nét đậm & sáng nhất (trục chính).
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
  // Dải 5: cyan, thấp hơn trung tâm, độ mờ dịu hơn.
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
  // Dải 6: indigo, gần đáy, sóng phụ chạy ngược.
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
  // Dải 7: sát đáy, teal, biên độ nhỏ & mờ nhất để làm nền.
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
 * Danh sách hạt sáng mặc định: 7 hạt bám theo từng dải sóng (gói dữ liệu)
 * và 2 hạt nền trôi tự do (strandIndex = null) gần giữa canvas.
 */
export const DEFAULT_WAVE_PARTICLES: readonly WaveParticle[] = [
  // Các hạt bám dải sóng: mỗi hạt trượt ngang theo speedU và lấy cao độ từ dải tương ứng.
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
  // Hạt thứ hai trên dải giữa (dải 3) để dải chính có 2 gói sáng.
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
  // 2 hạt nền trôi chậm, không gắn với dải sóng nào.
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

/**
 * Giới hạn giá trị trong khoảng [min, max].
 * @param val - Giá trị cần kẹp.
 * @param min - Cận dưới.
 * @param max - Cận trên.
 * @returns Giá trị sau khi kẹp.
 */
export function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

/**
 * Chuẩn hóa giá trị về khoảng [0, 1) theo kiểu modulo dương (kể cả số âm).
 * Dùng để tọa độ ngang của hạt quay vòng mượt khi trôi vượt biên.
 * @param val - Giá trị bất kỳ.
 * @returns Phần dư dương trong [0, 1).
 */
export function wrapUnit(val: number): number {
  const m = val % 1;
  return m < 0 ? m + 1 : m;
}

/**
 * Tính tung độ Y (px) của một dải sóng tại vị trí ngang xNorm và thời điểm phaseTime.
 *
 * Công thức: Y = baseY + sin(sóng chính) * amp1 + sin(sóng phụ) * amp2,
 * sau đó cộng thêm độ "nâng" cục bộ nếu con trỏ ở gần (bẻ cong dải sóng theo con trỏ).
 *
 * @param strand - Tham số dải sóng.
 * @param xNorm - Tọa độ ngang chuẩn hóa [0, 1].
 * @param height - Chiều cao canvas (px).
 * @param phaseTime - Thời gian pha đã tích lũy (giây × hệ số tốc độ).
 * @param pointer - Trạng thái con trỏ (tùy chọn).
 * @returns Tọa độ Y tính bằng px.
 */
export function evaluateWaveY(
  strand: WaveStrand,
  xNorm: number,
  height: number,
  phaseTime: number,
  pointer?: WavePointerState,
): number {
  const tau = Math.PI * 2;
  // Bước 1: Tính biên độ thực (px) từ tỉ lệ, kẹp trong khoảng hợp lý để không quá lớn/nhỏ.
  const amp1 = clamp(height * strand.amp1Ratio, 8, 34);
  const amp2 = clamp(height * strand.amp2Ratio, 3, 16);

  // Bước 2: Cộng hai thành phần sóng sin (sóng chính + hài bậc 2) quanh đường cơ sở baseY.
  const primary = Math.sin(xNorm * tau * strand.freq1 + phaseTime * strand.speed1 + strand.phase1);
  const harmonic = Math.sin(xNorm * tau * strand.freq2 + phaseTime * strand.speed2 + strand.phase2);
  let y = height * strand.baseYRatio + primary * amp1 + harmonic * amp2;

  // Bước 3: Nếu con trỏ đang hoạt động đủ mạnh, tính ảnh hưởng Gaussian theo khoảng cách
  // (trọng số lệch theo trục X/Y) và nâng/hạ dải sóng về phía tránh con trỏ.
  if (pointer && pointer.strength > 0.002) {
    const dx = xNorm - pointer.xNorm;
    const dyNorm = strand.baseYRatio - pointer.yNorm;
    const distSq = dx * dx * 2.2 + dyNorm * dyNorm * 3.4;
    const influence = Math.exp(-distSq * 14) * pointer.strength;
    const direction = dyNorm >= 0 ? 1 : -1;
    const lift = clamp(height * 0.065, 6, 22) * influence * direction;
    y += lift;
  }

  // Bước 4: Trả về tung độ cuối cùng.
  return y;
}

/**
 * Tính vị trí & độ mờ của một hạt sáng tại thời điểm hiện tại.
 *
 * - Vị trí ngang: trôi đều theo travelTime * speedU rồi quay vòng trong [0, 1).
 * - Vị trí dọc: bám theo dải sóng (nếu có strandIndex) hoặc dao động nhẹ quanh anchorV.
 * - Độ mờ: nhấp nháy theo pulseSpeed/pulsePhase, tăng thêm khi gần con trỏ.
 *
 * @param particle - Tham số hạt.
 * @param strands - Mảng dải sóng để tra cứu khi hạt bám dải.
 * @param width - Chiều rộng canvas (px).
 * @param height - Chiều cao canvas (px).
 * @param travelTime - Thời gian trôi ngang đã tích lũy.
 * @param phaseTime - Thời gian pha cho dao động/nhấp nháy.
 * @param pointer - Trạng thái con trỏ (tùy chọn).
 * @returns Tọa độ { x, y } px và alpha trong [0.2, 1].
 */
export function evaluateParticlePosition(
  particle: WaveParticle,
  strands: readonly WaveStrand[],
  width: number,
  height: number,
  travelTime: number,
  phaseTime: number,
  pointer?: WavePointerState,
): { x: number; y: number; alpha: number } {
  // Bước 1: Tính tọa độ ngang u chuẩn hóa (quay vòng) rồi đổi ra px.
  const u = wrapUnit(particle.initialU + travelTime * particle.speedU);
  const x = u * width;

  // Bước 2: Tính tọa độ dọc — bám dải sóng nếu có, nếu không thì trôi lơ lửng quanh anchorV.
  let y: number;
  if (particle.strandIndex !== null && strands[particle.strandIndex]) {
    y = evaluateWaveY(strands[particle.strandIndex], u, height, phaseTime, pointer);
  } else {
    const drift = Math.sin(phaseTime * 0.65 + particle.pulsePhase) * clamp(height * 0.03, 4, 12);
    y = particle.anchorV * height + drift;
  }

  // Bước 3: Tính độ mờ gốc có nhấp nháy nhẹ (dao động 0.78 → 1.0).
  const pulse = 0.78 + 0.22 * Math.sin(phaseTime * particle.pulseSpeed + particle.pulsePhase);
  let alpha = clamp(particle.baseAlpha * pulse, 0.2, 1);

  // Bước 4: Nếu con trỏ gần hạt, cộng thêm độ sáng theo hàm Gaussian khoảng cách.
  if (pointer && pointer.strength > 0.01) {
    const dx = u - pointer.xNorm;
    const dy = y / Math.max(1, height) - pointer.yNorm;
    const proximity = Math.exp(-(dx * dx + dy * dy) * 20) * pointer.strength;
    alpha = clamp(alpha + proximity * 0.25, 0.2, 1);
  }

  // Bước 5: Trả về vị trí và độ mờ cuối.
  return { x, y, alpha };
}
