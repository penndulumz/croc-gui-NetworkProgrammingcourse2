/**
 * Kiểm thử tính toán và hiển thị số liệu truyền file (src/lib/metrics.ts).
 *
 * Hệ thống dưới kiểm thử:
 * - formatSpeed/formatEta: định dạng tốc độ B/s -> KB/MB/GB và thời gian còn lại thành chuỗi
 *   tiếng Việt dễ đọc; xử lý giá trị âm, null (đang tính), trạng thái tạm dừng.
 * - RollingMetricsTracker: cửa sổ trượt theo thời gian để tính tốc độ và ETA, loại mẫu cũ
 *   ngoài cửa sổ, phát hiện treo (stall) khi không có tiến triển quá ngưỡng, và xử lý hoàn tất.
 * - calculateFileProgress/calculateManifestFileProgress: suy ra tiến độ từng file từ vị trí
 *   hiện tại (truyền tuần tự) hoặc từ tập chunk đã nhận (manifest).
 *
 * Tổ chức: các test hàm thuần định dạng trước, sau đó tracker với đồng hồ giả (now tiêm vào)
 * để kết quả xác định không phụ thuộc thời gian thật, cuối cùng là tiến độ file và kiểm tra export hook.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  RollingMetricsTracker,
  formatSpeed,
  formatEta,
  calculateFileProgress,
  calculateManifestFileProgress,
  useRollingMetrics,
} from "./metrics.ts";

// Kịch bản: các mức tốc độ từ 0, âm, B/s tới GB/s. Kỳ vọng: 0/âm quy về "0 B/s",
// chia theo cơ số 1024 với tối đa 2 chữ số thập phân và đơn vị tương ứng.
test("formatSpeed formats bytes per second into clean human units", () => {
  assert.equal(formatSpeed(0), "0 B/s");
  assert.equal(formatSpeed(-100), "0 B/s");
  assert.equal(formatSpeed(500), "500 B/s");
  assert.equal(formatSpeed(1024), "1 KB/s");
  assert.equal(formatSpeed(350 * 1024), "350 KB/s");
  assert.equal(formatSpeed(2.4 * 1024 * 1024), "2.4 MB/s");
  assert.equal(formatSpeed(10.5 * 1024 * 1024), "10.5 MB/s");
  assert.equal(formatSpeed(1.25 * 1024 * 1024 * 1024), "1.25 GB/s");
});

// Kịch bản: ETA null, ETA khi đang tạm dừng, và các mốc giây/phút/giờ.
// Kỳ vọng: null -> "Đang tính..." (hoặc "Tạm dừng" nếu đang paused); các mốc còn lại
// định dạng gọn "45s", "1m 15s", "1h 1m 15s", làm tròn giây.
test("formatEta formats remaining seconds into natural time expressions", () => {
  assert.equal(formatEta(null), "Đang tính...");
  assert.equal(formatEta(null, false), "Đang tính...");
  assert.equal(formatEta(null, true), "Tạm dừng");
  assert.equal(formatEta(45, true), "Tạm dừng");
  assert.equal(formatEta(0), "0s");
  assert.equal(formatEta(45), "45s");
  assert.equal(formatEta(75), "1m 15s");
  assert.equal(formatEta(120), "2m 0s");
  assert.equal(formatEta(3600), "1h 0m 0s");
  assert.equal(formatEta(3675), "1h 1m 15s");
});

// Kịch bản: mô phỏng đồng hồ nhảy qua 3 mốc (0, 1000, 3000 byte) với cửa sổ 3s.
// Kỳ vọng: mẫu đầu tiên tốc độ 0/ETA null; t=2000 tốc độ 1000 B/s, ETA 9s; t=3000
// tốc độ trung bình cửa sổ 1500 B/s, ETA 5s (tính từ delta/elapsed thực, không phải tức thời).
test("RollingMetricsTracker calculates speed accurately over time", () => {
  // Chuẩn bị: đồng hồ giả bắt đầu tại 1000ms; cấu hình cửa sổ 3s, ngưỡng treo 2s.
  let currentTime = 1000;
  const tracker = new RollingMetricsTracker({
    windowDurationMs: 3000,
    stallThresholdMs: 2000,
    now: () => currentTime,
  });

  // t = 1000: initial sample
  // Bước 1: mẫu đầu tiên chưa có mốc so sánh -> tốc độ 0, ETA null, chưa treo.
  const snap1 = tracker.update(0, 10000);
  assert.equal(snap1.speedBps, 0);
  assert.equal(snap1.etaSeconds, null);
  assert.equal(snap1.isStalled, false);

  // t = 2000: 1000 bytes in 1 second
  // Bước 2: sau 1s đã truyền 1000 byte -> tốc độ 1000 B/s, còn 9000 byte -> 9s.
  currentTime = 2000;
  const snap2 = tracker.update(1000, 10000);
  assert.equal(snap2.speedBps, 1000);
  // remaining: 9000 bytes / 1000 Bps = 9s
  assert.equal(snap2.etaSeconds, 9);
  assert.equal(snap2.isStalled, false);

  // t = 3000: transferred 3000 bytes total (2000 bytes in 2 seconds)
  // Bước 3: cửa sổ [1000,3000] có delta 3000 byte / 2s -> 1500 B/s, còn 7000 -> ~5s.
  currentTime = 3000;
  const snap3 = tracker.update(3000, 10000);
  // In window [1000, 3000]: delta = 3000 bytes over 2s -> 1500 B/s
  assert.equal(snap3.speedBps, 1500);
  // remaining: 7000 / 1500 ~= 5s
  assert.equal(snap3.etaSeconds, 5);
  assert.equal(snap3.isStalled, false);
});

// Kịch bản: mẫu cũ ở t=1000 nằm ngoài cửa sổ khi tới t=5000 (cutoff 2000).
// Kỳ vọng: mẫu cũ bị loại, chỉ tính trên các mẫu trong cửa sổ -> tốc độ ~1667 B/s, ETA 2s.
// Vì sao quan trọng: nếu giữ mẫu cũ, tốc độ sẽ bị kéo lùi sai khi mạng tăng tốc.
test("RollingMetricsTracker discards samples older than window duration", () => {
  // Chuẩn bị: đồng hồ giả, cửa sổ 3s, ngưỡng treo 2.5s.
  let currentTime = 1000;
  const tracker = new RollingMetricsTracker({
    windowDurationMs: 3000,
    stallThresholdMs: 2500,
    now: () => currentTime,
  });

  // t = 1000: 0 bytes
  // Bước 1: ghi nhận các mẫu tiến độ tại t=1000, 2000, 3000.
  tracker.update(0, 10000);

  // t = 2000: 1000 bytes
  currentTime = 2000;
  tracker.update(1000, 10000);

  // t = 3000: 3000 bytes
  currentTime = 3000;
  tracker.update(3000, 10000);

  // t = 5000: 6000 bytes
  // Bước 2: tại t=5000, cutoff = 2000 nên mẫu t=1000 bị loại; kiểm tra tốc độ/ETA.
  // Cutoff is 5000 - 3000 = 2000.
  // Sample at t=1000 (0 bytes) is discarded!
  // Remaining samples: t=2000 (1000 bytes), t=3000 (3000 bytes), t=5000 (6000 bytes).
  // Window duration = 5000 - 2000 = 3000ms = 3s.
  // Delta bytes = 6000 - 1000 = 5000 bytes.
  // Speed = 5000 / 3 = 1666.67 B/s.
  currentTime = 5000;
  const snap = tracker.update(6000, 10000);
  assert.equal(Math.round(snap.speedBps), 1667);
  // remaining = 4000 / 1666.67 = 2.4s -> rounded to 2s
  assert.equal(snap.etaSeconds, 2);
});

// Kịch bản: tiến độ đứng yên 1000ms (dưới ngưỡng), rồi 2500ms (trên ngưỡng), sau đó tiếp tục.
// Kỳ vọng: chưa treo khi dưới ngưỡng; treo khi vượt ngưỡng -> tốc độ 0, ETA null, nhãn "Tạm dừng";
// khi có dữ liệu mới thì hết treo và tốc độ dương trở lại.
test("RollingMetricsTracker handles zero-speed stalls gracefully", () => {
  // Chuẩn bị: đồng hồ giả, ngưỡng treo 2000ms.
  let currentTime = 1000;
  const tracker = new RollingMetricsTracker({
    windowDurationMs: 3000,
    stallThresholdMs: 2000,
    now: () => currentTime,
  });

  // Bước 1: giai đoạn tăng tốc bình thường (2000 byte/1s -> 2000 B/s).
  tracker.update(0, 10000);
  currentTime = 2000;
  const snapActive = tracker.update(2000, 10000);
  assert.equal(snapActive.isStalled, false);
  assert.equal(snapActive.speedBps, 2000);

  // Progress freezes for 1000ms (< stallThreshold 2000ms)
  // Bước 2: đứng yên 1000ms < 2000ms -> chưa coi là treo.
  currentTime = 3000;
  const snapPausing = tracker.update(2000, 10000);
  assert.equal(snapPausing.isStalled, false);

  // Progress freezes for 2500ms since last progress (> stallThreshold 2000ms)
  // Bước 3: đứng yên 2500ms kể từ lần tiến độ cuối (> ngưỡng) -> báo treo, tốc độ 0, ETA null.
  currentTime = 4500;
  const snapStalled = tracker.update(2000, 10000);
  assert.equal(snapStalled.isStalled, true);
  assert.equal(snapStalled.speedBps, 0);
  assert.equal(snapStalled.etaSeconds, null);
  assert.equal(formatEta(snapStalled.etaSeconds, snapStalled.isStalled), "Tạm dừng");

  // Transfer resumes
  // Bước 4: có thêm 2000 byte -> hết treo và tốc độ > 0.
  currentTime = 5000;
  const snapResumed = tracker.update(4000, 10000);
  assert.equal(snapResumed.isStalled, false);
  assert.equal(snapResumed.speedBps > 0, true);
});

// Kịch bản: đã truyền đủ tổng byte. Kỳ vọng: không treo, ETA = 0 và hiển thị "0s".
test("RollingMetricsTracker handles transfer completion", () => {
  // Chuẩn bị: mốc ban đầu 0/5000 byte, sau đó hoàn tất 5000/5000.
  let currentTime = 1000;
  const tracker = new RollingMetricsTracker({ now: () => currentTime });
  tracker.update(0, 5000);

  currentTime = 2000;
  const snap = tracker.update(5000, 5000);
  assert.equal(snap.isStalled, false);
  assert.equal(snap.etaSeconds, 0);
  assert.equal(formatEta(snap.etaSeconds, snap.isStalled), "0s");
});

// Kịch bản: 3 file kích thước 1000/3000/2000, đang truyền file index 1 được 1500 byte.
// Kỳ vọng: file trước done 100%, file hiện tại transferred=1500 và chưa done, file sau 0.
test("calculateFileProgress derives accurate progress for sequential files", () => {
  const files = [
    { name: "file1.txt", size: 1000 },
    { name: "file2.jpg", size: 3000 },
    { name: "file3.pdf", size: 2000 },
  ];

  // Currently transferring file 1 (index 1), 1500 bytes done
  // Thực hiện: tính tiến độ tại file index 1 với 1500 byte đã truyền.
  const progress = calculateFileProgress(files, 1, 1500);
  assert.equal(progress.length, 3);

  // File 0 must be done
  // Kiểm tra: file 0 hoàn tất.
  assert.equal(progress[0].name, "file1.txt");
  assert.equal(progress[0].transferred, 1000);
  assert.equal(progress[0].done, true);

  // File 1 is partially done
  // Kiểm tra: file 1 đang truyền dở, transferred đúng 1500.
  assert.equal(progress[1].name, "file2.jpg");
  assert.equal(progress[1].transferred, 1500);
  assert.equal(progress[1].done, false);

  // File 2 is not started
  // Kiểm tra: file 2 chưa bắt đầu.
  assert.equal(progress[2].name, "file3.pdf");
  assert.equal(progress[2].transferred, 0);
  assert.equal(progress[2].done, false);
});

// Kịch bản: manifest gồm 2 file chia thành 3 chunk toàn cục; chunk 0,1 đã nhận, chunk 2 chưa.
// Kỳ vọng: file 0 nhận đủ (200/200, done=true); file 1 mới nhận chunk 500 byte (done=false).
// Cách tính này quan trọng khi chunk đến không theo thứ tự trên dual-relay.
test("calculateManifestFileProgress derives accurate progress from delivered chunks", () => {
  const files = [
    { relativePath: "docs/readme.txt", name: "readme.txt", size: 200 },
    { relativePath: "docs/spec.pdf", name: "spec.pdf", size: 1000 },
  ];
  const chunks = [
    { globalIndex: 0, fileIndex: 0, size: 200 },
    { globalIndex: 1, fileIndex: 1, size: 500 },
    { globalIndex: 2, fileIndex: 1, size: 500 },
  ];

  // Chunks 0 and 1 are delivered, chunk 2 is pending
  // Thực hiện: tập chunk đã nhận chỉ gồm 0 và 1.
  const completed = new Set([0, 1]);
  const progress = calculateManifestFileProgress(files, chunks, completed);

  // Kiểm tra: tiến độ từng file phản ánh đúng các chunk đã hoàn tất.
  assert.equal(progress.length, 2);
  assert.equal(progress[0].name, "docs/readme.txt");
  assert.equal(progress[0].transferred, 200);
  assert.equal(progress[0].done, true);

  assert.equal(progress[1].name, "docs/spec.pdf");
  assert.equal(progress[1].transferred, 500);
  assert.equal(progress[1].done, false);
});

// Kịch bản: kiểm tra hook React useRollingMetrics được export. Kỳ vọng: là function
// (đảm bảo không bị xóa nhầm hoặc export sai khi refactor module).
test("useRollingMetrics is exported and defined as a hook function", () => {
  assert.equal(typeof useRollingMetrics, "function");
});
