/**
 * ============================================================================
 * bundle-progress.ts — Tính tiến độ cho bundle nhiều file nhỏ
 * ============================================================================
 * Bối cảnh:
 *   Một bundle là chuỗi byte nối tiếp của nhiều file thành viên. Khi nhận/gửi
 *   từng chunk 32 KiB của payload bundle, ta cần quy đổi vị trí byte trong
 *   bundle về tiến độ của TỪNG file thành viên để báo lên UI (onProgress) và
 *   cập nhật tổng đã truyền.
 *
 * Đặc điểm quan trọng:
 *   - Data workers (nhiều socket song song) báo các chunk đã căn lề, không
 *     trùng lặp; lớp này vẫn giữ `positions` (Set) để đảm bảo cộng dồn
 *     idempotent (báo lại cùng vị trí không bị tính hai lần) mà không cần
 *     quét lại các khoảng đã cộng.
 *   - add(position, length) trả về danh sách index các thành viên bị ảnh
 *     hưởng để nơi gọi chỉ phát onProgress cho file thay đổi.
 *   - length === 0 dùng như "khởi tạo": trả về TẤT CẢ thành viên để UI hiện
 *     thanh tiến trình 0% cho từng file (update(0, 0)).
 */

import type { TransferCallbacks } from "./types";

/** Một file thành viên trong bundle: index gốc trong offer, kích thước, offset trong payload bundle. */
type Member = { index: number; size: number; offset: number };

/**
 * Bộ đếm tiến độ bundle: theo dõi byte đã nhận cho từng thành viên và tổng.
 * `bytes[i]` là số byte đã ghi của thành viên thứ i; `totalBytes` là tổng
 * byte của cả bundle đã ghi.
 */
export class BundleProgress {
  readonly bytes: number[];
  totalBytes = 0;
  private positions = new Set<number>();
  constructor(private members: Member[]) {
    this.bytes = members.map(() => 0);
  }
  /**
   * Cộng thêm một đoạn [position, position + length) của payload bundle.
   * - length === 0: trả về tất cả index (tín hiệu khởi tạo UI), không cộng gì.
   * - position đã gặp: bỏ qua (idempotent), trả về [].
   * - Với mỗi thành viên, tính phần giao (overlap) giữa đoạn và
   *   [offset, offset + size); phần giao > 0 thì cộng vào bytes[i] và
   *   totalBytes, ghi nhận index vào `changed`.
   * Trả về danh sách index thành viên có thay đổi.
   */
  add(position: number, length: number): number[] {
    if (length === 0) return this.members.map((_, i) => i);
    if (this.positions.has(position)) return [];
    this.positions.add(position);
    const changed: number[] = [];
    for (let i = 0; i < this.members.length; i++) {
      const { offset, size } = this.members[i];
      const count = Math.max(
        0,
        Math.min(offset + size, position + length) - Math.max(offset, position),
      );
      if (count === 0) continue;
      this.bytes[i] += count;
      this.totalBytes += count;
      changed.push(i);
    }
    return changed;
  }
}

/**
 * Tạo hàm cập nhật tiến độ cho một bundle.
 * Tham số:
 *  - indices: danh sách index file gốc trong offer
 *  - offsets: vị trí bắt đầu của từng file trong payload bundle
 *  - fileCount: tổng số file của cả offer (cho onProgress.fileCount)
 *  - fileAt: tra cứu { size, name } theo index gốc
 *  - beforeBundle: tổng byte đã truyền của các unit TRƯỚC bundle này
 *  - totalSize: tổng byte của cả phiên (cho onProgress.totalSize)
 *  - callbacks: callback UI (onProgress)
 *  - onTotal: callback cập nhật biến tổng đã truyền ở nơi gọi
 * Trả về hàm update(position, length) gọi mỗi khi có chunk tại vị trí
 * position với độ dài length trong payload bundle (hoặc update(0, 0) để khởi
 * tạo tất cả thanh tiến trình về 0).
 */
export function createBundleProgress(
  indices: number[],
  offsets: number[],
  fileCount: number,
  fileAt: (index: number) => { size: number; name: string },
  beforeBundle: number,
  totalSize: number,
  callbacks: TransferCallbacks,
  onTotal: (bytes: number) => void,
) {
  // Gắn thông tin offset + kích thước + tên cho từng thành viên.
  const members = indices.map((index, i) => ({
    index,
    offset: offsets[i],
    ...fileAt(index),
  }));
  const progress = new BundleProgress(members);
  return (position: number, length: number) => {
    // Cập nhật bộ đếm, tính tổng đã truyền toàn phiên.
    const changed = progress.add(position, length);
    const totalBytes = beforeBundle + progress.totalBytes;
    onTotal(totalBytes);
    // Chỉ phát onProgress cho các file thành viên thực sự tăng byte.
    for (const i of changed) {
      const member = members[i];
      callbacks.onProgress?.({
        fileIndex: member.index,
        fileCount,
        fileName: member.name,
        fileBytes: progress.bytes[i],
        fileSize: member.size,
        totalBytes,
        totalSize,
      });
    }
  };
}
