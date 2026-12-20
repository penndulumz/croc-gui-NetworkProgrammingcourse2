/**
 * Kiểm thử phòng thí nghiệm Dual-Relay cục bộ (server/local-dual-relay.ts) tích hợp
 * trong server hợp nhất (server.ts).
 *
 * Hệ thống dưới kiểm thử:
 * - LocalDualRelayNode mô phỏng hai relay nội bộ Alpha (kênh chẵn) và Beta (kênh lẻ),
 *   cho phép truyền file hoàn toàn trong LAN/offline mà không cần relay công cộng.
 * - Endpoint /api/relays/ping?target=alpha|beta trả về trạng thái và RTT.
 * - WebSocket /ws-dual nhận query channel/room/role: ghép cặp sender-receiver theo room
 *   và cách ly các room khác nhau (không rò rỉ dữ liệu giữa các phiên).
 * - Hỗ trợ ping/pong ở mức ứng dụng (__ping__/__pong__) và đếm số chunk đã chuyển tiếp.
 *
 * Tổ chức: một test tích hợp end-to-end qua server HTTP/WS thật + một test đơn vị cho
 * khởi tạo LocalDualRelayNode. Các helper openWs/nextMessage giúp thao tác WebSocket gọn
 * và có timeout để tránh treo test.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { createCrocFlowServer } from "../server.ts";
import { LocalDualRelayNode } from "./local-dual-relay.ts";

// Helper mở WebSocket và promise hoàn tất khi kết nối mở thành công hoặc lỗi.
function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

// Helper chờ một message WebSocket (có thể lọc bằng predicate), timeout 3s để tránh treo.
// Dọn listener sau khi nhận để tránh rò rỉ/canh tranh giữa các lời gọi.
function nextMessage(ws: WebSocket, predicate?: (msg: string) => boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for WebSocket message"));
    }, 3000);

    const onMessage = (raw: Buffer | ArrayBuffer | Buffer[]) => {
      const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      if (!predicate || predicate(text)) {
        cleanup();
        resolve(text);
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.off("error", onError);
    };

    ws.on("message", onMessage);
    ws.once("error", onError);
  });
}

// Kịch bản tích hợp đầy đủ: kiểm tra ping HTTP, ghép cặp Alpha/Beta, cách ly room,
// ping/pong WebSocket, định tuyến chunk chẵn/lẻ, failover khi Alpha ngắt và thống kê.
// Kỳ vọng: mọi thông điệp tới đúng đích, không rò rỉ sang room khác, Beta tiếp quản
// khi Alpha chết và bộ đếm chunksRelayed phản ánh đúng số chunk đã chuyển.
test("Local Dual-Relay Lab pairs sender and receiver across Alpha and Beta, isolates rooms, and responds to ping", async () => {
  // Chuẩn bị: khởi động server hợp nhất ở cổng ngẫu nhiên trên loopback.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");

  try {
    // 1. Verify HTTP ping endpoints for local Alpha and Beta
    // Bước 1: kiểm tra endpoint ping HTTP của cả hai relay nội bộ.
    const pingAlpha = await fetch(`http://127.0.0.1:${port}/api/relays/ping?target=alpha`);
    assert.equal(pingAlpha.status, 200);
    const alphaJson = (await pingAlpha.json()) as { ok: boolean; rttMs: number; target: string };
    assert.equal(alphaJson.ok, true);
    assert.equal(alphaJson.target, "alpha");
    assert.ok(alphaJson.rttMs >= 0);

    const pingBeta = await fetch(`http://127.0.0.1:${port}/api/relays/ping?target=beta`);
    assert.equal(pingBeta.status, 200);
    const betaJson = (await pingBeta.json()) as { ok: boolean; rttMs: number; target: string };
    assert.equal(betaJson.ok, true);
    assert.equal(betaJson.target, "beta");

    // 2. Pair Sender & Receiver on Relay Alpha (even chunk) and Relay Beta (odd chunk)
    // Bước 2: mở 4 WebSocket (sender/receiver trên cả Alpha và Beta) cho cùng room-dual-1.
    const senderAlpha = await openWs(`ws://127.0.0.1:${port}/ws-dual?channel=alpha&room=room-dual-1&role=sender`);
    const receiverAlpha = await openWs(`ws://127.0.0.1:${port}/ws-dual?channel=alpha&room=room-dual-1&role=receiver`);
    const senderBeta = await openWs(`ws://127.0.0.1:${port}/ws-dual?channel=beta&room=room-dual-1&role=sender`);
    const receiverBeta = await openWs(`ws://127.0.0.1:${port}/ws-dual?channel=beta&room=room-dual-1&role=receiver`);

    // Unrelated room observer must NOT receive messages from room-dual-1
    // Đặt một peer quan sát ở room khác để xác nhận cách ly room (chống lộ dữ liệu chéo).
    const isolatedPeer = await openWs(`ws://127.0.0.1:${port}/ws-dual?channel=alpha&room=other-room-9&role=receiver`);
    let leaked = false;
    isolatedPeer.on("message", (m) => {
      if (m.toString("utf8").includes("chunk-0")) leaked = true;
    });

    // Ping/pong over WebSocket
    // Bước 3: kiểm tra ping/pong mức ứng dụng để phát hiện kết nối còn sống.
    const pongPromise = nextMessage(senderAlpha, (m) => m === "__pong__");
    senderAlpha.send("__ping__");
    assert.equal(await pongPromise, "__pong__");

    // Forward chunk-0 over Alpha and chunk-1 over Beta
    // Bước 4: gửi chunk 0 qua Alpha và chunk 1 qua Beta; kiểm tra đúng người nhận và không rò rỉ.
    const rx0 = nextMessage(receiverAlpha, (m) => m.includes("chunk-0"));
    const rx1 = nextMessage(receiverBeta, (m) => m.includes("chunk-1"));
    senderAlpha.send(JSON.stringify({ type: "chunk", index: 0, tag: "chunk-0" }));
    senderBeta.send(JSON.stringify({ type: "chunk", index: 1, tag: "chunk-1" }));

    assert.match(await rx0, /chunk-0/);
    assert.match(await rx1, /chunk-1/);
    assert.equal(leaked, false);

    // 3. Simulate Relay Alpha disconnect -> Beta continues delivering rerouted even chunk-2
    // Bước 5: mô phỏng sự cố Alpha (đóng kết nối) rồi gửi chunk chẵn kế tiếp qua Beta
    // để xác nhận cơ chế failover vẫn chuyển được dữ liệu.
    senderAlpha.close();
    const rx2Failover = nextMessage(receiverBeta, (m) => m.includes("chunk-2-failover"));
    senderBeta.send(JSON.stringify({ type: "chunk", index: 2, tag: "chunk-2-failover" }));
    assert.match(await rx2Failover, /chunk-2-failover/);

    // Dọn dẹp: đóng các kết nối còn lại trước khi kiểm tra thống kê.
    receiverAlpha.close();
    senderBeta.close();
    receiverBeta.close();
    isolatedPeer.close();

    // 4. Verify LocalDualRelayNode stats reflect chunks relayed
    // Bước 6: kiểm tra bộ đếm chunk đã chuyển tiếp của Alpha (>=1) và Beta (>=2).
    assert.ok(server.dualRelayNode instanceof LocalDualRelayNode);
    const stats = server.dualRelayNode.getStats();
    assert.ok(stats.alpha.chunksRelayed >= 1, "Expected Alpha chunksRelayed >= 1");
    assert.ok(stats.beta.chunksRelayed >= 2, "Expected Beta chunksRelayed >= 2");
  } finally {
    // Luôn đóng server dù test thất bại để giải phóng cổng.
    await server.close();
  }
});

// Kịch bản: khởi tạo mới LocalDualRelayNode. Kỳ vọng: cả hai kênh online, bộ đếm chunk = 0.
test("LocalDualRelayNode initializes with zeroed chunksRelayed and tracks channels cleanly", () => {
  // Thực hiện + kiểm tra: trạng thái ban đầu sạch, sẵn sàng nhận kết nối.
  const node = new LocalDualRelayNode();
  const stats = node.getStats();
  assert.equal(stats.alpha.chunksRelayed, 0);
  assert.equal(stats.beta.chunksRelayed, 0);
  assert.equal(stats.alpha.online, true);
  assert.equal(stats.beta.online, true);
});
