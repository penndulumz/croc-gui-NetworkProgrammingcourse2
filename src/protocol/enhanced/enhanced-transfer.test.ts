/**
 * Kiểm thử tích hợp giao thức truyền file nâng cao Enhanced Dual-Relay
 * (src/protocol/enhanced/enhanced-client.ts) qua cả relay nội bộ (/ws-dual) lẫn relay
 * công cộng mô phỏng bằng connector ảo.
 *
 * Hệ thống dưới kiểm thử:
 * - Bắt tay SPAKE2 PAKE mã hóa đầu cuối (E2E) bằng codephrase; từ chối ngay khi hai bên
 *   dùng codephrase khác nhau dù cùng phòng vật lý.
 * - Chia chunk chẵn/lẻ cho hai kênh Alpha/Beta; chịu được mất kết nối/kênh chết ở mọi giai
 *   đoạn: giữa PAKE, khi gửi, khi nhận (receiver-first, sender-first), kênh im lặng (zombie
 *   watchdog), chunk đã gửi nhưng chưa được ack, hoặc chốt trước chunk-ack cuối.
 * - Resume sau đứt kết nối dùng manifest + cache chunk đã xác minh, phát hiện file mới thêm.
 * - Thương lượng chế độ khi một bên bật/tắt dualRelay, và thu hẹp về một kênh khi chỉ có
 *   một relay công cộng hoặc kết nối Alpha thất bại.
 * - Hủy (AbortSignal) phản hồi nhanh khi đang chờ PAKE.
 *
 * Tổ chức: helper ở đầu file (cache bộ nhớ, dữ liệu file mẫu, factory WebSocket, connector
 * Croc ảo). Các test dùng server thật trên cổng động hoặc connector ảo trong bộ nhớ; mỗi test
 * tự dọn tài nguyên trong finally (abort + closeAllConnections + close server).
 * Nhiều test cố tình tiêm lỗi bằng cách bọc onmessage/send của WebSocket để mô phỏng mạng
 * chập chờn một cách xác định.
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { createCrocFlowServer } from "../../../server";
import { LocalDualRelayNode } from "../../../server/local-dual-relay";
import {
  receiveEnhancedTransfer,
  resolvePublicDualRelayPlan,
  sendEnhancedTransfer,
  type ChunkCacheAdapter,
  type WebSocketLike,
} from "./enhanced-client";
import { encodeFrame, FrameDecoder } from "../croc/framing";
import type { CrocSocket } from "../croc/transport";
import { makeChunkCacheKey, type ManifestInputFile } from "./manifest";

// Helper tạo bộ nhớ cache chunk trong RAM: adapter.loadMap trả bản sao Map hiện có,
// adapter.save ghi chunk theo khóa filePath + chunkIndexInFile + sha256 (cùng quy ước cache resume).
function createMemoryCache(): {
  adapter: ChunkCacheAdapter;
  store: Map<string, Uint8Array>;
} {
  const store = new Map<string, Uint8Array>();
  return {
    store,
    adapter: {
      loadMap: async () => new Map(store),
      save: async (params) => {
        const key = makeChunkCacheKey(params.filePath, params.chunkIndexInFile, params.sha256);
        store.set(key, new Uint8Array(params.data));
      },
    },
  };
}

// Helper sinh bộ file mẫu cố định: doc1 (64KB) + doc2 (48KB) = 112KB -> 7 chunk 16KB;
// nếu includeNewFile thì thêm "new-added.bin" (32KB) để mô phỏng file mới thêm khi resume.
// Dữ liệu sinh theo công thức tất định để so sánh từng byte ở phía nhận.
function makeTestFiles(includeNewFile: boolean): ManifestInputFile[] {
  const fill = (seed: number, len: number) => {
    const buf = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) buf[i] = (i * 19 + seed * 7) & 0xff;
    return buf;
  };
  const list: ManifestInputFile[] = [
    {
      relativePath: "project/doc1.bin",
      name: "doc1.bin",
      size: 64 * 1024,
      bytes: fill(1, 64 * 1024),
    },
    {
      relativePath: "project/sub/doc2.bin",
      name: "doc2.bin",
      size: 48 * 1024,
      bytes: fill(2, 48 * 1024),
    },
  ];
  if (includeNewFile) {
    list.push({
      relativePath: "project/new-added.bin",
      name: "new-added.bin",
      size: 32 * 1024,
      bytes: fill(3, 32 * 1024),
    });
  }
  return list;
}

// Factory WebSocket dùng node "ws" nhưng ép về interface WebSocketLike của client (môi trường Node).
const nodeWsFactory = (url: string): WebSocketLike =>
  new WebSocket(url) as unknown as WebSocketLike;

// Kịch bản: truyền thư mục 2 file (7 chunk) qua /ws-dual thật; sau khi giao >=2 chunk thì
// kích hoạt simulateAlphaDisconnect() giữa chừng. Kỳ vọng: dữ liệu nhận được giải mã đúng
// bit-for-bit, ít nhất một chunk chẵn được reroute sang Beta (failover sống).
test("Enhanced Dual-Relay transfer encrypts E2E, splits even/odd chunks, and survives live Alpha failover", async () => {
  // Chuẩn bị: khởi động server hợp nhất trên loopback cổng động, lấy URL /ws-dual.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  assert.ok(server.dualRelayNode instanceof LocalDualRelayNode);
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;

  try {
    // Bước 1: chuẩn bị dữ liệu, cache và cờ điều khiển failover.
    const files = makeTestFiles(false); // 112 KB / 16 KB = 7 chunks (0..6)
    const { adapter } = createMemoryCache();
    let failoverFired = false;
    let handleRef: { simulateAlphaDisconnect: () => void } | null = null;

    // Bước 2: bắt đầu gửi; khi tiến độ đạt >=2 chunk thì ngắt Alpha (chỉ một lần).
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-failover-test-99",
      dualRelay: true,
      chunkSize: 16 * 1024,
      chunkDelayMs: 15,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      emitInspector: false,
      onHandleReady: (h) => {
        handleRef = h;
      },
      onProgress: (p) => {
        if (!failoverFired && p.completedChunks >= 2) {
          failoverFired = true;
          handleRef?.simulateAlphaDisconnect();
        }
      },
    });

    // Chờ 40ms để sender vào phòng trước khi receiver tham gia bắt tay.
    await new Promise((r) => setTimeout(r, 40));

    // Bước 3: bắt đầu nhận với cùng codephrase.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-failover-test-99",
      dualRelay: true,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      cache: adapter,
      emitInspector: false,
    });

    // Bước 4: chờ cả hai hoàn tất và kiểm tra failover + dữ liệu nhận khớp nguồn.
    const [sendRes, recvRes] = await Promise.all([sendPromise, recvPromise]);

    assert.equal(failoverFired, true);
    assert.ok(sendRes.failoverRerouted > 0, "Expected at least one even chunk rerouted to Beta");
    assert.equal(recvRes.files.length, 2);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    // Dọn dẹp: đóng server và giải phóng kết nối.
    await server.close();
  }
});

// Kịch bản: hai giai đoạn. Giai đoạn 1 ngắt sau 3 chunk đã lưu cache; giai đoạn 2 thêm file
// mới, kết nối lại và resume. Kỳ vọng: cache đúng 3 chunk; sender báo resumedChunks=3;
// resumePlan nhận diện file mới; cả 3 file nhận đủ nội dung.
test("Enhanced Folder Manifest Resume skips cached chunks after disconnect and transfers newly added files", async () => {
  // Chuẩn bị: server /ws-dual thật.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  assert.ok(server.dualRelayNode instanceof LocalDualRelayNode);
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;

  try {
    const { adapter, store } = createMemoryCache();
    const stage1Files = makeTestFiles(false);

    // Stage 1: interrupt after 3 verified chunks saved in Resume Cache
    // Giai đoạn 1 - Chuẩn bị: AbortController để dừng sender; sender chạy nền.
    const abortStage1 = new AbortController();
    const s1Send = sendEnhancedTransfer({
      files: stage1Files,
      codephrase: "crocflow-resume-stage-1",
      dualRelay: true,
      chunkSize: 16 * 1024,
      chunkDelayMs: 10,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      emitInspector: false,
      signal: abortStage1.signal,
    }).catch(() => null);

    await new Promise((r) => setTimeout(r, 40));

    // Giai đoạn 1 - Thực hiện: receiver mô phỏng rớt mạng sau 3 chunk (ném lỗi mất kết nối).
    await assert.rejects(
      () =>
        receiveEnhancedTransfer({
          codephrase: "crocflow-resume-stage-1",
          dualRelay: true,
          baseWsUrl,
          wsFactory: nodeWsFactory,
          cache: adapter,
          emitInspector: false,
          stopAfterChunks: 3,
        }),
      /Mô phỏng mất kết nối mạng/,
    );
    // Hủy sender và chờ nó kết thúc sạch.
    abortStage1.abort();
    await s1Send;

    // Giai đoạn 1 - Kiểm tra: đúng 3 chunk đã được xác minh và ghi cache.
    assert.equal(store.size, 3, "Stage 1 should persist exactly 3 verified chunks");

    // Stage 2: add a brand-new file, reconnect, skip the 3 cached chunks
    // Giai đoạn 2 - Chuẩn bị: bộ file có thêm file mới, dùng mã phòng mới.
    const stage2Files = makeTestFiles(true);
    const s2Send = sendEnhancedTransfer({
      files: stage2Files,
      codephrase: "crocflow-resume-stage-2",
      dualRelay: true,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      emitInspector: false,
    });

    await new Promise((r) => setTimeout(r, 40));

    // Giai đoạn 2 - Thực hiện: receiver kết nối lại với cùng cache.
    const s2Recv = receiveEnhancedTransfer({
      codephrase: "crocflow-resume-stage-2",
      dualRelay: true,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      cache: adapter,
      emitInspector: false,
    });

    const [sendRes, recvRes] = await Promise.all([s2Send, s2Recv]);

    // Giai đoạn 2 - Kiểm tra: bỏ qua 3 chunk cũ, nhận diện file mới, nhận đủ 3 file.
    assert.equal(sendRes.resumedChunks, 3);
    assert.ok(recvRes.resumePlan.newFilePaths.includes("project/new-added.bin"));
    assert.equal(recvRes.files.length, 3);
    assert.deepEqual(recvRes.files[2].bytes, stage2Files[2].bytes);
  } finally {
    await server.close();
  }
});

// Kịch bản: receiver vào phòng trước sender 150ms (receiver-first). Kỳ vọng: bắt tay PAKE
// vẫn hoàn tất trong 2s, cả hai kênh Alpha/Beta đều gửi chunk và dữ liệu nhận khớp.
// Vì sao quan trọng: người dùng có thể mở tab nhận trước khi bên gửi bắt đầu; thứ tự không được làm treo.
test("Enhanced Dual-Relay completes when receiver connects BEFORE sender", async () => {
  // Chuẩn bị: server thật, AbortController dùng chung để dọn cả hai bên.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false);
    const { adapter } = createMemoryCache();

    // Receiver joins room 150ms BEFORE sender
    // Bước 1: receiver tham gia trước và chờ trong phòng.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-receiver-first-42",
      dualRelay: true,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
    });
    recvPromise.catch(() => {});

    await new Promise((r) => setTimeout(r, 150));

    // Bước 2: sender vào sau, bắt đầu bắt tay và truyền.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-receiver-first-42",
      dualRelay: true,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      emitInspector: false,
      signal: ac.signal,
    });
    sendPromise.catch(() => {});

    // Bước 3: chờ cả hai với giới hạn 2s để tránh treo nếu handshake kẹt.
    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Receiver-first PAKE handshake timed out")), 2000),
      ),
    ]);

    // Kiểm tra: cả hai kênh đều được dùng và dữ liệu giải mã khớp.
    assert.ok(sendRes.alphaDelivered > 0);
    assert.ok(sendRes.betaDelivered > 0);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    // Dọn dẹp mạnh: abort, đóng mọi kết nối HTTP đang mở, rồi đóng server.
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: sender bật dualRelay, receiver tắt. Kỳ vọng: thương lượng thống nhất dùng một lane
// Alpha (betaDelivered=0, alphaDelivered=7), không treo và dữ liệu nhận đúng.
// Vì sao quan trọng: hai bên có thể cấu hình khác nhau; phải thống nhất trong bắt tay thay vì lệch kênh.
test("Enhanced Dual-Relay negotiates cleanly when Sender enables dualRelay and Receiver disables it", async () => {
  // Chuẩn bị: server thật và bộ file 7 chunk.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false);
    const { adapter } = createMemoryCache();

    // Bước 1: sender bật dualRelay=true khởi động trước.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-mismatch-dual-77",
      dualRelay: true,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      emitInspector: false,
      signal: ac.signal,
    });
    sendPromise.catch(() => {});

    await new Promise((r) => setTimeout(r, 40));

    // Bước 2: receiver tham gia với dualRelay=false.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-mismatch-dual-77",
      dualRelay: false,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
    });
    recvPromise.catch(() => {});

    // Bước 3: chờ cả hai (timeout 2s).
    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Dual-Relay mismatch negotiation timed out")), 2000),
      ),
    ]);

    // Kiểm tra: chỉ dùng Alpha cho cả 7 chunk, dữ liệu khớp.
    assert.equal(sendRes.betaDelivered, 0);
    assert.equal(sendRes.alphaDelivered, 7);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: ngược lại test trước - sender tắt dualRelay, receiver bật. Kỳ vọng: vẫn thống nhất
// một lane Alpha (betaDelivered=0, alphaDelivered=7) và dữ liệu đúng. Kiểm tra tính đối xứng
// của thương lượng dù bên nào khởi động trước.
test("Enhanced Dual-Relay negotiates cleanly when Sender disables dualRelay and Receiver enables it", async () => {
  // Chuẩn bị: server thật và bộ file 7 chunk.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false);
    const { adapter } = createMemoryCache();

    // Bước 1: receiver bật dualRelay=true vào phòng trước.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-mismatch-off-on-88",
      dualRelay: true,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
    });
    recvPromise.catch(() => {});

    await new Promise((r) => setTimeout(r, 40));

    // Bước 2: sender vào với dualRelay=false.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-mismatch-off-on-88",
      dualRelay: false,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      emitInspector: false,
      signal: ac.signal,
    });
    sendPromise.catch(() => {});

    // Bước 3: chờ cả hai (timeout 2s).
    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Dual-Relay OFF/ON mismatch negotiation timed out")), 2000),
      ),
    ]);

    // Kiểm tra: mọi chunk đi qua Alpha, dữ liệu khớp nguồn.
    assert.equal(sendRes.betaDelivered, 0);
    assert.equal(sendRes.alphaDelivered, 7);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: theo dõi WebSocket Beta; sau >=2 chunk thì đóng Beta với mã 4001 (mô phỏng sự cố).
// Kỳ vọng: các chunk lẻ còn lại được reroute sang Alpha (failoverRerouted>0), truyền vẫn hoàn tất
// và dữ liệu nhận khớp bit-for-bit. Kiểm tra failover theo hướng ngược với test đầu.
test("Enhanced Dual-Relay survives live Relay Beta disconnect by failing over odd chunks to Alpha", async () => {
  // Chuẩn bị: server thật, URL /ws-dual, AbortController dùng chung.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false); // 7 chunks (0..6)
    const { adapter } = createMemoryCache();
    let betaSocketRef: WebSocketLike | null = null;
    let betaClosed = false;

    // Bọc factory để bắt lại socket Beta phía sender, nhờ đó có thể chủ động đóng nó.
    const trackingWsFactory = (url: string): WebSocketLike => {
      const ws = nodeWsFactory(url);
      if (url.includes("channel=beta") && url.includes("role=sender")) {
        betaSocketRef = ws;
      }
      return ws;
    };

    // Bước 1: sender chạy nền; khi đã giao >=2 chunk thì đóng Beta một lần.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-beta-failover-88",
      dualRelay: true,
      chunkSize: 16 * 1024,
      chunkDelayMs: 15,
      baseWsUrl,
      wsFactory: trackingWsFactory,
      emitInspector: false,
      signal: ac.signal,
      onProgress: (p) => {
        if (!betaClosed && p.completedChunks >= 2 && betaSocketRef) {
          betaClosed = true;
          betaSocketRef.close(4001, "Simulated Beta outage");
        }
      },
    });
    sendPromise.catch(() => {});

    await new Promise((r) => setTimeout(r, 40));

    // Bước 2: receiver tham gia.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-beta-failover-88",
      dualRelay: true,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
    });
    recvPromise.catch(() => {});

    // Bước 3: chờ kết quả (timeout 2s).
    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Beta failover timed out")), 2000),
      ),
    ]);

    // Kiểm tra: Beta đã đóng, có reroute sang Alpha, dữ liệu đủ và khớp.
    assert.equal(betaClosed, true);
    assert.ok(sendRes.failoverRerouted > 0, "Expected odd chunks rerouted to Alpha");
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: phía receiver chủ động bỏ frame "encrypted" thứ hai trên Alpha (chunk 0) và
// kích hoạt Alpha disconnect ngay sau đó - tức chunk đã gửi đi nhưng chưa được nhận/ack.
// Kỳ vọng: chunk chưa-ack đó được reroute sang Beta (failoverRerouted>=1), không mất dữ liệu.
// Vì sao quan trọng: nếu chỉ reroute chunk chưa gửi, mất gói trên relay chết sẽ làm hỏng cả file.
test("Enhanced Dual-Relay reroutes unacked in-flight chunks when Alpha drops before receiver gets them", async () => {
  // Chuẩn bị: server thật, bộ file 7 chunk.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false); // 7 chunks (0..6)
    const { adapter } = createMemoryCache();
    let droppedChunkOnAlpha = false;
    let handleRef: { simulateAlphaDisconnect: () => void } | null = null;

    // Drop the very first encrypted chunk sent on Alpha on receiver side, then trigger Alpha disconnect
    // Bọc onmessage của receiver Alpha: bỏ qua (không chuyển cho handler) frame "encrypted"
    // thứ hai (sau manifest), rồi hẹn 20ms sau ngắt Alpha phía sender.
    const lossyRecvWsFactory = (url: string): WebSocketLike => {
      const ws = nodeWsFactory(url);
      if (url.includes("channel=alpha") && url.includes("role=receiver")) {
        const protoDesc =
          Object.getOwnPropertyDescriptor(ws, "onmessage") ??
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ws), "onmessage");
        let wrappedHandler: ((ev: { data: unknown }) => void) | null = null;
        let seenEncrypted = 0;
        Object.defineProperty(ws, "onmessage", {
          configurable: true,
          get: () => wrappedHandler,
          set: (fn) => {
            wrappedHandler = (ev: { data: unknown }) => {
              const txt = typeof ev.data === "string" ? ev.data : "";
              if (txt.includes('"type":"encrypted"')) {
                seenEncrypted += 1;
                // Let manifest (1st encrypted frame) pass; drop 2nd encrypted frame (chunk 0) and kill Alpha
                if (seenEncrypted === 2 && !droppedChunkOnAlpha) {
                  droppedChunkOnAlpha = true;
                  setTimeout(() => handleRef?.simulateAlphaDisconnect(), 20);
                  return;
                }
              }
              fn?.(ev);
            };
            protoDesc?.set?.call(ws, wrappedHandler);
          },
        });
      }
      return ws;
    };

    // Bước 1: sender chạy nền, lưu handle để can thiệp disconnect.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-unacked-reroute-55",
      dualRelay: true,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      emitInspector: false,
      signal: ac.signal,
      onHandleReady: (h) => {
        handleRef = h;
      },
    });
    sendPromise.catch(() => {});

    await new Promise((r) => setTimeout(r, 40));

    // Bước 2: receiver dùng factory làm rơi frame.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-unacked-reroute-55",
      dualRelay: true,
      baseWsUrl,
      wsFactory: lossyRecvWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
    });
    recvPromise.catch(() => {});

    // Bước 3: chờ kết quả (timeout 2s nếu chunk không được reroute sẽ báo lỗi rõ ràng).
    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Unacked in-flight chunk was never rerouted")), 2000),
      ),
    ]);

    // Kiểm tra: frame đã bị rơi, có reroute, dữ liệu khớp nguồn.
    assert.equal(droppedChunkOnAlpha, true);
    assert.ok(sendRes.failoverRerouted >= 1);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: phân giải kế hoạch dual-relay công cộng từ cùng codephrase nhiều lần, và với
// danh sách chỉ có 1 relay. Kỳ vọng: kết quả xác định; với >=2 relay thì alpha/beta khác nhau
// và dualRelaySupported=true; với 1 relay thì cả hai cùng index 0, cùng cổng 9009, hỗ trợ=false.
test("resolvePublicDualRelayPlan deterministically assigns distinct Alpha and Beta relays from codephrase", async () => {
  const relays = [
    "1.getcroc.com:9009",
    "2.getcroc.com:9009",
    "3.getcroc.com:9009",
    "4.getcroc.com:9009",
  ];
  const p1 = await resolvePublicDualRelayPlan("4281-mango-solar-river", relays);
  const p2 = await resolvePublicDualRelayPlan("4281-mango-solar-river", relays);
  assert.deepEqual(p1, p2);
  assert.notEqual(p1.alphaIndex, p1.betaIndex);
  assert.equal(p1.dualRelaySupported, true);

  const single = await resolvePublicDualRelayPlan("4281-mango-solar-river", ["custom.relay:9009"]);
  assert.equal(single.alphaIndex, 0);
  assert.equal(single.betaIndex, 0);
  assert.equal(single.alphaPort, "9009");
  assert.equal(single.betaPort, "9009");
  assert.equal(single.dualRelaySupported, false);
});

// Helper connector Croc ảo hoàn toàn trong bộ nhớ: mô phỏng các phòng relay theo khóa
// `${relayIndex}::${room}`, đóng gói/giải mã frame bằng encodeFrame/FrameDecoder thật của
// giao thức Croc, bỏ qua ping (byte 0x01), và ghi lại room đã quay số.
// Nhờ đó test relay công cộng chạy không cần mạng/relay thật mà vẫn kiểm tra đúng framing.
function createVirtualCrocConnector() {
  const rooms = new Map<string, Array<{ pushFrame: (bytes: Uint8Array) => void; close: () => void }>>();
  const dialedRooms: string[] = [];

  // Bước 1: tạo peer ảo cho một phòng, có hàng đợi message và danh sách waiter chờ receive().
  function createVirtualCrocSocket(roomKey: string) {
    const decoder = new FrameDecoder();
    const queue: Uint8Array[] = [];
    const waiters: Array<{ resolve: (v: Uint8Array) => void; reject: (e: Error) => void }> = [];
    let closedErr: Error | null = null;

    const peerObj = {
      pushFrame(chunk: Uint8Array) {
        if (closedErr) return;
        for (const msg of decoder.push(chunk)) {
          if (msg.byteLength === 1 && msg[0] === 1) continue;
          const w = waiters.shift();
          if (w) w.resolve(msg);
          else queue.push(msg);
        }
      },
      close() {
        if (closedErr) return;
        closedErr = new Error("Relay connection closed");
        while (waiters.length > 0) waiters.shift()!.reject(closedErr);
      },
    };

    const list = rooms.get(roomKey) ?? [];
    list.push(peerObj);
    rooms.set(roomKey, list);

    const sock = {
      async send(payload: Uint8Array) {
        if (closedErr) throw closedErr;
        const framed = encodeFrame(payload);
        for (const p of rooms.get(roomKey) ?? []) {
          if (p !== peerObj) p.pushFrame(framed);
        }
      },
      async receive(skipPings = true) {
        for (;;) {
          if (queue.length > 0) {
            const m = queue.shift()!;
            if (skipPings && m.byteLength === 1 && m[0] === 1) continue;
            return m;
          }
          if (closedErr) throw closedErr;
          const m = await new Promise<Uint8Array>((resolve, reject) => waiters.push({ resolve, reject }));
          if (skipPings && m.byteLength === 1 && m[0] === 1) continue;
          return m;
        }
      },
      close() {
        peerObj.close();
      },
    };
    return sock as unknown as CrocSocket;
  }

  // Hàm kết nối giả: ghi room đã dial (kể cả hậu tố -alpha/-beta) và trả socket + banner Croc.
  const fakeConnectRelay = async (
    _settings: unknown,
    room: string,
    _port: string,
    relayIndex: number,
  ) => {
    dialedRooms.push(room);
    const socket = createVirtualCrocSocket(`${relayIndex}::${room}`);
    return { socket, banner: "9009,9010", externalIP: "127.0.0.1" };
  };

  return { fakeConnectRelay, dialedRooms };
}

// Kịch bản: chạy toàn bộ truyền file qua hồ sơ "public" với connector Croc ảo (2 kênh
// relay khác nhau dựa trên codephrase), sau >=2 chunk thì kích hoạt Alpha failover.
// Kỳ vọng: failover reroute > 0 và dữ liệu nhận khớp nguồn - đảm bảo đường ống Croc-framed
// hoạt động tương đương đường WebSocket nội bộ.
test("Enhanced Dual-Relay with relayProfile='public' streams across two Croc-framed relay channels and handles Alpha failover", async () => {
  // Chuẩn bị: connector ảo, dữ liệu mẫu, cache và cấu hình relay công cộng.
  const { fakeConnectRelay } = createVirtualCrocConnector();

  const files = makeTestFiles(false);
  const { adapter } = createMemoryCache();
  const publicSettings = {
    bridgeURL: "ws://unused/ws",
    relayAddresses: ["1.getcroc.com:9009", "2.getcroc.com:9009", "3.getcroc.com:9009", "4.getcroc.com:9009"],
    relayPassword: "pass123",
  };
  // Bước 1: sender chạy nền (chờ 2 chunk rồi ngắt Alpha), sau đó receiver tham gia.
  let handleRef: { simulateAlphaDisconnect: () => void } | null = null;
  let failoverTriggered = false;

  const sendPromise = sendEnhancedTransfer({
    files,
    codephrase: "4281-public-dual-test",
    dualRelay: true,
    relayProfile: "public",
    publicRelaySettings: publicSettings,
    publicConnectRelay: fakeConnectRelay as never,
    chunkSize: 16 * 1024,
    chunkDelayMs: 10,
    emitInspector: false,
    onHandleReady: (h) => {
      handleRef = h;
    },
    onProgress: (p) => {
      if (!failoverTriggered && p.completedChunks >= 2) {
        failoverTriggered = true;
        handleRef?.simulateAlphaDisconnect();
      }
    },
  });

  const recvPromise = receiveEnhancedTransfer({
    codephrase: "4281-public-dual-test",
    dualRelay: true,
    relayProfile: "public",
    publicRelaySettings: publicSettings,
    publicConnectRelay: fakeConnectRelay as never,
    cache: adapter,
    emitInspector: false,
  });

  // Bước 2: chờ cả hai hoàn tất và kiểm tra failover + dữ liệu khớp.
  const [sendRes, recvRes] = await Promise.all([sendPromise, recvPromise]);
  assert.equal(failoverTriggered, true);
  assert.ok(sendRes.failoverRerouted > 0);
  assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
  assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
});

// Kịch bản: receiver vào phòng nhưng không có sender, sau 120ms gọi abort(). Kỳ vọng:
// lời hứa bị từ chối bằng DOMException tên "AbortError" (hủy nhanh, không chờ timeout vô hạn
// trong lúc chờ pake-reply).
test("receiveEnhancedTransfer aborts promptly while waiting for PAKE reply", async () => {
  // Chuẩn bị: server thật, đặt hẹn giờ abort sau 120ms.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const { adapter } = createMemoryCache();
    setTimeout(() => ac.abort(), 120);
    // Thực hiện + kiểm tra: receiveEnhancedTransfer phải ném AbortError.
    await assert.rejects(
      () =>
        receiveEnhancedTransfer({
          codephrase: "crocflow-cancel-mid-pake",
          dualRelay: true,
          baseWsUrl,
          wsFactory: nodeWsFactory,
          cache: adapter,
          emitInspector: false,
          signal: ac.signal,
        }),
      (err: unknown) => err instanceof DOMException && err.name === "AbortError",
    );
  } finally {
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: trì hoãn 150ms mọi frame "encrypted" trên Alpha của sender để gói "complete"
// từ Beta (nhanh hơn) về trước chunk-ack cuối của Alpha. Kỳ vọng: truyền vẫn kết thúc sạch,
// tổng chunk giao = 7, dữ liệu khớp - tránh lỗi chốt sớm khi một kênh đuối hơn kênh kia.
test("Enhanced Dual-Relay finishes cleanly even when Beta is faster and complete overtakes Alpha trailing chunk-ack", async () => {
  // Chuẩn bị: server thật và bộ file 7 chunk.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false); // 7 chunks
    const { adapter } = createMemoryCache();

    // Bọc onmessage của sender Alpha: mỗi frame "encrypted" bị hoãn 150ms trước khi xử lý.
    // Delay all incoming frames on Sender's Alpha channel by 150ms so Beta's `complete` arrives before Alpha's last `chunk-ack`
    const asymmetricSenderWsFactory = (url: string): WebSocketLike => {
      const ws = nodeWsFactory(url);
      if (url.includes("channel=alpha") && url.includes("role=sender")) {
        const protoDesc =
          Object.getOwnPropertyDescriptor(ws, "onmessage") ??
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ws), "onmessage");
        let wrappedHandler: ((ev: { data: unknown }) => void) | null = null;
        Object.defineProperty(ws, "onmessage", {
          configurable: true,
          get: () => wrappedHandler,
          set: (fn) => {
            wrappedHandler = (ev: { data: unknown }) => {
              const txt = typeof ev.data === "string" ? ev.data : "";
              if (txt.includes('"type":"encrypted"')) {
                setTimeout(() => fn?.(ev), 150);
                return;
              }
              fn?.(ev);
            };
            protoDesc?.set?.call(ws, wrappedHandler);
          },
        });
      }
      return ws;
    };

    // Bước 1: sender chạy nền với factory làm trễ Alpha.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-asymmetric-rtt-complete",
      dualRelay: true,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: asymmetricSenderWsFactory,
      emitInspector: false,
      signal: ac.signal,
    });

    await new Promise((r) => setTimeout(r, 40));

    // Bước 2: receiver kết nối bình thường.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-asymmetric-rtt-complete",
      dualRelay: true,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
    });

    // Bước 3: chờ kết quả (timeout 3s) và kiểm tra tổng chunk + dữ liệu.
    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Asymmetric RTT complete race timed out")), 3000),
      ),
    ]);

    assert.equal(sendRes.alphaDelivered + sendRes.betaDelivered, 7);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: hồ sơ "public" nhưng danh sách chỉ có 1 relay (solo.croc.example:9009) dù hai bên
// bật dualRelay. Kỳ vọng: thu hẹp thành một lane Alpha (7 chunk), không hề quay số phòng "-beta",
// betaAlive luôn undefined, dữ liệu khớp. Đảm bảo không cố kết nối relay không tồn tại.
test("Enhanced Dual-Relay with relayProfile='public' and 1 relay narrows to single-lane Alpha without dialing Beta", async () => {
  // Chuẩn bị: connector ảo theo dõi các room đã dial, cấu hình chỉ 1 relay.
  const { fakeConnectRelay, dialedRooms } = createVirtualCrocConnector();
  const files = makeTestFiles(false); // 7 chunks
  const { adapter } = createMemoryCache();
  const singleRelaySettings = {
    bridgeURL: "ws://unused/ws",
    relayAddresses: ["solo.croc.example:9009"],
    relayPassword: "pass123",
  };
  const recvBetaStates: Array<boolean | undefined> = [];

  // Bước 1: sender khởi động trước 20ms.
  const sendPromise = sendEnhancedTransfer({
    files,
    codephrase: "4281-public-single-fallback",
    dualRelay: true,
    relayProfile: "public",
    publicRelaySettings: singleRelaySettings,
    publicConnectRelay: fakeConnectRelay as never,
    chunkSize: 16 * 1024,
    emitInspector: false,
  });

  await new Promise((r) => setTimeout(r, 20));

  // Bước 2: receiver tham gia, ghi lại trạng thái betaAlive qua từng tiến độ.
  const recvPromise = receiveEnhancedTransfer({
    codephrase: "4281-public-single-fallback",
    dualRelay: true,
    relayProfile: "public",
    publicRelaySettings: singleRelaySettings,
    publicConnectRelay: fakeConnectRelay as never,
    cache: adapter,
    emitInspector: false,
    onProgress: (p) => recvBetaStates.push(p.betaAlive),
  });

  // Bước 3: chờ kết quả (timeout 3s) và kiểm tra không dial Beta, mọi chunk qua Alpha.
  const [sendRes, recvRes] = await Promise.race([
    Promise.all([sendPromise, recvPromise]),
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error("1-relay public single-lane fallback timed out")), 3000),
    ),
  ]);

  assert.equal(dialedRooms.some((r) => r.endsWith("-beta")), false);
  assert.equal(sendRes.alphaDelivered, 7);
  assert.equal(sendRes.betaDelivered, 0);
  assert.equal(recvBetaStates.every((v) => v === undefined), true);
  assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
  assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
});

// Kịch bản: kênh Alpha phía sender bị rơi ngay khi gửi frame "pake-" (và tự đóng sau 30ms)
// trong lúc bắt tay. Kỳ vọng: bắt tay PAKE tự chuyển hoàn toàn sang Beta, cả 7 chunk đi Beta,
// alphaDelivered=0, dữ liệu vẫn đúng. Đảm bảo thiết kế dự phòng cả giai đoạn handshake.
test("Enhanced Dual-Relay completes SPAKE2 PAKE over Beta when Alpha closes/stalls during handshake", async () => {
  // Chuẩn bị: server thật + AbortController dùng chung.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false);
    const { adapter } = createMemoryCache();

    // Drop all PAKE/control traffic on Sender's Alpha channel and close Alpha during handshake
    // Bọc send của sender Alpha: chặn frame có "pake-" và đóng socket với mã 4002; thêm
    // hẹn đóng dự phòng sau 30ms để chắc chắn kênh chết dù chưa kịp gửi PAKE.
    const brokenAlphaSenderWsFactory = (url: string): WebSocketLike => {
      const ws = nodeWsFactory(url);
      if (url.includes("channel=alpha") && url.includes("role=sender")) {
        const origSend = ws.send.bind(ws);
        ws.send = (data) => {
          if (typeof data === "string" && data.includes("pake-")) {
            ws.close(4002, "Alpha died during PAKE");
            return;
          }
          origSend(data);
        };
        setTimeout(() => {
          try {
            ws.close(4002, "Alpha died during PAKE");
          } catch {}
        }, 30);
      }
      return ws;
    };

    // Bước 1: receiver vào phòng trước 60ms.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-pake-beta-fallback",
      dualRelay: true,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
    });
    recvPromise.catch(() => {});

    await new Promise((r) => setTimeout(r, 60));

    // Bước 2: sender vào với Alpha bị hỏng trong handshake.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-pake-beta-fallback",
      dualRelay: true,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: brokenAlphaSenderWsFactory,
      emitInspector: false,
      signal: ac.signal,
    });
    sendPromise.catch(() => {});

    // Bước 3: chờ kết quả (timeout 3s) và kiểm tra mọi chunk chạy trên Beta.
    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("PAKE Beta fallback timed out")), 3000),
      ),
    ]);

    assert.equal(sendRes.alphaDelivered, 0);
    assert.equal(sendRes.betaDelivered, 7);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: bỏ hai frame "pake-confirm" đầu tiên trên cả hai kênh phía sender (receiver phải
// gửi lại confirm). Kỳ vọng: droppedConfirmCount=2 (đã tiêm lỗi đủ), retry thành công và
// truyền đủ 7 chunk với dữ liệu khớp. Đảm bảo handshake chịu mất gói ở bước xác nhận.
test("Enhanced Dual-Relay recovers if initial pake-confirm is dropped before reaching Sender", async () => {
  // Chuẩn bị: server thật, bộ file 7 chunk.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false);
    const { adapter } = createMemoryCache();
    let droppedConfirmCount = 0;

    // Drop the very first `pake-confirm` on Sender side (both lanes) to test Receiver's confirm retry
    // Bọc onmessage của cả hai socket sender: bỏ 2 frame pake-confirm đầu tiên.
    const dropFirstConfirmWsFactory = (url: string): WebSocketLike => {
      const ws = nodeWsFactory(url);
      if (url.includes("role=sender")) {
        const protoDesc =
          Object.getOwnPropertyDescriptor(ws, "onmessage") ??
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ws), "onmessage");
        let wrappedHandler: ((ev: { data: unknown }) => void) | null = null;
        Object.defineProperty(ws, "onmessage", {
          configurable: true,
          get: () => wrappedHandler,
          set: (fn) => {
            wrappedHandler = (ev: { data: unknown }) => {
              const txt = typeof ev.data === "string" ? ev.data : "";
              if (txt.includes('"type":"pake-confirm"') && droppedConfirmCount < 2) {
                droppedConfirmCount += 1;
                return;
              }
              fn?.(ev);
            };
            protoDesc?.set?.call(ws, wrappedHandler);
          },
        });
      }
      return ws;
    };

    // Bước 1: sender chạy nền với factory bỏ confirm.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-confirm-retry-11",
      dualRelay: true,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: dropFirstConfirmWsFactory,
      emitInspector: false,
      signal: ac.signal,
    });

    await new Promise((r) => setTimeout(r, 30));

    // Bước 2: receiver vào sau 30ms, sẽ gửi lại confirm khi không thấy phản hồi.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-confirm-retry-11",
      dualRelay: true,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
    });

    // Bước 3: chờ kết quả (timeout 3s) và kiểm tra đã bỏ đúng 2 confirm + truyền đủ dữ liệu.
    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("pake-confirm retry timed out")), 3000),
      ),
    ]);

    assert.equal(droppedConfirmCount, 2);
    assert.equal(sendRes.alphaDelivered + sendRes.betaDelivered, 7);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: ép cả sender và receiver vào cùng một room vật lý nhưng dùng codephrase khác
// (sender-secret-alpha vs receiver-wrong-beta). Kỳ vọng: receiver bị từ chối ngay với lỗi
// "Mã bí mật không khớp" nhờ xác thực SPAKE2. Vì sao quan trọng: nếu không xác thực, kẻ lạ
// cùng phòng có thể chặn/đọc dữ liệu; PAKE phát hiện khóa sai trước khi mở khóa dữ liệu.
test("Enhanced SPAKE2 PAKE rejects mismatched codephrase in the same room immediately", async () => {
  // Chuẩn bị: server thật, bộ file 7 chunk.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false);
    const { adapter } = createMemoryCache();

    // Force both peers into the same physical room while holding different codephrases
    // Factory ghi đè tham số room để tạo va chạm phòng có chủ đích.
    const sharedRoomWsFactory = (url: string): WebSocketLike => {
      const parsed = new URL(url);
      parsed.searchParams.set("room", "cf-forced-collision-room");
      return nodeWsFactory(parsed.toString());
    };

    // Bước 1: sender vào phòng với codephrase đúng.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "sender-secret-alpha",
      dualRelay: false,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: sharedRoomWsFactory,
      emitInspector: false,
      signal: ac.signal,
    });

    await new Promise((r) => setTimeout(r, 30));

    // Bước 2: receiver vào cùng phòng nhưng codephrase sai -> phải ném lỗi bí mật không khớp.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "receiver-wrong-beta",
      dualRelay: false,
      baseWsUrl,
      wsFactory: sharedRoomWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
    });

    await assert.rejects(() => recvPromise, /Mã bí mật không khớp/);
    // Bước 3: hủy phiên sender đang chờ và dọn tài nguyên.
    ac.abort();
    await sendPromise.catch(() => undefined);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: kênh Alpha phía receiver chết khi sắp gửi pake-init, trong khi Alpha phía sender
// vẫn mở (bất đối xứng); pake-reply trên Beta bị giữ lại cho tới khi Alpha receiver đóng hẳn.
// Kỳ vọng: hai bên thương lượng chuyển toàn bộ sang Beta (alphaDelivered=0, betaDelivered=7),
// dữ liệu khớp. Vì sao quan trọng: một kênh chết chỉ ở một đầu không được làm treo handshake.
test("Enhanced Dual-Relay negotiates down to Beta when Receiver Alpha dies during PAKE while Sender Alpha remains open", async () => {
  // Chuẩn bị: server thật, AbortController, promise đánh dấu Alpha receiver đã đóng.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false);
    const { adapter } = createMemoryCache();

    let resolveAlphaClosed: (() => void) | null = null;
    const alphaClosedPromise = new Promise<void>((res) => {
      resolveAlphaClosed = res;
    });

    // Factory can thiệp hai socket receiver:
    // - Alpha: chặn gửi pake-init, đóng socket 4003, sau đó bỏ qua mọi message tới.
    // - Beta: giữ lại frame pake-reply tới khi alphaClosedPromise hoàn tất (mô phỏng thứ tự
    //   sự kiện bất lợi), giúp chắc chắn logic thương lượng không bị treo.
    const recvDropAlphaWsFactory = (url: string): WebSocketLike => {
      const ws = nodeWsFactory(url);
      if (url.includes("channel=alpha") && url.includes("role=receiver")) {
        let dropping = false;
        const rawWs = ws as unknown as WebSocket;
        rawWs.once("close", () => {
          resolveAlphaClosed?.();
        });
        const origSend = ws.send.bind(ws);
        ws.send = (data) => {
          if (typeof data === "string" && data.includes('"type":"pake-init"')) {
            dropping = true;
            try {
              ws.close(4003, "Receiver Alpha dropped during PAKE");
            } catch {}
            return;
          }
          origSend(data);
        };
        const protoDesc =
          Object.getOwnPropertyDescriptor(ws, "onmessage") ??
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ws), "onmessage");
        let wrappedHandler: ((ev: { data: unknown }) => void) | null = null;
        Object.defineProperty(ws, "onmessage", {
          configurable: true,
          get: () => wrappedHandler,
          set: (fn) => {
            wrappedHandler = (ev: { data: unknown }) => {
              if (dropping) return;
              fn?.(ev);
            };
            protoDesc?.set?.call(ws, wrappedHandler);
          },
        });
      } else if (url.includes("channel=beta") && url.includes("role=receiver")) {
        const protoDesc =
          Object.getOwnPropertyDescriptor(ws, "onmessage") ??
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ws), "onmessage");
        let wrappedHandler: ((ev: { data: unknown }) => void) | null = null;
        Object.defineProperty(ws, "onmessage", {
          configurable: true,
          get: () => wrappedHandler,
          set: (fn) => {
            wrappedHandler = (ev: { data: unknown }) => {
              const txt = typeof ev.data === "string" ? ev.data : "";
              if (txt.includes('"type":"pake-reply"')) {
                void alphaClosedPromise.then(() => fn?.(ev));
                return;
              }
              fn?.(ev);
            };
            protoDesc?.set?.call(ws, wrappedHandler);
          },
        });
      }
      return ws;
    };

    // Bước 1: sender chạy nền bình thường.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-recv-alpha-drop-pake",
      dualRelay: true,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      emitInspector: false,
      signal: ac.signal,
    });
    sendPromise.catch(() => {});

    await new Promise((r) => setTimeout(r, 40));

    // Bước 2: receiver dùng factory làm chết Alpha receiver trong PAKE.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-recv-alpha-drop-pake",
      dualRelay: true,
      baseWsUrl,
      wsFactory: recvDropAlphaWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
    });
    recvPromise.catch(() => {});

    // Bước 3: chờ kết quả (timeout 3s) và kiểm tra thu hẹp về Beta.
    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Asymmetric Receiver Alpha drop hung")), 3000),
      ),
    ]);

    assert.equal(sendRes.alphaDelivered, 0);
    assert.equal(sendRes.betaDelivered, 7);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: Alpha phía sender kết nối vào một "phòng zombie" khác (socket vẫn mở nhưng không
// bao giờ có receiver, không đóng) - mô phỏng kênh treo/im lặng. Kỳ vọng: watchdog phát hiện
// kênh không tiến triển, chuyển toàn bộ 7 chunk sang Beta (failoverRerouted>0), dữ liệu khớp.
// Vì sao quan trọng: lỗi mạng kiểu half-open không sinh sự kiện close; phải có watchdog về thời gian.
test("Enhanced Dual-Relay watchdog fails over silent/zombie Alpha lane to healthy Beta lane", async () => {
  // Chuẩn bị: server thật, timeout chờ dài hơn (6s) vì watchdog cần thời gian kích hoạt.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false);
    const { adapter } = createMemoryCache();

    // Sender's Alpha connects to a silent zombie room (stays open, never closes, never reaches receiver)
    // Factory đổi room của Alpha thành "<room>-zombie" để tách khỏi receiver thật.
    const zombieAlphaSenderWsFactory = (url: string): WebSocketLike => {
      const parsed = new URL(url);
      if (parsed.searchParams.get("channel") === "alpha") {
        parsed.searchParams.set("room", `${parsed.searchParams.get("room")}-zombie`);
      }
      return nodeWsFactory(parsed.toString());
    };

    // Bước 1: sender chạy nền với Alpha zombie.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-zombie-alpha-watchdog",
      dualRelay: true,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: zombieAlphaSenderWsFactory,
      emitInspector: false,
      signal: ac.signal,
    });
    sendPromise.catch(() => {});

    await new Promise((r) => setTimeout(r, 40));

    // Bước 2: receiver tham gia bình thường (chỉ ghép được Beta).
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-zombie-alpha-watchdog",
      dualRelay: true,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
    });
    recvPromise.catch(() => {});

    // Bước 3: chờ watchdog chuyển kênh (timeout 6s) và kiểm tra toàn bộ chạy trên Beta.
    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Zombie Alpha watchdog timed out")), 6000),
      ),
    ]);

    assert.equal(sendRes.alphaDelivered, 0);
    assert.equal(sendRes.betaDelivered, 7);
    assert.ok(sendRes.failoverRerouted > 0);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: hồ sơ "public", sender không kết nối được Alpha (ném lỗi khi dial room "-alpha"),
// nhưng Beta vẫn kết nối được. Kỳ vọng: tự động chỉ dùng Beta (alphaDelivered=0, betaDelivered=7),
// không treo dù bắt tay thường diễn ra trên Alpha, dữ liệu khớp.
test("Enhanced Dual-Relay with relayProfile='public' falls back to Beta when Alpha connect fails", async () => {
  // Chuẩn bị: connector ảo, cấu hình 4 relay công cộng.
  const { fakeConnectRelay } = createVirtualCrocConnector();
  const files = makeTestFiles(false);
  const { adapter } = createMemoryCache();
  const publicSettings = {
    bridgeURL: "ws://unused/ws",
    relayAddresses: ["1.getcroc.com:9009", "2.getcroc.com:9009", "3.getcroc.com:9009", "4.getcroc.com:9009"],
    relayPassword: "pass123",
  };

  // Hàm kết nối cho sender: mọi room "-alpha" đều ném lỗi, còn lại chuyển cho connector thật (ảo).
  const alphaFailsForSender = async (
    settings: unknown,
    room: string,
    port: string,
    relayIndex: number,
  ) => {
    if (room.endsWith("-alpha")) {
      throw new Error("Simulated Alpha relay unreachable");
    }
    return fakeConnectRelay(settings, room, port, relayIndex);
  };

  // Bước 1: sender chạy nền với Alpha lỗi kết nối.
  const sendPromise = sendEnhancedTransfer({
    files,
    codephrase: "4281-public-beta-only-fallback",
    dualRelay: true,
    relayProfile: "public",
    publicRelaySettings: publicSettings,
    publicConnectRelay: alphaFailsForSender as never,
    chunkSize: 16 * 1024,
    emitInspector: false,
  });

  await new Promise((r) => setTimeout(r, 20));

  // Bước 2: receiver tham gia với connector bình thường.
  const recvPromise = receiveEnhancedTransfer({
    codephrase: "4281-public-beta-only-fallback",
    dualRelay: true,
    relayProfile: "public",
    publicRelaySettings: publicSettings,
    publicConnectRelay: fakeConnectRelay as never,
    cache: adapter,
    emitInspector: false,
  });

  // Bước 3: chờ kết quả (timeout 3s) và kiểm tra chạy hoàn toàn trên Beta.
  const [sendRes, recvRes] = await Promise.race([
    Promise.all([sendPromise, recvPromise]),
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error("Public Alpha-failure Beta-fallback timed out")), 3000),
    ),
  ]);

  assert.equal(sendRes.alphaDelivered, 0);
  assert.equal(sendRes.betaDelivered, 7);
  assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
  assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
});

// Kịch bản: sender Alpha kết nối mở được rồi tự đóng sau 15ms, trong khi sender Beta còn đang
// quay số chậm (80ms). Kỳ vọng: vẫn hoàn tất trên Beta (betaDelivered=7, dữ liệu khớp).
// Vì sao quan trọng: Alpha chết đúng lúc bên kia chưa sẵn sàng, dễ gây race làm mất kế hoạch dự phòng.
test("Enhanced Dual-Relay survives when Sender Alpha opens and drops while Sender Beta is still connecting", async () => {
  // Chuẩn bị: connector ảo, cấu hình 4 relay công cộng.
  const { fakeConnectRelay } = createVirtualCrocConnector();
  const files = makeTestFiles(false);
  const { adapter } = createMemoryCache();
  const publicSettings = {
    bridgeURL: "ws://unused/ws",
    relayAddresses: ["1.getcroc.com:9009", "2.getcroc.com:9009", "3.getcroc.com:9009", "4.getcroc.com:9009"],
    relayPassword: "pass123",
  };

  // Hàm kết nối cho sender: Alpha mở rồi đóng sau 15ms; Beta trì hoãn 80ms mới trả socket.
  const senderAlphaDropsWhileBetaDials = async (
    settings: unknown,
    room: string,
    port: string,
    relayIndex: number,
  ) => {
    if (room.endsWith("-alpha")) {
      const res = await fakeConnectRelay(settings, room, port, relayIndex);
      setTimeout(() => res.socket.close(), 15);
      return res;
    }
    await new Promise((r) => setTimeout(r, 80));
    return fakeConnectRelay(settings, room, port, relayIndex);
  };

  // Bước 1: khởi động sender (với can thiệp) và receiver song song.
  const sendPromise = sendEnhancedTransfer({
    files,
    codephrase: "4281-sender-early-alpha-drop",
    dualRelay: true,
    relayProfile: "public",
    publicRelaySettings: publicSettings,
    publicConnectRelay: senderAlphaDropsWhileBetaDials as never,
    chunkSize: 16 * 1024,
    emitInspector: false,
  });

  const recvPromise = receiveEnhancedTransfer({
    codephrase: "4281-sender-early-alpha-drop",
    dualRelay: true,
    relayProfile: "public",
    publicRelaySettings: publicSettings,
    publicConnectRelay: fakeConnectRelay as never,
    cache: adapter,
    emitInspector: false,
  });

  // Bước 2: chờ kết quả (timeout 3s) và kiểm tra mọi chunk đi Beta.
  const [sendRes, recvRes] = await Promise.race([
    Promise.all([sendPromise, recvPromise]),
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error("Sender early Alpha drop during dial timed out")), 3000),
    ),
  ]);

  assert.equal(sendRes.alphaDelivered, 0);
  assert.equal(sendRes.betaDelivered, 7);
  assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
  assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
});

// Kịch bản: đối xứng test trước nhưng ở phía receiver - Receiver Alpha mở rồi đóng sau 15ms
// trong khi Receiver Beta còn đang quay số 80ms. Kỳ vọng: truyền vẫn hoàn tất trên Beta,
// alphaDelivered=0, betaDelivered=7, dữ liệu khớp.
test("Enhanced Dual-Relay survives when Receiver Alpha opens and drops while Receiver Beta is still connecting", async () => {
  // Chuẩn bị: connector ảo, cấu hình 4 relay công cộng.
  const { fakeConnectRelay } = createVirtualCrocConnector();
  const files = makeTestFiles(false);
  const { adapter } = createMemoryCache();
  const publicSettings = {
    bridgeURL: "ws://unused/ws",
    relayAddresses: ["1.getcroc.com:9009", "2.getcroc.com:9009", "3.getcroc.com:9009", "4.getcroc.com:9009"],
    relayPassword: "pass123",
  };

  // Hàm kết nối cho receiver: Alpha mở rồi đóng sau 15ms; Beta trì hoãn 80ms.
  const recvAlphaDropsWhileBetaDials = async (
    settings: unknown,
    room: string,
    port: string,
    relayIndex: number,
  ) => {
    if (room.endsWith("-alpha")) {
      const res = await fakeConnectRelay(settings, room, port, relayIndex);
      setTimeout(() => res.socket.close(), 15);
      return res;
    }
    await new Promise((r) => setTimeout(r, 80));
    return fakeConnectRelay(settings, room, port, relayIndex);
  };

  // Bước 1: khởi động sender bình thường và receiver có can thiệp.
  const sendPromise = sendEnhancedTransfer({
    files,
    codephrase: "4281-recv-early-alpha-drop",
    dualRelay: true,
    relayProfile: "public",
    publicRelaySettings: publicSettings,
    publicConnectRelay: fakeConnectRelay as never,
    chunkSize: 16 * 1024,
    emitInspector: false,
  });

  const recvPromise = receiveEnhancedTransfer({
    codephrase: "4281-recv-early-alpha-drop",
    dualRelay: true,
    relayProfile: "public",
    publicRelaySettings: publicSettings,
    publicConnectRelay: recvAlphaDropsWhileBetaDials as never,
    cache: adapter,
    emitInspector: false,
  });

  // Bước 2: chờ kết quả (timeout 3s) và kiểm tra mọi chunk đi Beta.
  const [sendRes, recvRes] = await Promise.race([
    Promise.all([sendPromise, recvPromise]),
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error("Receiver early Alpha drop during dial timed out")), 3000),
    ),
  ]);

  assert.equal(sendRes.alphaDelivered, 0);
  assert.equal(sendRes.betaDelivered, 7);
  assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
  assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
});

// Kịch bản: trong callback onManifestOffer của receiver, đóng Alpha receiver và CHỜ sự kiện
// "close" bất đồng bộ hoàn tất trước khi trả về true (chấp nhận manifest). Kỳ vọng: sender
// nhận lane-down trước khi lập resume-plan nên không phát sinh reroute (failoverRerouted=0),
// mọi chunk đi Beta, betaDelivered=7, dữ liệu khớp.
// Vì sao quan trọng: đảm bảo thứ tự sự kiện lane-down và resume-plan được đồng bộ đúng.
test("Enhanced Dual-Relay reconciles lane-down sent during onManifestOffer before resume-plan", async () => {
  // Chuẩn bị: server thật, bộ file 7 chunk.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false);
    const { adapter } = createMemoryCache();
    let recvAlphaWs: WebSocketLike | null = null;

    // Bọc factory để giữ tham chiếu tới socket Alpha của receiver.
    const trackingRecvWsFactory = (url: string): WebSocketLike => {
      const ws = nodeWsFactory(url);
      if (url.includes("channel=alpha") && url.includes("role=receiver")) {
        recvAlphaWs = ws;
      }
      return ws;
    };

    // Bước 1: sender chạy nền.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-lane-down-before-resume-plan",
      dualRelay: true,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      emitInspector: false,
      signal: ac.signal,
    });
    sendPromise.catch(() => {});

    await new Promise((r) => setTimeout(r, 40));

    // Bước 2: receiver có hook onManifestOffer đóng Alpha và chờ close xong mới trả true.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-lane-down-before-resume-plan",
      dualRelay: true,
      baseWsUrl,
      wsFactory: trackingRecvWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
      onManifestOffer: async () => {
        if (recvAlphaWs) {
          await new Promise<void>((resolve) => {
            (recvAlphaWs as unknown as WebSocket).once("close", () => resolve());
            recvAlphaWs!.close(4004, "Receiver Alpha died during manifest offer");
          });
        }
        return true;
      },
    });
    recvPromise.catch(() => {});

    // Bước 3: chờ kết quả (timeout 1.5s) và kiểm tra không có reroute, toàn bộ đi Beta.
    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("lane-down before resume-plan stalled")), 1500),
      ),
    ]);

    assert.equal(sendRes.alphaDelivered, 0);
    assert.equal(sendRes.betaDelivered, 7);
    assert.equal(sendRes.failoverRerouted, 0);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});

// Kịch bản: tương tự test trước nhưng gọi recvAlphaWs.close() đồng bộ trong onManifestOffer
// (readyState chuyển ngay sang CLOSING, sự kiện "close" tới sau) rồi trả true ngay lập tức.
// Kỳ vọng: cơ chế đồng bộ vẫn nhận diện lane-down trước resume-plan (failoverRerouted=0),
// toàn bộ 7 chunk đi Beta và dữ liệu khớp. Bao phủ trường hợp readyState CLOSING đồng bộ.
test("Enhanced Dual-Relay reconciles synchronous Alpha ws.close() in onManifestOffer before resume-plan", async () => {
  // Chuẩn bị: server thật, bộ file 7 chunk.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseWsUrl = `ws://127.0.0.1:${port}/ws-dual`;
  const ac = new AbortController();

  try {
    const files = makeTestFiles(false);
    const { adapter } = createMemoryCache();
    let recvAlphaWs: WebSocketLike | null = null;

    // Bọc factory để giữ tham chiếu tới socket Alpha của receiver.
    const trackingRecvWsFactory = (url: string): WebSocketLike => {
      const ws = nodeWsFactory(url);
      if (url.includes("channel=alpha") && url.includes("role=receiver")) {
        recvAlphaWs = ws;
      }
      return ws;
    };

    // Bước 1: sender chạy nền.
    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-sync-close-on-offer",
      dualRelay: true,
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory: nodeWsFactory,
      emitInspector: false,
      signal: ac.signal,
    });
    sendPromise.catch(() => {});

    await new Promise((r) => setTimeout(r, 40));

    // Bước 2: receiver đóng Alpha đồng bộ (không await) trong onManifestOffer.
    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-sync-close-on-offer",
      dualRelay: true,
      baseWsUrl,
      wsFactory: trackingRecvWsFactory,
      cache: adapter,
      emitInspector: false,
      signal: ac.signal,
      onManifestOffer: async () => {
        // Call close() synchronously without awaiting the async 'close' event (readyState === CLOSING)
        recvAlphaWs?.close(4004, "Receiver Alpha closing synchronously during manifest offer");
        return true;
      },
    });
    recvPromise.catch(() => {});

    // Bước 3: chờ kết quả (timeout 1.5s) và kiểm tra không reroute, toàn bộ đi Beta.
    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Sync close in onManifestOffer stalled")), 1500),
      ),
    ]);

    assert.equal(sendRes.alphaDelivered, 0);
    assert.equal(sendRes.betaDelivered, 7);
    assert.equal(sendRes.failoverRerouted, 0);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
  }
});
