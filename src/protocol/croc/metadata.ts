/**
 * ============================================================================
 * metadata.ts — Chuẩn hóa & kiểm tra an toàn đường dẫn/độ dài metadata
 * ============================================================================
 * Mục đích:
 *   Khi nhận `fileinfo` từ sender (đối tượng SenderInfoWire) hoặc khi chuẩn
 *   bị tên file gửi đi, ta KHÔNG được tin dữ liệu từ peer. Module này:
 *   1. Chuẩn hóa & kiểm tra path-safety (ngăn path traversal, tên thiết bị
 *      Windows, Alternate Data Stream NTFS, ký tự điều khiển, UNC/ổ đĩa tuyệt
 *      đối, byte NUL, alias 8.3...).
 *   2. Vì file system đích có thể không phân biệt hoa/thường (Windows/macOS)
 *      hoặc chuẩn hóa Unicode (NFC/NFD), ta dùng khóa va chạm (collisionKey)
 *      dựa trên foldCase + Unicode để phát hiện trùng lặp.
 *   3. Kiểm tra tính hợp lệ của bundle (small-file-bundles-v1) và giới hạn
 *      kích thước truyền văn bản (1 MiB).
 *   4. Trả về cấu trúc TransferOffer an toàn cho tầng nhận (receiveFiles).
 *
 * Lý do bảo mật:
 *   - Sender độc hại có thể gửi tên như "../../etc/passwd", "C:\\file",
 *     "a.txt:stream", "NUL", "file." để ghi đè hoặc treo tiến trình trên
 *     máy recipient. Mọi đoạn đường dẫn đều bị kiểm tra nghiêm ngặt ở đây
 *     trước khi chạm tới storage destination.
 *   - Tên file Unicode được kiểm tra theo từng code point và chuẩn hóa NFC để
 *     đảm bảo so sánh va chạm ổn định trên mọi nền tảng.
 */

import { BUNDLE_FEATURE, validateBundleLimits } from "./bundle";
import { base64ToBytes } from "./bytes";
import type {
  OfferedFile,
  SenderInfoWire,
  TransferOffer,
  WireFileInfo,
} from "./types";
import { maxTextTransferBytes } from "./types";
import { foldCase } from "./unicode-casefold";

// Keep aligned with receivefs.ForbiddenComponent; Git metadata is transferable.
/**
 * Các thư mục nhạy cảm bị cấm tuyệt đối trong đường dẫn nhận:
 * `.ssh`, `.gnupg` — thư mục khóa bí mật. `.git` được phép (metadata git
 * có thể chuyển giao bình thường). Giữ đồng bộ với receivefs.ForbiddenComponent
 * của bản CLI Go.
 */
const forbiddenComponents = new Set([".ssh", ".gnupg"]);

/**
 * Tên thiết bị đặc biệt của Windows (không phân biệt hoa/thường, kể cả khi có
 * phần mở rộng như "CON.txt" vẫn trỏ tới thiết bị console).
 */
const windowsDeviceNames = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "CLOCK$",
  "CONIN$",
  "CONOUT$",
]);

/**
 * Tạo khóa so sánh va chạm tên đường dẫn: case-fold Unicode.
 * Dùng để phát hiện hai đường dẫn "khác chuỗi nhưng trùng trên FS
 * case-insensitive/chuẩn hóa Unicode".
 */
export function collisionKey(value: string) {
  return foldCase(value);
}

/**
 * Kiểm tra một thành phần đường dẫn có phải tên thiết bị Windows không.
 * - Tách phần trước dấu "." đầu tiên (stem), viết hoa.
 * - Khớp danh sách thiết bị cố định hoặc COM1-9/LPT1-9 (kể cả chữ số trên
 *   U+00B9/B2/B3: ¹²³).
 */
function isWindowsDeviceName(component: string) {
  const dot = component.indexOf(".");
  const stem = (dot === -1 ? component : component.slice(0, dot)).toUpperCase();
  return windowsDeviceNames.has(stem) || /^(?:COM|LPT)(?:[1-9¹²³])$/.test(stem);
}

/**
 * Kiểm tra một phân đoạn (segment) đơn của đường dẫn sau khi đã tách theo "/".
 * Tham số:
 *  - raw: phân đoạn gốc
 *  - value: đường dẫn đầy đủ (chỉ dùng cho thông báo lỗi)
 * Trả về segment đã chuẩn hóa NFC.
 *
 * Các kiểm tra theo thứ tự:
 *   1. Mọi ký tự phải thuộc chữ/số/dấu câu/ký hiệu/khoảng trắng Unicode cho
 *      phép — chặn ký tự điều khiển, NUL, ký tự điều khiển C0/C1...
 *   2. Cấm dấu ":" — chặn Alternate Data Stream NTFS (vd "file.txt:ads") và
 *      ổ đĩa.
 *   3. Cấm kết thúc bằng "." hoặc " " — Windows tự cắt các ký tự này khi tạo
 *      file, gây lệch tên thực tế so với tên khai báo.
 *   4. Cấm tên thiết bị Windows (CON, NUL, COM1...).
 *   5. Map alias NTFS 8.3 dạng "SSH~1" về ".ssh" rồi so với danh sách cấm
 *      (.ssh/.gnupg). Alias dạng băm (hash-based) không nhận diện được bằng
 *      từ pháp nên không thể chặn ở đây (giới hạn đã biết).
 */
function validateSegment(raw: string, value: string) {
  const segment = raw.normalize("NFC");
  if (
    [...segment].some(
      (character) => !/^[\p{L}\p{M}\p{N}\p{P}\p{S} ]$/u.test(character),
    )
  ) {
    throw new Error(`Remote path contains a non-printable character: ${value}`);
  }
  if (segment.includes(":")) {
    throw new Error(
      `Remote path contains alternate-data-stream syntax: ${value}`,
    );
  }
  if (segment.endsWith(".") || segment.endsWith(" ")) {
    throw new Error(`Remote path has a Windows-trimmed ending: ${value}`);
  }
  if (isWindowsDeviceName(segment)) {
    throw new Error(`Remote path uses a Windows device name: ${value}`);
  }
  // Map common NTFS 8.3 aliases (SSH~1) back to their dotted names.
  // Hash-based aliases cannot be recognized lexically.
  const key = collisionKey(segment).replace(/^([^~]+)~[0-9]+$/, ".$1");
  if (forbiddenComponents.has(key)) {
    throw new Error(`Remote path is not allowed: ${value}`);
  }
  return segment;
}

/**
 * Tách một đường dẫn tương đối thành mảng phân đoạn đã kiểm tra.
 * - Đổi "\" thành "/" (chấp nhận cả đường dẫn kiểu Windows từ peer).
 * - Cấm byte NUL.
 * - Cấm đường dẫn tuyệt đối (bắt đầu bằng "/" hoặc "X:").
 * - Bỏ qua phân đoạn rỗng và ".".
 * - Cấm ".." (path traversal thoát khỏi thư mục đích).
 * - Kiểm tra từng phân đoạn bằng validateSegment.
 */
function cleanSegments(value: string) {
  const replaced = value.replaceAll("\\", "/");
  if (replaced.includes("\0"))
    throw new Error("A remote path contains a null byte");
  if (/^(?:[a-zA-Z]:|\/)/.test(replaced)) {
    throw new Error(`Remote path must be relative: ${value}`);
  }
  const segments: string[] = [];
  for (const raw of replaced.split("/")) {
    if (raw === "" || raw === ".") continue;
    if (raw === "..")
      throw new Error(`Remote path escapes the destination: ${value}`);
    segments.push(validateSegment(raw, value));
  }
  return segments;
}

/**
 * Chuẩn hóa đường dẫn thư mục nhận. Mặc định "." (thư mục gốc đích).
 * Trả về các phân đoạn nối bằng "/" hoặc "." nếu rỗng.
 */
export function normalizeFolder(value = ".") {
  const segments = cleanSegments(value);
  return segments.join("/") || ".";
}

/**
 * Chuẩn hóa cặp (thư mục, tên file) thành đường dẫn tương đối an toàn.
 * Ràng buộc: `nameValue` phải là BASENAME thuần — không chứa "/" hay "\"
 * (kể cả sau khi thay "\" -> "/") để không thể chèn thêm tầng thư mục qua
 * trường tên file. Trả về { folder, name, path }.
 */
export function normalizeFilePath(folderValue: string, nameValue: string) {
  const folder = normalizeFolder(folderValue);
  const nameSegments = cleanSegments(nameValue);
  if (
    nameSegments.length !== 1 ||
    nameValue.replaceAll("\\", "/").includes("/")
  ) {
    throw new Error(`Remote filename must be a basename: ${nameValue}`);
  }
  const name = nameSegments[0];
  if (!name) throw new Error("Remote filename is empty");
  const path = folder === "." ? name : `${folder}/${name}`;
  return { folder, name, path };
}

/**
 * Chuẩn hóa tên file người dùng chọn để gửi đi (phía sender).
 * - Thay mọi ký tự phân cách Unicode (\p{Z}, vd U+202F do macOS chèn) bằng
 *   khoảng trắng ASCII vì Go `unicode.IsPrint` chấp nhận space nhưng từ chối
 *   các separator khác — tránh peer CLI từ chối file.
 * - Sau đó đi qua normalizeFilePath(".", ...) để bảo đảm là basename an toàn.
 */
export function normalizeOutgoingFileName(value: string) {
  // Go's unicode.IsPrint accepts ASCII space but rejects the other Unicode
  // separator characters commonly inserted into filenames by macOS.
  const compatible = value.replace(/\p{Z}+/gu, " ");
  return normalizeFilePath(".", compatible).name;
}

/**
 * Kiểm tra kích thước file trên wire là số nguyên an toàn >= 0.
 * Trả về size đã đảm bảo hợp lệ; ném lỗi nếu không.
 */
function finiteSize(file: WireFileInfo) {
  const size = file.s ?? 0;
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`Invalid file size for ${file.n ?? "unnamed file"}`);
  }
  return size;
}

/** Loại đích đến: file hay thư mục (dùng để phát hiện xung đột cha-con). */
type DestinationKind = "file" | "directory";

/** Một đường dẫn đích đã được đăng ký trong bảng chống va chạm. */
interface Destination {
  path: string;
  kind: DestinationKind;
}

/**
 * Thêm một đường dẫn đích vào bảng `destinations` với khóa collisionKey.
 * Nếu đã tồn tại đường dẫn tương đương (kể cả khác hoa/thường) → ném lỗi
 * "Duplicate destination path" kèm đường dẫn xung đột.
 */
function addDestination(
  destinations: Map<string, Destination>,
  path: string,
  kind: DestinationKind,
) {
  const key = collisionKey(path);
  const previous = destinations.get(key);
  if (previous) {
    throw new Error(
      `Duplicate destination path: ${path} conflicts with ${previous.path}`,
    );
  }
  destinations.set(key, { path, kind });
}

/**
 * Kiểm tra xung đột cha-con: không đường dẫn nào được nằm dưới một đường
 * dẫn khác có kind = "file" (vd có file "a" và "a/b" cùng lúc — không thể
 * tạo trên filesystem). Duyệt mọi tiền tố (ancestor) của từng đường dẫn.
 */
function validateDestinationAncestors(destinations: Map<string, Destination>) {
  for (const destination of destinations.values()) {
    const segments =
      destination.path === "." ? [] : destination.path.split("/");
    for (let length = 1; length < segments.length; length += 1) {
      const ancestorPath = segments.slice(0, length).join("/");
      const ancestor = destinations.get(collisionKey(ancestorPath));
      if (ancestor && ancestor.kind !== "directory") {
        throw new Error(
          `Destination path ${destination.path} is beneath non-directory ${ancestor.path}`,
        );
      }
    }
  }
}

/**
 * Kiểm tra toàn bộ thông tin `fileinfo` của sender (`SenderInfoWire`) và
 * chuyển thành `TransferOffer` an toàn cho phía nhận.
 *
 * Trình tự:
 *   1. Kiểm tra tính năng bundle (BUNDLE_FEATURE + BundleLimits hợp lệ) và
 *      thuật toán hash (chỉ chấp nhận "xxhash").
 *   2. Xác định có bật per-file-compression-v1 không.
 *   3. Với từng file trong `FilesToTransfer`:
 *      - Chặn symlink (`wire.sy`).
 *      - Chuẩn hóa đường dẫn (fr + n) và chống trùng lặp/xung đột.
 *      - Kiểm tra kích thước hợp lệ, cộng dồn tổng (chống tràn số nguyên an toàn).
 *      - Giải mã hash base64 (rỗng nếu thiếu).
 *      - Xác định cờ `compressed` theo feature per-file-compression (nếu peer
 *        hỗ trợ dùng `wire.c`, ngược lại dùng `!info.NoCompress`).
 *      - Xác định `bundleEligible`: file thường (`p`), không phải text-file
 *        (`tf`), không symlink, mode hợp lệ <= 0xffffffff, không có bit kiểu
 *        Go fs.ModeType (0x8f280000 — dir/symlink/device...), kích thước
 *        1 byte..1 MiB.
 *   4. Với từng thư mục rỗng (`EmptyFoldersToTransfer`): chuẩn hóa, chống
 *      trùng và đăng ký kind "directory".
 *   5. Kiểm tra xung đột cha-con (validateDestinationAncestors).
 *   6. Nếu là truyền văn bản (`SendingText`): bắt buộc đúng 1 payload, không
 *      có thư mục, kích thước 1..1 MiB, không phải archive trích xuất được
 *      (`tf`), đường dẫn phải ở gốc (".") và tên bắt đầu bằng "croc-stdin-".
 *   7. Trả về TransferOffer; `bundleLimits` chỉ bật khi peer quảng bá bundle,
 *      không phải text và không phải chế độ Ask.
 */
export function validateSenderInfo(info: SenderInfoWire): TransferOffer {
  const bundleAdvertised = (info.Features ?? []).includes(BUNDLE_FEATURE);
  if (info.BundleLimits !== undefined) validateBundleLimits(info.BundleLimits);
  if (bundleAdvertised && !info.BundleLimits)
    throw new Error("Bundle capability without limits");
  if (info.HashAlgorithm && info.HashAlgorithm !== "xxhash") {
    throw new Error(`Hash algorithm "${info.HashAlgorithm}" is not supported`);
  }

  // Per-file compression: sender báo chunk nào nén được thì `c` phản ánh điều đó.
  const perFileCompression = (info.Features ?? []).includes(
    "per-file-compression-v1",
  );
  const destinations = new Map<string, Destination>();
  const files: OfferedFile[] = [];
  let totalSize = 0;
  // Bước 3: duyệt & xác thực từng file trong manifest.
  for (const wire of info.FilesToTransfer ?? []) {
    if (wire.sy)
      throw new Error("Symlink transfers are not supported in the browser");
    const normalized = normalizeFilePath(wire.fr ?? ".", wire.n ?? "");
    addDestination(destinations, normalized.path, "file");
    const size = finiteSize(wire);
    totalSize += size;
    if (!Number.isSafeInteger(totalSize))
      throw new Error("Transfer size is too large");
    files.push({
      ...normalized,
      size,
      hash: wire.h ? base64ToBytes(wire.h) : new Uint8Array(),
      modified: wire.m,
      mode: wire.md,
      compressed: perFileCompression ? Boolean(wire.c) : !info.NoCompress,
      bundleEligible:
        Boolean(wire.p) &&
        !wire.tf &&
        !wire.sy &&
        Number.isInteger(wire.md ?? 0) &&
        (wire.md ?? 0) >= 0 &&
        (wire.md ?? 0) <= 0xffffffff &&
        // Go's fs.ModeType bits, including directory/symlink/device types.
        ((wire.md ?? 0) & 0x8f280000) === 0 &&
        size > 0 &&
        size <= 1 << 20,
    });
  }

  // Bước 4: danh sách thư mục rỗng cần tạo trước khi nhận file.
  const emptyFolders: string[] = [];
  for (const wire of info.EmptyFoldersToTransfer ?? []) {
    const folder = normalizeFolder(wire.fr ?? ".");
    addDestination(destinations, folder, "directory");
    emptyFolders.push(folder);
  }
  // Bước 5: phát hiện file/thư mục lồng nhau không hợp lệ.
  validateDestinationAncestors(destinations);

  // Bước 6: ràng buộc đặc biệt cho truyền văn bản (text message).
  if (info.SendingText) {
    if (
      files.length !== 1 ||
      emptyFolders.length !== 0 ||
      info.TotalNumberFolders !== 0
    ) {
      throw new Error("A text transfer must contain exactly one text payload");
    }
    if (files[0].size === 0) {
      throw new Error("A text transfer cannot be empty");
    }
    if (files[0].size > maxTextTransferBytes) {
      throw new Error("The text transfer is larger than 1 MiB");
    }
    if ((info.FilesToTransfer ?? [])[0]?.tf) {
      throw new Error("A text transfer cannot be an extractable archive");
    }
    if (files[0].folder !== "." || !files[0].name.startsWith("croc-stdin-")) {
      throw new Error(
        "A text transfer must use a croc-stdin- filename in the receive root",
      );
    }
  }

  // Bước 7: đóng gói TransferOffer cuối cùng cho receiveFiles.
  return {
    kind: info.SendingText ? "text" : "files",
    files,
    emptyFolders,
    totalSize,
    senderMachineID: info.MachineID || "unknown",
    noCompress: Boolean(info.NoCompress),
    perFileCompression,
    bundleLimits:
      bundleAdvertised && !info.SendingText && !info.Ask
        ? info.BundleLimits
        : undefined,
  };
}
