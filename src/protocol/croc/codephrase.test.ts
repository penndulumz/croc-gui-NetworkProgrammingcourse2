/**
 * Kiểm thử codephrase Croc (src/protocol/croc/codephrase.ts): từ điển EFF, sinh mã 3 từ,
 * phân tích mã 4 từ/legacy, dẫn xuất chỉ số relay và kiểm tra/đóng gói kiểu Codephrase.
 *
 * Hệ thống dưới kiểm thử:
 * - effWords nạp đủ 1296 từ ngắn chính thức của EFF (dùng để sinh mã dễ đọc).
 * - generateCode tạo codephrase 3 từ hợp lệ; codeComponents phân tích room/passphrase theo
 *   định dạng (three-word/four-word/legacy) và từ chối chuỗi quá ngắn (<6 ký tự).
 * - relayIndex ánh xạ codephrase -> chỉ số relay công khai một cách xác định (cùng mã cùng index).
 * - isCodephrase/asCodephrase thực thi ràng buộc định dạng (độ dài >=6, không khoảng trắng,
 *   chỉ ký tự hợp lệ) để chặn đầu vào xấu trước khi dùng làm tên phòng/khóa.
 * - generateOptimizedCodephrase chọn mã khớp chỉ số relay đích trong thời gian ngắn (<50ms),
 *   phục vụ ghép kênh dual-relay (cặp relay Alpha/Beta xác định từ mã).
 *
 * Tổ chức: các test độc lập, chủ yếu đồng bộ hoặc async thuần; test cuối đo hiệu năng.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  asCodephrase,
  codeComponents,
  effWords,
  generateCode,
  generateOptimizedCodephrase,
  isCodephrase,
  relayIndex,
} from "./codephrase.ts";

// Kịch bản: đọc độ dài danh sách từ EFF. Kỳ vọng: đủ 1296 mục (6^4 tổ hợp) để sinh mã an toàn.
test("effWords loads all 1296 official EFF short wordlist entries", () => {
  assert.equal(effWords.length, 1296);
});

// Kịch bản: sinh một codephrase ngẫu nhiên rồi phân tích. Kỳ vọng: định dạng three-word,
// room dài 64 ký tự (băm), passphrase không rỗng.
test("generateCode produces a valid 3-word hyphenated Croc v11 codephrase", async () => {
  // Chuẩn bị: sinh mã mới.
  const code = generateCode();
  // Thực hiện + kiểm tra: phân tích cấu thành mã.
  const parsed = await codeComponents(code);
  assert.equal(parsed.format, "three-word");
  assert.equal(parsed.room.length, 64);
  assert.ok(parsed.passphrase.length > 0);
});

// Kịch bản: phân tích mã 4 từ, mã legacy 4 ký tự + 2 từ, và chuỗi quá ngắn "abc".
// Kỳ vọng: xác định đúng format; 2 từ cuối là passphrase (với 4 từ), phần sau dấu "-" đầu là
// passphrase (với legacy); "abc" bị từ chối vì dưới 6 ký tự.
test("codeComponents parses four-word and legacy codes deterministically", async () => {
  // Bước 1: mã bốn từ -> format "four-word", passphrase là 2 từ cuối.
  const four = await codeComponents("alpha-bravo-charlie-delta");
  assert.equal(four.format, "four-word");
  assert.equal(four.passphrase, "charlie-delta");

  // Bước 2: mã legacy "1234-secret-pass" -> format "legacy", passphrase "secret-pass".
  const legacy = await codeComponents("1234-secret-pass");
  assert.equal(legacy.format, "legacy");
  assert.equal(legacy.passphrase, "secret-pass");

  // Bước 3: chuỗi quá ngắn bị từ chối kèm thông báo lỗi.
  await assert.rejects(() => codeComponents("abc"), /at least 6 characters/);
});

// Kịch bản: gọi relayIndex hai lần cùng mã với 4 relay. Kỳ vọng: kết quả giống nhau và nằm
// trong [0, 4). Tính xác định đảm bảo cả hai đầu tính ra cùng relay mà không cần trao đổi.
test("relayIndex maps a codephrase deterministically to a valid public relay index", async () => {
  const first = await relayIndex("acid-acorn-acre", 4);
  const second = await relayIndex("acid-acorn-acre", 4);
  assert.equal(first, second);
  assert.ok(first >= 0 && first < 4);
});

// Kịch bản: kiểm tra nhiều chuỗi hợp lệ và không hợp lệ (quá ngắn, khoảng trắng, ký tự đặc biệt,
// null/undefined/số/object). Kỳ vọng: chỉ codephrase đúng định dạng trả true; còn lại false.
// Đây là hàng rào chặn đầu vào rác/độc hại trước khi dùng làm khóa hoặc tên phòng.
test("isCodephrase validates valid codephrases and rejects malformed inputs", () => {
  // Bước 1: các mã hợp lệ (3 từ, 4 từ, legacy, mã failover có số).
  assert.equal(isCodephrase("acid-acorn-acre"), true);
  assert.equal(isCodephrase("alpha-bravo-charlie-delta"), true);
  assert.equal(isCodephrase("1234-secret-pass"), true);
  assert.equal(isCodephrase("crocflow-failover-test-99"), true);
  // Bước 2: đầu vào không hợp lệ (quá ngắn, rỗng, có khoảng trắng/ký tự lạ, không phải chuỗi).
  assert.equal(isCodephrase("abc"), false); // too short (< 6 chars)
  assert.equal(isCodephrase("   "), false);
  assert.equal(isCodephrase("hello world"), false); // contains space
  assert.equal(isCodephrase("code$phrase!"), false); // invalid characters
  assert.equal(isCodephrase(null), false);
  assert.equal(isCodephrase(undefined), false);
  assert.equal(isCodephrase(123456), false);
  assert.equal(isCodephrase({}), false);
});

// Kịch bản: ép kiểu một chuỗi hợp lệ và hai chuỗi không hợp lệ thành Codephrase.
// Kỳ vọng: chuỗi hợp lệ trả lại chính nó (branded type); chuỗi sai ném lỗi "Invalid codephrase"
// để lập trình viên không vô tình truyền chuỗi chưa kiểm tra vào logic giao thức.
test("asCodephrase returns branded Codephrase or throws on invalid input", () => {
  // Bước 1: đầu vào hợp lệ trả về nguyên giá trị.
  const code = asCodephrase("acid-acorn-acre");
  assert.equal(code, "acid-acorn-acre");
  // Bước 2: đầu vào sai bị từ chối bằng exception.
  assert.throws(() => asCodephrase("short"), /Invalid codephrase/);
  assert.throws(() => asCodephrase("has space here"), /Invalid codephrase/);
});

// Kịch bản: sinh mã tối ưu cho từng chỉ số đích 0..3 với 4 relay và đo tổng thời gian.
// Kỳ vọng: mỗi mã hợp lệ, relayIndex(phần mã) trả đúng chỉ số đích, và tổng thời gian < 50ms
// để không gây khựng giao diện khi chọn relay phù hợp.
test("generateOptimizedCodephrase returns valid codephrase matching target index for 0, 1, 2, 3 under 50ms", async () => {
  // Chuẩn bị: bắt đầu đo thời gian.
  const started = performance.now();
  for (let target = 0; target < 4; target++) {
    // Thực hiện: sinh mã nhắm đích target và xác nhận ánh xạ ngược lại đúng target.
    const phrase = await generateOptimizedCodephrase(target, 4);
    assert.equal(isCodephrase(phrase), true);
    const mapped = await relayIndex(phrase, 4);
    assert.equal(mapped, target);
  }
  // Kiểm tra: hiệu năng tổng nằm dưới ngưỡng 50ms.
  const totalMs = performance.now() - started;
  assert.ok(totalMs < 50, `Expected total runtime < 50ms, took ${totalMs.toFixed(2)}ms`);
});
