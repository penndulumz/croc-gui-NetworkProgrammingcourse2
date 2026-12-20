/**
 * Kiểm thử mã nhóm theo tháng (src/lib/group-passphrase.ts).
 *
 * Hệ thống dưới kiểm thử: deriveMonthlyGroupCode biến tên nhóm + kỳ YYYY-MM thành codephrase
 * và fingerprint xác định (dùng mật mã băm), tự động xoay mã khi sang tháng mới để giới hạn
 * thời gian lộ mã nhóm; getNextMonthlyRotationDate/formatMonthlyPeriod tính ngày và kỳ UTC.
 *
 * Tổ chức: 3 test độc lập cho tính xác định, tính xoay vòng qua tháng/năm, và định dạng kỳ.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  deriveMonthlyGroupCode,
  formatMonthlyPeriod,
  getNextMonthlyRotationDate,
} from "./group-passphrase.ts";

// Kịch bản: gọi hai lần với cùng tên nhóm và kỳ 2026-11.
// Kỳ vọng: codephrase/fingerprint giống hệt nhau, codephrase có 3 từ, ngày xoay là 2026-12-01.
test("deriveMonthlyGroupCode is deterministic within the same YYYY-MM period", async () => {
  // Chuẩn bị: sinh mã hai lần cho cùng đầu vào.
  const first = await deriveMonthlyGroupCode("nhom-mang-k68", "2026-11");
  const second = await deriveMonthlyGroupCode("nhom-mang-k68", "2026-11");
  // Kiểm tra: tính xác định trong cùng kỳ và cấu trúc 3 phần.
  assert.equal(first.codephrase, second.codephrase);
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.codephrase.split("-").length, 3);
  assert.equal(first.nextRotationDate, "2026-12-01");
});

// Kịch bản: sinh mã cho hai tháng liền kề (2026-11 và 2026-12).
// Kỳ vọng: mã và fingerprint khác nhau (xoay vòng an toàn), và từ tháng 12 năm 2026
// ngày xoay kế tiếp phải sang 2027-01-01 (xử lý chuyển năm đúng).
test("deriveMonthlyGroupCode rotates cryptographically across consecutive months", async () => {
  const nov = await deriveMonthlyGroupCode("nhom-mang-k68", "2026-11");
  const dec = await deriveMonthlyGroupCode("nhom-mang-k68", "2026-12");
  assert.notEqual(nov.codephrase, dec.codephrase);
  assert.notEqual(nov.fingerprint, dec.fingerprint);
  assert.equal(getNextMonthlyRotationDate("2026-12"), "2027-01-01");
});

// Kịch bản: định dạng thời điểm 2026-03-15 theo UTC. Kỳ vọng: chuỗi kỳ "2026-03"
// (không phụ thuộc múi giờ máy chạy).
test("formatMonthlyPeriod formats UTC year and month cleanly", () => {
  assert.equal(formatMonthlyPeriod(new Date("2026-03-15T10:00:00Z")), "2026-03");
});
