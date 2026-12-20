/**
 * @file resume-cache.ts
 * @description Lớp lưu trữ Resume Cache bằng IndexedDB cho Enhanced Mode.
 *
 * TỔNG QUAN FILE (tiếng Việt):
 * Khi máy nhận Enhanced Mode nhận được một Chunk và xác thực SHA-256 thành công, Chunk đó
 * được lưu ngay vào IndexedDB (trình duyệt) để nếu mất mạng giữa phiên thì lần kết nối sau
 * có thể bỏ qua các Chunk đã có và chỉ tải phần còn thiếu (delta resume).
 *
 * Cấu trúc lưu trữ:
 *   - Database IndexedDB: tên `crocflow-resume-db`, phiên bản 1.
 *   - Object store: `verified-chunks`, keyPath là trường `key` (khóa chính duy nhất).
 *   - Khóa `key` được tạo bởi makeChunkCacheKey(filePath, chunkIndexInFile, sha256) =
 *     `<filePath>::<chunkIndexInFile>::<sha256>` — gắn chặt với nội dung nên nội dung đổi
 *     thì khóa đổi, tránh dùng nhầm cache cũ.
 *   - Index phụ `sessionKey` (không unique) để có thể lọc/thống kê theo phòng (room).
 *   - Trường `data` là dữ liệu nhị phân (Uint8Array) của Chunk.
 *
 * Lưu ý môi trường:
 *   - Nếu chạy ngoài trình duyệt (Node/không có indexedDB), openResumeDb() sẽ reject và các
 *     hàm đọc/xóa trả về rỗng/không lỗi; enhanced-client.ts cho phép truyền cache adapter tùy biến
 *     (ví dụ cache bộ nhớ cho demo loopback) qua tham số `cache`.
 */
import { makeChunkCacheKey } from "./manifest";

/** Tên database IndexedDB dùng cho Resume Cache. */
const DB_NAME = "crocflow-resume-db";
/** Phiên bản schema hiện tại của database (dùng cho onupgradeneeded). */
const DB_VERSION = 1;
/** Tên object store lưu các Chunk đã xác thực SHA-256. */
const STORE_NAME = "verified-chunks";

/**
 * Bản ghi một Chunk đã xác thực được lưu trong IndexedDB:
 * - key: khóa chính `path::chunkIndex::sha256` (từ makeChunkCacheKey).
 * - sessionKey: định danh phòng/phiên (thường là room `cf-...`) để thống kê theo phiên.
 * - filePath / chunkIndexInFile / sha256: mô tả vị trí & nội dung Chunk.
 * - size: kích thước byte của Chunk.
 * - savedAt: thời điểm lưu (epoch ms) — dùng tính lastSavedAt khi tổng hợp.
 * - data: nội dung nhị phân của Chunk (bản sao Uint8Array).
 */
export interface CachedChunkRecord {
  key: string;
  sessionKey: string;
  filePath: string;
  chunkIndexInFile: number;
  sha256: string;
  size: number;
  savedAt: number;
  data: Uint8Array;
}

/**
 * Bản tóm tắt nội dung Resume Cache dùng cho UI quản lý cache:
 * - totalChunks / totalBytes: tổng số Chunk và tổng dung lượng toàn cache.
 * - sessions: nhóm theo từng sessionKey, mỗi nhóm gồm danh sách đường dẫn tệp, số Chunk,
 *   tổng byte và thời điểm lưu gần nhất.
 */
export interface ResumeCacheSummary {
  totalChunks: number;
  totalBytes: number;
  sessions: Array<{
    sessionKey: string;
    filePaths: string[];
    chunkCount: number;
    totalBytes: number;
    lastSavedAt: number;
  }>;
}

/**
 * Mở (hoặc tạo mới) database IndexedDB của Resume Cache.
 *
 * Từng bước:
 *   Bước 1: Kiểm tra môi trường có `indexedDB`; nếu không, reject ngay với lỗi rõ ràng.
 *   Bước 2: Gọi indexedDB.open(DB_NAME, DB_VERSION).
 *   Bước 3: Trong onupgradeneeded, nếu object store chưa tồn tại thì tạo mới với keyPath "key"
 *           và tạo index "sessionKey" (unique: false).
 *   Bước 4: Resolve với IDBDatabase khi onsucceeded, reject khi onerror.
 */
function openResumeDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // Bước 1: Kiểm tra khả dụng của IndexedDB.
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB không khả dụng trong môi trường này"));
      return;
    }
    // Bước 2: Mở database.
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    // Bước 3: Khởi tạo schema lần đầu / nâng cấp.
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
        store.createIndex("sessionKey", "sessionKey", { unique: false });
      }
    };
    // Bước 4: Trả kết nối hoặc lỗi.
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Không thể mở Resume Cache"));
  });
}

/**
 * Lưu (ghi đè nếu đã tồn tại) một Chunk đã xác thực SHA-256 vào Resume Cache.
 *
 * Từng bước:
 *   Bước 1: Mở database.
 *   Bước 2: Tính khóa `key` từ filePath + chunkIndexInFile + sha256 bằng makeChunkCacheKey.
 *   Bước 3: Dựng bản ghi CachedChunkRecord (sao chép `data` sang Uint8Array mới, lấy size,
 *           savedAt = Date.now()).
 *   Bước 4: Mở transaction readwrite tới STORE_NAME, gọi put(record) — put sẽ thêm mới hoặc
 *           ghi đè theo keyPath "key".
 *   Bước 5: Chờ transaction hoàn tất (oncomplete) thì resolve, lỗi thì reject; sau đó đóng DB.
 *           (Nếu transaction lỗi, db.close() không được gọi ở nhánh reject — chấp nhận được vì
 *           kết nối sẽ được giải phóng khi GC / lần mở sau.)
 */
export async function saveVerifiedChunk(params: {
  sessionKey: string;
  filePath: string;
  chunkIndexInFile: number;
  sha256: string;
  data: Uint8Array;
}): Promise<void> {
  // Bước 1: Mở database.
  const db = await openResumeDb();
  // Bước 2: Tạo khóa chính xác định cho Chunk.
  const key = makeChunkCacheKey(params.filePath, params.chunkIndexInFile, params.sha256);
  // Bước 3: Chuẩn bị bản ghi để lưu.
  const record: CachedChunkRecord = {
    key,
    sessionKey: params.sessionKey,
    filePath: params.filePath,
    chunkIndexInFile: params.chunkIndexInFile,
    sha256: params.sha256,
    size: params.data.byteLength,
    savedAt: Date.now(),
    data: new Uint8Array(params.data),
  };

  // Bước 4 + 5: Ghi vào object store trong transaction readwrite và chờ hoàn tất.
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Lỗi lưu chunk vào Resume Cache"));
  });
  db.close();
}

/**
 * Đọc toàn bộ bản ghi Chunk đã lưu trong Resume Cache.
 * Từng bước:
 *   Bước 1: Mở database.
 *   Bước 2: Mở transaction readonly, gọi store.getAll() và chờ kết quả (mảng CachedChunkRecord).
 *   Bước 3: Đóng database, trả mảng bản ghi.
 *   Bước 4: Nếu có bất kỳ lỗi nào (IndexedDB không khả dụng, transaction lỗi) -> trả mảng rỗng
 *           thay vì ném lỗi, để luồng nhận dữ liệu vẫn tiếp tục như chưa có cache.
 */
export async function loadAllVerifiedChunks(): Promise<CachedChunkRecord[]> {
  try {
    // Bước 1: Mở database.
    const db = await openResumeDb();
    // Bước 2: Đọc toàn bộ object store.
    const records = await new Promise<CachedChunkRecord[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as CachedChunkRecord[]) ?? []);
      req.onerror = () => reject(req.error ?? new Error("Lỗi đọc Resume Cache"));
    });
    // Bước 3: Đóng kết nối và trả kết quả.
    db.close();
    return records;
  } catch {
    // Bước 4: Coi như cache rỗng khi môi trường không hỗ trợ IndexedDB.
    return [];
  }
}

/**
 * Dựng Map<key, dữ liệu Chunk> từ toàn bộ Resume Cache.
 * enhanced-client.ts dùng Map này để:
 *   - lấy tập khóa đã có (computeResumePlan), và
 *   - lấy lại nội dung các Chunk được bỏ qua (skippedChunks) để ghép tệp mà không cần tải lại.
 *
 * Từng bước:
 *   Bước 1: Tải toàn bộ bản ghi (loadAllVerifiedChunks).
 *   Bước 2: Với mỗi bản ghi, đặt map[key] = dữ liệu dạng Uint8Array (chuẩn hóa nếu IndexedDB
 *           trả về kiểu mảng khác Uint8Array).
 *   Bước 3: Trả Map.
 */
export async function loadVerifiedChunkMap(): Promise<Map<string, Uint8Array>> {
  // Bước 1: Đọc tất cả bản ghi.
  const records = await loadAllVerifiedChunks();
  const map = new Map<string, Uint8Array>();
  // Bước 2: Nạp từng bản ghi vào Map theo khóa key.
  for (const r of records) {
    map.set(r.key, r.data instanceof Uint8Array ? r.data : new Uint8Array(r.data));
  }
  // Bước 3: Trả Map khóa -> dữ liệu Chunk.
  return map;
}

/**
 * Tổng hợp thông tin Resume Cache theo từng phiên (sessionKey) để hiển thị trên UI.
 *
 * Từng bước:
 *   Bước 1: Tải toàn bộ bản ghi.
 *   Bước 2: Gom nhóm theo sessionKey trong Map tạm, đồng thời tính tổng byte toàn cache.
 *           Mỗi nhóm theo dõi: tập filePaths, chunkCount, totalBytes riêng, lastSavedAt (max).
 *   Bước 3: Chuyển Map tạm thành mảng sessions với filePaths là mảng chuỗi.
 *   Bước 4: Trả ResumeCacheSummary.
 */
export async function getResumeCacheSummary(): Promise<ResumeCacheSummary> {
  // Bước 1: Đọc toàn bộ bản ghi.
  const records = await loadAllVerifiedChunks();
  // Bước 2: Gom nhóm theo sessionKey.
  const bySession = new Map<
    string,
    { filePaths: Set<string>; chunkCount: number; totalBytes: number; lastSavedAt: number }
  >();
  let totalBytes = 0;

  for (const r of records) {
    totalBytes += r.size;
    let entry = bySession.get(r.sessionKey);
    if (!entry) {
      entry = { filePaths: new Set(), chunkCount: 0, totalBytes: 0, lastSavedAt: r.savedAt };
      bySession.set(r.sessionKey, entry);
    }
    entry.filePaths.add(r.filePath);
    entry.chunkCount += 1;
    entry.totalBytes += r.size;
    entry.lastSavedAt = Math.max(entry.lastSavedAt, r.savedAt);
  }

  // Bước 3 + 4: Chuyển đổi sang cấu trúc kết quả.
  return {
    totalChunks: records.length,
    totalBytes,
    sessions: Array.from(bySession.entries()).map(([sessionKey, info]) => ({
      sessionKey,
      filePaths: Array.from(info.filePaths),
      chunkCount: info.chunkCount,
      totalBytes: info.totalBytes,
      lastSavedAt: info.lastSavedAt,
    })),
  };
}

/**
 * Xóa sạch toàn bộ Chunk trong Resume Cache (dùng trước demo Resume 2 giai đoạn để bảo đảm
 * kết quả tất định, hoặc khi người dùng chọn xóa cache).
 *
 * Từng bước:
 *   Bước 1: Mở database; nếu không mở được (IndexedDB không khả dụng) thì bỏ qua không lỗi.
 *   Bước 2: Mở transaction readwrite và gọi store.clear().
 *   Bước 3: Chờ hoàn tất rồi đóng database; lỗi transaction cũng được nuốt im lặng.
 */
export async function clearResumeCache(): Promise<void> {
  try {
    // Bước 1: Mở database.
    const db = await openResumeDb();
    // Bước 2 + 3: Xóa toàn bộ object store trong transaction.
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Lỗi xóa Resume Cache"));
    });
    db.close();
  } catch {
    // Ignore when IndexedDB unavailable
  }
}
