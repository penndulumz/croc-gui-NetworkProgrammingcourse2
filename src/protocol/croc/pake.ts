/**
 * pake.ts — Triển khai SPAKE2 (Password-Authenticated Key Exchange) tương thích
 * từng byte trên dây với thư viện Go github.com/schollz/pake/v3.
 *
 * Vì sao SPAKE2: croc cho phép hai máy xác thực nhau chỉ bằng một codephrase
 * ngắn. PAKE đảm bảo kẻ nghe lén không học được passphrase và không thể thử
 * offline từng mật khẩu (mỗi lần thử đoán đòi hỏi tương tác với đối phương);
 * hai bên chỉ nhận ra đoán sai ở bước xác nhận khóa.
 *
 * Giao thức (nhóm elliptic curve, u/v là điểm che cố định công khai):
 * - Vai trò 0 (initiator/A):
 *     chọn bí mật ngẫu nhiên x (32 byte) → X = x*G + pw*U
 * - Vai trò 1 (responder/B):
 *     chọn bí mật ngẫu nhiên y (32 byte) → Y = y*G + pw*V
 * - A nhận Y: tính Z = x * (Y - pw*V)
 * - B nhận X: tính Z = y * (X - pw*U)
 *   ⇒ cả hai có Z = x*y*G (điểm bí mật chung).
 * - Khóa phiên thô = SHA-256(pw || X || Y || Z) (toạ độ dạng byte không dấu
 *   phụ) hoặc, khi có identities, transcript được đóng khung bằng `frame` với
 *   nhãn "github.com/schollz/pake/v3/identity-bound-session-key/v1" để ràng
 *   buộc purpose/room/vai trò (xem key.ts identities()).
 * - Thông điệp trên dây `bytes()` là JSON đặc biệt với tên trường Unicode
 *   (Uᵤ, Uᵥ, Vᵤ, Vᵥ, Xᵤ, Xᵥ, Yᵤ, Yᵥ, ...) và giá trị số nguyên thập phân;
 *   giữ đúng thứ tự chèn và các trường null để Go/JS trao đổi được nguyên vẹn
 *   (dùng lossless-json).
 *
 * Các đường cong hỗ trợ: p256, p384, p521 (NIST Weierstrass), siec (đường cong
 * Weierstrass ngắn định nghĩa bên dưới), ed25519 (Edwards25519, biểu diễn X
 * dạng điểm nén 32 byte, Y=0). Điểm nhận buộc hợp lệ, không phải điểm vô cực,
 * không small-order (chống tấn công điểm xấu).
 */

// Wire and scalar compatibility with the pinned github.com/schollz/pake/v3.
import { p256, p384, p521 } from "@noble/curves/nist.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { weierstrass } from "@noble/curves/abstract/weierstrass.js";
import type {
  CurvePoint,
  CurvePointCons,
} from "@noble/curves/abstract/curve.js";
import { parse, stringify } from "lossless-json";
import { concatBytes, randomBytes, textEncoder } from "./bytes";
import { frame, identities, sha256 } from "./key";
// Các kiểu generic của noble-curves: Point là một điểm trên đường cong với
// hệ số toạ độ bigint; Group là "hàm dựng" điểm (có BASE, ZERO, fromAffine...).
interface Point extends CurvePoint<bigint, Point> {}
type Group = CurvePointCons<Point>;

// Định nghĩa đường cong "siec" (Weierstrass ngắn y^2 = x^3 + b, a = 0):
// p: số nguyên tố trường cơ sở; n: bậc nhóm; h = 1 (cofactor 1);
// b = 19; điểm sinh G = (5, 12). Các hằng số khớp bản Go đã pin.
const siec = weierstrass({
  p: 28948022309329048855892746252183396360603931420023084536990047309120118726721n,
  n: 28948022309329048855892746252183396360263649053102146073526672701688283398081n,
  h: 1n,
  a: 0n,
  b: 19n,
  Gx: 5n,
  Gy: 12n,
});
// Ánh xạ tên đường cong (trong cấu hình PAKE) sang lớp điểm của noble-curves.
const groups: Record<string, Group> = {
  p256: p256.Point,
  p384: p384.Point,
  p521: p521.Point,
  siec,
  ed25519: ed25519.Point,
};
// Public, fixed masking points from the pinned Go package, in Go's representation.
// fixed[curve] = [ux, uy, vx, vy] — hai điểm che công khai U, V của SPAKE2
// (được sinh cố định từ hash-to-curve của Go; cùng giá trị cho mọi phiên để
// hai phía tính cùng X/Y). Với ed25519: (ux, 0) là X nén, (vx, 0) là Y nén.
const fixed: Record<string, bigint[]> = {
  p521: [
    793136080485469241208656611513609866400481671852n,
    4032821203812196944795502391345776760852202059010382256134592838722123385325802540879231526503456158741518531456199762365161310489884151533417829496019094620n,
    1086685267857089638167386722555472967068468061489n,
    5010916268086655347194655708160715195931018676225831839835602465999566066450501167246678404591906342753230577187831311039273858772817427392089150297708931207n,
  ],
  p256: [
    793136080485469241208656611513609866400481671852n,
    59748757929350367369315811184980635230185250460108398961713395032485227207304n,
    1086685267857089638167386722555472967068468061489n,
    9157340230202296554417312816309453883742349874205386245733062928888341584123n,
  ],
  p384: [
    793136080485469241208656611513609866400481671852n,
    7854890799382392388170852325516804266858248936799429260403044177981810983054351714387874260245230531084533936948596n,
    1086685267857089638167386722555472967068468061489n,
    21898206562669911998235297167979083576432197282633635629145270958059347586763418294901448537278960988843108277491616n,
  ],
  siec: [
    793136080485469241208656611513609866400481671853n,
    18458907634222644275952014841865282643645472623913459400556233196838128612339n,
    1086685267857089638167386722555472967068468061489n,
    19593504966619549205903364028255899745298716108914514072669075231742699650911n,
  ],
  ed25519: [
    41821174510521985817056358996007359290163947216650231187782646151092828043509n,
    0n,
    1456941786990260824647297143563623381366314063537015067473110401627488371271n,
    0n,
  ],
};

/**
 * integerBytes — Chuyển một bigint không âm thành mảng byte big-endian.
 *
 * Tham số `length` (tùy chọn):
 * - Không truyền: giá trị 0 ⇒ mảng rỗng (tránh "00"); ngược lại độ dài tối
 *   thiểu (số byte hex chẵn) — dùng khi ghép transcript PAKE (khớp Go big.Int.Bytes()).
 * - Có truyền: pad-trái (thêm số 0 ở đầu) cho đủ `length` byte; nếu dài hơn
 *   `length` ném "PAKE coordinate too large". Dùng cho toạ độ/điểm nén cố định.
 */
export function integerBytes(value: bigint, length?: number) {
  if (value === 0n && length === undefined) return new Uint8Array();
  let hex = value.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const bytes = Uint8Array.from(hex.match(/../g) ?? [], (x) => parseInt(x, 16));
  if (length === undefined) return bytes;
  if (bytes.length > length) throw new Error("PAKE coordinate too large");
  const result = new Uint8Array(length);
  result.set(bytes, length - bytes.length);
  return result;
}

/**
 * integer — Chuyển mảng byte big-endian thành bigint không dấu (hàm nghịch đảo
 * của integerBytes khi không pad). Dùng để đọc toạ độ điểm trên dây.
 */
function integer(bytes: Uint8Array) {
  let result = 0n;
  for (const byte of bytes) result = result * 256n + BigInt(byte);
  return result;
}

/**
 * Pake — Một phiên SPAKE2 cho một vai trò và một đường cong.
 *
 * Trạng thái:
 * - `group`: lớp điểm của đường cong.
 * - `u`, `v`: điểm che U, V cố định công khai.
 * - `x`, `y`: các điểm công khai gửi đi (X của initiator, Y của responder);
 *   chỉ một trong hai được tạo tùy vai trò (initiator tạo X ngay trong
 *   constructor; responder tạo Y khi nhận X trong update()).
 * - `secret`: bí mật tạm (scalar 32 byte ngẫu nhiên) tương ứng x/y.
 * - `ids`: danh tính [receiver, sender] nếu được khởi tạo kèm purpose/room
 *   (identity-bound); undefined ⇒ dùng transcript thô concat.
 * - `password`: bản sao mật khẩu (PAKE scalar); được zero-fill khi release().
 */
export class Pake {
  private group: Group;
  private u: Point;
  private v: Point;
  private x?: Point;
  private y?: Point;
  private secret?: Uint8Array;
  private ids?: Uint8Array[];

  /**
   * constructor — Khởi tạo phiên PAKE.
   *
   * Các bước:
   * 1. Kiểm tra vai trò chỉ 0 hoặc 1; đường cong phải có trong bảng `groups`.
   * 2. Nếu có `purpose` (identity-bound) ⇒ sinh `ids` từ identities(purpose, room).
   * 3. Sao chép `password` (slice) để không tham chiếu buffer của caller.
   * 4. Dựng điểm che U, V từ bảng `fixed[curve]` qua `this.point` (kiểm hợp lệ).
   * 5. Nếu vai trò initiator (0): sinh bí mật 32 byte CSPRNG và tính
   *    X = pw*U + secret*G. Vai trò responder (1) chưa có Y — sẽ tạo trong update().
   */
  constructor(
    private password: Uint8Array,
    private role: 0 | 1,
    private curve: string,
    purpose?: string,
    room?: string,
  ) {
    if (role !== 0 && role !== 1) throw new Error("Invalid PAKE role");
    if (!Object.hasOwn(groups, curve))
      throw new Error("Unsupported PAKE curve");
    this.group = groups[curve];
    if (purpose !== undefined) this.ids = identities(purpose, room ?? "");
    this.password = password.slice();
    const [ux, uy, vx, vy] = fixed[curve];
    this.u = this.point(ux, uy);
    this.v = this.point(vx, vy);
    if (role === 0) {
      // Initiator: X = secret*G + password*U.
      this.secret = randomBytes(32);
      this.x = this.multiply(this.u, this.password).add(
        this.multiply(this.group.BASE, this.secret),
      );
    }
  }

  /**
   * point — Dựng và xác thực một điểm công khai nhận từ tham số/hằng số/đối phương.
   *
   * Chống tấn công điểm xấu (invalid curve / small subgroup):
   * - Toạ độ âm ⇒ lỗi.
   * - ed25519: y phải đúng bằng 0 (quy ước đặc biệt của wire format Go — chỉ
   *   truyền X nén 32 byte, Y = 0); dựng điểm bằng fromBytes(integerBytes(x, 32)).
   * - Đường cong khác: x, y phải < p (bậc trường Fp.ORDER); dựng fromAffine.
   * - point.assertValidity(): kiểm tra điểm thuộc đường cong và toạ độ hợp lệ.
   * - Từ chối điểm vô cực (is0) hoặc điểm bậc nhỏ (isSmallOrder) — nếu không,
   *   kẻ tấn công có thể ép khóa phiên về nhóm con nhỏ để đoán mật khẩu.
   */
  private point(x: bigint, y: bigint) {
    if (x < 0n || y < 0n) throw new Error("Invalid PAKE coordinate");
    let point: Point;
    if (this.curve === "ed25519") {
      if (y !== 0n) throw new Error("Invalid Edwards PAKE coordinate");
      point = this.group.fromBytes(integerBytes(x, 32));
    } else {
      if (x >= this.group.Fp.ORDER || y >= this.group.Fp.ORDER)
        throw new Error("PAKE coordinate out of range");
      point = this.group.fromAffine({ x, y });
    }
    point.assertValidity();
    if (point.is0() || point.isSmallOrder())
      throw new Error("Invalid PAKE point");
    return point;
  }

  /**
   * coords — Chuyển điểm thành cặp [x, y] bigint để đưa vào thông điệp/transcript.
   * - Điểm chưa tồn tại (undefined) ⇒ [null, null] (trường "chưa có" của vai
   *   trò mình trong bản tin gửi đi, ví dụ Y của initiator).
   * - ed25519: trả [integer(toBytes()), 0n] — điểm nén 32 byte đọc như số nguyên
   *   big-endian, khớp quy ước Y = 0 của Go.
   * - Khác: toạ độ affine (x, y).
   */
  private coords(point?: Point): [bigint | null, bigint | null] {
    if (!point) return [null, null];
    if (this.curve === "ed25519") return [integer(point.toBytes()), 0n];
    const { x, y } = point.toAffine();
    return [x, y];
  }

  /**
   * multiply — Nhân điểm với scalar biểu diễn dưới dạng bytes (password/secret).
   *
   * - ed25519: bắt chước Go — pad-trái/ cắt còn đúng 32 byte (little-endian),
   *   rồi clamp chuẩn Ed25519 (byte0 &= 248; byte31 &= 127; byte31 |= 64) và
   *   đảo thành big-endian để đọc bằng integer(). Đây chính là cách Go xử lý
   *   scalar cho edwards25519 trong schollz/pake.
   * - Đường cong khác: đọc bytes big-endian thành bigint.
   * - Giảm scalar modulo bậc nhóm n (Fn.ORDER); nếu scalar ≡ 0 ⇒ trả điểm vô
   *   cực ZERO (noble không nhân 0 an toàn theo cùng cách), ngược lại multiply.
   */
  private multiply(point: Point, bytes: Uint8Array) {
    let scalar: bigint;
    if (this.curve === "ed25519") {
      // Go left-pads short inputs, truncates long ones, then clamps as little endian.
      const key = new Uint8Array(32);
      if (bytes.length >= 32) key.set(bytes.subarray(0, 32));
      else key.set(bytes, 32 - bytes.length);
      key[0] &= 248;
      key[31] &= 127;
      key[31] |= 64;
      scalar = integer(key.reverse());
    } else scalar = integer(bytes);
    scalar %= this.group.Fn.ORDER;
    return scalar === 0n ? this.group.ZERO : point.multiply(scalar);
  }

  /**
   * bytes — Tuần tự hóa trạng thái công khai của phiên thành JSON UTF-8 gửi đối phương.
   *
   * Định dạng khớp Go (schollz/pake) từng ký tự:
   * - Tên trường Unicode kiểu Go: "Uᵤ","Uᵥ","Vᵤ","Vᵥ","Xᵤ","Xᵥ","Yᵤ","Yᵥ"
   *   (chỉ số dưới u/v để phân biệt toạ độ x/y của từng điểm U,V,X,Y).
   * - Giá trị là số nguyên thập phân (hoặc null nếu chưa có, ví dụ Y khi mình
   *   là initiator).
   * - Giữ đúng thứ tự chèn khóa: Role, Uᵤ, Uᵥ, Vᵤ, Vᵥ, Xᵤ, Xᵥ, Yᵤ, Yᵥ, P, Pw,
   *   Vpwᵤ, Vpwᵥ, Upwᵤ, Upwᵥ, Aα, Aαᵤ, Aαᵥ, Zᵤ, Zᵥ, K (các trường P...K luôn
   *   null — chỉ phía Go dùng nội bộ, vẫn phải có để parse/stringify khớp).
   * - Dùng lossless-json `stringify` để bigint không bị mất chính xác như
   *   JSON.stringify thông thường (chuyển bigint thành chuỗi/số mất bit).
   */
  bytes() {
    const [ux, uy, vx, vy] = fixed[this.curve];
    const [xx, xy] = this.coords(this.x);
    const [yx, yy] = this.coords(this.y);
    // Object insertion order, decimal integers, Unicode field names and nulls match Go.
    return textEncoder.encode(
      stringify({
        Role: this.role,
        Uᵤ: ux,
        Uᵥ: uy,
        Vᵤ: vx,
        Vᵥ: vy,
        Xᵤ: xx,
        Xᵥ: xy,
        Yᵤ: yx,
        Yᵥ: yy,
        P: null,
        Pw: null,
        Vpwᵤ: null,
        Vpwᵥ: null,
        Upwᵤ: null,
        Upwᵥ: null,
        Aα: null,
        Aαᵤ: null,
        Aαᵥ: null,
        Zᵤ: null,
        Zᵥ: null,
        K: null,
      })!,
    );
  }

  /**
   * update — Nạp thông điệp JSON của đối phương, hoàn tất SPAKE2, trả
   * { bytes, key }.
   *
   * Các bước:
   * 1. Giới hạn kích thước bản tin <= 4096 byte (chặn input lạm dụng).
   * 2. Decode UTF-8 nghiêm ngặt (fatal: true) + parse lossless-json; hàm reviver
   *    chỉ chấp nhận chuỗi số nguyên thập phân không dấu 0 thừa, tối đa 157
   *    chữ số (giới hạn kích thước bigint) — chặn số kiểu "0x..", "1e3", "-1".
   * 3. Kiểm tra Role của đối phương phải là 1 - role mình (không cho đối phương
   *    giả làm cùng vai trò) và bản tin phải là object.
   * 4. Lấy điểm công khai của đối phương: nếu mình là responder (1) đọc "Xᵤ/Xᵥ"
   *    (điểm X của initiator); nếu mình là initiator (0) đọc "Yᵤ/Yᵥ".
   *    Điểm phải là bigint hợp lệ (không null) ⇒ dựng/kiểm tra bằng point().
   * 5. Nếu mình là responder: lưu X, sinh secret mới 32 byte, tính
   *    Y = pw*V + secret*G, và Z = secret * (X - pw*U).
   *    Nếu mình là initiator: lưu Y, và Z = secret * (Y - pw*V).
   * 6. Dựng danh sách trường cho transcript: password || toạ độ X, Y (từng cặp
   *    u,v chuyển integerBytes) || toạ độ Z. (X luôn trước Y bất kể vai trò.)
   * 7. Transcript = nếu identity-bound: frame("github.com/schollz/pake/v3/
   *    identity-bound-session-key/v1", password, idReceiver, idSender, curve,
   *    Xᵤ.., Yᵤ.., Zᵤ..); ngược lại: concat thô password||X||Y||Z (tương thích
   *    bản PAKE không danh tính của croc).
   * 8. Trả { bytes: this.bytes() (bản tin của mình gửi lại cho đối phương),
   *    key: SHA-256(transcript) }.
   */
  async update(bytes: Uint8Array) {
    // Bước 1: Chặn bản tin quá lớn.
    if (bytes.length > 4096) throw new Error("PAKE message too large");
    // Bước 2: Decode UTF-8 + parse lossless-json với reviver số nguyên thập phân.
    const q = parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      null,
      (value) => {
        if (!/^(0|[1-9][0-9]{0,156})$/.test(value))
          throw new Error("Invalid PAKE integer");
        return BigInt(value);
      },
    ) as Record<string, unknown> | null;
    // Bước 3: Kiểm tra object và vai trò đối phương phải ngược với mình.
    if (!q || q.Role !== BigInt(1 - this.role))
      throw new Error("Invalid peer PAKE role");
    // Bước 4: Lấy toạ độ điểm công khai của đối phương.
    const prefix = this.role === 1 ? "X" : "Y";
    const x = q[prefix + "ᵤ"],
      y = q[prefix + "ᵥ"];
    if (typeof x !== "bigint" || typeof y !== "bigint")
      throw new Error("Missing PAKE point");
    const peer = this.point(x, y);
    // Bước 5: Tính điểm chung Z (và Y nếu mình là responder).
    let z: Point;
    if (this.role === 1) {
      this.x = peer;
      this.secret = randomBytes(32);
      this.y = this.multiply(this.v, this.password).add(
        this.multiply(this.group.BASE, this.secret),
      );
      z = peer.subtract(this.multiply(this.u, this.password));
    } else {
      this.y = peer;
      z = peer.subtract(this.multiply(this.v, this.password));
    }
    z = this.multiply(z, this.secret!);
    // Bước 6: Gỡ password khỏi danh sách transcript phụ (fields[0]) để ghép
    // toạ độ X, Y, Z; Z dùng coords của điểm đã nhân secret.
    // (Lưu ý: fields[0] = password, các phần tử tiếp theo là toạ độ từng cặp.)
    const fields = [
      this.password,
      ...[this.x!, this.y!, z].flatMap((p) =>
        this.coords(p).map((n) => integerBytes(n!)),
      ),
    ];
    // Bước 7: Dựng transcript (identity-bound có đóng khung; ngược lại concat).
    const transcript = this.ids
      ? frame(
          textEncoder.encode(
            "github.com/schollz/pake/v3/identity-bound-session-key/v1",
          ),
          fields[0],
          ...this.ids,
          textEncoder.encode(this.curve),
          ...fields.slice(1),
        )
      : concatBytes(...fields);
    // Bước 8: Trả bản tin của mình + khóa phiên thô SHA-256(transcript).
    return { bytes: this.bytes(), key: await sha256(transcript) };
  }

  /**
   * release — Xóa thông tin nhạy cảm khỏi bộ nhớ (zero-fill mật khẩu và bí mật
   * tạm, bỏ tham chiếu điểm X/Y). Gọi sau pakeUpdate hoặc khi hủy phiên.
   * Lưu ý: JS không đảm bảo xóa tuyệt đối khỏi GC, nhưng ghi đè buffer giảm
   * cửa sổ rò rỉ.
   */
  release() {
    this.password.fill(0);
    this.secret?.fill(0);
    this.x = undefined;
    this.y = undefined;
  }
}
