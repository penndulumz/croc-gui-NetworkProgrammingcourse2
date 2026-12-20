import type { WebSocket } from "ws";

// =============================================================================
// server/local-dual-relay.ts — Node Local Dual-Relay Lab trong bộ nhớ
// =============================================================================
// Mô phỏng 2 relay cục bộ độc lập (Alpha và Beta) chạy ngay trong tiến trình
// server, phục vụ endpoint WebSocket `/ws-dual`. Hai kênh hoàn toàn tách biệt:
//   - Alpha: truyền các chunk chỉ số CHẴN (0, 2, 4, ...).
//   - Beta : truyền các chunk chỉ số LẺ (1, 3, 5, ...) và đảm nhận failover.
// Mỗi kênh có bảng phòng riêng (channel, roomId) -> tập peer. Khi một peer gửi
// khung, mọi peer khác trong cùng phòng/kênh nhận nguyên trạng (opaque bytes).
// Kèm bộ đếm byte/chunk và cơ chế báo sĩ số phòng (`peer_count`) cho client.
// =============================================================================

/**
 * Local Dual-Relay Lab Channel Identifier.
 * Alpha = Even Chunks channel (0, 2, 4...)
 * Beta = Odd Chunks channel (1, 3, 5...) + Failover fallback channel
 *
 * Hai kênh hợp lệ duy nhất của lab; dùng làm khóa trong các bảng nội bộ.
 */
export type LocalRelayChannel = "alpha" | "beta";

/** Một đầu cuối (sender hoặc receiver) đang tham gia phòng của một kênh. */
interface RoomPeer {
  id: string;
  role: "sender" | "receiver";
  socket: WebSocket;
}

/** Thống kê vận hành của từng kênh, trả ra ngoài qua /api/relays/status. */
export interface LocalDualRelayStats {
  alpha: {
    online: boolean;
    activeRooms: number;
    activeConnections: number;
    bytesRelayed: number;
    chunksRelayed: number;
  };
  beta: {
    online: boolean;
    activeRooms: number;
    activeConnections: number;
    bytesRelayed: number;
    chunksRelayed: number;
  };
}

/**
 * Validates that an incoming channel query parameter is strictly 'alpha' or 'beta'.
 * Trả về true nếu chuỗi đúng là một trong hai kênh; dùng như type guard.
 */
export function isValidLocalChannel(value: string | null): value is LocalRelayChannel {
  return value === "alpha" || value === "beta";
}

/**
 * Validates that a room identifier matches alphanumeric and hyphen/underscore safe characters.
 * Room id dài 4..128 ký tự, chỉ gồm chữ, số, gạch ngang, gạch dưới; chặn ký tự lạ
 * để tránh lạm dụng/tiêm nhiễm khóa bản đồ phòng.
 */
export function isValidRoomId(value: string | null): value is string {
  return Boolean(value && /^[a-zA-Z0-9_-]{4,128}$/.test(value));
}

/**
 * In-Memory Local Dual-Relay Lab Node (`/ws-dual`).
 *
 * ## Architecture & Rationale:
 * Allows developers and evaluators to test multi-path transfer and live failover
 * without requiring external cloud servers or public internet connectivity.
 *
 * Provides two completely isolated channels:
 * - `Relay Alpha`: Streams even-indexed chunks.
 * - `Relay Beta`: Streams odd-indexed chunks and takes over even chunks during failover.
 *
 * Features:
 * - Room-scoped peer pairing (peers in the same room exchange opaque binary chunks).
 * - Real RTT latency measurement via lightweight `__ping__`/`__pong__` frames.
 * - Live byte and chunk counters exposed via `/api/relays/status`.
 */
export class LocalDualRelayNode {
  // Hai bảng phòng độc lập cho kênh Alpha và kênh Beta dưới endpoint `/ws-dual`,
  // đảm bảo lưu lượng Chunk chẵn/lẻ ghép cặp theo (channel, roomId) hoàn toàn tách biệt.
  private channels: Record<LocalRelayChannel, Map<string, Set<RoomPeer>>> = {
    alpha: new Map(),
    beta: new Map(),
  };

  // Bộ đếm lưu lượng theo từng kênh: tổng byte đã chuyển tiếp và số khung đã chuyển.
  private metrics: Record<LocalRelayChannel, { bytes: number; chunks: number }> = {
    alpha: { bytes: 0, chunks: 0 },
    beta: { bytes: 0, chunks: 0 },
  };

  // Bộ đếm tuần tự để sinh id peer duy nhất dạng `${channel}-${seq}`.
  private peerSeq = 0;

  /**
   * Joins a WebSocket client into a channel and room.
   *
   * Đầu vào: channel (alpha|beta), roomId đã validate, role, socket đã nâng cấp.
   * Hành vi:
   *   1. Lấy/tạo tập peer cho phòng trong bảng kênh tương ứng và thêm peer mới.
   *   2. Phát `peer_count` để hai đầu biết khi nào đủ 2 máy.
   *   3. Gắn listener `message`: xử lý ping nội bộ hoặc chuyển tiếp cho peer khác.
   *   4. Gắn listener `close`/`error`: dọn peer khỏi phòng và cập nhật sĩ số.
   */
  join(
    channel: LocalRelayChannel,
    roomId: string,
    role: "sender" | "receiver",
    socket: WebSocket,
  ) {
    // Bước 1: chọn bảng kênh và tạo phòng nếu chưa tồn tại.
    const channelMap = this.channels[channel];
    let peers = channelMap.get(roomId);
    if (!peers) {
      peers = new Set();
      channelMap.set(roomId, peers);
    }

    // Bước 2: tạo bản ghi peer (id duy nhất theo kênh + số thứ tự tăng dần) và thêm vào phòng.
    const peer: RoomPeer = {
      id: `${channel}-${++this.peerSeq}`,
      role,
      socket,
    };
    peers.add(peer);

    // Phát `peer_count` ngay khi một máy vào phòng để hỗ trợ kịch bản máy nhận vào trước:
    // máy nhận chỉ bắt đầu phát `pake-init` khi thấy `count >= 2`, tránh rơi mất gói khởi tạo PAKE.
    this.notifyPeerCount(channel, roomId);

    // Bước 3: lắng nghe dữ liệu từ peer này.
    socket.on("message", (data, isBinary) => {
      // Tính kích thước byte thực của khung (ws có thể trả Buffer, mảng Buffer, ArrayBuffer hoặc chuỗi).
      const byteLength = Buffer.isBuffer(data)
        ? data.byteLength
        : Array.isArray(data)
          ? data.reduce((sum, b) => sum + b.byteLength, 0)
          : data instanceof ArrayBuffer
            ? data.byteLength
            : Buffer.byteLength(String(data));

      // Khung điều khiển `__ping__`/`__pong__` dùng để client đo RTT thực tới Local Dual-Relay Lab:
      // phản hồi trực tiếp về đúng socket gửi và không chuyển tiếp hay tính vào thống kê Chunk.
      if (!isBinary) {
        const text = data.toString("utf8");
        if (text === "__ping__") {
          if (socket.readyState === socket.OPEN) {
            socket.send("__pong__");
          }
          return;
        }
      }

      // Bước 4: lấy lại tập peer hiện tại của phòng (có thể đã bị xóa nếu phòng đóng).
      const currentPeers = channelMap.get(roomId);
      if (!currentPeers) return;

      // Bước 5: chuyển tiếp khung cho mọi peer khác đang mở trong cùng phòng/kênh,
      // giữ nguyên cờ nhị phân và cộng dồn thống kê cho kênh.
      for (const other of currentPeers) {
        if (other.id === peer.id) continue;
        if (other.socket.readyState === other.socket.OPEN) {
          other.socket.send(data, { binary: isBinary });
          this.metrics[channel].bytes += byteLength;
          this.metrics[channel].chunks += 1;
        }
      }
    });

    // Bước 6: hàm dọn dẹp khi peer ngắt kết nối hoặc gặp lỗi (có thể gọi lặp an toàn).
    const cleanup = () => {
      const cur = channelMap.get(roomId);
      if (cur) {
        cur.delete(peer);
        // Phòng rỗng thì xóa khỏi bảng để không giữ tham chiếu.
        if (cur.size === 0) {
          channelMap.delete(roomId);
        } else {
          // Thông báo lại `peer_count` cho máy còn lại khi đối tác rời phòng hoặc mất kết nối.
          this.notifyPeerCount(channel, roomId);
        }
      }
    };

    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  // Phát sĩ số hiện tại trong phòng của từng kênh (`alpha`/`beta`) giúp hai đầu nhận biết trạng thái ghép cặp.
  // Tin nhắn là JSON text: { type: "peer_count", channel, roomId, count }.
  private notifyPeerCount(channel: LocalRelayChannel, roomId: string) {
    const peers = this.channels[channel].get(roomId);
    if (!peers) return;
    const count = peers.size;
    const msg = JSON.stringify({ type: "peer_count", channel, roomId, count });
    for (const p of peers) {
      if (p.socket.readyState === p.socket.OPEN) {
        try {
          p.socket.send(msg);
        } catch {
          // ignore send errors on stale sockets
          // Bỏ qua lỗi gửi trên socket đã chết; socket đó sẽ được dọn bởi sự kiện close.
        }
      }
    }
  }

  /**
   * Returns live operational metrics for both Alpha and Beta channels.
   * Đếm tổng số kết nối đang hoạt động bằng cách cộng kích thước các tập peer của mọi phòng.
   */
  getStats(): LocalDualRelayStats {
    let alphaConns = 0;
    for (const set of this.channels.alpha.values()) {
      alphaConns += set.size;
    }
    let betaConns = 0;
    for (const set of this.channels.beta.values()) {
      betaConns += set.size;
    }

    return {
      alpha: {
        online: true,
        activeRooms: this.channels.alpha.size,
        activeConnections: alphaConns,
        bytesRelayed: this.metrics.alpha.bytes,
        chunksRelayed: this.metrics.alpha.chunks,
      },
      beta: {
        online: true,
        activeRooms: this.channels.beta.size,
        activeConnections: betaConns,
        bytesRelayed: this.metrics.beta.bytes,
        chunksRelayed: this.metrics.beta.chunks,
      },
    };
  }

  /**
   * Resets all room assignments and traffic counters (useful for unit tests).
   * Xóa toàn bộ phòng, đưa bộ đếm byte/chunk và bộ sinh id peer về 0.
   */
  reset() {
    this.channels.alpha.clear();
    this.channels.beta.clear();
    this.metrics.alpha = { bytes: 0, chunks: 0 };
    this.metrics.beta = { bytes: 0, chunks: 0 };
    this.peerSeq = 0;
  }
}
