/**
 * Kiểm thử manifest thư mục và kế hoạch resume (src/protocol/enhanced/manifest.ts).
 *
 * Hệ thống dưới kiểm thử:
 * - sanitizeRelativePath chuẩn hóa đường dẫn tương đối (đổi "\" thành "/", bỏ "./") đồng thời
 *   chặn path traversal (".."), đường dẫn tuyệt đối (POSIX/Windows ổ đĩa) và ký tự điều khiển
 *   nhằm ngăn ghi đè file ngoài thư mục đích ở phía nhận.
 * - buildFolderManifest chia mỗi file thành các chunk kích thước cố định, băm SHA-256 từng
 *   chunk và đánh số toàn cục để truyền song song/failover.
 * - computeResumePlan đối chiếu manifest mới với cache chunk đã xác minh (khóa theo path +
 *   index + sha256) và danh sách file đã biết để bỏ qua chunk cũ, phát hiện file mới thêm
 *   sau khi mất kết nối, và tính byte còn lại.
 *
 * Tổ chức: 3 test độc lập bao quát bảo mật đường dẫn, chia chunk/băm, và resume + file mới.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFolderManifest,
  computeResumePlan,
  makeChunkCacheKey,
  sanitizeRelativePath,
} from "./manifest.ts";

// Kịch bản: đường dẫn an toàn (nested, dấu "\" kiểu Windows, tiền tố "./") và các đường dẫn
// nguy hiểm ("../", "docs/../../", "/etc/passwd", "C:/Windows/...", ký tự NUL).
// Kỳ vọng: đường dẫn an toàn được chuẩn hóa, còn lại ném lỗi tương ứng.
test("sanitizeRelativePath accepts safe nested folder paths and rejects traversal/absolute/control paths", () => {
  // Bước 1: chuẩn hóa các đường dẫn hợp lệ sang dạng "/" và bỏ "./".
  assert.equal(sanitizeRelativePath("project/src/main.ts"), "project/src/main.ts");
  assert.equal(sanitizeRelativePath("docs\\week1\\report.pdf"), "docs/week1/report.pdf");
  assert.equal(sanitizeRelativePath("./notes/readme.md"), "notes/readme.md");

  // Bước 2: chặn traversal và đường dẫn tuyệt đối (POSIX + ổ đĩa Windows).
  assert.throws(() => sanitizeRelativePath("../secret.txt"), /path traversal/i);
  assert.throws(() => sanitizeRelativePath("docs/../../etc/passwd"), /path traversal/i);
  assert.throws(() => sanitizeRelativePath("/etc/passwd"), /tuyệt đối/i);
  assert.throws(() => sanitizeRelativePath("C:/Windows/win.ini"), /tuyệt đối/i);
  // Bước 3: chặn ký tự điều khiển (NUL) có thể cắt chuỗi tên file ở tầng hệ điều hành.
  assert.throws(() => sanitizeRelativePath("bad\x00name.txt"), /ký tự điều khiển/i);
});

// Kịch bản: hai file kích thước 5000 và 1200 byte, chunkSize 2048.
// Kỳ vọng: 4 chunk tổng (3 + 1), tổng byte 6200, mỗi chunk có sha256 64 ký tự hex,
// chunk cuối của file A có kích thước phần dư 5000 - 4096 = 904 byte.
test("buildFolderManifest splits files into indexed SHA-256 chunks accurately", async () => {
  // Chuẩn bị: dữ liệu file A/B điền giá trị cố định.
  const fileA = new Uint8Array(5000).fill(65); // 'A'
  const fileB = new Uint8Array(1200).fill(66); // 'B'

  // Thực hiện: dựng manifest với kích thước chunk 2048.
  const manifest = await buildFolderManifest(
    [
      { relativePath: "lab/fileA.bin", name: "fileA.bin", size: fileA.byteLength, bytes: fileA },
      { relativePath: "lab/sub/fileB.bin", name: "fileB.bin", size: fileB.byteLength, bytes: fileB },
    ],
    2048,
  );

  // Kiểm tra: số file/chunk/byte và hash/chunk cuối đúng.
  assert.equal(manifest.totalFiles, 2);
  assert.equal(manifest.totalBytes, 6200);
  // fileA = ceil(5000/2048) = 3 chunks; fileB = ceil(1200/2048) = 1 chunk => 4 chunks total
  assert.equal(manifest.totalChunks, 4);
  assert.equal(manifest.chunks[0].sha256.length, 64);
  assert.equal(manifest.chunks[2].size, 5000 - 4096);
});

// Kịch bản: sau khi mất kết nối, phía nhận đã cache 3 chunk đầu; người gửi thêm file mới
// "extra-from-lecturer.txt" rồi dựng lại manifest. Kỳ vọng: 3 chunk cache được bỏ qua,
// chỉ còn 3 chunk thiếu (chunk 1 của part2 + 2 chunk file mới), phát hiện đúng file mới,
// và tổng byte bỏ qua/còn lại chính xác.
test("computeResumePlan skips already verified chunks and detects newly added files after disconnect", async () => {
  // Chuẩn bị: hai file gốc (4096 và 3000 byte), chunk 2048.
  const chunkSize = 2048;
  const file1 = new Uint8Array(4096).fill(1);
  const file2 = new Uint8Array(3000).fill(2);

  // Initial folder manifest before network drop
  // Bước 1: dựng manifest ban đầu trước khi rớt mạng.
  const initialManifest = await buildFolderManifest(
    [
      { relativePath: "course/part1.dat", name: "part1.dat", size: file1.byteLength, bytes: file1 },
      { relativePath: "course/part2.dat", name: "part2.dat", size: file2.byteLength, bytes: file2 },
    ],
    chunkSize,
  );

  // Receiver already verified all chunks of part1.dat and chunk 0 of part2.dat before disconnect
  // Bước 2: mô phỏng cache phía nhận đã xác minh 3 chunk đầu (2 chunk part1 + chunk 0 part2).
  const cachedKeys = new Set<string>([
    makeChunkCacheKey(initialManifest.chunks[0].filePath, initialManifest.chunks[0].chunkIndexInFile, initialManifest.chunks[0].sha256),
    makeChunkCacheKey(initialManifest.chunks[1].filePath, initialManifest.chunks[1].chunkIndexInFile, initialManifest.chunks[1].sha256),
    makeChunkCacheKey(initialManifest.chunks[2].filePath, initialManifest.chunks[2].chunkIndexInFile, initialManifest.chunks[2].sha256),
  ]);
  // Danh sách file đã biết trước khi mất kết nối (để nhận diện file mới).
  const knownFiles = new Set(initialManifest.files.map((f) => f.relativePath));

  // Lecturer adds a brand-new file into the folder while disconnected!
  // Bước 3: thêm file mới vào thư mục trong lúc mất kết nối rồi dựng manifest mới.
  const addedFile = new Uint8Array(2500).fill(9);
  const updatedManifest = await buildFolderManifest(
    [
      { relativePath: "course/part1.dat", name: "part1.dat", size: file1.byteLength, bytes: file1 },
      { relativePath: "course/part2.dat", name: "part2.dat", size: file2.byteLength, bytes: file2 },
      { relativePath: "course/extra-from-lecturer.txt", name: "extra-from-lecturer.txt", size: addedFile.byteLength, bytes: addedFile },
    ],
    chunkSize,
  );

  // Bước 4: tính kế hoạch resume và kiểm tra các tập chunk/byte/file mới.
  const plan = computeResumePlan(updatedManifest, cachedKeys, knownFiles);

  assert.equal(plan.skippedChunks.length, 3);
  // Missing: chunk 1 of part2.dat + 2 chunks of extra-from-lecturer.txt = 3 chunks
  assert.equal(plan.missingChunks.length, 3);
  assert.deepEqual(plan.newFilePaths, ["course/extra-from-lecturer.txt"]);
  assert.equal(plan.bytesSkipped, 4096 + 2048);
  assert.equal(plan.bytesRemaining, (3000 - 2048) + 2500);
});
