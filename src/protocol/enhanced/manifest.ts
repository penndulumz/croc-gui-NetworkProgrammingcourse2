/**
 * @file manifest.ts
 * @description Hierarchical folder manifest builder, path sanitizer, and delta resume planner.
 *
 * Security & Chunking Overview:
 * 1. Path Traversal Defense (CWE-22): Prevents malicious relative paths (e.g. `../../etc/passwd`).
 *    sanitizeRelativePath() strips null bytes, backslashes, drive prefixes, and rejects ".." traversal tokens.
 *
 * 2. Content-Addressed Chunking: Large files are split into fixed-size chunks (default: 64 KB).
 *    Each chunk receives a cryptographic SHA-256 hash. computeResumePlan() compares incoming
 *    chunk hashes against locally saved chunks, skipping completed chunks and transmitting
 *    only what remains.
 *
 * TỔNG QUAN FILE (tiếng Việt):
 * File này định nghĩa toàn bộ "hợp đồng dữ liệu" (data model) cho một phiên truyền thư mục
 * trong Enhanced Mode, gồm:
 *   - Các interface mô tả Manifest (FolderManifest, ManifestFileEntry, ManifestChunkDescriptor)
 *     và kết quả lập kế hoạch Resume (ResumePlan).
 *   - Bộ làm sạch đường dẫn tương đối (sanitizeRelativePath) chống tấn công duyệt thư mục.
 *   - Hàm băm SHA-256 dạng hex (sha256Hex) dùng Web Crypto API.
 *   - Hàm tạo khóa cache Chunk (makeChunkCacheKey) dùng chung với Resume Cache IndexedDB.
 *   - Hàm dựng Folder Manifest (buildFolderManifest): băm toàn tệp, chia Chunk, băm từng Chunk.
 *   - Hàm tính kế hoạch Resume (computeResumePlan): so sánh Manifest mới với cache đã có để bỏ qua
 *     các Chunk đã tải và chỉ gửi phần còn thiếu (kể cả tệp mới thêm sau khi mất mạng).
 *
 * Cách các phần khác dùng file này:
 *   - enhanced-client.ts (máy gửi) gọi buildFolderManifest() để tạo Manifest trước khi gửi,
 *     sau đó gửi nguyên FolderManifest đã mã hóa cho máy nhận.
 *   - enhanced-client.ts (máy nhận) gọi computeResumePlan() với danh sách khóa Chunk đã lưu trong
 *     IndexedDB, rồi gửi lại `missingIndices` cho máy gửi.
 *   - resume-cache.ts dùng makeChunkCacheKey() để tạo khóa chính của bản ghi chunk trong IndexedDB.
 */

/**
 * Mô tả một Chunk đơn lẻ trong Manifest:
 * - globalIndex: thứ tự toàn cục của Chunk trong toàn bộ phiên (0..N-1), dùng làm chỉ số
 *   lập lịch (chẵn -> Alpha, lẻ -> Beta) và chỉ số Chunk trong giao thức wire.
 * - fileIndex: trỏ tới phần tử tương ứng trong FolderManifest.files.
 * - filePath: đường dẫn tương đối đã được làm sạch (dùng để ghép tệp và tạo khóa cache).
 * - chunkIndexInFile: thứ tự Chunk trong riêng tệp đó (0..chunkCount-1).
 * - offset: vị trí byte bắt đầu của Chunk trong tệp gốc.
 * - size: kích thước thực tế của Chunk (Chunk cuối có thể nhỏ hơn chunkSize).
 * - sha256: mã băm SHA-256 hex của dữ liệu Chunk, dùng để kiểm tra toàn vẹn hai đầu.
 */
export interface ManifestChunkDescriptor {
  globalIndex: number;
  fileIndex: number;
  filePath: string;
  chunkIndexInFile: number;
  offset: number;
  size: number;
  sha256: string;
}

/**
 * Mô tả một tệp trong Folder Manifest:
 * - fileIndex: thứ tự tệp (0..totalFiles-1).
 * - relativePath: đường dẫn tương đối an toàn sau khi qua sanitizeRelativePath.
 * - name: tên tệp gốc (không chứa thư mục).
 * - size: tổng kích thước byte của tệp.
 * - mimeType: kiểu MIME (mặc định application/octet-stream nếu người gửi không cung cấp).
 * - chunkCount: số Chunk được chia từ tệp (tệp rỗng vẫn có 1 Chunk rỗng).
 * - fileSha256: mã băm SHA-256 hex của toàn bộ tệp, để máy nhận xác thực lần cuối sau khi ghép.
 */
export interface ManifestFileEntry {
  fileIndex: number;
  relativePath: string;
  name: string;
  size: number;
  mimeType: string;
  chunkCount: number;
  fileSha256: string;
}

/**
 * Folder Manifest hoàn chỉnh gửi từ máy gửi sang máy nhận trong payload `manifest`:
 * - version: phiên bản định dạng Manifest (hiện tại là 1).
 * - manifestId: định danh Manifest (16 ký tự hex đầu của SHA-256 danh sách tệp:hash, hoặc do
 *   nơi gọi truyền vào) — hai lần gửi cùng nội dung thư mục sẽ cho cùng manifestId.
 * - createdAt: dấu thời gian tạo Manifest (ms).
 * - chunkSize: kích thước Chunk danh nghĩa (byte) dùng khi chia tệp.
 * - totalFiles / totalBytes / totalChunks: các tổng số dùng cho tiến trình & kiểm tra.
 * - files: danh sách mô tả tệp; chunks: danh sách mô tả Chunk (globalIndex liên tục qua các tệp).
 */
export interface FolderManifest {
  version: 1;
  manifestId: string;
  createdAt: number;
  chunkSize: number;
  totalFiles: number;
  totalBytes: number;
  totalChunks: number;
  files: ManifestFileEntry[];
  chunks: ManifestChunkDescriptor[];
}

/**
 * Đầu vào thô để dựng Manifest (thường từ File API trên trình duyệt):
 * - relativePath: đường dẫn tương đối (có thể lấy từ webkitRelativePath khi chọn thư mục).
 * - name / size / mimeType: thông tin hiển thị; mimeType tùy chọn.
 * - bytes: nội dung nhị phân đầy đủ trong bộ nhớ.
 */
export interface ManifestInputFile {
  relativePath: string;
  name: string;
  size: number;
  mimeType?: string;
  bytes: Uint8Array;
}

/**
 * Kết quả tính toán kế hoạch Resume (delta) giữa Manifest mới nhận và Resume Cache cục bộ:
 * - manifestId: sao chép từ Manifest để nơi gọi đối chiếu phiên.
 * - totalChunks: tổng số Chunk trong Manifest.
 * - skippedChunks: các Chunk đã có sẵn & hợp lệ trong cache (không cần truyền).
 * - missingChunks: các Chunk còn thiếu (cần máy gửi truyền).
 * - newFilePaths: đường dẫn các tệp mới xuất hiện so với danh sách tệp đã biết trước đó.
 * - bytesSkipped / bytesRemaining: tổng byte bỏ qua / cần truyền, dùng cho thông báo tiến trình.
 */
export interface ResumePlan {
  manifestId: string;
  totalChunks: number;
  skippedChunks: ManifestChunkDescriptor[];
  missingChunks: ManifestChunkDescriptor[];
  newFilePaths: string[];
  bytesSkipped: number;
  bytesRemaining: number;
}

/**
 * Validates and normalizes relative file paths, rejecting any path traversal attempts.
 * Defense against CWE-22 (Zip Slip / Directory Traversal).
 *
 * Từng bước:
 *   Bước 1: Đổi mọi dấu '\' (Windows) thành '/', cắt khoảng trắng hai đầu.
 *   Bước 2: Từ chối đường dẫn rỗng.
 *   Bước 3: Từ chối ký tự điều khiển (0x00–0x1f, 0x7f) — chặn null-byte injection.
 *   Bước 4: Từ chối đường dẫn tuyệt đối kiểu POSIX ('/') hoặc có tiền tố ổ đĩa Windows ('C:').
 *   Bước 5: Tách theo '/', bỏ đoạn rỗng và đoạn '.' (thư mục hiện tại).
 *   Bước 6: Từ chối nếu không còn đoạn nào.
 *   Bước 7: Từ chối mọi đoạn bằng '..' (leo thư mục).
 *   Bước 8: Ghép lại bằng '/' và trả về đường dẫn chuẩn hóa.
 */
export function sanitizeRelativePath(rawPath: string): string {
  // Bước 1: Chuẩn hóa dấu phân cách và khoảng trắng.
  const normalized = rawPath.replace(/\\/g, "/").trim();
  // Bước 2: Không chấp nhận rỗng.
  if (!normalized) {
    throw new Error("Đường dẫn tệp không được để trống");
  }
  // Bước 3: Chặn ký tự điều khiển / null byte.
  if (/[\x00-\x1f\x7f]/.test(normalized)) {
    throw new Error(`Đường dẫn chứa ký tự điều khiển không hợp lệ: ${rawPath}`);
  }
  // Reject absolute paths or Windows drive prefixes
  // Bước 4: Chặn đường dẫn tuyệt đối / tiền tố ổ đĩa.
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Không cho phép đường dẫn tuyệt đối: ${rawPath}`);
  }

  // Bước 5: Tách đoạn và bỏ đoạn rỗng/'.'.
  const rawSegments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  // Bước 6: Phải còn ít nhất một đoạn.
  if (rawSegments.length === 0) {
    throw new Error(`Đường dẫn không hợp lệ: ${rawPath}`);
  }

  // Bước 7: Chặn leo thư mục '..'.
  for (const seg of rawSegments) {
    if (seg === "..") {
      throw new Error(`Phát hiện đường dẫn leo thư mục (path traversal): ${rawPath}`);
    }
  }

  // Bước 8: Trả đường dẫn đã chuẩn hóa dạng posix.
  return rawSegments.join("/");
}

/**
 * Tính mã băm SHA-256 (chuỗi hex 64 ký tự thường) của một mảng byte bằng Web Crypto API.
 *
 * Từng bước:
 *   Bước 1: Sao chép bytes sang một Uint8Array mới để bảo đảm arrayBuffer đúng phạm vi
 *           (tránh trường hợp bytes là subarray có byteOffset != 0).
 *   Bước 2: Gọi crypto.subtle.digest("SHA-256", ...) và chờ kết quả.
 *   Bước 3: Chuyển từng byte của digest thành 2 ký tự hex (padStart '0') rồi ghép lại.
 */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // Bước 1: Tạo bản sao buffer chính xác.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  // Bước 2: Băm SHA-256 bất đồng bộ.
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  // Bước 3: Mã hóa digest sang chuỗi hex thường.
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Tạo khóa cache xác định cho một Chunk: `<đường dẫn>::<chỉ số chunk trong tệp>::<sha256>`.
 * - Dùng chung giữa Resume Cache IndexedDB (keyPath "key") và computeResumePlan().
 * - Nhờ gắn với sha256 nội dung, nếu tệp thay đổi nội dung thì khóa đổi theo và cache cũ
 *   sẽ không bị dùng nhầm cho nội dung mới.
 */
export function makeChunkCacheKey(filePath: string, chunkIndexInFile: number, sha256: string): string {
  return `${filePath}::${chunkIndexInFile}::${sha256}`;
}

/**
 * Dựng Folder Manifest hoàn chỉnh từ danh sách tệp đầu vào:
 *   - Kiểm tra tối thiểu 1 tệp và chunkSize là số nguyên an toàn >= 1024 byte.
 *   - Làm sạch đường dẫn tương đối của từng tệp và chặn trùng đường dẫn.
 *   - Với mỗi tệp: băm toàn tệp (fileSha256), chia thành các Chunk kích thước `chunkSize`,
 *     mỗi Chunk băm SHA-256 riêng, đánh globalIndex tăng dần liên tục qua các tệp.
 *   - Tệp rỗng được xử lý đặc biệt: chunkCount = 1 (một Chunk rỗng size 0).
 *   - Sinh manifestId (16 hex đầu của SHA-256 chuỗi `path:fileHash|...`) nếu nơi gọi không truyền.
 *
 * Từng bước chi tiết như chú thích trong thân hàm.
 */
export async function buildFolderManifest(
  files: ManifestInputFile[],
  chunkSize = 64 * 1024,
  manifestId?: string,
): Promise<FolderManifest> {
  // Bước 1: Kiểm tra đầu vào.
  if (files.length === 0) {
    throw new Error("Cần ít nhất một tệp để tạo Folder Manifest");
  }
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1024) {
    throw new Error("Kích thước Chunk tối thiểu là 1024 bytes");
  }

  // Bước 2: Khởi tạo bộ đếm và tập chống trùng đường dẫn.
  const seenPaths = new Set<string>();
  const fileEntries: ManifestFileEntry[] = [];
  const chunks: ManifestChunkDescriptor[] = [];
  let totalBytes = 0;
  let globalIndex = 0;

  // Bước 3: Duyệt lần lượt từng tệp để băm và chia Chunk.
  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const input = files[fileIndex];
    // Bước 3.1: Làm sạch đường dẫn (ưu tiên relativePath, nếu rỗng dùng name) và chặn trùng.
    const safePath = sanitizeRelativePath(input.relativePath || input.name);
    if (seenPaths.has(safePath)) {
      throw new Error(`Trùng đường dẫn tệp trong thư mục: ${safePath}`);
    }
    seenPaths.add(safePath);

    // Bước 3.2: Băm toàn bộ tệp và tính số Chunk (tệp rỗng vẫn là 1 Chunk).
    const fileHash = await sha256Hex(input.bytes);
    const chunkCount = input.bytes.byteLength === 0 ? 1 : Math.ceil(input.bytes.byteLength / chunkSize);

    // Bước 3.3: Ghi nhận mô tả tệp vào danh sách files.
    fileEntries.push({
      fileIndex,
      relativePath: safePath,
      name: input.name,
      size: input.bytes.byteLength,
      mimeType: input.mimeType || "application/octet-stream",
      chunkCount,
      fileSha256: fileHash,
    });
    totalBytes += input.bytes.byteLength;

    // Bước 3.4: Cắt tệp thành từng Chunk theo offset, băm SHA-256 từng Chunk và gán globalIndex.
    for (let c = 0; c < chunkCount; c += 1) {
      const offset = c * chunkSize;
      const slice = input.bytes.subarray(offset, Math.min(offset + chunkSize, input.bytes.byteLength));
      const chunkHash = await sha256Hex(slice);
      chunks.push({
        globalIndex,
        fileIndex,
        filePath: safePath,
        chunkIndexInFile: c,
        offset,
        size: slice.byteLength,
        sha256: chunkHash,
      });
      globalIndex += 1;
    }
  }

  // Bước 4: Sinh manifestId xác định từ danh sách `path:fileHash` (hoặc dùng giá trị truyền vào).
  const idSeed = fileEntries.map((f) => `${f.relativePath}:${f.fileSha256}`).join("|");
  const computedId = manifestId ?? (await sha256Hex(new TextEncoder().encode(idSeed))).slice(0, 16);

  // Bước 5: Trả về FolderManifest đầy đủ.
  return {
    version: 1,
    manifestId: computedId,
    createdAt: Date.now(),
    chunkSize,
    totalFiles: fileEntries.length,
    totalBytes,
    totalChunks: chunks.length,
    files: fileEntries,
    chunks,
  };
}

/**
 * Compares a freshly received FolderManifest against already verified chunks
 * persisted in the local Resume Cache (including detecting brand-new files
 * added to a folder after a network disconnect).
 *
 * Từng bước:
 *   Bước 1: Khởi tạo hai danh sách skipped/missing và các bộ đếm byte.
 *   Bước 2: Với mỗi Chunk trong Manifest, tạo khóa cache (path::index::sha256).
 *           Nếu khóa có trong tập verifiedChunkKeys -> đưa vào skipped & cộng bytesSkipped;
 *           ngược lại -> đưa vào missing & cộng bytesRemaining.
 *   Bước 3: Xác định tệp mới (newFilePaths):
 *           - Nếu có previouslyKnownFiles (danh sách tệp đã biết từ trước): tệp nào không nằm
 *             trong tập đó là tệp mới.
 *           - Nếu không có danh sách trước: coi tệp là mới nếu không có Chunk nào của tệp
 *             được cache (tức là chưa từng tải phần nào).
 *   Bước 4: Trả về ResumePlan tổng hợp.
 */
export function computeResumePlan(
  manifest: FolderManifest,
  verifiedChunkKeys: ReadonlySet<string>,
  previouslyKnownFiles?: ReadonlySet<string>,
): ResumePlan {
  // Bước 1: Khởi tạo bộ tích lũy.
  const skippedChunks: ManifestChunkDescriptor[] = [];
  const missingChunks: ManifestChunkDescriptor[] = [];
  let bytesSkipped = 0;
  let bytesRemaining = 0;

  // Bước 2: Phân loại từng Chunk dựa trên khóa cache xác định.
  for (const chunk of manifest.chunks) {
    const key = makeChunkCacheKey(chunk.filePath, chunk.chunkIndexInFile, chunk.sha256);
    if (verifiedChunkKeys.has(key)) {
      skippedChunks.push(chunk);
      bytesSkipped += chunk.size;
    } else {
      missingChunks.push(chunk);
      bytesRemaining += chunk.size;
    }
  }

  // Bước 3: Phát hiện các tệp mới thêm vào thư mục kể từ lần tải trước.
  const newFilePaths = manifest.files
    .map((f) => f.relativePath)
    .filter((filePath) => {
      if (previouslyKnownFiles && previouslyKnownFiles.size > 0) {
        return !previouslyKnownFiles.has(filePath);
      }
      // If no previous file list was provided, treat a file with 0 cached chunks as new
      return !skippedChunks.some((c) => c.filePath === filePath);
    });

  // Bước 4: Trả ResumePlan.
  return {
    manifestId: manifest.manifestId,
    totalChunks: manifest.chunks.length,
    skippedChunks,
    missingChunks,
    newFilePaths,
    bytesSkipped,
    bytesRemaining,
  };
}
