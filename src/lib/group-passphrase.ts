/**
 * group-passphrase.ts — Mã nhóm (Group Passphrase) xoay vòng hàng tháng.
 *
 * Mục đích:
 * - Cho phép cả nhóm dùng chung một "mật khẩu gốc" (sharedSecret) duy nhất.
 * - Mỗi tháng (theo giờ UTC, chu kỳ YYYY-MM) tự động suy ra (derive) một Codephrase
 *   3 từ EFF giống nhau trên mọi thiết bị, không cần gửi mã qua kênh chat.
 *
 * Cơ chế mật mã:
 * - HKDF-SHA-256 với:
 *   + ikm  = sharedSecret (đã trim)
 *   + salt = "crocflow-group-v1:<YYYY-MM>"
 *   + info = "monthly-rotating-codephrase"
 *   + đầu ra 256 bit (32 byte).
 * - Byte 0, 4, 8 (big-endian uint32) chia lấy dư cho độ dài danh sách EFF -> 3 từ.
 * - Byte 12..15 dùng làm fingerprint hex 8 ký tự để đối chiếu nhanh giữa các thiết bị.
 *
 * Lưu trữ:
 * - Danh sách bản ghi nhóm được lưu trong localStorage dưới khóa GROUP_STORAGE_KEY.
 */

import { effWords } from "../protocol/croc/eff-wordlist";

/**
 * Bản ghi một nhóm được người dùng cấu hình và lưu cục bộ.
 */
export interface GroupPassphraseRecord {
  /** ID duy nhất của bản ghi nhóm. */
  id: string;
  /** Tên nhóm hiển thị cho người dùng. */
  groupName: string;
  /** Mật khẩu gốc dùng chung của cả nhóm (đầu vào cho HKDF). */
  sharedSecret: string;
  /** Chu kỳ xoay vòng; hiện chỉ hỗ trợ "monthly". */
  rotationCycle: "monthly";
  /** Thời điểm tạo bản ghi (ms kể từ epoch). */
  createdAt: number;
}

/**
 * Kết quả suy ra mã nhóm cho một kỳ (tháng) cụ thể.
 */
export interface DerivedGroupCode {
  /** Kỳ dạng YYYY-MM (giờ UTC). */
  period: string;
  /** Codephrase 3 từ EFF nối bằng dấu "-". */
  codephrase: string;
  /** Ngày xoay vòng kế tiếp dạng YYYY-MM-01. */
  nextRotationDate: string;
  /** Vân tay hex 8 ký tự (4 byte đầu của phần fingerprint) để đối chiếu. */
  fingerprint: string;
}

/** Khóa localStorage dùng để lưu danh sách GroupPassphraseRecord. */
const GROUP_STORAGE_KEY = "crocflow-group-passphrases-v1";

/**
 * Định dạng một mốc thời gian thành kỳ tháng "YYYY-MM" theo giờ UTC.
 *
 * Đầu vào:
 * - date: mốc thời gian cần định dạng (mặc định thời điểm hiện tại).
 *
 * Đầu ra:
 * - Chuỗi "YYYY-MM", ví dụ "2026-12".
 *
 * Vì sao dùng UTC: để mọi thiết bị trên thế giới đổi mã vào cùng một thời điểm
 * (00:00 UTC ngày 01 mỗi tháng), tránh lệch múi giờ.
 */
export function formatMonthlyPeriod(date: Date = new Date()): string {
  // Bước 1: Lấy năm UTC.
  const year = date.getUTCFullYear();
  // Bước 2: Lấy tháng UTC (0-based), cộng 1 và đệm 0 thành 2 chữ số.
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  // Bước 3: Ghép thành chuỗi kỳ.
  return `${year}-${month}`;
}

/**
 * Tính ngày xoay vòng kế tiếp (ngày 01 của tháng sau) từ kỳ "YYYY-MM".
 *
 * Đầu vào:
 * - period: chuỗi kỳ dạng "YYYY-MM".
 *
 * Đầu ra:
 * - Chuỗi "YYYY-MM-01" cho tháng kế tiếp; nếu period không hợp lệ trả về "01 tháng sau".
 */
export function getNextMonthlyRotationDate(period: string): string {
  // Bước 1: Phân tích năm/tháng bằng regex; nếu sai định dạng trả về chuỗi dự phòng.
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  if (!match) return "01 tháng sau";
  const year = Number(match[1]);
  const month = Number(match[2]);
  // Bước 2: Xử lý cuộn năm khi tháng 12 -> tháng 1 năm sau.
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  // Bước 3: Ghép ngày 01, đệm tháng 2 chữ số.
  return `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`;
}

/**
 * Deterministically derives a Croc-compatible 3-word EFF Codephrase bound to a
 * shared team secret and a monthly rotation cycle (YYYY-MM) using HKDF-SHA-256.
 *
 * Suy ra mã nhóm 3 từ EFF từ mật khẩu gốc + kỳ tháng bằng HKDF-SHA-256.
 *
 * Đầu vào:
 * - sharedSecret: mật khẩu gốc của nhóm (tối thiểu 4 ký tự sau khi trim).
 * - period: kỳ tháng "YYYY-MM" (mặc định tháng hiện tại theo UTC).
 *
 * Đầu ra:
 * - DerivedGroupCode gồm period, codephrase, nextRotationDate, fingerprint.
 *
 * Lỗi:
 * - Ném Error nếu sharedSecret rỗng hoặc ngắn hơn 4 ký tự.
 */
export async function deriveMonthlyGroupCode(
  sharedSecret: string,
  period: string = formatMonthlyPeriod(),
): Promise<DerivedGroupCode> {
  // Bước 1: Chuẩn hóa và kiểm tra độ dài tối thiểu của mật khẩu nhóm.
  const secret = sharedSecret.trim();
  if (secret.length < 4) {
    throw new Error("Mật khẩu nhóm cần tối thiểu 4 ký tự");
  }
  // Bước 2: Mã hóa mật khẩu thành byte UTF-8 và nạp làm khóa đầu vào (ikm) cho HKDF.
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    "HKDF",
    false,
    ["deriveBits"],
  );
  // Bước 3: Trích xuất 256 bit qua HKDF-SHA-256; salt gắn với kỳ tháng để xoay mã,
  // info cố định định danh mục đích sử dụng khóa.
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode(`crocflow-group-v1:${period}`),
      info: encoder.encode("monthly-rotating-codephrase"),
    },
    keyMaterial,
    256,
  );
  const bytes = new Uint8Array(derivedBits);
  const view = new DataView(bytes.buffer);

  // Bước 4: Đọc 3 số uint32 big-endian tại byte 0, 4, 8 và modulo danh sách từ EFF -> 3 từ.
  const w1 = effWords[view.getUint32(0, false) % effWords.length];
  const w2 = effWords[view.getUint32(4, false) % effWords.length];
  const w3 = effWords[view.getUint32(8, false) % effWords.length];
  // Bước 5: Lấy 4 byte tiếp theo (12..15) làm fingerprint hex 8 ký tự.
  const fingerprint = Array.from(bytes.slice(12, 16), (b) => b.toString(16).padStart(2, "0")).join("");

  // Bước 6: Trả về toàn bộ thông tin suy dẫn.
  return {
    period,
    codephrase: `${w1}-${w2}-${w3}`,
    nextRotationDate: getNextMonthlyRotationDate(period),
    fingerprint,
  };
}

/**
 * Đọc danh sách bản ghi nhóm từ localStorage.
 *
 * Đầu ra:
 * - Mảng GroupPassphraseRecord; trả về [] nếu chưa có dữ liệu, JSON hỏng,
 *   hoặc môi trường không cho phép truy cập localStorage.
 */
export function loadGroupPassphrases(): GroupPassphraseRecord[] {
  try {
    // Bước 1: Đọc chuỗi JSON thô theo khóa lưu trữ.
    const raw = localStorage.getItem(GROUP_STORAGE_KEY);
    if (!raw) return [];
    // Bước 2: Parse JSON và chỉ chấp nhận nếu là mảng.
    const parsed = JSON.parse(raw) as GroupPassphraseRecord[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // Bước 3: Lỗi parse hoặc lỗi truy cập storage -> coi như danh sách rỗng.
    return [];
  }
}

/**
 * Ghi danh sách bản ghi nhóm vào localStorage dưới dạng JSON.
 *
 * Đầu vào:
 * - records: mảng bản ghi cần lưu.
 *
 * Lưu ý: Bỏ qua lỗi ghi (ví dụ hết quota, chế độ riêng tư) để UI không bị crash.
 */
export function saveGroupPassphrases(records: GroupPassphraseRecord[]): void {
  try {
    localStorage.setItem(GROUP_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Ignore storage write errors
  }
}
