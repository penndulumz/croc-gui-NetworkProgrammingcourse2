/**
 * @file dual-relay-scheduler.ts
 * @description State machine for dual-relay chunk scheduling and dynamic failover.
 *
 * Architecture & Mechanism / Kiến trúc & Cơ chế hoạt động:
 * In standard single-relay transfers, if a network bottleneck or socket disconnection
 * occurs on the relay, the transfer stalls or must restart from scratch.
 *
 * TỔNG QUAN FILE (giải thích chi tiết bằng tiếng Việt):
 * File này chứa "bộ não" lập lịch (scheduler) thuần túy, KHÔNG đụng tới mạng, socket hay
 * mã hóa. Nó chỉ giữ trạng thái của từng Chunk và quyết định Chunk nào đi qua Relay nào,
 * khi nào thì chuyển hướng (Failover) sang kênh còn sống. Nhờ tách biệt hoàn toàn khỏi I/O,
 * phần này dễ kiểm thử và dễ lý giải trong báo cáo.
 *
 * CrocFlow Dual-Relay Transfer runs two concurrent Relay Node pipelines:
 *   - Relay Alpha: Gán các Chunk chỉ số chẵn (0, 2, 4, 6...)
 *   - Relay Beta:  Gán các Chunk chỉ số lẻ (1, 3, 5, 7...)
 *
 * Key characteristics:
 *   1. Bandwidth Multiplexing: Truyền song song qua 2 tuyến Relay độc lập để tăng thông lượng.
 *   2. Symmetric Dynamic Failover: Khi Relay Alpha hoặc Relay Beta đứt kết nối giữa phiên,
 *      triggerAlphaFailover() / triggerBetaFailover() (thông qua triggerLaneFailover) lập tức
 *      chuyển hướng toàn bộ Chunk chưa được xác nhận sang Relay còn sống mà không mất dữ liệu đã nhận.
 *
 * Luồng vòng đời tổng quát của mỗi Chunk:
 *   pending  --(worker lấy việc)-->  in-flight  --(nhận chunk-ack)-->  delivered
 *      \_______________________________/  (relay đứt)
 *                     |
 *                     v
 *                 rerouted  --(worker lane sống lấy việc)-->  in-flight  -->  delivered
 */

/**
 * Định danh hai làn Relay (lane) của CrocFlow:
 * - "alpha": làn chẵn — Relay thứ nhất (node Alpha hoặc kênh Alpha của /ws-dual).
 * - "beta":  làn lẻ  — Relay thứ hai (node Beta hoặc kênh Beta của /ws-dual).
 */
export type RelayLane = "alpha" | "beta";

/**
 * Metadata tracked for every chunk during the scheduled transfer.
 * Mô tả trạng thái của MỘT Chunk trong toàn bộ phiên truyền Enhanced.
 */
export interface ScheduledChunk {
  /** Global sequence index across the entire manifest (0, 1, 2, ... N) */
  globalIndex: number;
  /** Initial planned lane based on parity (even -> alpha, odd -> beta) */
  initialLane: RelayLane;
  /** Current active lane (may change to the surviving lane 'beta' or 'alpha' during Failover) */
  activeLane: RelayLane;
  /**
   * Vòng đời trạng thái của mỗi Chunk:
   * - `pending`: chưa từng cấp phát cho worker nào.
   * - `in-flight`: đã giao cho worker gửi đi, đang chờ `chunk-ack` xác thực SHA-256 từ máy nhận.
   * - `rerouted`: từng thuộc lane bị đứt (`pending` hoặc `in-flight`), đã chuyển sang lane sống chờ phát lại.
   * - `delivered`: máy nhận đã xác nhận toàn vẹn (hoặc đã đối soát qua `complete`).
   */
  status: "pending" | "in-flight" | "delivered" | "rerouted";
  /** Flag marking whether this chunk was saved from a failed relay */
  rerouted: boolean;
}

/**
 * Ảnh chụp (snapshot) chỉ số quan sát được của bộ lập lịch, phát cho UI Inspector và log debug.
 * Mọi trường đều là giá trị đếm/tổng hợp tại một thời điểm, không chứa tham chiếu nội bộ.
 */
export interface DualRelaySnapshot {
  /** Có đang bật chế độ Dual-Relay (2 lane) thực tế hay không. */
  dualEnabled: boolean;
  /** Relay Alpha còn sống (chưa bị Failover/đánh dấu đứt). */
  alphaAlive: boolean;
  /** Relay Beta còn sống. */
  betaAlive: boolean;
  /** Tổng số Chunk trong phiên (bằng số phần tử được truyền vào constructor). */
  total: number;
  /** Số Chunk đã ở trạng thái "delivered" (đã xác nhận hoặc đã chốt qua complete). */
  deliveredCount: number;
  /** Số Chunk được máy nhận xác nhận đã giao thành công qua Relay Alpha. */
  alphaDelivered: number;
  /** Số Chunk được máy nhận xác nhận đã giao thành công qua Relay Beta. */
  betaDelivered: number;
  /** Tổng số lần Chunk bị chuyển hướng sang lane khác do Failover. */
  failoverReroutedCount: number;
}

/**
 * Máy trạng thái thuần túy điều phối phân bổ Chunk chẵn/lẻ trong Dual-Relay Transfer
 * và thực hiện Failover tự động đối xứng khi Relay Alpha hoặc Relay Beta mất kết nối giữa phiên.
 *
 * Nguyên tắc thiết kế:
 * - Không có bất kỳ lời gọi mạng/IO nào trong lớp này -> kết quả tất định, dễ test.
 * - Mọi phương thức thay đổi trạng thái đều idempotent hoặc an toàn khi gọi lặp.
 * - getChunk()/nextForLane() trả về BẢN SAO ({ ...item }) để bên ngoài không vô tình
 *   sửa trực tiếp trạng thái nội bộ của scheduler.
 */
export class DualRelayScheduler {
  /** Bảng ánh xạ globalIndex -> trạng thái Chunk; dùng Map để giữ thứ tự chèn (theo chunkIndices). */
  private items = new Map<number, ScheduledChunk>();
  /** True nếu phiên chạy 2 lane Alpha + Beta; false nếu chạy đơn kênh. */
  private dualEnabled: boolean;
  /** Cờ sống/chết của từng lane; khi tắt sẽ không cấp Chunk mới (nextForLane trả null). */
  private alphaAlive = true;
  private betaAlive = true;
  /** Bộ đếm số Chunk đã delivered theo lane thực tế giao, dùng cho Inspector/thống kê. */
  private alphaDelivered = 0;
  private betaDelivered = 0;
  /** Tổng số Chunk từng bị reroute bởi Failover (tăng một lần cho mỗi lần reroute). */
  private failoverReroutedCount = 0;

  /**
   * Khởi tạo bộ lập lịch từ danh sách chỉ số Chunk cần truyền (thường là `missingIndices` sau Resume Cache).
   * - Khi `dualEnabled = true`: áp dụng chia chẵn/lẻ — Chunk chẵn (0, 2, 4...) đi qua Relay Alpha,
   *   Chunk lẻ (1, 3, 5...) đi qua Relay Beta.
   * - Khi `dualEnabled = false` (chế độ 1 kênh Relay Alpha): toàn bộ Chunk gán vào Relay Alpha và `betaAlive = false`.
   * - Tham số `singleLane` cho phép khi chạy đơn kênh nhưng là kênh Beta (ví dụ Alpha đã đứt trước khi
   *   lập lịch): mọi Chunk gán vào `singleLane` và chỉ lane đó được đánh dấu sống.
   *
   * Từng bước:
   *   Bước 1: Lưu cờ dualEnabled.
   *   Bước 2: Xác định cờ alphaAlive/betaAlive — nếu dual thì cả hai sống; nếu đơn thì chỉ lane được chọn sống.
   *   Bước 3: Duyệt từng chỉ số Chunk, chọn lane ban đầu (chẵn/lẻ khi dual, ngược lại singleLane)
   *           và tạo bản ghi trạng thái "pending" với activeLane = initialLane, rerouted = false.
   */
  constructor(chunkIndices: number[], dualEnabled = true, singleLane: RelayLane = "alpha") {
    this.dualEnabled = dualEnabled;
    this.alphaAlive = dualEnabled ? true : singleLane === "alpha";
    this.betaAlive = dualEnabled ? true : singleLane === "beta";
    for (const idx of chunkIndices) {
      // Bước 3: Gán lane theo chẵn/lẻ (dual) hoặc cố định singleLane (đơn kênh).
      const lane: RelayLane = dualEnabled ? (idx % 2 === 0 ? "alpha" : "beta") : singleLane;
      this.items.set(idx, {
        globalIndex: idx,
        initialLane: lane,
        activeLane: lane,
        status: "pending",
        rerouted: false,
      });
    }
  }

  /**
   * Static deterministic lane mapping:
   * Even chunks (0, 2, 4...) -> Lane Alpha
   * Odd chunks (1, 3, 5...) -> Lane Beta
   *
   * Hàm thuần, không phụ thuộc trạng thái instance: cho phép các phần khác (UI, log,
   * bộ lập kế hoạch) tính lane dự kiến của một Chunk mà không cần giữ scheduler.
   * Khi dualEnabled = false luôn trả "alpha".
   */
  static laneForChunk(globalIndex: number, dualEnabled = true): RelayLane {
    if (!dualEnabled) return "alpha";
    return globalIndex % 2 === 0 ? "alpha" : "beta";
  }

  /**
   * Lấy Chunk kế tiếp sẵn sàng phát trên `lane` (`pending` hoặc `rerouted` sau Failover).
   * Chuyển ngay trạng thái sang `"in-flight"` để tránh hai worker hoặc vòng lặp cấp phát trùng một Chunk.
   * Trả về `null` nếu lane đã ngoại tuyến hoặc không còn Chunk chờ trên lane này.
   *
   * Từng bước:
   *   Bước 1: Nếu lane được yêu cầu đang ngoại tuyến -> trả null.
   *   Bước 2: Duyệt theo thứ tự chèn của Map, tìm Chunk đầu tiên có status pending/rerouted
   *           và activeLane trùng lane yêu cầu.
   *   Bước 3: Đánh dấu Chunk đó "in-flight" ngay (reservation) rồi trả bản sao.
   *           Trả null nếu hết việc trên lane.
   */
  nextForLane(lane: RelayLane): ScheduledChunk | null {
    // Bước 1: Chặn nếu lane đã đứt/ngoại tuyến.
    if (lane === "alpha" && !this.alphaAlive) return null;
    if (lane === "beta" && !this.betaAlive) return null;

    // Bước 2 + 3: Cấp phát Chunk kế tiếp và giữ chỗ bằng trạng thái in-flight.
    for (const item of this.items.values()) {
      if ((item.status === "pending" || item.status === "rerouted") && item.activeLane === lane) {
        item.status = "in-flight";
        return { ...item };
      }
    }
    return null;
  }

  /**
   * Đếm số Chunk đang ở trạng thái `"in-flight"` trên một lane.
   * Worker dựa vào bộ đếm này để giữ cửa sổ pipelining không vượt quá `MAX_IN_FLIGHT_PER_LANE` (4),
   * giúp tăng thông lượng nhiều Chunk/RTT mà vẫn kiểm soát được bộ đệm khi xảy ra Failover.
   */
  inFlightCountForLane(lane: RelayLane): number {
    let count = 0;
    // Duyệt toàn bộ items, chỉ đếm Chunk in-flight có activeLane đúng lane.
    for (const item of this.items.values()) {
      if (item.status === "in-flight" && item.activeLane === lane) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Returns the scheduled chunk descriptor for a given globalIndex if present.
   * Trả về BẢN SAO để nơi gọi chỉ đọc mà không làm hỏng trạng thái nội bộ.
   */
  getChunk(globalIndex: number): ScheduledChunk | undefined {
    const item = this.items.get(globalIndex);
    return item ? { ...item } : undefined;
  }

  /**
   * Ghi nhận Chunk đã được máy nhận kiểm tra SHA-256 và xác nhận qua `chunk-ack`.
   * Cập nhật bộ đếm theo lane thực tế đã giao (`deliveredOnLane`) và đảm bảo tính idempotent
   * (nếu `chunk-ack` trùng lặp đến sau Failover thì bỏ qua, không cộng dồn metrics).
   *
   * Từng bước:
   *   Bước 1: Tra Chunk; nếu không tồn tại hoặc đã delivered -> trả false (bỏ qua).
   *   Bước 2: Chuyển status = "delivered", cập nhật activeLane theo lane giao thực tế.
   *   Bước 3: Tăng bộ đếm alphaDelivered hoặc betaDelivered tương ứng; trả true.
   */
  markDelivered(globalIndex: number, deliveredOnLane: RelayLane): boolean {
    const item = this.items.get(globalIndex);
    if (!item || item.status === "delivered") return false;
    item.status = "delivered";
    item.activeLane = deliveredOnLane;
    if (deliveredOnLane === "alpha") this.alphaDelivered += 1;
    else this.betaDelivered += 1;
    return true;
  }

  /**
   * Đối soát và chốt toàn bộ các Chunk còn lại chưa ở trạng thái `"delivered"` thành `"delivered"`.
   * Vì sao cần: Trong Dual-Relay Transfer, máy nhận phát `complete` trên cả hai kênh ngay khi
   * ghép và xác thực xong toàn bộ Folder Manifest; thông điệp `complete` đi qua kênh nhanh hơn có thể
   * vượt mặt (overtake) các `chunk-ack` cuối cùng đang còn trên đường truyền từ kênh chậm hơn.
   *
   * Từng bước:
   *   Bước 1: Duyệt mọi Chunk chưa delivered.
   *   Bước 2: Chuyển status = "delivered", cộng bộ đếm theo activeLane hiện tại và gom bản sao
   *           vào mảng kết quả để nơi gọi (ackLoop) cộng bytes/ghi Inspector cho phần chốt bù.
   *   Bước 3: Trả mảng các Chunk vừa được chốt.
   */
  markRemainingDelivered(): ScheduledChunk[] {
    const finalized: ScheduledChunk[] = [];
    for (const item of this.items.values()) {
      if (item.status !== "delivered") {
        item.status = "delivered";
        if (item.activeLane === "alpha") this.alphaDelivered += 1;
        else this.betaDelivered += 1;
        finalized.push({ ...item });
      }
    }
    return finalized;
  }

  /**
   * Chuyển đổi Failover đối xứng dùng chung cho cả Relay Alpha và Relay Beta:
   * 1. Đánh dấu `failedLane` ngoại tuyến (idempotent nếu lane đã tắt trước đó).
   * 2. Nếu lane đối ứng còn sống, chuyển toàn bộ Chunk chưa `delivered` (`pending` hoặc `in-flight`)
   *    đang gán cho `failedLane` sang `survivingLane`, đổi trạng thái thành `"rerouted"` và bật cờ `rerouted = true`
   *    để worker của lane còn sống nhận việc và truyền bù ngay lập tức.
   * 3. Nếu cả hai lane đều đã tắt thì trả về `[]` vì không còn đường chuyển hướng.
   *
   * Chi tiết từng bước:
   *   Bước 1: Kiểm tra idempotent — nếu lane đã tắt từ trước thì trả [] ngay;
   *           ngược lại đánh dấu lane tắt.
   *   Bước 2: Kiểm tra lane đối ứng; nếu cả hai đều tắt thì trả [] (không còn đường sống).
   *   Bước 3: Xác định survivingLane = lane còn lại.
   *   Bước 4: Duyệt mọi Chunk chưa delivered đang ở failedLane:
   *           - chuyển activeLane sang survivingLane,
   *           - đặt status = "rerouted" (kể cả Chunk đang in-flight vì ACK có thể đã mất),
   *           - bật cờ rerouted = true (để máy nhận/Inspector biết đây là Chunk truyền bù),
   *           - tăng failoverReroutedCount và ghi globalIndex vào danh sách trả về.
   *   Lưu ý: Chunk đã "delivered" KHÔNG bị đụng tới — không bao giờ truyền lại phần đã xác nhận.
   */
  private triggerLaneFailover(failedLane: RelayLane): number[] {
    // Bước 1 + 2: Xử lý trạng thái sống/chết của từng lane (idempotent, đối xứng).
    if (failedLane === "alpha") {
      if (!this.alphaAlive) return [];
      this.alphaAlive = false;
      if (!this.betaAlive) return [];
    } else {
      if (!this.betaAlive) return [];
      this.betaAlive = false;
      if (!this.alphaAlive) return [];
    }

    // Bước 3: Xác định lane sống để nhận lại công việc.
    const survivingLane: RelayLane = failedLane === "alpha" ? "beta" : "alpha";
    const reroutedIndices: number[] = [];

    // Bước 4: Chuyển hướng mọi Chunk chưa hoàn tất đang thuộc lane vừa đứt.
    for (const item of this.items.values()) {
      if (item.status !== "delivered" && item.activeLane === failedLane) {
        item.activeLane = survivingLane;
        item.status = "rerouted";
        item.rerouted = true;
        this.failoverReroutedCount += 1;
        reroutedIndices.push(item.globalIndex);
      }
    }
    return reroutedIndices;
  }

  /**
   * Simulates or reacts to Relay Alpha disconnect. Every pending or in-flight
   * even chunk assigned to Alpha is immediately rerouted to Relay Beta.
   *
   * @returns Array of chunk indices successfully reassigned to Beta
   */
  triggerAlphaFailover(): number[] {
    return this.triggerLaneFailover("alpha");
  }

  /**
   * Reacts to Relay Beta disconnect. Every pending or in-flight
   * odd chunk assigned to Beta is immediately rerouted to Relay Alpha.
   *
   * @returns Array of chunk indices successfully reassigned to Alpha
   */
  triggerBetaFailover(): number[] {
    return this.triggerLaneFailover("beta");
  }

  /**
   * Kiểm tra toàn bộ Chunk đã ở trạng thái "delivered" chưa.
   * Lưu ý: nếu không có Chunk nào (Map rỗng) sẽ trả true (vacuously complete).
   */
  isComplete(): boolean {
    for (const item of this.items.values()) {
      if (item.status !== "delivered") return false;
    }
    return true;
  }

  /**
   * Kiểm tra nhanh một Chunk (theo globalIndex) đã được xác nhận delivered hay chưa.
   */
  isDelivered(globalIndex: number): boolean {
    return this.items.get(globalIndex)?.status === "delivered";
  }

  /**
   * Tạo ảnh chụp (snapshot) tổng hợp cho Protocol Inspector / UI:
   *   Bước 1: Đếm số Chunk delivered trong Map.
   *   Bước 2: Trả về object phẳng gồm cờ sống/chết, tổng Chunk, số đã giao theo từng lane
   *           và số Chunk từng bị Failover.
   */
  getSnapshot(): DualRelaySnapshot {
    // Bước 1: Đếm Chunk delivered.
    let deliveredCount = 0;
    for (const item of this.items.values()) {
      if (item.status === "delivered") deliveredCount += 1;
    }
    // Bước 2: Trả snapshot bất biến.
    return {
      dualEnabled: this.dualEnabled,
      alphaAlive: this.alphaAlive,
      betaAlive: this.betaAlive,
      total: this.items.size,
      deliveredCount,
      alphaDelivered: this.alphaDelivered,
      betaDelivered: this.betaDelivered,
      failoverReroutedCount: this.failoverReroutedCount,
    };
  }
}
