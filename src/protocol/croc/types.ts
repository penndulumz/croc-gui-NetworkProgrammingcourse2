/**
 * types.ts — Các kiểu dữ liệu dùng chung của giao thức croc (thông điệp điều
 * khiển, metadata tệp, offer, cấu hình, tiến độ, callback và giao diện nhận tệp).
 *
 * Nhóm chính:
 * 1. MessageType / CrocMessage — tập loại thông điệp điều khiển croc và dạng
 *    đã giải mã (t: loại; v: phiên bản; m: chuỗi; b, b2: byte; n: số; f: danh
 *    sách tên tệp/thư mục). Mã hóa/giải mã ở codec.ts.
 *    - bundle-*: giao thức truyền gói nhiều tệp/phiên bundle (request/offer/
 *      ready/done/closed) — thông điệp điều khiển giới hạn 16 KiB.
 *    - pake / pake-confirm: trao đổi khóa PAKE và xác nhận khóa.
 *    - ssh-authorize / ssh-offer: luồng chuyển croc control sang SSH.
 *    - externalip: thông báo IP công cộng (relay cung cấp) cho peer.
 *    - finished / error / close-recipient / close-sender: kết thúc/lỗi/đóng.
 *    - recipientready / fileinfo: bên nhận sẵn sàng, metadata tệp.
 * 2. WireFileInfo / SenderInfoWire / RemoteFileRequestWire — cấu trúc JSON trên
 *    dây khớp croc CLI (Go): tên trường viết tắt cho tệp và thông tin người gửi.
 * 3. OfferedFile / TransferOffer / PreparedFile — tệp/thư mục được chào và
 *    chuẩn bị để gửi (kích thước, hash, nén, ...).
 * 4. TransferSettings / FileProgress / TransferCallbacks — cấu hình relay/bridge
 *    và tiến độ/callback UI.
 * 5. WritablePayload / ReceivePayload / ReceiveSink / ReceiveDestination /
 *    ReceiveCallbacks — giao diện trừu tượng cho đích ghi dữ liệu nhận được
 *    (ghi theo vị trí offset cho tệp, hoặc luồng); cho phép nhận tệp vào bộ nhớ,
 *    OPFS/File System, hoặc test double.
 */

/** Tập loại thông điệp điều khiển croc (khóa `t` trên dây). */
export type MessageType =
  | "bundle-request"
  | "bundle-offer"
  | "bundle-ready"
  | "bundle-done"
  | "bundle-closed"
  | "pake"
  | "pake-confirm"
  | "ssh-authorize"
  | "ssh-offer"
  | "externalip"
  | "finished"
  | "error"
  | "close-recipient"
  | "close-sender"
  | "recipientready"
  | "fileinfo";

/**
 * CrocMessage — Thông điệp điều khiển đã giải mã (dạng tiện dụng trong code).
 * - `t`: loại thông điệp (bắt buộc).
 * - `v`: số phiên bản (tùy chọn, ví dụ phiên bản reconnect).
 * - `m`: nội dung chuỗi (thông báo/lỗi).
 * - `b`: dữ liệu nhị phân chính (ví dụ thông điệp PAKE, hash, ...).
 * - `b2`: dữ liệu nhị phân phụ (ví dụ thông điệp PAKE của bên kia).
 * - `n`: số nguyên (ví dụ tổng số tệp, kích thước, mã trạng thái).
 * - `f`: danh sách tên tệp/thư mục.
 * Trên dây các trường byte được mã hóa Base64 (xem codec.ts WireMessage).
 */
export interface CrocMessage {
  t: MessageType;
  v?: number;
  m?: string;
  b?: Uint8Array;
  b2?: Uint8Array;
  n?: number;
  f?: string[];
}

/**
 * WireFileInfo — Metadata một tệp/thư mục trong thông điệp fileinfo, khớp định
 * dạng Go của croc CLI (các khóa viết tắt):
 * - n: tên tệp; fr: thư mục gốc (thường "./" hoặc "."); fs: đường dẫn tương đối;
 * - h: hash (Base64, thường là xxhash 8 byte); s: kích thước (byte);
 * - m: thời gian sửa đổi (chuỗi ISO); md: mode quyền tệp (ví dụ 0o644);
 * - c: tệp được nén (compressed); e: thư mục rỗng (empty folder);
 * - sy: cờ symlink (nếu có giá trị ⇒ từ chối, trình duyệt không hỗ trợ);
 * - tf: cờ tệp văn bản/archive trích xuất được (không gom bundle/không coi là text thuần);
 * - ig: bỏ qua (ignore); p: true nếu là tệp thường (điều kiện để gom bundle).
 */
export interface WireFileInfo {
  n?: string;
  fr?: string;
  fs?: string;
  h?: string;
  s?: number;
  m?: string;
  c?: boolean;
  e?: boolean;
  sy?: string;
  md?: number;
  tf?: boolean;
  ig?: boolean;
  p?: boolean;
}

/**
 * SenderInfoWire — Thông tin người gửi trong chào tệp (fileinfo), khớp Go croc:
 * - FilesToTransfer / EmptyFoldersToTransfer: danh sách tệp cần truyền / thư
 *   mục rỗng (có thể null).
 * - TotalNumberFolders: tổng số thư mục trong gói.
 * - MachineID: định danh máy gửi (dùng cho reconnect/xác thực phiên).
 * - Ask: hỏi bên nhận trước khi gửi?; SendingText: gửi văn bản thay vì tệp;
 *   NoCompress: tắt nén.
 * - HashAlgorithm: "xxhash" hoặc "sha256".
 * - ReconnectVersion / NextReconnectRoom: hỗ trợ nối lại phiên sau đứt kết nối.
 * - Features: danh sách tính năng mở rộng (ví dụ bundle) bên gửi hỗ trợ.
 * - BundleLimits: giới hạn của giao thức bundle (tham chiếu kiểu từ ./bundle).
 */
export interface SenderInfoWire {
  FilesToTransfer: WireFileInfo[] | null;
  EmptyFoldersToTransfer: WireFileInfo[] | null;
  TotalNumberFolders: number;
  MachineID: string;
  Ask: boolean;
  SendingText: boolean;
  NoCompress: boolean;
  HashAlgorithm: string;
  ReconnectVersion?: number;
  NextReconnectRoom?: string;
  Features?: string[];
  BundleLimits?: import("./bundle").BundleLimits;
}

/**
 * RemoteFileRequestWire — Thông tin yêu cầu/tiếp tục truyền tệp từ bên nhận
 * (dùng cho recipientready/reconnect):
 * - CurrentFileChunkRanges: các dải chunk hiện tại cần truyền (null nếu từ đầu);
 * - FilesToTransferCurrentNum: chỉ số tệp hiện tại đang truyền;
 * - MachineID: định danh máy nhận; ReconnectVersion: phiên bản reconnect;
 * - Features: tính năng bên nhận hỗ trợ.
 */
export interface RemoteFileRequestWire {
  CurrentFileChunkRanges: number[] | null;
  FilesToTransferCurrentNum: number;
  MachineID: string;
  ReconnectVersion: number;
  Features?: string[];
}

/**
 * OfferedFile — Một tệp trong offer đã được chuẩn hóa phía ứng dụng:
 * - name/folder/path: tên, thư mục gốc, đường dẫn tương đối đầy đủ;
 * - size: kích thước byte; hash: digest dạng byte (XXH64 8B hoặc SHA-256 32B);
 * - modified: thời gian sửa (chuỗi); mode: quyền tệp (số);
 * - compressed: tệp sẽ được nén khi truyền; bundleEligible: có thể gom vào bundle.
 */
export interface OfferedFile {
  name: string;
  folder: string;
  path: string;
  size: number;
  hash: Uint8Array;
  modified?: string;
  mode?: number;
  compressed?: boolean;
  bundleEligible?: boolean;
}

/**
 * TransferOffer — Offer chuyển dữ liệu mà bên gửi trình cho bên nhận:
 * - kind: "files" (gửi tệp/thư mục) hoặc "text" (gửi văn bản);
 * - files: danh sách tệp; emptyFolders: danh sách thư mục rỗng;
 * - totalSize: tổng kích thước byte;
 * - senderMachineID: định danh máy gửi;
 * - noCompress: tắt nén; perFileCompression: nén từng tệp riêng;
 * - bundleLimits (tùy chọn): giới hạn giao thức bundle.
 */
export interface TransferOffer {
  kind: "files" | "text";
  files: OfferedFile[];
  emptyFolders: string[];
  totalSize: number;
  senderMachineID: string;
  noCompress: boolean;
  perFileCompression: boolean;
  bundleLimits?: import("./bundle").BundleLimits;
}

/** Giới hạn kích thước truyền văn bản: 1 MiB (maxTextTransferBytes). */
export const maxTextTransferBytes = 1024 * 1024;

/**
 * PreparedFile — Tệp đã chuẩn bị để gửi: tham chiếu File gốc, tên hiển thị,
 * kích thước, hash (byte), thời gian sửa đổi (chuỗi) và cờ nén (tùy chọn).
 */
export interface PreparedFile {
  file: File;
  name: string;
  size: number;
  hash: Uint8Array;
  modified: string;
  compressed?: boolean;
}

/**
 * TransferSettings — Cấu hình kết nối của ứng dụng:
 * - bridgeURL: URL WebSocket bridge (rỗng ⇒ dùng mặc định);
 * - relayAddresses: danh sách địa chỉ relay để chọn theo relayIndex;
 * - relayPassword: mật khẩu gửi relay khi admission;
 * - storeAPI: endpoint lưu trữ/API phụ trợ của ứng dụng.
 */
export interface TransferSettings {
  bridgeURL: string;
  relayAddresses: string[];
  relayPassword: string;
  storeAPI: string;
}

/**
 * FileProgress — Số liệu tiến độ truyền cho UI:
 * fileIndex (chỉ số tệp hiện tại, 0-based), fileCount (tổng số tệp),
 * fileName, fileBytes (đã truyền của tệp này), fileSize (kích thước tệp),
 * totalBytes (đã truyền toàn phiên), totalSize (tổng kích thước phiên).
 */
export interface FileProgress {
  fileIndex: number;
  fileCount: number;
  fileName: string;
  fileBytes: number;
  fileSize: number;
  totalBytes: number;
  totalSize: number;
}

/**
 * TransferCallbacks — Callback tùy chọn báo trạng thái cho UI:
 * onStatus (chuỗi trạng thái), onProgress (FileProgress), onFileComplete
 * (tên tệp vừa hoàn tất).
 */
export interface TransferCallbacks {
  onStatus?(status: string): void;
  onProgress?(progress: FileProgress): void;
  onFileComplete?(fileName: string): void;
}

/**
 * WritablePayload — Giao diện ghi dữ liệu theo vị trí (offset):
 * writeAt(position, bytes) ghi `bytes` tại byte offset `position` của đích.
 * Cho phép ghi song song/không theo thứ tự, tiếp tục sau khi đứt (reconnect).
 */
export interface WritablePayload {
  writeAt(position: number, bytes: Uint8Array): Promise<void>;
}

/**
 * ReceivePayload — Đích nhận dữ liệu có thể hoàn tất, băm lại và hủy:
 * - finalize(): chốt dữ liệu sau khi ghi xong;
 * - hash(algorithm?, signal?): tính hash nội dung nhận (mặc định xxhash;
 *   có thể "sha256") để đối chiếu với hash người gửi;
 * - abort(): hủy và dọn dữ liệu tạm khi lỗi/hủy phiên.
 */
export interface ReceivePayload extends WritablePayload {
  finalize(): Promise<void>;
  hash(
    algorithm?: "xxhash" | "sha256",
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  abort(): Promise<void>;
}

/**
 * ReceiveSink — Đích nhận cho một tệp cụ thể: kế thừa ReceivePayload và thêm
 * commit() để chính thức đưa tệp vào đích (ví dụ đổi tên từ file tạm sang
 * file thật sau khi hash khớp).
 */
export interface ReceiveSink extends ReceivePayload {
  commit(): Promise<void>;
}

/**
 * ReceiveDestination — Nơi nhận dữ liệu do ứng dụng cung cấp (ví dụ lưu vào
 * thư mục người dùng chọn hoặc bộ nhớ):
 * - createEmptyFolder(path): tạo thư mục rỗng nhận từ offer;
 * - openFile(file, signal?): mở một ReceiveSink để ghi nội dung tệp `file`.
 */
export interface ReceiveDestination {
  createEmptyFolder(path: string): Promise<void>;
  openFile(file: OfferedFile, signal?: AbortSignal): Promise<ReceiveSink>;
}

/**
 * ReceiveCallbacks — Callback phía nhận, mở rộng TransferCallbacks với
 * onOffer(offer): người dùng/ứng dụng chấp nhận offer bằng cách trả về
 * ReceiveDestination, hoặc trả false để từ chối.
 */
export interface ReceiveCallbacks extends TransferCallbacks {
  onOffer(offer: TransferOffer): Promise<ReceiveDestination | false>;
}
