/**
 * xxh64.ts — Triển khai băm XXH64 (seed 0) thuần JavaScript, tương thích croc.
 *
 * Bối cảnh: croc mặc định dùng XXH64 (thư viện Go cespare/xxhash) để băm nội
 * dung tệp và đưa hash 8 byte vào metadata "fileinfo" để bên nhận kiểm tra
 * toàn vẹn. XXH64 nhanh hơn nhiều so với SHA-256 và không cần Web Crypto.
 *
 * Ràng buộc kỹ thuật:
 * - JavaScript không có số nguyên 64-bit chính xác bằng Number; mọi phép toán
 *   64-bit (cộng, nhân, xor, xoay, dịch phải) được mô phỏng bằng cặp số 32-bit
 *   không dấu [low, high] (little-endian word).
 * - Thuật toán streaming: giữ 4 lane trạng thái 64-bit cho các khối 32 byte,
 *   đệm `tail` tối đa 32 byte dư, đếm tổng độ dài byte.
 * - Digest trên dây: 8 byte theo thứ tự BIG-ENDIAN (khớp cespare/xxhash Sum:
 *   ghi high word trước rồi low word — tức byte big-endian của giá trị 64-bit).
 */

// XXH64, seed zero. All 64-bit arithmetic uses paired unsigned 32-bit words.
// The wire digest is eight bytes in big-endian order (cespare/xxhash Sum).
// Kiểu số 64-bit mô phỏng: [32-bit thấp, 32-bit cao], mỗi phần tử luôn unsigned.
type U64 = [number, number]; // low, high
// Các hằng số nguyên tố của XXH64 (dạng 64-bit little-endian: [low, high]).
// P1 = 0x9E3779B185EBCA87, P2 = 0xC2B2AE3D27D4EB4F, P3 = 0x165667B19E3779F9,
// P4 = 0x85EBCA77C2B2AE63, P5 = 0x27D4EB2F165667C5.
const P1: U64 = [0x85ebca87, 0x9e3779b1],
  P2: U64 = [0x27d4eb4f, 0xc2b2ae3d];
const P3: U64 = [0x9e3779f9, 0x165667b1],
  P4: U64 = [0xc2b2ae63, 0x85ebca77],
  P5: U64 = [0x165667c5, 0x27d4eb2f];

/**
 * add — Cộng hai số 64-bit (mô phỏng): cộng phần thấp; nếu tràn (>= 2^32) thì
 * cộng thêm carry 1 vào phần cao. Kết quả ép unsigned 32-bit từng phần.
 */
function add(a: U64, b: U64): U64 {
  const low = (a[0] >>> 0) + (b[0] >>> 0);
  return [
    low >>> 0,
    ((a[1] >>> 0) + (b[1] >>> 0) + (low >= 0x100000000 ? 1 : 0)) >>> 0,
  ];
}
/** xor — XOR từng phần 32-bit của hai số 64-bit. */
function xor(a: U64, b: U64): U64 {
  return [(a[0] ^ b[0]) >>> 0, (a[1] ^ b[1]) >>> 0];
}
/**
 * mul — Nhân hai số 64-bit lấy modulo 2^64, dùng thuật toán chia 16-bit.
 *
 * Vì sao cần thủ công: `a * b` trong JS chỉ chính xác tới 53 bit; phép nhân
 * 64×64 → giữ 64 bit thấp không thể dùng Number trực tiếp. Cách làm:
 * - Tách mỗi toán hạng thành 4 mảnh 16-bit (a0,a1,b0,b1 cho từng word thấp/cao).
 * - Tính tích word thấp: c0 = a0*b0; c1 = (c0 >>> 16) + a1*b0 + a0*b1 —
 *   phần thấp 16 bit của c0 ghép với 16 bit thấp của c1 thành low.
 * - Phần cao = high(a)*low(b) + low(a)*high(b) (dùng Math.imul cho chính xác
 *   32-bit) + a1*b1 + phần tràn từ c1 (Math.floor(c1 / 65536)), lấy mod 2^32.
 * Các tích trung gian <= 2^32 nên nằm trong 53 bit an toàn.
 */
function mul(a: U64, b: U64): U64 {
  const a0 = a[0] & 65535,
    a1 = a[0] >>> 16,
    b0 = b[0] & 65535,
    b1 = b[0] >>> 16;
  const c0 = a0 * b0,
    c1 = (c0 >>> 16) + a1 * b0 + a0 * b1;
  const low = ((c0 & 65535) | ((c1 & 65535) << 16)) >>> 0;
  const high =
    (Math.imul(a[1], b[0]) +
      Math.imul(a[0], b[1]) +
      a1 * b1 +
      Math.floor(c1 / 65536)) >>>
    0;
  return [low, high];
}
/**
 * rot — Xoay trái (rotate left) số 64-bit `n` bit.
 * - n === 32: chỉ cần đổi chỗ hai word [high, low].
 * - n > 32: đổi chỗ hai word rồi xoay tiếp n - 32 bit.
 * - n < 32: dịch trái low/high n bit, ghép bit tràn từ word kia dịch phải (32-n).
 */
function rot(a: U64, n: number): U64 {
  if (n === 32) return [a[1], a[0]];
  if (n > 32) return rot([a[1], a[0]], n - 32);
  return [
    ((a[0] << n) | (a[1] >>> (32 - n))) >>> 0,
    ((a[1] << n) | (a[0] >>> (32 - n))) >>> 0,
  ];
}
/**
 * shr — Dịch phải logic (không dấu) số 64-bit `n` bit.
 * - n >= 32: word thấp = high >>> (n - 32), word cao = 0.
 * - n < 32: ghép bit thấp của high tràn sang trái low, high dịch phải n bit.
 */
function shr(a: U64, n: number): U64 {
  return n >= 32
    ? [a[1] >>> (n - 32), 0]
    : [((a[0] >>> n) | (a[1] << (32 - n))) >>> 0, a[1] >>> n];
}
/**
 * read — Đọc 8 byte little-endian tại vị trí `at` trong DataView thành U64:
 * 4 byte đầu là word thấp, 4 byte sau là word cao (getUint32 LE).
 */
function read(v: DataView, at: number): U64 {
  return [v.getUint32(at, true), v.getUint32(at + 4, true)];
}
/**
 * round — Một vòng trộn XXH64: acc = rotl(acc + input * P2, 31) * P1.
 * Dùng cho cả 4 lane chính (khối 32 byte) lẫn các nhánh tail 8 byte.
 */
function round(a: U64, b: U64) {
  return mul(rot(add(a, mul(b, P2)), 31), P1);
}
/**
 * merge — Trộn một lane vào accumulator sau giai đoạn khối:
 * acc = (acc XOR round(0, lane)) * P1 + P4.
 */
function merge(a: U64, b: U64) {
  return add(mul(xor(a, round([0, 0], b)), P1), P4);
}

/**
 * XXH64 — Bộ băm streaming (seed = 0).
 *
 * Trạng thái:
 * - `length`: tổng số byte đã nạp.
 * - `tail` / `tailLength`: đệm tối đa 32 byte chưa đủ khối (copy vào mảng cố định).
 * - `lanes`: 4 lane 64-bit khởi tạo theo đặc tả XXH64 seed 0:
 *     v1 = seed + P1 + P2; v2 = seed + P2; v3 = seed; v4 = seed - P1
 *   (seed 0; -P1 = (~P1) + 1 như biểu thức thứ tư).
 */
export class XXH64 {
  private length = 0;
  private tail = new Uint8Array(32);
  private tailLength = 0;
  private lanes: U64[] = [
    add(P1, P2),
    [...P2],
    [0, 0],
    add(xor(P1, [0xffffffff, 0xffffffff]), [1, 0]),
  ];

  /**
   * block — Xử lý một khối 32 byte tại offset `at` của DataView: cập nhật
   * từng lane i = 0..3 với 8 byte tương ứng (4 nhánh song song).
   */
  private block(view: DataView, at = 0) {
    for (let i = 0; i < 4; i++)
      this.lanes[i] = round(this.lanes[i], read(view, at + i * 8));
  }

  /**
   * update — Nạp thêm một chunk byte vào bộ băm (streaming).
   *
   * Các bước:
   * 1. Cộng dồn tổng độ dài.
   * 2. Nếu tail hiện có + chunk < 32 byte: chỉ copy vào đệm tail rồi trả về
   *    (chưa đủ khối 32 byte).
   * 3. Nếu đang có tail dư và đủ 32 byte: lấp đầy tail, xử lý khối đó, dời vị
   *    trí đọc `at` và reset tailLength.
   * 4. Tạo DataView trên chunk gốc (tôn trọng byteOffset) và xử lý từng khối
   *    32 byte trọn vẹn.
   * 5. Lưu phần byte còn dư (< 32) vào tail và ghi nhớ tailLength.
   */
  update(input: Uint8Array) {
    this.length += input.length;
    let at = 0;
    // Bước 2: Chunk nhỏ, chưa đủ khối — cộng dồn vào tail.
    if (this.tailLength + input.length < 32) {
      this.tail.set(input, this.tailLength);
      this.tailLength += input.length;
      return;
    }
    // Bước 3: Lấp đầy tail cũ thành khối 32 byte hoàn chỉnh rồi xử lý.
    if (this.tailLength) {
      const take = 32 - this.tailLength;
      this.tail.set(input.subarray(0, take), this.tailLength);
      this.block(new DataView(this.tail.buffer));
      at = take;
      this.tailLength = 0;
    }
    // Bước 4: Xử lý các khối 32 byte đầy đủ trực tiếp từ chunk.
    const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
    for (; at + 32 <= input.length; at += 32) this.block(view, at);
    // Bước 5: Lưu phần dư vào tail cho lần update sau.
    this.tail.set(input.subarray(at));
    this.tailLength = input.length - at;
  }

  /**
   * digest — Hoàn tất băm, trả Uint8Array 8 byte big-endian (cespare/xxhash Sum).
   *
   * Các bước (theo đặc tả XXH64):
   * 1. Nếu tổng độ dài >= 32 byte: hash = rotl(v1,1) + rotl(v2,7) +
   *    rotl(v3,12) + rotl(v4,18), rồi merge lần lượt cả 4 lane.
   *    Ngược lại (dữ liệu ngắn < 32 byte): hash = seed + P5 (seed 0).
   * 2. Cộng độ dài tổng vào hash (64-bit: low = length mod 2^32, high = floor(length/2^32)).
   * 3. Xử lý phần tail còn lại:
   *    - từng khối 8 byte: hash = (rotl(hash XOR round(0, 8byte), 27) * P1) + P4;
   *    - nếu còn >= 4 byte: hash = (rotl(hash XOR (4byte * P1), 23) * P2) + P3;
   *    - từng byte còn dư: hash = rotl(hash XOR (byte * P5), 11) * P1.
   * 4. Khuếch tán cuối (avalanche):
   *    hash ^= hash >>> 33; hash *= P2; hash ^= hash >>> 29; hash *= P3; hash ^= hash >>> 32.
   * 5. Ghi kết quả big-endian: 4 byte đầu = high word, 4 byte sau = low word
   *    (DataView mặc định big-endian) ⇒ khớp Sum của cespare/xxhash.
   */
  digest() {
    let hash: U64;
    // Bước 1: Trộn các lane nếu dữ liệu đủ dài, nếu không dùng P5 (seed 0).
    if (this.length >= 32) {
      hash = add(
        add(rot(this.lanes[0], 1), rot(this.lanes[1], 7)),
        add(rot(this.lanes[2], 12), rot(this.lanes[3], 18)),
      );
      for (const lane of this.lanes) hash = merge(hash, lane);
    } else hash = [...P5];
    // Bước 2: Cộng độ dài tổng (64-bit) vào hash.
    hash = add(hash, [
      this.length >>> 0,
      Math.floor(this.length / 0x100000000),
    ]);
    // Bước 3: Xử lý tail (8 byte → 4 byte → từng byte).
    const view = new DataView(this.tail.buffer);
    let at = 0;
    for (; at + 8 <= this.tailLength; at += 8)
      hash = add(
        mul(rot(xor(hash, round([0, 0], read(view, at))), 27), P1),
        P4,
      );
    if (at + 4 <= this.tailLength) {
      hash = add(
        mul(rot(xor(hash, mul([view.getUint32(at, true), 0], P1)), 23), P2),
        P3,
      );
      at += 4;
    }
    for (; at < this.tailLength; at++)
      hash = mul(rot(xor(hash, mul([this.tail[at], 0], P5)), 11), P1);
    // Bước 4: Khuếch tán cuối.
    hash = xor(hash, shr(hash, 33));
    hash = mul(hash, P2);
    hash = xor(hash, shr(hash, 29));
    hash = mul(hash, P3);
    hash = xor(hash, shr(hash, 32));
    // Bước 5: Xuất 8 byte big-endian (high trước, low sau).
    const result = new Uint8Array(8);
    const out = new DataView(result.buffer);
    out.setUint32(0, hash[1]);
    out.setUint32(4, hash[0]);
    return result;
  }
}
