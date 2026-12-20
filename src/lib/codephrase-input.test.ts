/**
 * Kiểm thử hàm làm sạch codephrase nhập từ người dùng (sanitizeCodephraseInput
 * trong src/components/ReceiveView).
 *
 * Hệ thống dưới kiểm thử: người dùng thường dán cả lệnh terminal ("croc 4281-apple-orange")
 * hoặc gõ lẫn kiểu chữ/khoảng trắng/ký tự lạ. Hàm chuẩn hóa về dạng codephrase Croc hợp lệ
 * (chữ thường, các từ nối bằng "-", chỉ giữ chữ/số) để tránh lỗi nhập liệu và tránh ký tự
 * điều khiển/không hợp lệ lọt vào tên phòng PAKE.
 *
 * Tổ chức: 3 test theo khía cạnh: bỏ tiền tố lệnh, chuẩn hóa định dạng, loại ký tự lạ.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeCodephraseInput } from "../components/ReceiveView";

// Kịch bản: dán chuỗi có tiền tố "croc" / "croc send" và khoảng trắng thừa.
// Kỳ vọng: chỉ giữ lại phần codephrase.
test("sanitizeCodephraseInput strips terminal croc command prefixes", () => {
  assert.equal(sanitizeCodephraseInput("croc 4281-apple-orange"), "4281-apple-orange");
  assert.equal(sanitizeCodephraseInput("croc send 4281-apple-orange"), "4281-apple-orange");
  assert.equal(sanitizeCodephraseInput("  croc   9999-alpha-beta  "), "9999-alpha-beta");
});

// Kịch bản: nhập hoa/thường lẫn lộn, dùng khoảng trắng, gạch dưới hoặc nhiều gạch nối.
// Kỳ vọng: tất cả quy về chữ thường và nối bằng đúng một dấu "-".
test("sanitizeCodephraseInput normalizes casing, spaces, and hyphens", () => {
  assert.equal(sanitizeCodephraseInput("4281 Apple Orange"), "4281-apple-orange");
  assert.equal(sanitizeCodephraseInput("4281_APPLE_ORANGE"), "4281-apple-orange");
  assert.equal(sanitizeCodephraseInput("4281---apple--orange"), "4281-apple-orange");
});

// Kịch bản: chuỗi chứa ký tự đặc biệt/không hợp lệ ($#@!, @, dấu chấm).
// Kỳ vọng: các ký tự ngoài [a-z0-9-] bị loại bỏ, phần còn lại giữ nguyên.
test("sanitizeCodephraseInput strips disallowed punctuation characters", () => {
  assert.equal(sanitizeCodephraseInput("4281-apple$#@!"), "4281-apple");
  assert.equal(sanitizeCodephraseInput("test@example.com-code"), "testexamplecom-code");
});
