/**
 * codephrase.ts — Sinh và phân tích cụm mật khẩu (codephrase) của croc.
 *
 * Khái niệm chính:
 * - Codephrase là chuỗi người dùng đọc/truyền tay cho nhau, ví dụ "acid-acorn-acre".
 *   Từ danh sách EFF (1296 từ = 36^2, tức ~10.3 bit/từ) ⇒ 3 từ ~31 bit entropy
 *   trực quan, dễ đọc bằng lời.
 * - Từ codephrase suy ra:
 *     selector  → room (băm SHA-256 của selector + "croc") → đây là tên phòng
 *                 trên relay (room ID 64 ký tự hex).
 *     passphrase → mật khẩu dùng cho PAKE/SPAKE2 và PBKDF2 để dẫn xuất khóa.
 * - relayIndex = SHA-256(codephrase) mod số relay ⇒ chọn relay nào trong danh
 *   sách cấu hình (cả hai phía tính cùng kết quả nên gặp nhau ở cùng relay).
 *
 * Hỗ trợ ba định dạng:
 * 1. "legacy": chuỗi bất kỳ >= 6 ký tự. 4 byte đầu làm selector, phần từ byte
 *    thứ 5 (bỏ 1 byte phân cách) làm passphrase.
 * 2. "three-word": 3 từ ghép bằng dấu "-". Từ đầu làm selector, 2 từ sau làm
 *    passphrase. Hàm effSequence xử lý cả trường hợp từ trong EFF có chứa dấu
 *    "-" (ví dụ "yo-yo") nhờ quay lui tìm cách tách đúng 3 từ trong danh sách.
 * 3. "four-word": 4 từ a-z đơn giản; 2 từ đầu làm selector (nối bằng "-"),
 *    2 từ sau làm passphrase.
 *
 * Đây là "admission" của croc: biết codephrase ⇒ suy ra room đúng để vào phòng
 * relay và mật khẩu đúng để vượt qua PAKE (xem key.ts/pake.ts/relay.ts).
 */

import { effWords } from "./eff-wordlist";

export { effWords };

// Bước kiểm tra toàn vẹn danh sách từ khi nạp module: EFF long list chuẩn có
// đúng 1296 từ (36^2). Nếu file wordlist bị hỏng/cắt cụt, dừng ngay lập tức
// thay vì sinh codephrase sai lệch làm lệch room/passphrase giữa hai máy.
if (effWords.length !== 1296) {
  throw new Error(`EFF word list has ${effWords.length} entries; want 1296`);
}

// Branded type: đánh dấu chuỗi đã được kiểm tra là Codephrase hợp lệ ở mức kiểu
// (compile-time), tránh truyền nhầm chuỗi thô vào nơi yêu cầu codephrase.
declare const CodephraseBrand: unique symbol;
export type Codephrase = string & { readonly [CodephraseBrand]: true };

/**
 * isCodephrase — Type guard kiểm tra một giá trị có phải codephrase hợp lệ.
 *
 * Quy tắc:
 * - Phải là string.
 * - Sau khi trim phải dài tối thiểu 6 ký tự.
 * - Chỉ gồm chữ cái ASCII, chữ số, gạch nối "-" và gạch dưới "_" (vì cuối cùng
 *   dùng làm selector/room và passphrase; ký tự lạ có thể gây lỗi khi truyền
 *   hoặc khi băm UTF-8 không thống nhất).
 */
export function isCodephrase(value: unknown): value is Codephrase {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length < 6) return false;
  return /^[a-zA-Z0-9_-]+$/.test(trimmed);
}

/**
 * asCodephrase — Kiểm tra và chuẩn hóa chuỗi thành Codephrase (trim khoảng trắng).
 * Ném Error với thông điệp rõ ràng nếu không hợp lệ, dùng tại biên đầu vào UI/API.
 */
export function asCodephrase(value: string): Codephrase {
  const trimmed = value.trim();
  if (!isCodephrase(trimmed)) {
    throw new Error(
      `Invalid codephrase: "${value}". Must be at least 6 characters and contain only letters, numbers, hyphens, and underscores.`,
    );
  }
  return trimmed as Codephrase;
}

/**
 * secureRandomIndex — Chọn chỉ số ngẫu nhiên đều trong [0, upperBound) không lệch.
 *
 * Vì sao cần: Lấy `uint32 % upperBound` trực tiếp sẽ bị thiên lệch nhẹ (modulo
 * bias) khi 2^32 không chia hết cho upperBound. Kỹ thuật rejection sampling:
 * - range = 2^32.
 * - limit = range - (range % upperBound): bội số lớn nhất của upperBound <= 2^32.
 * - Rút số ngẫu nhiên 32-bit; nếu >= limit thì rút lại (bỏ phần dư), ngược lại
 *   trả về value % upperBound ⇒ phân bố đều tuyệt đối.
 */
export function secureRandomIndex(upperBound: number) {
  if (!Number.isSafeInteger(upperBound) || upperBound < 1) {
    throw new RangeError("upperBound must be a positive safe integer");
  }
  const range = 0x1_0000_0000;
  const limit = range - (range % upperBound);
  const value = new Uint32Array(1);
  do {
    crypto.getRandomValues(value);
  } while (value[0] >= limit);
  return value[0] % upperBound;
}

/**
 * generateCode — Sinh codephrase 3 từ từ danh sách EFF, nối bằng "-".
 *
 * Mặc định dùng secureRandomIndex (CSPRNG) để mỗi từ ~10.3 bit ngẫu nhiên.
 * Cho phép truyền `selectIndex` thay thế để test/giả lập tính xác định.
 * Trả về kiểu Codephrase (đã tin cậy vì luôn đúng định dạng từ EFF).
 */
export function generateCode(
  selectIndex: (upperBound: number) => number = secureRandomIndex,
): Codephrase {
  return Array.from(
    { length: 3 },
    () => effWords[selectIndex(effWords.length)],
  ).join("-") as Codephrase;
}

// Tập tra cứu O(1) các từ hợp lệ trong EFF wordlist, dùng bởi effSequence.
const effWordSet = new Set(effWords);

/**
 * effSequence — Thử phân tích `secret` thành đúng `count` từ thuộc EFF wordlist,
 * cho phép từ trong wordlist có chứa dấu "-" (ví dụ "yo-yo").
 *
 * Cách làm: tách theo "-" rồi quay lui (backtracking):
 * - `parts` phải có số mảnh trong khoảng [count, count*2] (vì tối đa mỗi từ
 *   chứa 1 dấu "-" trong wordlist EFF; nới biên trên gấp đôi cho an toàn).
 * - `visit(start)`: thử mọi điểm kết thúc `end` từ start+1; ghép các mảnh
 *   [start, end) bằng "-" thành từ ứng viên; nếu nằm trong effWordSet thì đệ quy
 *   ghép từ tiếp theo. Khi đủ `count` từ thì thành công chỉ khi đã dùng hết parts.
 * Trả về mảng đúng `count` từ nếu tách được, ngược lại undefined.
 */
function effSequence(secret: string, count: number): string[] | undefined {
  const parts = secret.split("-");
  if (parts.length < count || parts.length > count * 2) return;
  const words: string[] = [];
  const visit = (start: number): boolean => {
    if (words.length === count) return start === parts.length;
    for (let end = start + 1; end <= parts.length; end++) {
      const word = parts.slice(start, end).join("-");
      if (!effWordSet.has(word)) continue;
      words.push(word);
      if (visit(end)) return true;
      words.pop();
    }
    return false;
  };
  if (visit(0)) return words;
}

/**
 * digestHex — Băm SHA-256 một mảng byte (qua Web Crypto) và trả về chuỗi hex.
 *
 * Vì sao `bytes.slice()`: API `crypto.subtle.digest` chỉ nhận BufferSource;
 * slice tạo bản sao tách khỏi ArrayBuffer gốc, tránh vấn đề shared/detached
 * buffer và tránh vô tình ảnh hưởng view gọi vào.
 */
async function digestHex(bytes: Uint8Array) {
  const hash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes.slice()),
  );
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/**
 * codeComponents — Tách codephrase thành room ID và passphrase.
 *
 * Trả về: { room, passphrase, format }.
 * - `format`: "three-word" | "four-word" | "legacy" (cho biết cách phân tích).
 *
 * Các bước:
 * 1. Mã hóa UTF-8 secret. Bắt buộc >= 6 byte (cùng ngưỡng với isCodephrase).
 * 2. Khởi tạo mặc định theo "legacy": selector = 4 byte đầu, passphrase = phần
 *    từ byte index 5 trở đi (bỏ 1 byte phân cách ở index 4, giống croc gốc
 *    dùng secret[:4] làm room selector và secret[5:] làm passphrase).
 * 3. Thử parse 3 từ EFF (effSequence) hoặc 3 từ chữ thường a-z; nếu được:
 *    selector = từ đầu, passphrase = 2 từ sau nối "-", format = "three-word".
 * 4. Ngược lại thử 4 từ chữ thường a-z: selector = 2 từ đầu nối "-",
 *    passphrase = 2 từ sau nối "-", format = "four-word".
 * 5. Room = SHA-256(selector_bytes || "croc") dạng hex. Hậu tố "croc" tránh
 *    trùng room với các giao thức khác dùng chung không gian tên.
 */
export async function codeComponents(secret: string | Codephrase) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(secret);
  if (bytes.length < 6) {
    throw new Error("code is too short (must be at least 6 characters)");
  }
  // Mặc định định dạng legacy.
  let selector = bytes.slice(0, 4);
  let passphrase = new TextDecoder().decode(bytes.subarray(5));
  let format: "legacy" | "three-word" | "four-word" = "legacy";

  // Ưu tiên dạng 3 từ EFF (cách sinh mặc định của generateCode), sau đó là
  // dạng 3 từ a-z đơn giản do người dùng tự nhập.
  const words =
    effSequence(secret, 3) ??
    (/^[a-z]+-[a-z]+-[a-z]+$/.test(secret) ? secret.split("-") : undefined);

  if (words) {
    selector = encoder.encode(words[0]);
    passphrase = words.slice(1).join("-");
    format = "three-word";
  } else if (/^[a-z]+-[a-z]+-[a-z]+-[a-z]+$/.test(secret)) {
    const four = secret.split("-");
    selector = encoder.encode(four.slice(0, 2).join("-"));
    passphrase = four.slice(2).join("-");
    format = "four-word";
  }

  // Ghép selector với hậu tố "croc" rồi băm SHA-256 để thành room ID.
  const roomBytes = new Uint8Array(selector.length + 4);
  roomBytes.set(selector);
  roomBytes.set(encoder.encode("croc"), selector.length);
  return { room: await digestHex(roomBytes), passphrase, format };
}

/**
 * sshCodeComponents — Biến thể của codeComponents cho luồng SSH.
 * Chỉ trả { room, passphrase } (bỏ trường format) — dùng khi thiết lập
 * kết nối SSH qua relay với cùng quy tắc suy ra room/passphrase.
 */
export async function sshCodeComponents(secret: string | Codephrase) {
  const { room, passphrase } = await codeComponents(secret);
  return { room, passphrase };
}

/**
 * generateOptimizedCodephrase — Sinh codephrase sao cho relayIndex rơi đúng
 * vào `targetRelayIndex` mong muốn.
 *
 * Vì sao cần: Khi muốn ép phiên vào một relay cụ thể (ví dụ relay nội bộ nhanh
 * hơn hoặc để test), ta thử tối đa `maxAttempts` codephrase ngẫu nhiên và giữ
 * cái đầu tiên có relayIndex khớp. Vì relayIndex gần như phân bố đều trên
 * `relayCount` (mặc định 4), xác suất thành công mỗi lần ~1/relayCount nên
 * 200 lần thử gần như chắc chắn tìm được; nếu hết lượt, trả về một codephrase
 * ngẫu nhiên (không đảm bảo target) làm phương án dự phòng.
 *
 * Ném RangeError nếu targetRelayIndex không phải số nguyên trong [0, relayCount).
 */
export async function generateOptimizedCodephrase(
  targetRelayIndex: number,
  relayCount: number = 4,
  maxAttempts: number = 200,
): Promise<Codephrase> {
  if (
    !Number.isSafeInteger(targetRelayIndex) ||
    targetRelayIndex < 0 ||
    targetRelayIndex >= relayCount
  ) {
    throw new RangeError(
      `targetRelayIndex must be an integer between 0 and ${relayCount - 1}, received ${targetRelayIndex}`,
    );
  }

  // Tìm kiếm ngẫu nhiên có kiểm tra điều kiện relayIndex.
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidate = generateCode();
    if ((await relayIndex(candidate, relayCount)) === targetRelayIndex) {
      return candidate;
    }
  }

  return generateCode();
}

/**
 * relayIndex — Tính chỉ số relay mà một codephrase sẽ kết nối tới.
 *
 * Công thức: SHA-256(UTF-8(secret)) dạng hex → số BigInt → mod `count`.
 * Dùng BigInt vì hash là số 256-bit vượt quá Number an toàn; kết quả cuối
 * luôn nhỏ (< count) nên ép về Number an toàn.
 * Ném lỗi nếu count không phải số nguyên dương.
 */
export async function relayIndex(secret: string | Codephrase, count: number) {
  if (!Number.isSafeInteger(count) || count <= 0) {
    throw new Error("relay count must be positive");
  }
  const hash = await digestHex(new TextEncoder().encode(secret));
  return Number(BigInt("0x" + hash) % BigInt(count));
}
