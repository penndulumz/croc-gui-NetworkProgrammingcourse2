/**
 * Kiểm thử phép toán sóng/hạt trang trí nền (src/lib/flow-wave.ts).
 *
 * Hệ thống dưới kiểm thử: bảng màu theo theme sáng/tối, hệ số tốc độ theo trạng thái
 * tương tác (idle < hover < active), hàm cuộn tọa độ về [0,1), và hàm tính tung độ sóng,
 * vị trí hạt. Mục tiêu là các giá trị luôn hữu hạn, nằm trong biên màn hình, và phản ứng
 * với con trỏ nhưng không gây lỗi vẽ canvas.
 *
 * Tổ chức: mỗi test kiểm một nhóm hàm thuần; các giá trị kỳ vọng dùng sai số nhỏ cho số thực.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_WAVE_PARTICLES,
  DEFAULT_WAVE_STRANDS,
  evaluateParticlePosition,
  evaluateWaveY,
  resolveActivitySpeedMultiplier,
  resolveWavePalette,
  wrapUnit,
} from "./flow-wave.ts";

// Kịch bản: lấy bảng màu cho theme tối (true) và sáng (false).
// Kỳ vọng: hai theme khác nhau ở teal/dotCore và mọi giá trị đều đúng định dạng "r,g,b".
test("resolveWavePalette returns distinct light and dark RGB triplets", () => {
  // Chuẩn bị: tính bảng màu cho hai theme.
  const dark = resolveWavePalette(true);
  const light = resolveWavePalette(false);

  // Kiểm tra: màu chính và màu lõi hạt phải khác nhau giữa hai theme (đảm bảo tương phản).
  assert.notEqual(dark.teal, light.teal);
  assert.notEqual(dark.dotCore, light.dotCore);
  // Mọi giá trị màu phải là RGB "r, g, b" hợp lệ dùng cho canvas.
  for (const val of Object.values(dark)) {
    assert.match(val, /^\d+,\s*\d+,\s*\d+$/);
  }
  for (const val of Object.values(light)) {
    assert.match(val, /^\d+,\s*\d+,\s*\d+$/);
  }
});

// Kịch bản: so sánh hệ số tốc độ ở ba trạng thái. Kỳ vọng: dương và tăng dần
// idle < hover < active để hiệu ứng trông "sống" hơn khi người dùng tương tác.
test("resolveActivitySpeedMultiplier scales idle < hover < active", () => {
  const idle = resolveActivitySpeedMultiplier("idle");
  const hover = resolveActivitySpeedMultiplier("hover");
  const active = resolveActivitySpeedMultiplier("active");

  assert.ok(idle > 0);
  assert.ok(hover > idle);
  assert.ok(active > hover);
});

// Kịch bản: cuộn các giá trị 0, 1.25 và -0.2. Kỳ vọng: kết quả luôn trong [0,1),
// 1.25 -> 0.25 và -0.2 -> 0.8 (cuộn vòng, tránh hạt biến mất khỏi màn hình).
test("wrapUnit keeps normalized coordinates in [0, 1)", () => {
  assert.equal(wrapUnit(0), 0);
  assert.ok(Math.abs(wrapUnit(1.25) - 0.25) < 1e-9);
  assert.ok(Math.abs(wrapUnit(-0.2) - 0.8) < 1e-9);
});

// Kịch bản: tính tung độ sóng không có con trỏ và có con trỏ đang active gần đường sóng.
// Kỳ vọng: cả hai hữu hạn, nằm trong (0, height), và con trỏ làm lệch sóng (khác giá trị gốc).
test("evaluateWaveY produces finite bounded coordinates and reacts to pointer", () => {
  // Chuẩn bị: chọn một dải sóng mặc định và chiều cao canvas.
  const strand = DEFAULT_WAVE_STRANDS[3];
  const height = 320;
  // Thực hiện + kiểm tra 1: không có pointer, y nằm trong biên.
  const base = evaluateWaveY(strand, 0.5, height, 1.0);
  assert.ok(Number.isFinite(base));
  assert.ok(base > 0 && base < height);

  // Thực hiện + kiểm tra 2: pointer active gần dải sóng tạo độ lệch khác giá trị gốc.
  const deflected = evaluateWaveY(strand, 0.5, height, 1.0, {
    xNorm: 0.5,
    yNorm: strand.baseYRatio - 0.05,
    active: true,
    strength: 1,
  });
  assert.ok(Number.isFinite(deflected));
  assert.notEqual(deflected, base);
});

// Kịch bản: tính vị trí cho một hạt bám dải sóng và một hạt "ambient" (không thuộc dải).
// Kỳ vọng: tọa độ trong biên, alpha trong [0.2,1]; hạt bám dải có y trùng evaluateWaveY
// tại x tương ứng; hạt ambient vẫn có vị trí hợp lệ sau khi cuộn ngang.
test("evaluateParticlePosition tracks strand curves and wraps horizontally", () => {
  // Chuẩn bị: kích thước canvas và chọn mẫu hạt mỗi loại từ bộ mặc định.
  const width = 640;
  const height = 300;
  const strandParticle = DEFAULT_WAVE_PARTICLES.find((p) => p.strandIndex !== null)!;
  const ambientParticle = DEFAULT_WAVE_PARTICLES.find((p) => p.strandIndex === null)!;

  // Bước 1: hạt bám dải sóng sau khi cuộn phải nằm trong canvas và alpha hợp lệ.
  const pos1 = evaluateParticlePosition(
    strandParticle,
    DEFAULT_WAVE_STRANDS,
    width,
    height,
    10,
    2.5,
  );
  assert.ok(pos1.x >= 0 && pos1.x < width);
  assert.ok(pos1.y >= 0 && pos1.y <= height);
  assert.ok(pos1.alpha >= 0.2 && pos1.alpha <= 1);

  // Bước 2: tung độ phải khớp chính xác đường sóng của dải tại x/width (hạt "bám" sóng).
  const expectedY = evaluateWaveY(
    DEFAULT_WAVE_STRANDS[strandParticle.strandIndex!],
    pos1.x / width,
    height,
    2.5,
  );
  assert.ok(Math.abs(pos1.y - expectedY) < 1e-6);

  // Bước 3: hạt ambient trôi tự do, sau thời gian dài vẫn nằm gọn trong canvas.
  const posAmbient = evaluateParticlePosition(
    ambientParticle,
    DEFAULT_WAVE_STRANDS,
    width,
    height,
    250,
    4.0,
  );
  assert.ok(posAmbient.x >= 0 && posAmbient.x < width);
  assert.ok(posAmbient.y >= 0 && posAmbient.y <= height);
  assert.ok(posAmbient.alpha >= 0.2 && posAmbient.alpha <= 1);
});
