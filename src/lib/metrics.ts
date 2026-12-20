/**
 * metrics.ts — Bộ theo dõi thông lượng (throughput), ETA và tiến độ tệp theo thời gian thực.
 *
 * Mục đích:
 * - Tính tốc độ truyền (byte/giây) trên cửa sổ trượt (mặc định 3000ms) thay vì
 *   lấy trung bình toàn phiên, giúp số liệu phản ánh tức thời và mượt hơn.
 * - Phát hiện trạng thái treo (stall) khi không có tiến độ trong ngưỡng thời gian.
 * - Tính thời gian còn lại (ETA) từ tốc độ hiện tại và số byte còn lại.
 * - Cung cấp hook React useRollingMetrics để UI poll snapshot theo chu kỳ.
 * - Cung cấp hàm tiện ích định dạng tốc độ/ETA và tính tiến độ từng tệp cho 2 chế độ.
 */

import { useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from "react";

/**
 * Tiến độ của một tệp đơn lẻ trong danh sách tệp đang truyền.
 */
export interface FileProgress {
  /** Tên tệp hiển thị. */
  name: string;
  /** Tổng kích thước tệp (byte). */
  size: number;
  /** Số byte đã truyền của tệp này. */
  transferred: number;
  /** Đã truyền xong tệp hay chưa. */
  done: boolean;
}

/**
 * Ảnh chụp (snapshot) số liệu đo tại một thời điểm.
 */
export interface MetricsSnapshot {
  /** Tốc độ hiện tại (byte/giây) trên cửa sổ trượt. */
  speedBps: number;
  /** Thời gian còn lại ước tính (giây), null nếu chưa xác định được. */
  etaSeconds: number | null;
  /** Có đang bị treo (không có tiến độ) hay không. */
  isStalled: boolean;
}

/**
 * Tùy chọn khởi tạo cho RollingMetricsTracker.
 */
export interface RollingMetricsOptions {
  /** Độ dài cửa sổ trượt để tính tốc độ (ms), mặc định 3000. */
  windowDurationMs?: number;
  /** Ngưỡng thời gian không tiến độ để coi là treo (ms), mặc định 2000. */
  stallThresholdMs?: number;
  /** Hàm lấy thời gian hiện tại (ms), mặc định performance.now() hoặc Date.now(). */
  now?: () => number;
}

/**
 * Một mẫu đo tại thời điểm time với tổng số byte đã truyền là bytes.
 */
interface MetricSample {
  time: number;
  bytes: number;
}

/**
 * Real-time transfer throughput and ETA tracker using a sliding time window (default 3000ms).
 *
 * Bộ theo dõi tốc độ truyền và ETA theo thời gian thực dùng cửa sổ thời gian trượt.
 *
 * Cách hoạt động:
 * - Mỗi lần update(transferred, total) được gọi, thêm một mẫu {time, bytes} vào hàng đợi.
 * - Loại bỏ các mẫu cũ hơn windowDurationMs so với hiện tại.
 * - Tốc độ = (byte mới nhất - byte cũ nhất) / (thời gian mới nhất - thời gian cũ nhất).
 * - Nếu transferred không tăng quá stallThresholdMs -> đánh dấu isStalled và speed = 0.
 * - Nếu transferred giảm (phiên bị reset/restart) -> xoá mẫu và bắt đầu lại.
 */
export class RollingMetricsTracker {
  /** Độ dài cửa sổ trượt (ms). */
  private windowDurationMs: number;
  /** Ngưỡng phát hiện treo (ms). */
  private stallThresholdMs: number;
  /** Nguồn thời gian (có thể inject để test). */
  private now: () => number;

  /** Danh sách mẫu trong cửa sổ trượt. */
  private samples: MetricSample[] = [];
  /** Tổng byte đã truyền ở lần cập nhật trước. */
  private lastTransferredBytes = 0;
  /** Tổng byte cần truyền ở lần cập nhật trước. */
  private lastTotalBytes = 0;
  /** Thời điểm ghi nhận tiến độ gần nhất. */
  private lastProgressTime = 0;
  /** Trạng thái treo hiện tại. */
  private isStalledState = false;

  /**
   * Khởi tạo tracker với các tùy chọn mặc định.
   * Gọi reset() để đặt trạng thái ban đầu và mốc lastProgressTime.
   */
  constructor(options?: RollingMetricsOptions) {
    this.windowDurationMs = options?.windowDurationMs ?? 3000;
    this.stallThresholdMs = options?.stallThresholdMs ?? 2000;
    // Chọn nguồn thời gian đơn điệu (performance.now) nếu có, nếu không dùng Date.now.
    this.now =
      options?.now ??
      (() =>
        typeof performance !== "undefined" && performance.now
          ? performance.now()
          : Date.now());
    this.reset();
  }

  /**
   * Đặt lại toàn bộ trạng thái tracker về ban đầu (dùng khi bắt đầu phiên mới).
   */
  reset(): void {
    this.samples = [];
    this.lastTransferredBytes = 0;
    this.lastTotalBytes = 0;
    this.lastProgressTime = this.now();
    this.isStalledState = false;
  }

  /**
   * Cập nhật số byte đã truyền/tổng và trả về snapshot số liệu mới.
   *
   * Đầu vào:
   * - transferredBytes: tổng số byte đã truyền tới thời điểm hiện tại.
   * - totalBytes: tổng số byte của phiên (0 nếu chưa rõ).
   *
   * Đầu ra:
   * - MetricsSnapshot: speedBps, etaSeconds, isStalled.
   */
  update(transferredBytes: number, totalBytes: number): MetricsSnapshot {
    // Bước 1: Lấy thời điểm hiện tại và ghi nhớ tổng kích thước.
    const currentTime = this.now();
    this.lastTotalBytes = totalBytes;

    // Bước 2: So sánh với lần trước để phát hiện tiến độ mới hoặc khởi động lại.
    if (transferredBytes > this.lastTransferredBytes) {
      // Có tiến độ mới -> cập nhật mốc thời gian, số byte và xoá cờ treo.
      this.lastProgressTime = currentTime;
      this.lastTransferredBytes = transferredBytes;
      this.isStalledState = false;
    } else if (transferredBytes < this.lastTransferredBytes) {
      // Transfer was reset or restarted
      // Số byte giảm -> phiên bị reset/restart: bắt đầu lại cửa sổ đo.
      this.lastTransferredBytes = transferredBytes;
      this.lastProgressTime = currentTime;
      this.samples = [];
      this.isStalledState = false;
    }

    // Record sample
    // Bước 3: Ghi mẫu hiện tại vào cửa sổ trượt.
    this.samples.push({ time: currentTime, bytes: transferredBytes });

    // Discard samples older than the sliding window duration
    // Bước 4: Loại bỏ các mẫu nằm ngoài cửa sổ thời gian.
    const cutoff = currentTime - this.windowDurationMs;
    this.samples = this.samples.filter((s) => s.time >= cutoff);

    // Calculate throughput over the sliding window
    // Bước 5: Tính tốc độ từ chênh lệch byte/thời gian giữa mẫu cũ nhất và mới nhất.
    let speedBps = 0;
    if (this.samples.length >= 2) {
      const oldest = this.samples[0];
      const newest = this.samples[this.samples.length - 1];
      const deltaSec = (newest.time - oldest.time) / 1000;
      const deltaBytes = newest.bytes - oldest.bytes;
      if (deltaSec > 0 && deltaBytes > 0) {
        speedBps = deltaBytes / deltaSec;
      }
    }

    // Bước 6: Kiểm tra đã hoàn tất chưa (total > 0 và đã truyền đủ).
    const isComplete = totalBytes > 0 && transferredBytes >= totalBytes;

    // Detect stalls
    // Bước 7: Phát hiện treo — nếu chưa xong và quá stallThresholdMs không có tiến độ
    // thì đánh dấu treo và ép tốc độ về 0.
    if (isComplete) {
      this.isStalledState = false;
    } else if (currentTime - this.lastProgressTime >= this.stallThresholdMs) {
      this.isStalledState = true;
      speedBps = 0;
    }

    // Calculate ETA
    // Bước 8: Tính ETA — 0 nếu đã xong, null nếu treo/chưa có tốc độ,
    // ngược lại làm tròn (byte còn lại / tốc độ).
    let etaSeconds: number | null = null;
    if (isComplete) {
      etaSeconds = 0;
    } else if (this.isStalledState || speedBps <= 0) {
      etaSeconds = null;
    } else {
      const remainingBytes = Math.max(0, totalBytes - transferredBytes);
      etaSeconds = Math.round(remainingBytes / speedBps);
    }

    // Bước 9: Trả về snapshot kết quả.
    return {
      speedBps,
      etaSeconds,
      isStalled: this.isStalledState,
    };
  }

  /**
   * Lấy snapshot theo trạng thái đã lưu mà không cần người gọi truyền tham số.
   * Lưu ý: vẫn ghi thêm một mẫu mới tại thời điểm gọi (update lại với giá trị cũ).
   */
  getSnapshot(): MetricsSnapshot {
    return this.update(this.lastTransferredBytes, this.lastTotalBytes);
  }

  /** Trả về tốc độ hiện tại (byte/giây). */
  getSpeedBps(): number {
    return this.getSnapshot().speedBps;
  }

  /** Trả về ETA hiện tại (giây) hoặc null. */
  getEtaSeconds(): number | null {
    return this.getSnapshot().etaSeconds;
  }

  /** Trả về trạng thái treo hiện tại. */
  isStalled(): boolean {
    return this.isStalledState;
  }
}

/**
 * Formats a speed in bytes per second into human-readable units (e.g. "2.4 MB/s", "350 KB/s").
 *
 * Định dạng tốc độ byte/giây thành chuỗi dễ đọc với đơn vị B/s, KB/s, MB/s, GB/s.
 *
 * Đầu vào:
 * - speedBps: tốc độ byte/giây (có thể âm, NaN, Infinity).
 *
 * Đầu ra:
 * - Chuỗi tốc độ; trả về "0 B/s" nếu không hợp lệ hoặc <= 0.
 * - Đơn vị B/s làm tròn số nguyên; các đơn vị lớn chọn 0/1/2 chữ số thập phân
 *   tùy độ lớn và cắt các số 0 thừa ở cuối.
 */
export function formatSpeed(speedBps: number): string {
  // Bước 1: Chặn giá trị không hợp lệ hoặc không dương.
  if (!Number.isFinite(speedBps) || speedBps <= 0) return "0 B/s";
  // Bước 2: Chuẩn bị danh sách đơn vị và chia dần cho 1024.
  const units = ["B/s", "KB/s", "MB/s", "GB/s"];
  let value = speedBps;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  // Bước 3: Định dạng số theo độ lớn (>=100: 0 số lẻ, >=10: 1 số lẻ, còn lại: 2 số lẻ).
  if (unitIndex === 0) {
    return `${Math.round(value)} B/s`;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  const formatted =
    digits === 0
      ? Math.round(value).toString()
      : value.toFixed(digits).replace(/\.?0+$/, "");
  return `${formatted} ${units[unitIndex]}`;
}

/**
 * Formats an ETA in seconds into a friendly string (e.g. "1m 15s", "45s", "Đang tính..." / "Tạm dừng").
 *
 * Định dạng ETA (giây) thành chuỗi thân thiện.
 *
 * Đầu vào:
 * - etaSeconds: số giây còn lại, hoặc null nếu chưa xác định.
 * - isStalled: trạng thái treo (mặc định false).
 *
 * Đầu ra:
 * - "Tạm dừng" nếu đang treo.
 * - "Đang tính..." nếu etaSeconds null/không hợp lệ/âm.
 * - "0s" nếu <= 0; "Xm Ys" / "Xh Ym Zs" / "Xs" tùy độ lớn.
 */
export function formatEta(etaSeconds: number | null, isStalled = false): string {
  // Bước 1: Ưu tiên trạng thái treo, sau đó tới giá trị chưa xác định.
  if (isStalled) {
    return "Tạm dừng";
  }
  if (etaSeconds === null || !Number.isFinite(etaSeconds) || etaSeconds < 0) {
    return "Đang tính...";
  }
  // Bước 2: Làm tròn tổng giây và xử lý mốc 0.
  const totalSeconds = Math.round(etaSeconds);
  if (totalSeconds <= 0) {
    return "0s";
  }
  // Bước 3: Tách giờ/phút/giây.
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  // Bước 4: Ghép chuỗi theo đơn vị lớn nhất khác 0.
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

/**
 * Computes per-file progress for sequential file transfers (Standard Mode).
 *
 * Tính tiến độ từng tệp cho truyền tuần tự (Chế độ Chuẩn).
 *
 * Đầu vào:
 * - files: danh sách tệp {name, size} theo thứ tự truyền.
 * - currentFileIndex: chỉ số tệp đang truyền.
 * - currentFileBytes: số byte đã truyền của tệp hiện tại.
 *
 * Đầu ra:
 * - FileProgress[]: tệp trước currentFileIndex coi như xong 100%,
 *   tệp hiện tại dùng currentFileBytes (kẹp không vượt quá size),
 *   tệp sau coi như 0 byte chưa xong.
 */
export function calculateFileProgress(
  files: Array<{ name: string; size: number }>,
  currentFileIndex: number,
  currentFileBytes: number,
): FileProgress[] {
  return files.map((file, idx) => {
    // Bước 1: Tệp đã truyền xong trước tệp hiện tại -> toàn bộ size, done = true.
    if (idx < currentFileIndex) {
      return {
        name: file.name,
        size: file.size,
        transferred: file.size,
        done: true,
      };
    }
    // Bước 2: Tệp đang truyền -> kẹp byte theo size; tệp rỗng coi như đã xong.
    if (idx === currentFileIndex) {
      const transferred = Math.min(file.size, currentFileBytes);
      return {
        name: file.name,
        size: file.size,
        transferred,
        done: file.size > 0 ? transferred >= file.size : true,
      };
    }
    // Bước 3: Tệp chưa tới lượt -> chưa có byte nào, chưa xong.
    return {
      name: file.name,
      size: file.size,
      transferred: 0,
      done: false,
    };
  });
}

/**
 * Computes per-file progress from chunk completion (Enhanced Mode).
 *
 * Tính tiến độ từng tệp dựa trên danh sách chunk đã hoàn thành (Chế độ Nâng cao).
 * Mỗi chunk ánh xạ tới một fileIndex và có kích thước riêng; chunk đã xong
 * (globalIndex nằm trong completedChunkIndices) được cộng dồn byte vào tệp tương ứng.
 *
 * Đầu vào:
 * - files: danh sách tệp (có thể kèm relativePath và fileIndex).
 * - chunks: danh sách chunk {fileIndex, size, globalIndex}.
 * - completedChunkIndices: tập globalIndex của các chunk đã hoàn tất.
 *
 * Đầu ra:
 * - FileProgress[] với tên ưu tiên relativePath, byte được kẹp theo size tệp.
 */
export function calculateManifestFileProgress(
  files: Array<{ relativePath?: string; name: string; size: number; fileIndex?: number }>,
  chunks: Array<{ fileIndex: number; size: number; globalIndex: number }>,
  completedChunkIndices: Set<number>,
): FileProgress[] {
  // Bước 1: Khởi tạo mảng byte đã truyền cho từng tệp, ban đầu bằng 0.
  const transferredPerFile = new Array<number>(files.length).fill(0);
  // Bước 2: Duyệt các chunk đã hoàn thành và cộng dồn byte vào tệp tương ứng
  // (bỏ qua fileIndex nằm ngoài phạm vi để tránh lỗi dữ liệu).
  for (const chunk of chunks) {
    if (completedChunkIndices.has(chunk.globalIndex)) {
      if (chunk.fileIndex >= 0 && chunk.fileIndex < files.length) {
        transferredPerFile[chunk.fileIndex] += chunk.size;
      }
    }
  }
  // Bước 3: Sinh FileProgress cho từng tệp, kẹp byte theo size và xác định done.
  return files.map((file, idx) => {
    const transferred = Math.min(file.size, transferredPerFile[idx] || 0);
    return {
      name: file.relativePath || file.name,
      size: file.size,
      transferred,
      done: file.size > 0 ? transferred >= file.size : true,
    };
  });
}

/**
 * Kiểu trả về của hook useRollingMetrics: một tuple [metrics, setMetrics]
 * đồng thời gắn thêm thuộc tính .metrics và .setMetrics để truy cập tiện lợi.
 */
export type UseRollingMetricsResult = [
  MetricsSnapshot,
  Dispatch<SetStateAction<MetricsSnapshot>>,
] & {
  metrics: MetricsSnapshot;
  setMetrics: Dispatch<SetStateAction<MetricsSnapshot>>;
};

/**
 * React hook to poll and update rolling metrics snapshot over an interval while active.
 *
 * Poll snapshot từ RollingMetricsTracker theo chu kỳ khi đang hoạt động.
 *
 * Đầu vào:
 * - trackerRef: ref trỏ tới tracker (có thể null nếu chưa khởi tạo).
 * - isActive: chỉ bật interval khi true (ví dụ đang truyền).
 * - intervalMs: chu kỳ poll (ms), mặc định 500.
 *
 * Đầu ra:
 * - UseRollingMetricsResult: tuple [metrics, setMetrics] kèm thuộc tính tương ứng.
 */
export function useRollingMetrics(
  trackerRef: RefObject<RollingMetricsTracker | null>,
  isActive: boolean,
  intervalMs = 500,
): UseRollingMetricsResult {
  // Bước 1: Khởi tạo state snapshot mặc định (tốc độ 0, chưa có ETA, không treo).
  const [metrics, setMetrics] = useState<MetricsSnapshot>({
    speedBps: 0,
    etaSeconds: null,
    isStalled: false,
  });

  // Bước 2: Đăng ký interval khi isActive = true; mỗi tick lấy snapshot mới từ tracker.
  // Cleanup clearInterval khi component unmount hoặc tham số thay đổi.
  useEffect(() => {
    if (!isActive) return;
    const interval = setInterval(() => {
      if (trackerRef.current) {
        setMetrics(trackerRef.current.getSnapshot());
      }
    }, intervalMs);
    return () => clearInterval(interval);
  }, [isActive, intervalMs, trackerRef]);

  // Bước 3: Đóng gói tuple và gắn thêm thuộc tính .metrics/.setMetrics để tương thích
  // với các cách gọi khác nhau ở component tiêu thụ.
  const tuple = [metrics, setMetrics] as unknown as UseRollingMetricsResult;
  tuple.metrics = metrics;
  tuple.setMetrics = setMetrics;
  return tuple;
}
