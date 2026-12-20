/**
 * Kiểm thử bộ lập lịch hai kênh relay (src/protocol/enhanced/dual-relay-scheduler.ts).
 *
 * Hệ thống dưới kiểm thử: DualRelayScheduler phân công chunk theo chỉ số toàn cục cho hai
 * kênh Alpha (chunk chẵn) và Beta (chunk lẻ) để tăng thông lượng; theo dõi chunk đang bay
 * (in-flight) và đã giao; khi một kênh chết, các chunk còn lại và đang bay của kênh đó phải
 * được định tuyến lại sang kênh sống để không mất dữ liệu (failover); markRemainingDelivered
 * dùng khi kết thúc đuôi để đồng bộ trạng thái hoàn tất.
 *
 * Tổ chức: 4 test độc lập dựng scheduler mới cho danh sách chunk [0..5] (hoặc [0..3]):
 * phân công bình thường, failover Alpha, failover Beta, và chốt phần còn lại.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DualRelayScheduler } from "./dual-relay-scheduler.ts";

// Kịch bản: rút hết chunk qua Alpha rồi Beta, đánh dấu đã giao từng cái.
// Kỳ vọng: Alpha nhận [0,2,4], Beta nhận [1,3,5]; hoàn tất; mỗi kênh giao 3; không có reroute.
test("DualRelayScheduler strictly assigns even chunks to Alpha and odd chunks to Beta", () => {
  // Chuẩn bị: scheduler cho 6 chunk, bật dual-relay.
  const scheduler = new DualRelayScheduler([0, 1, 2, 3, 4, 5], true);

  const alphaAssigned: number[] = [];
  const betaAssigned: number[] = [];

  // Bước 1: vét toàn bộ chunk được giao cho Alpha, ghi lại và đánh dấu đã giao.
  for (;;) {
    const a = scheduler.nextForLane("alpha");
    if (!a) break;
    alphaAssigned.push(a.globalIndex);
    scheduler.markDelivered(a.globalIndex, "alpha");
  }
  // Bước 2: làm tương tự cho Beta.
  for (;;) {
    const b = scheduler.nextForLane("beta");
    if (!b) break;
    betaAssigned.push(b.globalIndex);
    scheduler.markDelivered(b.globalIndex, "beta");
  }

  // Kiểm tra: phân công chẵn/lẻ đúng và mọi chunk đã xong.
  assert.deepEqual(alphaAssigned, [0, 2, 4]);
  assert.deepEqual(betaAssigned, [1, 3, 5]);
  assert.equal(scheduler.isComplete(), true);
  const snap = scheduler.getSnapshot();
  assert.equal(snap.alphaDelivered, 3);
  assert.equal(snap.betaDelivered, 3);
  assert.equal(snap.failoverReroutedCount, 0);
});

// Kịch bản: giao chunk 0 xong, chunk 2 đang bay trên Alpha, chunk 1 xong trên Beta,
// sau đó Alpha chết. Kỳ vọng: cả chunk đang bay (2) lẫn chunk chẵn chờ (4) được reroute
// sang Beta; Alpha không trả chunk nữa; Beta giao nốt [2,3,4,5]; hoàn tất.
test("DualRelayScheduler reroutes remaining and in-flight even chunks to Beta on Alpha failover", () => {
  // Chuẩn bị: scheduler 6 chunk.
  const scheduler = new DualRelayScheduler([0, 1, 2, 3, 4, 5], true);

  // Deliver chunk 0 on Alpha and start chunk 2 in-flight on Alpha
  // Bước 1: hoàn tất chunk 0, rút chunk 2 (đang bay) trên Alpha.
  const c0 = scheduler.nextForLane("alpha");
  assert.equal(c0?.globalIndex, 0);
  scheduler.markDelivered(0, "alpha");

  const c2InFlight = scheduler.nextForLane("alpha");
  assert.equal(c2InFlight?.globalIndex, 2);

  // Deliver chunk 1 on Beta
  // Bước 2: hoàn tất chunk 1 trên Beta.
  const c1 = scheduler.nextForLane("beta");
  assert.equal(c1?.globalIndex, 1);
  scheduler.markDelivered(1, "beta");

  // Relay Alpha drops! Both in-flight chunk 2 and pending chunk 4 must failover to Beta
  // Bước 3: kích failover Alpha -> trả về danh sách chunk được định tuyến lại [2, 4].
  const rerouted = scheduler.triggerAlphaFailover();
  assert.deepEqual(rerouted, [2, 4]);
  assert.equal(scheduler.nextForLane("alpha"), null);

  // Relay Beta drains all remaining chunks (2, 3, 4, 5)
  // Bước 4: Beta rút và giao nốt mọi chunk còn lại (không phân biệt chẵn/lẻ nữa).
  const betaDeliveredRest: number[] = [];
  for (;;) {
    const next = scheduler.nextForLane("beta");
    if (!next) break;
    betaDeliveredRest.push(next.globalIndex);
    scheduler.markDelivered(next.globalIndex, "beta");
  }

  // Kiểm tra: tập chunk Beta giao đủ {2,3,4,5}, scheduler hoàn tất, thống kê chính xác.
  assert.deepEqual(betaDeliveredRest.sort((a, b) => a - b), [2, 3, 4, 5]);
  assert.equal(scheduler.isComplete(), true);

  const snap = scheduler.getSnapshot();
  assert.equal(snap.alphaAlive, false);
  assert.equal(snap.alphaDelivered, 1);
  assert.equal(snap.betaDelivered, 5);
  assert.equal(snap.failoverReroutedCount, 2);
});

// Kịch bản: cả hai kênh đều có chunk đang bay (Alpha: 0; Beta: 1 và 3), giao xong chunk 1,
// sau đó Beta chết. Kỳ vọng: đếm in-flight chính xác (1 và 2 rồi 1), failover Beta reroute
// chunk đang bay 3 và chunk chờ 5 sang Alpha ([3,5]), Beta không còn chunk, Alpha giao nốt.
// Đối xứng với failover Alpha để chắc chắn logic không thiên vị kênh nào.
test("DualRelayScheduler reroutes remaining and in-flight odd chunks to Alpha on Beta failover and tracks in-flight counts", () => {
  // Chuẩn bị: scheduler 6 chunk.
  const scheduler = new DualRelayScheduler([0, 1, 2, 3, 4, 5], true);

  // Bước 1: rút chunk 0 (Alpha), 1 và 3 (Beta); kiểm tra số chunk in-flight từng kênh.
  const c0 = scheduler.nextForLane("alpha");
  const c1 = scheduler.nextForLane("beta");
  const c3 = scheduler.nextForLane("beta");
  assert.equal(c0?.globalIndex, 0);
  assert.equal(c1?.globalIndex, 1);
  assert.equal(c3?.globalIndex, 3);
  assert.equal(scheduler.inFlightCountForLane("alpha"), 1);
  assert.equal(scheduler.inFlightCountForLane("beta"), 2);

  // Bước 2: giao chunk 1 -> in-flight của Beta giảm còn 1.
  scheduler.markDelivered(1, "beta");
  assert.equal(scheduler.inFlightCountForLane("beta"), 1);

  // Relay Beta drops! In-flight chunk 3 and pending chunk 5 must failover to Alpha
  // Bước 3: Beta chết -> chunk 3 và 5 chuyển sang Alpha; Beta không còn in-flight/việc.
  const rerouted = scheduler.triggerBetaFailover();
  assert.deepEqual(rerouted, [3, 5]);
  assert.equal(scheduler.nextForLane("beta"), null);
  assert.equal(scheduler.inFlightCountForLane("beta"), 0);

  // Bước 4: Alpha rút nốt phần còn lại (gồm cả chunk 2, 4 vốn thuộc Alpha và 3,5 vừa reroute)
  // rồi đánh dấu chunk 0 đã giao trước đó.
  const alphaRest: number[] = [];
  for (;;) {
    const next = scheduler.nextForLane("alpha");
    if (!next) break;
    alphaRest.push(next.globalIndex);
    scheduler.markDelivered(next.globalIndex, "alpha");
  }
  scheduler.markDelivered(0, "alpha");

  // Kiểm tra: Alpha giao đủ {2,3,4,5}, hoàn tất, Beta đã chết, đếm reroute = 2.
  assert.deepEqual(alphaRest.sort((a, b) => a - b), [2, 3, 4, 5]);
  assert.equal(scheduler.isComplete(), true);
  const snap = scheduler.getSnapshot();
  assert.equal(snap.betaAlive, false);
  assert.equal(snap.alphaAlive, true);
  assert.equal(snap.failoverReroutedCount, 2);
});

// Kịch bản: 4 chunk, rút 0 (Alpha) và 1 (Beta), giao 0 xong nhưng chưa hoàn tất.
// Kỳ vọng: markRemainingDelivered chốt các chunk còn lại [1,2,3], đánh dấu hoàn tất,
// xóa in-flight của Beta về 0 và thống kê chia đều 2 chunk mỗi kênh.
test("markRemainingDelivered reconciles in-flight/pending chunks cleanly on trailing completion", () => {
  // Chuẩn bị: scheduler 4 chunk, rút chunk 0 và 1; giao chunk 0.
  const scheduler = new DualRelayScheduler([0, 1, 2, 3], true);
  const c0 = scheduler.nextForLane("alpha");
  const c1 = scheduler.nextForLane("beta");
  assert.equal(c0?.globalIndex, 0);
  assert.equal(c1?.globalIndex, 1);

  scheduler.markDelivered(0, "alpha");
  assert.equal(scheduler.isComplete(), false);

  // Thực hiện: chốt toàn bộ chunk còn lại khi luồng kết thúc.
  const finalized = scheduler.markRemainingDelivered();
  // Kiểm tra: đúng các chunk [1,2,3] được chốt; hoàn tất; in-flight Beta = 0; tổng 4 chunk.
  assert.deepEqual(finalized.map((c) => c.globalIndex).sort((a, b) => a - b), [1, 2, 3]);
  assert.equal(scheduler.isComplete(), true);
  assert.equal(scheduler.inFlightCountForLane("beta"), 0);
  const snap = scheduler.getSnapshot();
  assert.equal(snap.deliveredCount, 4);
  assert.equal(snap.alphaDelivered, 2);
  assert.equal(snap.betaDelivered, 2);
});
