/**
 * zip.ts — Tạo và lưu trữ ZIP (PKZip 2.0) thuần JavaScript, không phụ thuộc thư viện ngoài.
 *
 * Mục đích:
 * - Đóng gói nhiều tệp (kèm cấu trúc thư mục con) thành một tệp .zip duy nhất để gửi qua CrocFlow.
 * - Cung cấp 2 chế độ nén:
 *   + Store (method 0): không nén, nhanh tuyệt đối — dùng cho createZipArchive() đồng bộ.
 *   + Deflate (method 8): dùng CompressionStream('deflate-raw') của trình duyệt — createZipArchiveAsync().
 * - Hỗ trợ tải ZIP xuống (downloadZipArchive) và giải nén trực tiếp vào thư mục người dùng chọn
 *   bằng File System Access API (saveEntriesToDirectory).
 *
 * An toàn:
 * - Mọi đường dẫn entry đều đi qua sanitizeRelativePath() để chống path traversal ("..").
 * - Từ chối đường dẫn trùng lặp trong cùng một archive.
 *
 * Cấu trúc archive theo chuẩn PKZip 2.0 (little-endian):
 *   [Local File Header 30B + tên + dữ liệu] × N
 *   [Central Directory Header 46B + tên] × N
 *   [End of Central Directory Record 22B]
 */

import { sanitizeRelativePath } from "../protocol/enhanced/manifest";
import { hasAndroidFileSaver, saveBlobToAndroidDownloads } from "./android-native-bridge";

/**
 * Một tệp đầu vào để đóng gói vào ZIP.
 */
export interface ZipEntry {
  /** Đường dẫn tương đối của tệp trong archive (có thể chứa thư mục con). */
  path: string;
  /** Nội dung tệp dạng byte. */
  data: Uint8Array;
  /** Thời điểm sửa đổi cuối (tùy chọn, mặc định thời điểm tạo archive). */
  lastModified?: Date;
}

/**
 * Bảng tra CRC-32 (256 phần tử) được tính sẵn khi nạp module.
 *
 * Vì sao tính sẵn: mỗi byte dữ liệu cần tra bảng thay vì lặp 8 vòng bit,
 * giúp tính CRC nhanh hơn nhiều cho tệp lớn.
 * Đa thức chuẩn: 0xEDB88320 (dạng đảo của 0x04C11DB7).
 */
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

/**
 * Calculates standard CRC-32 (ISO 3309 / ITU-T V.42) checksum.
 *
 * Tính mã kiểm tra CRC-32 của một mảng byte (ZIP yêu cầu CRC-32 cho mỗi tệp).
 *
 * Đầu vào:
 * - data: nội dung cần tính checksum.
 *
 * Đầu ra:
 * - Số nguyên không dấu 32-bit biểu diễn CRC-32.
 */
export function crc32(data: Uint8Array): number {
  // Bước 1: Khởi tạo thanh ghi CRC với toàn bit 1.
  let crc = 0xffffffff;
  // Bước 2: Với mỗi byte, tra bảng theo (crc XOR byte) & 0xff rồi dịch phải 8 bit.
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  // Bước 3: Đảo bit cuối và ép về số không dấu.
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Converts a Date to MS-DOS 16-bit time format.
 *
 * Chuyển Date thành trường giờ MS-DOS 16-bit cho ZIP:
 * - bit 15..11: giờ (0..23), bit 10..5: phút (0..59), bit 4..0: giây / 2 (độ phân giải 2 giây).
 */
export function toDosTime(date: Date): number {
  // Bước 1: Tách giờ, phút, giây (làm tròn xuống nửa giây).
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  // Bước 2: Đóng gói bit và cắt về 16 bit.
  return ((hours << 11) | (minutes << 5) | seconds) & 0xffff;
}

/**
 * Converts a Date to MS-DOS 16-bit date format.
 *
 * Chuyển Date thành trường ngày MS-DOS 16-bit cho ZIP:
 * - bit 15..9: năm - 1980, bit 8..5: tháng (1..12), bit 4..0: ngày (1..31).
 * - Năm nhỏ hơn 1980 được kẹp về 1980 do giới hạn định dạng DOS.
 */
export function toDosDate(date: Date): number {
  // Bước 1: Tính năm lệch 1980 (tối thiểu 0), tháng 1-based, ngày trong tháng.
  const year = Math.max(1980, date.getFullYear()) - 1980;
  const month = date.getMonth() + 1;
  const day = date.getDate();
  // Bước 2: Đóng gói bit và cắt về 16 bit.
  return ((year << 9) | (month << 5) | day) & 0xffff;
}

/**
 * Thông tin một tệp đã được chuẩn bị để ghi vào ZIP (đường dẫn an toàn, tên đã mã hóa UTF-8,
 * CRC, thời gian DOS, phương thức nén, kích thước và vị trí Local Header).
 */
export interface PreparedZipEntry {
  /** Đường dẫn tương đối đã được làm sạch (chống path traversal). */
  safePath: string;
  /** Tên đường dẫn đã mã hóa UTF-8 để ghi vào header. */
  encodedName: Uint8Array;
  /** Dữ liệu thực tế được ghi vào archive (đã nén nếu method = 8). */
  data: Uint8Array;
  /** CRC-32 của dữ liệu gốc chưa nén. */
  crc: number;
  /** Giờ MS-DOS 16-bit. */
  dosTime: number;
  /** Ngày MS-DOS 16-bit. */
  dosDate: number;
  /** Phương thức nén: 0 = Store, 8 = Deflate. */
  compressionMethod: number;
  /** Kích thước dữ liệu sau khi nén (ghi trong header). */
  compressedSize: number;
  /** Kích thước dữ liệu gốc trước khi nén. */
  uncompressedSize: number;
  /** Vị trí byte bắt đầu Local File Header trong archive. */
  localHeaderOffset: number;
}

/**
 * Shared binary layout serializer for ZIP archives (PKZip 2.0 format).
 * Writes Local File Headers, file payloads, Central Directory Headers, and EOCD record.
 *
 * Ghi toàn bộ cấu trúc nhị phân của ZIP vào một Uint8Array đã cấp phát sẵn.
 *
 * Đầu vào:
 * - prepared: danh sách entry đã chuẩn bị (kèm localHeaderOffset chính xác).
 * - totalSize: tổng kích thước archive (byte) để cấp phát.
 * - cdSize: tổng kích thước Central Directory (byte).
 * - cdOffset: vị trí bắt đầu Central Directory trong archive.
 *
 * Đầu ra:
 * - Uint8Array chứa toàn bộ archive ZIP hoàn chỉnh.
 */
export function serializeZipArchive(
  prepared: PreparedZipEntry[],
  totalSize: number,
  cdSize: number,
  cdOffset: number,
): Uint8Array {
  // Bước 0: Cấp phát mảng byte và DataView để ghi số little-endian.
  const archive = new Uint8Array(totalSize);
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);

  // 1. Write Local File Headers + File Data
  // Phần 1: Với mỗi tệp, ghi Local File Header 30 byte, sau đó tên tệp và dữ liệu.
  for (const file of prepared) {
    const offset = file.localHeaderOffset;
    view.setUint32(offset + 0, 0x04034b50, true); // Local file header signature
    view.setUint16(offset + 4, 20, true);         // Version needed to extract (2.0)
    view.setUint16(offset + 6, 0x0800, true);     // General purpose bit flag (UTF-8 enabled)
    view.setUint16(offset + 8, file.compressionMethod, true); // Compression method
    view.setUint16(offset + 10, file.dosTime, true);
    view.setUint16(offset + 12, file.dosDate, true);
    view.setUint32(offset + 14, file.crc, true);
    view.setUint32(offset + 18, file.compressedSize, true);
    view.setUint32(offset + 22, file.uncompressedSize, true);
    view.setUint16(offset + 26, file.encodedName.length, true);
    view.setUint16(offset + 28, 0, true);         // Extra field length

    // File name
    archive.set(file.encodedName, offset + 30);
    // File data
    archive.set(file.data, offset + 30 + file.encodedName.length);
  }

  // 2. Write Central Directory Headers
  // Phần 2: Ghi Central Directory Header 46 byte cho từng tệp, nối tiếp nhau.
  let currentCdOffset = cdOffset;
  for (const file of prepared) {
    view.setUint32(currentCdOffset + 0, 0x02014b50, true); // Central directory header signature
    view.setUint16(currentCdOffset + 4, 0x0014, true);     // Version made by (DOS 2.0)
    view.setUint16(currentCdOffset + 6, 20, true);         // Version needed to extract (2.0)
    view.setUint16(currentCdOffset + 8, 0x0800, true);     // General purpose bit flag (UTF-8 enabled)
    view.setUint16(currentCdOffset + 10, file.compressionMethod, true); // Compression method
    view.setUint16(currentCdOffset + 12, file.dosTime, true);
    view.setUint16(currentCdOffset + 14, file.dosDate, true);
    view.setUint32(currentCdOffset + 16, file.crc, true);
    view.setUint32(currentCdOffset + 20, file.compressedSize, true);
    view.setUint32(currentCdOffset + 24, file.uncompressedSize, true);
    view.setUint16(currentCdOffset + 28, file.encodedName.length, true);
    view.setUint16(currentCdOffset + 30, 0, true);         // Extra field length
    view.setUint16(currentCdOffset + 32, 0, true);         // File comment length
    view.setUint16(currentCdOffset + 34, 0, true);         // Disk number start
    view.setUint16(currentCdOffset + 36, 0, true);         // Internal file attributes
    view.setUint32(currentCdOffset + 38, 0x81a40000, true);// External file attributes (regular Unix file -rw-r--r--)
    view.setUint32(currentCdOffset + 42, file.localHeaderOffset, true); // Relative offset of local header

    // File name
    archive.set(file.encodedName, currentCdOffset + 46);
    currentCdOffset += 46 + file.encodedName.length;
  }

  // 3. Write End of Central Directory Record (EOCD)
  // Phần 3: Ghi bản ghi EOCD 22 byte — con trỏ tới Central Directory và tổng số tệp.
  view.setUint32(currentCdOffset + 0, 0x06054b50, true); // End of central dir signature
  view.setUint16(currentCdOffset + 4, 0, true);          // Number of this disk
  view.setUint16(currentCdOffset + 6, 0, true);          // Disk where central directory starts
  view.setUint16(currentCdOffset + 8, prepared.length, true); // Records on this disk
  view.setUint16(currentCdOffset + 10, prepared.length, true); // Total records
  view.setUint32(currentCdOffset + 12, cdSize, true); // Size of central directory
  view.setUint32(currentCdOffset + 16, cdOffset, true); // Offset of start of central directory
  view.setUint16(currentCdOffset + 20, 0, true);         // Comment length

  return archive;
}

/**
 * Creates a standard ZIP archive (PKZip 2.0 format) in memory.
 * By default, uses method 0 (Store) for maximum speed and zero dependencies.
 * Validates and sanitizes paths using sanitizeRelativePath.
 *
 * Tạo ZIP đồng bộ trong bộ nhớ với method 0 (Store — không nén).
 *
 * Đầu vào:
 * - entries: danh sách tệp cần đóng gói.
 *
 * Đầu ra:
 * - Uint8Array chứa archive ZIP hoàn chỉnh.
 *
 * Lỗi:
 * - Ném Error nếu có 2 entry trùng đường dẫn sau khi làm sạch.
 */
export function createZipArchive(entries: ZipEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const prepared: PreparedZipEntry[] = [];
  const seenPaths = new Set<string>();

  let currentOffset = 0;

  // Bước 1: Chuẩn bị từng entry — làm sạch đường dẫn, chống trùng, tính CRC/thời gian,
  // ghi nhận offset hiện tại rồi cộng dồn kích thước Local Header + tên + dữ liệu.
  for (const entry of entries) {
    const safePath = sanitizeRelativePath(entry.path);
    if (seenPaths.has(safePath)) {
      throw new Error(`Trùng đường dẫn tệp trong file ZIP: ${safePath}`);
    }
    seenPaths.add(safePath);

    const encodedName = encoder.encode(safePath);
    const date = entry.lastModified ?? new Date();
    const checksum = crc32(entry.data);
    const uncompressedSize = entry.data.byteLength;
    const compressedSize = uncompressedSize; // Store method
    const compressionMethod = 0; // Store

    prepared.push({
      safePath,
      encodedName,
      data: entry.data,
      crc: checksum,
      dosTime: toDosTime(date),
      dosDate: toDosDate(date),
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset: currentOffset,
    });

    // Local Header (30 bytes) + File Name + File Data
    currentOffset += 30 + encodedName.length + compressedSize;
  }

  // Bước 2: Tính vị trí và kích thước Central Directory (46 byte header + tên mỗi entry).
  const centralDirectoryOffset = currentOffset;
  let centralDirectorySize = 0;

  for (const file of prepared) {
    // Central Directory Header (46 bytes) + File Name
    centralDirectorySize += 46 + file.encodedName.length;
  }

  // Bước 3: Cộng thêm 22 byte EOCD để ra tổng kích thước, rồi giao cho bộ ghi nhị phân.
  // End of Central Directory Record (22 bytes)
  const totalArchiveSize = centralDirectoryOffset + centralDirectorySize + 22;
  return serializeZipArchive(prepared, totalArchiveSize, centralDirectorySize, centralDirectoryOffset);
}

/**
 * Deflates bytes using native CompressionStream('deflate-raw') when available.
 *
 * Nén dữ liệu theo định dạng deflate thô (không zlib header) bằng API native của trình duyệt.
 *
 * Đầu vào:
 * - data: dữ liệu gốc cần nén.
 *
 * Đầu ra:
 * - Mảng byte đã nén; nếu trình duyệt không hỗ trợ CompressionStream hoặc xảy ra lỗi
 *   thì trả lại nguyên dữ liệu gốc (để nơi gọi tự quyết định fallback sang Store).
 */
export async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  // Bước 1: Kiểm tra hỗ trợ — không có thì trả nguyên dữ liệu.
  if (typeof CompressionStream === "undefined") {
    return data;
  }
  try {
    // Bước 2: Tạo luồng nén deflate-raw và ghi dữ liệu vào (sao chép buffer để tránh
    // lỗi kiểu khi truyền view vào writer).
    const cs = new CompressionStream("deflate-raw");
    const writer = cs.writable.getWriter();
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    writer.write(copy as unknown as BufferSource);
    writer.close();
    // Bước 3: Đọc toàn bộ các khối đầu ra cho tới khi luồng kết thúc.
    const reader = cs.readable.getReader();
    const chunks: Uint8Array[] = [];
    let totalLength = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        totalLength += value.length;
      }
    }
    // Bước 4: Ghép các khối thành một mảng byte liền mạch duy nhất.
    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  } catch {
    // Bước 5: Lỗi bất kỳ -> fallback trả dữ liệu gốc.
    return data;
  }
}

/**
 * Creates a ZIP archive with Deflate compression (method 8) via CompressionStream where available.
 * Automatically falls back to Store (method 0) if deflate is unsupported or yields a larger size.
 *
 * Tạo ZIP bất đồng bộ, thử nén Deflate từng tệp; chỉ dùng Deflate nếu kết quả nhỏ hơn
 * kích thước gốc, ngược lại giữ Store để tránh archive phình to.
 *
 * Đầu vào:
 * - entries: danh sách tệp cần đóng gói.
 *
 * Đầu ra:
 * - Promise<Uint8Array> chứa archive ZIP hoàn chỉnh.
 *
 * Lỗi:
 * - Ném Error nếu trùng đường dẫn sau khi làm sạch.
 */
export async function createZipArchiveAsync(entries: ZipEntry[]): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const prepared: PreparedZipEntry[] = [];
  const seenPaths = new Set<string>();

  let currentOffset = 0;

  // Bước 1: Duyệt từng entry.
  for (const entry of entries) {
    // Bước 1a: Làm sạch đường dẫn và kiểm tra trùng lặp.
    const safePath = sanitizeRelativePath(entry.path);
    if (seenPaths.has(safePath)) {
      throw new Error(`Trùng đường dẫn tệp trong file ZIP: ${safePath}`);
    }
    seenPaths.add(safePath);

    // Bước 1b: Chuẩn bị tên UTF-8, thời gian, CRC và kích thước gốc.
    const encodedName = encoder.encode(safePath);
    const date = entry.lastModified ?? new Date();
    const checksum = crc32(entry.data);
    const uncompressedSize = entry.data.byteLength;

    // Bước 1c: Với tệp không rỗng, thử nén deflate-raw; chỉ nhận method 8 nếu
    // dữ liệu nén nhỏ hơn thật sự.
    let compressedData = entry.data;
    let compressionMethod = 0;

    if (uncompressedSize > 0) {
      const deflated = await deflateRaw(entry.data);
      if (deflated.byteLength < uncompressedSize) {
        compressedData = deflated;
        compressionMethod = 8;
      }
    }

    // Bước 1d: Ghi nhận entry đã chuẩn bị và cộng dồn offset.
    prepared.push({
      safePath,
      encodedName,
      data: compressedData,
      crc: checksum,
      dosTime: toDosTime(date),
      dosDate: toDosDate(date),
      compressionMethod,
      compressedSize: compressedData.byteLength,
      uncompressedSize,
      localHeaderOffset: currentOffset,
    });

    currentOffset += 30 + encodedName.length + compressedData.byteLength;
  }

  // Bước 2: Tính vị trí và kích thước Central Directory.
  const centralDirectoryOffset = currentOffset;
  let centralDirectorySize = 0;

  for (const file of prepared) {
    centralDirectorySize += 46 + file.encodedName.length;
  }

  // Bước 3: Cộng 22 byte EOCD và serialize toàn bộ archive.
  const totalArchiveSize = centralDirectoryOffset + centralDirectorySize + 22;
  return serializeZipArchive(prepared, totalArchiveSize, centralDirectorySize, centralDirectoryOffset);
}

/**
 * Triggers a browser download for the generated ZIP archive and cleans up the Object URL.
 *
 * Tạo ZIP đồng bộ (Store) và kích hoạt tải xuống trên trình duyệt hoặc lưu qua bridge Android.
 *
 * Đầu vào:
 * - filename: tên tệp (tự thêm đuôi ".zip" nếu chưa có).
 * - entries: danh sách tệp cần đóng gói.
 */
export function downloadZipArchive(filename: string, entries: ZipEntry[]): void {
  // Bước 1: Tạo archive và thoát an toàn nếu môi trường không có API DOM/Blob.
  const archiveBytes = createZipArchive(entries);
  if (typeof Blob === "undefined" || typeof URL === "undefined" || typeof document === "undefined") {
    return;
  }

  // Bước 2: Sao chép sang buffer riêng và bọc thành Blob kiểu application/zip.
  const copy = new Uint8Array(archiveBytes.byteLength);
  copy.set(archiveBytes);
  const blob = new Blob([copy.buffer], { type: "application/zip" });
  // Bước 3: Chuẩn hóa tên tệp có đuôi .zip.
  const safeFilename = filename.toLowerCase().endsWith(".zip") ? filename : `${filename}.zip`;
  // Bước 4: Nhánh Android native — lưu qua bridge, báo lỗi nếu thất bại.
  if (hasAndroidFileSaver()) {
    void saveBlobToAndroidDownloads(safeFilename, blob).catch((error: unknown) => {
      window.alert(`Không thể lưu tệp: ${error instanceof Error ? error.message : String(error)}`);
    });
    return;
  }
  // Bước 5: Nhánh trình duyệt — tạo Object URL, thẻ <a download> ẩn, click để tải.
  const url = URL.createObjectURL(blob);

  const link = document.createElement("a");
  link.href = url;
  link.download = safeFilename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();

  // Bước 6: Dọn thẻ <a> và thu hồi Object URL sau 1 giây.
  setTimeout(() => {
    if (link.parentNode) {
      link.parentNode.removeChild(link);
    }
    URL.revokeObjectURL(url);
  }, 1000);
}

/**
 * Saves all entries into their nested directory hierarchy using the browser's
 * File System Access API (FileSystemDirectoryHandle).
 * Returns the count of files successfully saved.
 *
 * Ghi từng entry vào thư mục đích (do người dùng chọn qua File System Access API),
 * tự tạo các thư mục con theo đường dẫn tương đối.
 *
 * Đầu vào:
 * - entries: danh sách tệp cần lưu.
 * - dirHandle: handle thư mục gốc người dùng đã cấp quyền ghi.
 *
 * Đầu ra:
 * - Promise<number>: số tệp đã ghi thành công.
 */
export async function saveEntriesToDirectory(
  entries: ZipEntry[],
  dirHandle: FileSystemDirectoryHandle,
): Promise<number> {
  let savedCount = 0;

  for (const entry of entries) {
    // Bước 1: Làm sạch đường dẫn và tách thành các đoạn thư mục + tên tệp cuối.
    const safePath = sanitizeRelativePath(entry.path);
    const segments = safePath.split("/");
    const fileName = segments[segments.length - 1];
    const dirSegments = segments.slice(0, -1);

    // Bước 2: Lần theo/tạo từng thư mục con từ gốc dirHandle.
    let currentDir = dirHandle;
    for (const subDir of dirSegments) {
      currentDir = await currentDir.getDirectoryHandle(subDir, { create: true });
    }

    // Bước 3: Tạo/lấy handle tệp, sao chép dữ liệu sang buffer riêng rồi ghi và đóng.
    const fileHandle = await currentDir.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    const copy = new Uint8Array(entry.data.byteLength);
    copy.set(entry.data);
    await writable.write(copy.buffer);
    await writable.close();
    // Bước 4: Tăng bộ đếm tệp thành công.
    savedCount += 1;
  }

  return savedCount;
}
