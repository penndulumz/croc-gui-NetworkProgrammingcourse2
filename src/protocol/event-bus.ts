/**
 * ============================================================================
 * event-bus.ts — Bus sự kiện giao thức (Protocol Event Bus)
 * ============================================================================
 * Mục đích:
 *   Cầu nối giữa tầng giao thức (src/protocol/) và tầng UI (Inspector / bảng
 *   tiến trình). Mọi bước của một phiên Croc — vào phòng relay, bắt tay PAKE,
 *   dẫn xuất khóa HKDF, xác nhận khóa, mở luồng AES-256-GCM, truyền chunk,
 *   failover, hoàn tất/lỗi — đều được ghi lại thành một InspectorSnapshot
 *   bất biến (immutable) rồi phát cho các listener đã đăng ký.
 *
 * Đặc điểm thiết kế:
 *   - Singleton `protocolEventBus`: toàn app dùng chung một nguồn sự kiện.
 *   - Mỗi lần thay đổi, `emit()` tạo bản sao snapshot mới (shallow copy) để
 *     React/UI dễ so sánh tham chiếu (reference equality).
 *   - Giới hạn bộ nhớ: tối đa 120 sự kiện, tối đa 512 ô chunk hiển thị,
 *     tối đa 30 mẫu lịch sử throughput — tránh phình bộ nhớ khi file lớn.
 *   - Chỉ mang dữ liệu hiển thị/giám sát, KHÔNG tham gia mã hóa hay
 *     truyền tải thực tế. Lỗi ở đây không được phép làm hỏng phiên truyền.
 */

/** Loại sự kiện giao thức (kind) dùng để phân loại/màu sắc trong Inspector. */
export type ProtocolEventKind =
  | "session"   // Bắt đầu/kết thúc phiên truyền tổng thể
  | "relay"     // Kết nối tới relay (vào phòng)
  | "pake"      // Bắt tay PAKE / xác thực khóa
  | "manifest"  // Thông tin danh sách file (fileinfo)
  | "chunk"     // Tiến trình truyền chunk dữ liệu
  | "resume"    // Truyền lại phần đã dừng (resume)
  | "failover"  // Chuyển sang relay dự phòng (alpha/beta)
  | "complete"  // Hoàn tất thành công
  | "error";    // Lỗi/cancel

/**
 * Trạng thái hiển thị của từng chunk (ô vuông trong Inspector).
 * - pending: chưa truyền
 * - alpha/beta: đã truyền qua relay alpha/beta (chế độ Enhanced)
 * - verified: đã nhận/đã xác minh
 * - resumed: lấy lại từ lần truyền trước
 * - failover: chuyển relay giữa chừng
 */
export type ChunkVisualState =
  | "pending"
  | "alpha"
  | "beta"
  | "verified"
  | "resumed"
  | "failover";

/**
 * Các bước trong chuỗi xác thực PAKE mà UI hiển thị dưới dạng timeline:
 * room -> pake -> hkdf -> confirm -> stream.
 */
export type PakeStepId = "room" | "pake" | "hkdf" | "confirm" | "stream";

/** Mã sự kiện phiên (ổn định, dùng cho logic/test thay vì so sánh title). */
export type ProtocolEventCode =
  | "session-send-started"
  | "session-receive-started"
  | "session-complete"
  | "session-error";

/** Một dòng sự kiện đơn lẻ trong log của Inspector. */
export interface ProtocolEvent {
  /** ID duy nhất theo thứ tự tăng dần (evt-1, evt-2, ...). */
  id: string;
  /** Thời điểm tạo sự kiện (ms, Date.now()). */
  timestamp: number;
  kind: ProtocolEventKind;
  /** Chế độ truyền: Croc chuẩn (standard) hay Dual-Relay/Manifest (enhanced). */
  mode: "standard" | "enhanced";
  /** Tiêu đề ngắn hiển thị trên UI. */
  title: string;
  /** Chi tiết mô tả (đường relay, tên miền, thông số...). */
  detail: string;
  eventCode?: ProtocolEventCode;
  /** Relay đã dùng (chỉ có ý nghĩa ở chế độ enhanced). */
  relay?: "public" | "alpha" | "beta";
  chunkIndex?: number;
  bytes?: number;
}

/** Mẫu đo tốc độ (bytes/giây) tại một thời điểm để vẽ biểu đồ throughput. */
export interface ThroughputSample {
  timestamp: number;
  bytesPerSecond: number;
}

/** Trạng thái của một bước PAKE trên timeline UI. */
export interface PakeStepSnapshot {
  id: PakeStepId;
  step: PakeStepId;
  label: string;
  status: "pending" | "active" | "done" | "error";
  timestamp?: number;
}

/**
 * Toàn bộ ảnh chụp trạng thái Inspector tại một thời điểm.
 * UI chỉ cần đọc snapshot này, không truy cập trực tiếp bus.
 */
export interface InspectorSnapshot {
  sessionId: string | null;
  mode: "standard" | "enhanced" | null;
  direction: "send" | "receive" | null;
  active: boolean;
  events: ProtocolEvent[];
  pakeSteps: PakeStepSnapshot[];
  chunkStates: ChunkVisualState[];
  totalChunks: number;
  alphaChunks: number;
  betaChunks: number;
  resumedChunks: number;
  failoverChunks: number;
  verifiedChunks: number;
  bytesTransferred: number;
  totalBytes: number;
  currentSpeedBps: number;
  throughputHistory: ThroughputSample[];
}

/** Hàm callback được gọi mỗi khi snapshot thay đổi. */
type Listener = (snapshot: InspectorSnapshot) => void;

/**
 * Danh sách 5 bước xác thực mặc định của phiên (trạng thái ban đầu "pending").
 * Đây chính là chuỗi chuẩn của Croc: vào phòng → PAKE SPAKE2 P-256 →
 * HKDF-SHA-256 → xác nhận HMAC 2 chiều → luồng mã hóa AES-256-GCM.
 */
const DEFAULT_PAKE_STEPS: PakeStepSnapshot[] = [
  { id: "room", step: "room", label: "Join relay room", status: "pending" },
  { id: "pake", step: "pake", label: "PAKE key exchange (SPAKE2 P-256)", status: "pending" },
  { id: "hkdf", step: "hkdf", label: "Derive session key (HKDF-SHA-256)", status: "pending" },
  { id: "confirm", step: "confirm", label: "Mutual key confirmation (HMAC)", status: "pending" },
  { id: "stream", step: "stream", label: "Encrypted stream (AES-256-GCM)", status: "pending" },
];

/**
 * Tạo snapshot trống (chưa có phiên).
 * Lưu ý: sao chép nông từng bước PAKE (`{ ...s }`) để các phiên sau không
 * vô tình dùng chung object với DEFAULT_PAKE_STEPS.
 */
function createEmptySnapshot(): InspectorSnapshot {
  return {
    sessionId: null,
    mode: null,
    direction: null,
    active: false,
    events: [],
    pakeSteps: DEFAULT_PAKE_STEPS.map((s) => ({ ...s })),
    chunkStates: [],
    totalChunks: 0,
    alphaChunks: 0,
    betaChunks: 0,
    resumedChunks: 0,
    failoverChunks: 0,
    verifiedChunks: 0,
    bytesTransferred: 0,
    totalBytes: 0,
    currentSpeedBps: 0,
    throughputHistory: [],
  };
}

/**
 * Lớp hiện thực event bus (không export class, chỉ export singleton bên dưới).
 * Mọi thao tác mutate `state` đều kết thúc bằng `emit()` để báo cho listener.
 */
class ProtocolEventBus {
  /** Snapshot hiện tại — luôn được thay bằng object mới khi emit. */
  private state: InspectorSnapshot = createEmptySnapshot();
  /** Tập listener đang lắng nghe (Set tránh đăng ký trùng). */
  private listeners = new Set<Listener>();
  /** Bộ đếm tăng dần cho ID sự kiện (`evt-N`). */
  private seq = 0;

  /** Trả về snapshot mới nhất (đọc đồng bộ, dùng cho getSnapshot ngoài React). */
  getSnapshot(): InspectorSnapshot {
    return this.state;
  }

  /**
   * Đăng ký listener. Gọi listener NGAY LẬP TỨC với snapshot hiện tại để UI
   * đồng bộ trạng thái ban đầu. Trả về hàm hủy đăng ký (unsubscribe).
   */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Phát snapshot tới tất cả listener.
   * Tạo bản sao nông (`{ ...this.state }`) để mỗi lần emit là một tham chiếu
   * mới — giúp React nhận ra thay đổi mà không cần so sánh sâu.
   */
  private emit() {
    const next = { ...this.state };
    this.state = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  /**
   * Bắt đầu phiên mới: reset toàn bộ snapshot rồi ghi sự kiện khởi đầu.
   * Tham số:
   *  - sessionId: ID phiên (croc-send-... / croc-recv-...)
   *  - mode: "standard" | "enhanced"
   *  - direction: "send" | "receive"
   *  - totalBytes / totalChunks: ước lượng tổng dữ liệu (tùy chọn)
   * Chunk hiển thị bị chặn tối đa 512 ô (`Math.min(..., 512)`) để UI không bị
   * treo khi truyền file siêu lớn (hàng trăm nghìn chunk 32 KiB).
   */
  startSession(params: {
    sessionId: string;
    mode: "standard" | "enhanced";
    direction: "send" | "receive";
    totalBytes?: number;
    totalChunks?: number;
  }) {
    const chunkCount = Math.min(params.totalChunks ?? 0, 512);
    this.state = {
      ...createEmptySnapshot(),
      sessionId: params.sessionId,
      mode: params.mode,
      direction: params.direction,
      active: true,
      totalBytes: params.totalBytes ?? 0,
      totalChunks: params.totalChunks ?? 0,
      chunkStates: Array.from({ length: chunkCount }, () => "pending"),
    };
    this.logEvent({
      kind: "session",
      mode: params.mode,
      eventCode: params.direction === "send" ? "session-send-started" : "session-receive-started",
      title: params.direction === "send" ? "Send session started" : "Receive session started",
      detail: `${params.mode === "standard" ? "Standard Croc v11" : "Enhanced Dual-Relay / Manifest"}`,
    });
  }

  /**
   * Cập nhật trạng thái một bước PAKE ("active" khi đang chạy, "done" khi
   * xong, "error" khi lỗi) và đóng dấu thời gian. Chấp nhận cả id lẫn step
   * để tương thích với mọi nơi gọi.
   */
  setPakeStep(step: PakeStepId | string, status: "active" | "done" | "error") {
    const now = Date.now();
    this.state.pakeSteps = this.state.pakeSteps.map((item) =>
      item.id === step || item.step === step ? { ...item, status, timestamp: now } : item,
    );
    this.emit();
  }

  /**
   * Khởi tạo lại lưới chunk khi đã biết tổng số chunk/tổng byte thực tế
   * (ví dụ sau khi nhận `fileinfo` hoặc khi bắt đầu gửi). Reset mọi bộ đếm
   * alpha/beta/resumed/failover/verified về 0. Vẫn giới hạn 512 ô hiển thị.
   */
  initChunks(totalChunks: number, totalBytes: number) {
    const displayCount = Math.min(totalChunks, 512);
    this.state.totalChunks = totalChunks;
    this.state.totalBytes = totalBytes;
    this.state.chunkStates = Array.from({ length: displayCount }, () => "pending");
    this.state.alphaChunks = 0;
    this.state.betaChunks = 0;
    this.state.resumedChunks = 0;
    this.state.failoverChunks = 0;
    this.state.verifiedChunks = 0;
    this.emit();
  }

  /**
   * Đổi màu/trạng thái một ô chunk. `trackRoute` (tùy chọn) tăng bộ đếm
   * tương ứng theo đường truyền. Nếu chunk chuyển sang "verified"/"resumed"
   * thì tăng verifiedChunks. Chỉ số ngoài khoảng hiển thị (index >= 512)
   * vẫn được tính vào các bộ đếm nhưng bỏ qua việc tô ô.
   */
  updateChunkState(index: number, nextState: ChunkVisualState, trackRoute?: "alpha" | "beta" | "resumed" | "failover") {
    if (index >= 0 && index < this.state.chunkStates.length) {
      const updated = this.state.chunkStates.slice();
      updated[index] = nextState;
      this.state.chunkStates = updated;
    }
    if (trackRoute === "alpha") this.state.alphaChunks += 1;
    if (trackRoute === "beta") this.state.betaChunks += 1;
    if (trackRoute === "resumed") this.state.resumedChunks += 1;
    if (trackRoute === "failover") this.state.failoverChunks += 1;
    if (nextState === "verified" || nextState === "resumed") {
      this.state.verifiedChunks += 1;
    }
    this.emit();
  }

  /**
   * Ghi nhận tiến độ byte và tốc độ hiện tại (bytes/giây).
   * - `bytesPerSecond` được làm tròn và kẹp >= 0.
   * - Lịch sử throughput giữ 30 mẫu gần nhất (`slice(-29)` + mẫu mới) để
   *   vẽ sparkline mà không phình bộ nhớ.
   * - totalBytes chỉ cập nhật nếu > 0 (tránh ghi đè tổng đã biết bằng 0).
   */
  recordThroughput(bytesTransferred: number, totalBytes: number, bytesPerSecond: number) {
    this.state.bytesTransferred = bytesTransferred;
    if (totalBytes > 0) this.state.totalBytes = totalBytes;
    this.state.currentSpeedBps = Math.max(0, Math.round(bytesPerSecond));
    const sample: ThroughputSample = {
      timestamp: Date.now(),
      bytesPerSecond: this.state.currentSpeedBps,
    };
    this.state.throughputHistory = [...this.state.throughputHistory.slice(-29), sample];
    this.emit();
  }

  /**
   * Thêm sự kiện mới vào ĐẦU danh sách (mới nhất trước), tự sinh id `evt-N`
   * và timestamp. Cắt giữ tối đa 120 sự kiện để giới hạn bộ nhớ log.
   */
  logEvent(event: Omit<ProtocolEvent, "id" | "timestamp">) {
    const entry: ProtocolEvent = {
      ...event,
      id: `evt-${++this.seq}`,
      timestamp: Date.now(),
    };
    this.state.events = [entry, ...this.state.events].slice(0, 120);
    this.emit();
  }

  /**
   * Kết thúc phiên: đặt active=false và ghi sự kiện "complete" hoặc "error"
   * tùy `success`. `detail` là mô tả kết quả hiển thị cho người dùng.
   */
  finishSession(success: boolean, detail: string) {
    this.state.active = false;
    this.logEvent({
      kind: success ? "complete" : "error",
      mode: this.state.mode ?? "standard",
      eventCode: success ? "session-complete" : "session-error",
      title: success ? "Transfer completed" : "Transfer failed",
      detail,
    });
  }

  /** Xóa sạch trạng thái về snapshot trống và phát cho UI. */
  reset() {
    this.state = createEmptySnapshot();
    this.emit();
  }
}

/** Singleton dùng chung toàn bộ ứng dụng. */
export const protocolEventBus = new ProtocolEventBus();
