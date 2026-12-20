/**
 * ============================================================================
 * bundle.ts — Giao thức "small-file-bundles-v1" (gom nhiều file nhỏ)
 * ============================================================================
 * Bối cảnh:
 *   Croc chuẩn gửi từng file một theo giao thức recipientready →
 *   close-sender → close-recipient. Với hàng trăm file nhỏ, chi phí round-trip
 *   control channel rất lớn. Bundle v1 cho phép gom nhiều file nhỏ (mỗi file
 *   <= 1 MiB, tổng <= 8 MiB, tối đa 128 file) thành MỘT payload liên tiếp,
 *   truyền qua data channel như một "file ảo", kiểm tra hash tổng (xxhash)
 *   rồi tách lại từng file ở phía nhận.
 *
 * Các khái niệm:
 *   - BundleControlGuard: giám sát control channel trong lúc data đang chạy.
 *   - BUNDLE_LIMITS: giới hạn mặc định (maxBytes 8 MiB, maxFiles 128).
 *   - validateBundleRequest / validateBundleOffer / validateBundleAck:
 *     kiểm tra các bản tin JSON trao đổi qua control channel (đã mã hóa).
 *   - planBundles: thuật toán gom nhóm file theo ràng buộc.
 *   - BundleLifecycle: state machine id/pha của bundle để chống tái sử dụng
 *     ID hoặc đi sai thứ tự request → offer → ready → done → closed.
 *   - decodeBundleJSON / bundleID: parse & kiểm tra kích thước control bundle.
 *
 * Ghi chú bảo mật:
 *   Mọi bản tin bundle đều nằm trên control channel ĐÃ mã hóa AES-256-GCM
 *   sau khi trao đổi khóa PAKE, nhưng vẫn phải validate chặt (allowlist field,
 *   biên kích thước, chỉ số tăng dần, khớp limits) vì peer có thể độc hại.
 */

import { textDecoder } from "./bytes";
import type { CrocMessage } from "./types";

/**
 * Bộ giám sát control message kế tiếp trong lúc bundle payload đang truyền.
 *
 * Vấn đề: trong lúc data workers và destination đang bận ghi file, control
 * channel vẫn có thể nhận bản tin từ peer. Nếu peer gửi `error` hoặc một bản
 * tin bất ngờ (hoặc đóng kết nối) thì phải hủy ngay việc ghi đích, KHÔNG để
 * bản tin xấu nằm trong hàng đợi tới sau khi đã "commit" file ra đích.
 *
 * Cách hoạt động:
 *   - Nhận sẵn promise `next` của control message kế tiếp (receiveControl).
 *   - Nếu message đến TRƯỚC khi allowClosed() được gọi:
 *       + nếu là "error" → fail với thông điệp của peer;
 *       + nếu là bản tin khác → fail "Unexpected peer message during bundle
 *         payload".
 *     fail() abort controller (signal) → mọi thao tác ghi/hash đang chờ
 *     nhận tín hiệu hủy, đồng thời reject promise `failure`.
 *   - `next` vẫn trả message gốc cho nơi await (vd chờ `bundle-closed`).
 *   - Khi xong phần ghi đích, gọi `allowClosed()` để chấp nhận message kế
 *     tiếp là bản tin đóng bundle.
 *   - Nối với AbortSignal cha (`parent`) để hủy dây chuyền khi user cancel.
 */
export class BundleControlGuard {
  /** Controller nội bộ phát tín hiệu hủy tới các bước ghi/hash. */
  private controller = new AbortController();
  /** Lỗi đầu tiên (chỉ ghi nhận một lần). */
  private failed?: Error;
  /** Cờ cho phép message kế tiếp là bản tin đóng bundle hợp lệ. */
  private acceptingClosed = false;
  /** Hàm reject của promise `failure`. */
  private rejectFailure!: (error: Error) => void;
  /** Promise chỉ reject khi guard phát hiện lỗi (dùng Promise.race). */
  readonly failure: Promise<never>;
  /** Promise của control message kế tiếp, đã gắn logic kiểm tra. */
  readonly next: Promise<CrocMessage>;
  /** AbortSignal để truyền vào sink/verify/commitMembers. */
  readonly signal: AbortSignal;
  /** Handler hủy khi parent abort. */
  private abort = () =>
    this.fail(new DOMException("Transfer cancelled", "AbortError"));
  constructor(
    /** Promise nhận control message kế tiếp (thường là receiveControl(control, key)). */
    next: Promise<CrocMessage>,
    /** AbortSignal phiên truyền (tùy chọn). */
    private parent?: AbortSignal,
  ) {
    this.signal = this.controller.signal;
    this.failure = new Promise<never>((_, reject) => {
      this.rejectFailure = reject;
    });
    // Tránh unhandled rejection khi không ai await failure.
    void this.failure.catch(() => undefined);
    // Khi message kế tiếp tới: nếu chưa cho phép đóng → fail.
    this.next = next.then(
      (message) => {
        if (!this.acceptingClosed)
          this.fail(
            new Error(
              message.t === "error"
                ? message.m || "Sender cancelled"
                : `Unexpected peer message during bundle payload: ${message.t}`,
            ),
          );
        return message;
      },
      (error) => {
        // Lỗi khi đọc control (mất kết nối...) cũng đánh dấu fail.
        const failure =
          error instanceof Error ? error : new Error(String(error));
        this.fail(failure);
        throw failure;
      },
    );
    void this.next.catch(() => undefined);
    // Hủy theo tín hiệu cha nếu có.
    parent?.addEventListener("abort", this.abort, { once: true });
    if (parent?.aborted) this.abort();
  }
  /** Ghi nhận lỗi đầu tiên: abort signal + reject failure. */
  private fail(error: Error) {
    if (this.failed) return;
    this.failed = error;
    this.controller.abort(error);
    this.rejectFailure(error);
  }
  /** Cho phép message kế tiếp là bản tin đóng bundle (gọi sau khi commit xong). */
  allowClosed() {
    this.check();
    this.acceptingClosed = true;
  }
  /** Ném lỗi đã ghi nhận (nếu có) — dùng làm checkpoint giữa các bước. */
  check() {
    if (this.failed) throw this.failed;
  }
  /** Gỡ listener khỏi parent (gọi trong finally). */
  dispose() {
    this.parent?.removeEventListener("abort", this.abort);
  }
}

/** Tên feature quảng bá trong trường `f` của bản tin `pake` (control channel). */
export const BUNDLE_FEATURE = "small-file-bundles-v1";
/** Kích thước tối đa của một file thành viên được phép gom bundle: 1 MiB. */
export const BUNDLE_MAX_FILE_BYTES = 1 << 20;
/** Kích thước tối đa của một bản tin control JSON bundle: 16 KiB. */
export const BUNDLE_MAX_CONTROL_BYTES = 16 << 10;
/** Giới hạn mặc định: tổng payload 8 MiB, tối đa 128 file. */
export const BUNDLE_LIMITS = { maxBytes: 8 << 20, maxFiles: 128 };
export type BundleLimits = typeof BUNDLE_LIMITS;
/** Mô tả một file thành viên khi lập kế hoạch gom bundle. */
export type BundleMember = {
  size: number;
  eligible: boolean;
  requested: boolean;
};
/** Bản tin `bundle-request` (recipient → sender) trên control channel. */
export type BundleRequest = {
  id: number;
  indices: number[];
  limits: BundleLimits;
  MachineID: string;
  ExternalIP?: string;
  ReconnectVersion: number;
};
/** Bản tin `bundle-offer` (sender → recipient): mô tả payload bundle. */
export type BundleOffer = {
  id: number;
  size: number;
  hash: string;
  compressed: boolean;
};
/**
 * Kiểm tra giá trị `BundleLimits` từ peer/tin cậy nội bộ:
 *  - maxBytes: số nguyên dương <= 32 MiB
 *  - maxFiles: số nguyên 4..128
 * Ném "Invalid bundle limits" nếu sai. Trả về chính object để tiện chain.
 */
export function validateBundleLimits(value: unknown): BundleLimits {
  const limits = value as BundleLimits | undefined;
  if (
    !limits ||
    !Number.isInteger(limits.maxBytes) ||
    limits.maxBytes <= 0 ||
    limits.maxBytes > 32 << 20 ||
    !Number.isInteger(limits.maxFiles) ||
    limits.maxFiles < 4 ||
    limits.maxFiles > 128
  )
    throw new Error("Invalid bundle limits");
  return limits;
}

/**
 * Tính giới hạn hiệu lực = giao (min) của hai bộ limits (hai phía phải cùng
 * tuân thủ giới hạn chặt hơn). Validate cả hai trước khi lấy min.
 */
export function effectiveBundleLimits(
  a: BundleLimits,
  b: BundleLimits,
): BundleLimits {
  validateBundleLimits(a);
  validateBundleLimits(b);
  return {
    maxBytes: Math.min(a.maxBytes, b.maxBytes),
    maxFiles: Math.min(a.maxFiles, b.maxFiles),
  };
}

/**
 * Lập kế hoạch chia danh sách file thành các "unit" truyền tải:
 *   - Mỗi unit là mảng index file. Unit có >= 4 phần tử sẽ được truyền dạng
 *     bundle; unit 1 phần tử (hoặc < 4 — nhưng flush chỉ giữ group >= 4)
 *     được truyền lẻ theo giao thức thường.
 *   - Chỉ file `requested` mới được đưa vào kế hoạch.
 *   - File không `eligible` sẽ đẩy (flush) nhóm hiện tại rồi đi lẻ; điều này
 *     đảm bảo bundle chỉ chứa các index LIÊN TIẾP (không vượt qua file không
 *     hợp lệ) — khớp với kiểm tra "Bundle crosses ineligible member" ở
 *     validateBundleRequest.
 *   - Khi nhóm đủ `limits.maxFiles` hoặc cộng thêm file vượt `maxBytes` thì
 *     flush nhóm hiện tại.
 *   - Nhóm cuối < 4 file được tách thành từng unit đơn lẻ.
 */
export function planBundles(
  members: BundleMember[],
  limits: BundleLimits,
): number[][] {
  validateBundleLimits(limits);
  const units: number[][] = [];
  let group: number[] = [],
    size = 0;
  /** Đóng nhóm hiện tại: >= 4 file → 1 bundle, ngược lại tách lẻ từng file. */
  const flush = () => {
    if (group.length >= 4) units.push(group);
    else for (const index of group) units.push([index]);
    group = [];
    size = 0;
  };
  members.forEach((member, index) => {
    // Điều kiện đủ để một file nằm trong bundle.
    const eligible =
      member.eligible &&
      member.size > 0 &&
      member.size <= BUNDLE_MAX_FILE_BYTES &&
      member.size <= limits.maxBytes;
    // File không đủ điều kiện cắt ngang nhóm đang gom.
    if (!eligible) flush();
    if (!member.requested) return;
    if (!eligible) {
      units.push([index]);
      return;
    }
    // Nhóm đầy file hoặc tràn byte → chốt nhóm, mở nhóm mới.
    if (
      group.length === limits.maxFiles ||
      size + member.size > limits.maxBytes
    )
      flush();
    group.push(index);
    size += member.size;
  });
  flush();
  return units;
}

/**
 * Giải mã payload JSON của bản tin control bundle:
 *  - Bắt buộc có dữ liệu và <= BUNDLE_MAX_CONTROL_BYTES (16 KiB) để chống
 *    DoS parse JSON.
 *  - Phải là object thường (không array/null).
 * Trả về Record<string, unknown> để các hàm validate chuyên biệt xử lý tiếp.
 */
export function decodeBundleJSON(
  bytes: Uint8Array | undefined,
): Record<string, unknown> {
  if (!bytes || bytes.byteLength > BUNDLE_MAX_CONTROL_BYTES)
    throw new Error("Invalid bundle control size");
  const value: unknown = JSON.parse(textDecoder.decode(bytes));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid bundle control");
  return value as Record<string, unknown>;
}

/** Kiểm tra ID bundle: số nguyên dương trong khoảng 1..0xffffffff. */
export function bundleID(id: unknown): number {
  if (
    !Number.isInteger(id) ||
    (id as number) <= 0 ||
    (id as number) > 0xffffffff
  )
    throw new Error("Invalid bundle ID");
  return id as number;
}

/**
 * Kiểm tra `bundle-request` do recipient gửi (sender gọi hàm này):
 *   1. Allowlist field: chỉ id, indices, limits, MachineID, ExternalIP,
 *      ReconnectVersion — field lạ bị từ chối.
 *   2. ID hợp lệ; limits hiệu lực = min(limits của sender, limits của peer).
 *   3. indices: mảng tối thiểu 4 phần tử, <= limits.maxFiles, mỗi index là số
 *      nguyên tăng nghiêm ngặt, trong biên [0, members.length).
 *   4. Từng file thành viên phải eligible, size 1..1 MiB, tổng <= maxBytes.
 *   5. Nhóm index phải LIÊN TIẾP qua các file eligible (không nhảy qua file
 *      không hợp lệ nằm giữa).
 *   6. MachineID/ReconnectVersion/ExternalIP đúng kiểu.
 * Trả về: request gốc, id, mảng offsets byte của từng thành viên trong payload
 * bundle nối tiếp, và tổng size.
 */
export function validateBundleRequest(
  value: Record<string, unknown>,
  members: BundleMember[],
  sender: BundleLimits,
) {
  const allowed = [
    "id",
    "indices",
    "limits",
    "MachineID",
    "ExternalIP",
    "ReconnectVersion",
  ];
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error("Unknown bundle request field");
  const id = bundleID(value.id);
  const limits = effectiveBundleLimits(
    sender,
    validateBundleLimits(value.limits),
  );
  const indices = value.indices as number[];
  if (
    !Array.isArray(indices) ||
    indices.length < 4 ||
    indices.length > limits.maxFiles
  )
    throw new Error("Invalid bundle member count");
  let size = 0,
    last = -1;
  const offsets: number[] = [];
  for (const index of indices) {
    if (
      !Number.isInteger(index) ||
      index <= last ||
      index < 0 ||
      index >= members.length
    )
      throw new Error("Invalid, duplicate, or unordered bundle index");
    const member = members[index];
    if (
      !member.eligible ||
      member.size <= 0 ||
      member.size > BUNDLE_MAX_FILE_BYTES ||
      size + member.size > limits.maxBytes
    )
      throw new Error("Ineligible or oversized bundle member");
    // Mọi file nằm giữa thành viên trước và thành viên này phải eligible
    // (bundle phải phủ một dải index liên tiếp không lỗ hổng).
    for (let j = last + 1; last >= 0 && j < index; j++)
      if (!members[j].eligible)
        throw new Error("Bundle crosses ineligible member");
    offsets.push(size);
    size += member.size;
    last = index;
  }
  if (
    typeof value.MachineID !== "string" ||
    !Number.isInteger(value.ReconnectVersion) ||
    (value.ExternalIP !== undefined && typeof value.ExternalIP !== "string")
  )
    throw new Error("Invalid bundle receiver identity");
  return { request: value as BundleRequest, id, offsets, size };
}

/**
 * Kiểm tra `bundle-offer` (recipient nhận từ sender):
 *  - Chỉ chứa đúng 4 field id/size/hash/compressed.
 *  - id phải khớp request hiện tại; size khớp tổng kích thước đã yêu cầu.
 *  - compressed là boolean; nếu hai bên thống nhất NoCompress thì sender
 *    không được báo compressed=true.
 *  - hash là chuỗi base64 độ dài cố định 11 ký tự + "=" (8 byte xxhash).
 */
export function validateBundleOffer(
  value: Record<string, unknown>,
  id: number,
  size: number,
  noCompress: boolean,
): BundleOffer {
  if (
    Object.keys(value).some(
      (key) => !["id", "size", "hash", "compressed"].includes(key),
    ) ||
    value.id !== bundleID(id) ||
    value.size !== size ||
    typeof value.compressed !== "boolean" ||
    (noCompress && value.compressed) ||
    typeof value.hash !== "string" ||
    !/^[A-Za-z0-9+/]{11}=$/.test(value.hash)
  )
    throw new Error("Bundle offer does not match request");
  return value as BundleOffer;
}

/** Kiểm tra bản tin xác nhận (`bundle-ready` / `bundle-done` / `bundle-closed`): đúng 1 field id khớp. */
export function validateBundleAck(value: Record<string, unknown>, id: number) {
  if (Object.keys(value).length !== 1 || value.id !== bundleID(id))
    throw new Error("Bundle acknowledgement does not match request");
}

/** Các pha hợp lệ của vòng đời bundle (rỗng = chưa có bundle nào). */
type BundlePhase = "" | "request" | "offer" | "ready" | "done" | "closed";

/**
 * State machine vòng đời bundle, dùng chung cho cả sender và recipient:
 *   request → offer → ready → done → closed (rồi reset).
 * Bảo đảm:
 *   - Không mở bundle mới khi bundle trước chưa closed.
 *   - ID bundle mới phải > ID trước (đơn điệu tăng).
 *   - Chỉ được chuyển pha đúng thứ tự, đúng ID đang active.
 */
export class BundleLifecycle {
  /** ID lớn nhất đã cấp (đơn điệu tăng). */
  lastID = 0;
  /** ID bundle đang xử lý (0 nếu không có). */
  activeID = 0;
  phase: BundlePhase = "";
  /** Bắt đầu bundle mới với ID hợp lệ, chưa dùng. */
  request(id: number) {
    bundleID(id);
    if (this.activeID || id <= this.lastID)
      throw new Error("Invalid or reused bundle request ID");
    this.lastID = this.activeID = id;
    this.phase = "request";
  }
  /** Chuyển sang pha kế tiếp; ném lỗi nếu sai thứ tự hoặc sai ID. */
  advance(id: number, operation: Exclude<BundlePhase, "" | "request">) {
    const next: Record<string, string> = {
      request: "offer",
      offer: "ready",
      ready: "done",
      done: "closed",
    };
    if (!id || id !== this.activeID || next[this.phase] !== operation)
      throw new Error("Invalid bundle lifecycle transition");
    this.phase = operation;
    // Đóng bundle xong thì giải phóng activeID để có thể mở bundle mới.
    if (operation === "closed") {
      this.activeID = 0;
      this.phase = "";
    }
  }
}
