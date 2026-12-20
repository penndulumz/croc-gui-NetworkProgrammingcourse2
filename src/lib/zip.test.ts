/**
 * Kiểm thử tiện ích nén/giải nén ZIP (src/lib/zip.ts): CRC32, thời gian MS-DOS, tạo archive
 * đồng bộ/bất đồng bộ, ghi thư mục qua File System Access API, tải xuống và serialize.
 *
 * Hệ thống dưới kiểm thử:
 * - crc32 và toDosTime/toDosDate phải khớp chuẩn (vector kiểm thử cố định, trường ngày giờ
 *   16-bit của định dạng ZIP).
 * - createZipArchive tạo đúng cấu trúc Local File Header / Central Directory / EOCD và
 *   TUYỆT ĐỐI từ chối đường dẫn traversal (".."), đường dẫn tuyệt đối hay rỗng để ngăn
 *   ghi file ngoài thư mục đích (Zip Slip).
 * - createZipArchiveAsync hỗ trợ Deflate và vẫn tạo header/EOCD hợp lệ.
 * - saveEntriesToDirectory tạo thư mục con lồng nhau qua mock FileSystemDirectoryHandle.
 * - downloadZipArchive an toàn trong môi trường không có DOM; serializeZipArchive dựng
 *   archive từ entry đã chuẩn bị.
 *
 * Tổ chức: test hàm nguyên thủy trước, tới cấu trúc binary ZIP (đọc trực tiếp DataView),
 * bảo mật đường dẫn, nén, ghi thư mục, và các helper cuối.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  createZipArchive,
  createZipArchiveAsync,
  crc32,
  downloadZipArchive,
  saveEntriesToDirectory,
  serializeZipArchive,
  toDosDate,
  toDosTime,
  type PreparedZipEntry,
  type ZipEntry,
} from "./zip";

// Kịch bản: kiểm CRC32 với dữ liệu rỗng, chuỗi "123456789" và câu pangram.
// Kỳ vọng: khớp các giá trị chuẩn quốc tế; CRC sai sẽ khiến file giải nén bị báo hỏng.
test("crc32 calculates accurate checksums across standard vectors", () => {
  // Empty data vector
  // Bước 1: dữ liệu rỗng có CRC32 = 0.
  assert.equal(crc32(new Uint8Array(0)), 0);

  // Standard "123456789" check vector -> 0xCBF43926 = 3421760262
  // Bước 2: vector kiểm thử chuẩn "123456789".
  const standardAscii = new TextEncoder().encode("123456789");
  assert.equal(crc32(standardAscii), 0xcbf43926);

  // Pangram check vector
  // Bước 3: vector pangram để kiểm tra chuỗi dài hơn.
  const pangram = new TextEncoder().encode("The quick brown fox jumps over the lazy dog");
  assert.equal(crc32(pangram), 0x414fa339);
});

// Kịch bản: chuyển ngày 2026-11-22 14:30:40 sang trường time/date của ZIP.
// Kỳ vọng: đóng gói đúng bit theo đặc tả MS-DOS (giây chia 2, năm tính từ 1980).
test("toDosDate and toDosTime convert dates to valid MS-DOS 16-bit values", () => {
  const d = new Date(2026, 10, 22, 14, 30, 40); // 2026-11-22 14:30:40
  const dosTime = toDosTime(d);
  const dosDate = toDosDate(d);

  // Time: (14 << 11) | (30 << 5) | 20
  // Kiểm tra: giờ << 11 | phút << 5 | (giây / 2).
  const expectedTime = (14 << 11) | (30 << 5) | 20;
  assert.equal(dosTime, expectedTime);

  // Date: ((2026 - 1980) << 9) | (11 << 5) | 22
  // Kiểm tra: (năm - 1980) << 9 | tháng << 5 | ngày (tháng 0-based).
  const expectedDate = (46 << 9) | (11 << 5) | 22;
  assert.equal(dosDate, expectedDate);
});

// Kịch bản: tạo archive gồm 2 file (text + binary lồng thư mục). Kỳ vọng: có magic
// Local File Header, EOCD ở cuối ghi đúng 2 bản ghi, Central Directory bắt đầu bằng magic
// đúng và liệt kê đủ 2 đường dẫn theo đúng thứ tự.
test("createZipArchive generates valid ZIP magic headers and central directory structure", () => {
  // Chuẩn bị: hai entry mẫu (một file text có ngày, một file nhị phân trong thư mục lồng).
  const enc = new TextEncoder();
  const entries: ZipEntry[] = [
    {
      path: "folder/hello.txt",
      data: enc.encode("Hello World!"),
      lastModified: new Date("2026-01-01T10:00:00Z"),
    },
    {
      path: "nested/dir/sample.bin",
      data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      lastModified: new Date("2026-02-01T12:00:00Z"),
    },
  ];

  // Thực hiện: tạo archive và bọc DataView để đọc từng trường theo little-endian.
  const archive = createZipArchive(entries);
  assert.ok(archive.byteLength > 0);
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);

  // 1. Check Local File Header 1 magic: PK\x03\x04 (0x04034b50)
  // Bước 1: 4 byte đầu phải là magic Local File Header.
  assert.equal(view.getUint32(0, true), 0x04034b50);

  // 2. Locate Central Directory & End of Central Directory
  // Bước 2: 22 byte cuối là EOCD; kiểm magic, tổng số bản ghi đĩa/tổng = 2, và kích thước/vị trí CD.
  // EOCD magic is at the end: PK\x05\x06 (0x06054b50)
  const eocdOffset = archive.byteLength - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50);

  // Verify total records = 2
  assert.equal(view.getUint16(eocdOffset + 8, true), 2);
  assert.equal(view.getUint16(eocdOffset + 10, true), 2);

  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  assert.ok(cdOffset > 0);
  assert.ok(cdSize > 0);

  // Bước 3: vùng Central Directory phải bắt đầu bằng magic PK\x01\x02.
  // Verify Central Directory starts with magic: PK\x01\x02 (0x02014b50)
  assert.equal(view.getUint32(cdOffset, true), 0x02014b50);

  // Parse entries from Central Directory
  // Bước 4: duyệt từng bản ghi CD (độ dài cố định 46 + name + extra + comment), trích tên file.
  const foundPaths: string[] = [];
  let cur = cdOffset;
  const dec = new TextDecoder();

  while (cur < cdOffset + cdSize) {
    const magic = view.getUint32(cur, true);
    assert.equal(magic, 0x02014b50);

    const nameLen = view.getUint16(cur + 28, true);
    const extraLen = view.getUint16(cur + 30, true);
    const commentLen = view.getUint16(cur + 32, true);

    const nameBytes = archive.subarray(cur + 46, cur + 46 + nameLen);
    foundPaths.push(dec.decode(nameBytes));

    cur += 46 + nameLen + extraLen + commentLen;
  }

  // Kiểm tra: danh sách tên file trong CD đúng thứ tự và nội dung.
  assert.deepEqual(foundPaths, ["folder/hello.txt", "nested/dir/sample.bin"]);
});

// Kịch bản: cố tạo archive với đường dẫn "../..", đường dẫn tuyệt đối, đường dẫn toàn khoảng trắng.
// Kỳ vọng: ném lỗi tương ứng (tiếng Việt). Ngăn Zip Slip: nếu không chặn, giải nén có thể
// ghi đè file hệ thống ngoài thư mục đích.
test("createZipArchive rejects directory traversal and absolute paths", () => {
  const enc = new TextEncoder();

  // Bước 1: từ chối ".." thoát thư mục.
  // Rejects .. traversal
  assert.throws(
    () => {
      createZipArchive([
        {
          path: "../../etc/passwd",
          data: enc.encode("malicious"),
        },
      ]);
    },
    /leo thư mục|path traversal/i,
  );

  // Bước 2: từ chối đường dẫn tuyệt đối bắt đầu bằng "/".
  // Rejects absolute path with leading slash
  assert.throws(
    () => {
      createZipArchive([
        {
          path: "/root/secrets.txt",
          data: enc.encode("malicious"),
        },
      ]);
    },
    /tuyệt đối/i,
  );

  // Bước 3: từ chối đường dẫn rỗng/chỉ khoảng trắng.
  // Rejects empty path
  assert.throws(
    () => {
      createZipArchive([
        {
          path: "   ",
          data: enc.encode("empty"),
        },
      ]);
    },
    /trống/i,
  );
});

// Kịch bản: nén một chuỗi lặp dài 200 lần bằng API async (Deflate). Kỳ vọng: archive không
// rỗng, vẫn có magic Local File Header và EOCD hợp lệ (kể cả khi rơi về không nén).
test("createZipArchiveAsync supports Deflate and falls back cleanly", async () => {
  // Chuẩn bị: dữ liệu có độ nén cao để kích hoạt nhánh Deflate.
  const enc = new TextEncoder();
  const text = "CrocFlow Secure Transfer ".repeat(200); // Highly compressible
  const entries: ZipEntry[] = [
    {
      path: "compressed/sample.txt",
      data: enc.encode(text),
    },
  ];

  // Thực hiện + kiểm tra: header bắt đầu và EOCD kết thúc đúng chuẩn ZIP.
  const archive = await createZipArchiveAsync(entries);
  assert.ok(archive.byteLength > 0);

  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50);

  // Verify EOCD magic
  const eocdOffset = archive.byteLength - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50);
});

// Kịch bản: ghi 2 entry vào thư mục gốc lồng nhau (level1/level2/fileA.txt, level1/fileB.txt)
// thông qua mock FileSystemDirectoryHandle ghi lại các thư mục/file đã tạo.
// Kỳ vọng: trả về số file = 2, tạo đủ thư mục con và nội dung từng file chính xác.
test("saveEntriesToDirectory constructs nested subfolders and writes files", async () => {
  // Chuẩn bị: hai entry nằm trong các tầng thư mục khác nhau.
  const enc = new TextEncoder();
  const entries: ZipEntry[] = [
    {
      path: "level1/level2/fileA.txt",
      data: enc.encode("Content A"),
    },
    {
      path: "level1/fileB.txt",
      data: enc.encode("Content B"),
    },
  ];

  const writtenFiles = new Map<string, Uint8Array>();
  const subDirs = new Map<string, any>();

  // Hàm dựng mock thư mục: getDirectoryHandle tạo subdir khi opts.create, getFileHandle
  // trả đối tượng có createWritable ghi lại bytes vào writtenFiles khi close().
  function createMockDir(dirPath = ""): any {
    return {
      kind: "directory",
      async getDirectoryHandle(subName: string, opts?: { create?: boolean }) {
        const fullPath = dirPath ? `${dirPath}/${subName}` : subName;
        if (!subDirs.has(fullPath)) {
          if (!opts?.create) throw new Error("Directory not found");
          subDirs.set(fullPath, createMockDir(fullPath));
        }
        return subDirs.get(fullPath);
      },
      async getFileHandle(fileName: string, opts?: { create?: boolean }) {
        const fullPath = dirPath ? `${dirPath}/${fileName}` : fileName;
        return {
          kind: "file",
          name: fileName,
          async createWritable() {
            let received: Uint8Array = new Uint8Array(0);
            return {
              async write(chunk: ArrayBuffer) {
                received = new Uint8Array(chunk);
              },
              async close() {
                writtenFiles.set(fullPath, received);
              },
            };
          },
        };
      },
    };
  }

  // Thực hiện: ghi các entry vào mock thư mục gốc.
  const rootHandle = createMockDir() as unknown as FileSystemDirectoryHandle;
  const count = await saveEntriesToDirectory(entries, rootHandle);

  // Kiểm tra: đủ 2 file, thư mục lồng được tạo, nội dung file giải mã đúng.
  assert.equal(count, 2);
  assert.ok(subDirs.has("level1"));
  assert.ok(subDirs.has("level1/level2"));
  assert.equal(new TextDecoder().decode(writtenFiles.get("level1/level2/fileA.txt")), "Content A");
  assert.equal(new TextDecoder().decode(writtenFiles.get("level1/fileB.txt")), "Content B");
});

// Kịch bản: gọi downloadZipArchive khi không có DOM/blob URL (môi trường Node/test).
// Kỳ vọng: không ném lỗi (hàm tự phát hiện thiếu môi trường trình duyệt và bỏ qua an toàn).
test("downloadZipArchive executes safely in non-browser environment without errors", () => {
  const enc = new TextEncoder();
  assert.doesNotThrow(() => {
    downloadZipArchive("test.zip", [
      {
        path: "test.txt",
        data: enc.encode("test"),
      },
    ]);
  });
});

// Kịch bản: dựng thủ công một PreparedZipEntry (method 0 = stored), tự tính offset/kích thước
// CD và EOCD rồi gọi serializeZipArchive. Kỳ vọng: độ dài đúng totalSize và 3 magic
// (Local File Header, Central Directory, EOCD) nằm đúng vị trí tính toán.
test("serializeZipArchive constructs valid ZIP archive from prepared entries", () => {
  // Chuẩn bị: tên file, dữ liệu và metadata đã chuẩn bị sẵn.
  const enc = new TextEncoder();
  const name = enc.encode("doc.txt");
  const data = enc.encode("Zip serialization helper test");
  const prepared: PreparedZipEntry[] = [
    {
      safePath: "doc.txt",
      encodedName: name,
      data,
      crc: crc32(data),
      dosTime: 0,
      dosDate: 0,
      compressionMethod: 0,
      compressedSize: data.byteLength,
      uncompressedSize: data.byteLength,
      localHeaderOffset: 0,
    },
  ];
  // Thực hiện: tính vị trí CD (sau header 30 byte + tên + dữ liệu) và tổng kích thước.
  // Local header 30 byte + tên + dữ liệu = cdOffset; CD 46 byte + tên; EOCD 22 byte.
  const cdOffset = 30 + name.length + data.byteLength;
  const cdSize = 46 + name.length;
  const totalSize = cdOffset + cdSize + 22;

  const archive = serializeZipArchive(prepared, totalSize, cdSize, cdOffset);
  // Kiểm tra: kích thước khớp và 3 magic nằm đúng vị trí.
  assert.equal(archive.byteLength, totalSize);
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50); // Local file header
  assert.equal(view.getUint32(cdOffset, true), 0x02014b50); // Central directory header
  assert.equal(view.getUint32(totalSize - 22, true), 0x06054b50); // EOCD header
});
