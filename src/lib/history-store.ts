/**
 * history-store.ts — Lưu trữ cục bộ (localStorage) cho lịch sử truyền tệp, bí danh thiết bị,
 * và danh sách thiết bị đồng đội (Peer Preset).
 *
 * Mục đích:
 * - Cung cấp các hàm đọc/ghi đơn giản, an toàn (bọc try/catch, chịu được storage lỗi)
 *   cho dữ liệu người dùng cần tồn tại giữa các lần mở ứng dụng.
 * - Mọi hàm nhận tham số Storage tùy chọn để dễ test (inject Storage giả) và
 *   mặc định dùng localStorage của trình duyệt.
 *
 * Khóa lưu trữ (đặt version -v1 để dễ nâng cấp schema sau này):
 * - HISTORY_KEY       : mảng TransferHistoryEntry (tối đa 100 mục, mới nhất trước).
 * - DEVICE_ALIAS_KEY  : chuỗi bí danh thiết bị.
 * - PEER_PRESETS_KEY  : mảng PeerPreset (sắp xếp theo lastSeen giảm dần).
 *
 * Ponytail: localStorage đồng bộ, giới hạn ~5MB, không lưu dữ liệu nhạy cảm quá lớn.
 */

/**
 * Một mục trong lịch sử truyền tệp.
 */
export interface TransferHistoryEntry {
  /** ID duy nhất của giao dịch (tiền tố "tx-"). */
  id: string;
  /** Thời điểm tạo mục (ms kể từ epoch). */
  timestamp: number;
  /** Chiều truyền: gửi hay nhận. */
  direction: "send" | "receive";
  /** Chế độ giao thức: Chuẩn (Croc v11) hay Nâng cao (CrocFlow). */
  mode: "standard" | "enhanced";
  /** Có dùng song song 2 Relay (Dual-Relay) hay không. */
  dualRelay: boolean;
  /** Codephrase của phiên truyền. */
  codephrase: string;
  /** Số lượng tệp trong phiên. */
  fileCount: number;
  /** Tên tệp hoặc tên thư mục tóm tắt để hiển thị. */
  summaryName: string;
  /** Tổng dung lượng (byte). */
  totalBytes: number;
  /** Kết quả phiên truyền. */
  status: "completed" | "resumed" | "failed" | "cancelled";
  /** Thuật toán băm xác minh toàn vẹn được dùng. */
  verifiedHash: "XXH64" | "SHA-256";
  /** Số chunk đã resume từ cache (tùy chọn). */
  resumedChunks?: number;
  /** Đã kích hoạt failover sang relay còn lại chưa (tùy chọn). */
  failoverTriggered?: boolean;
  /** Bí danh thiết bị tại thời điểm truyền. */
  deviceAlias: string;
}

/**
 * Hồ sơ Relay: mạng công cộng hoặc lab nội bộ (1 hoặc 2 relay).
 * (Tái khai báo tương thích với relay-manager.ts.)
 */
export type RelayProfileMode = "public" | "local-lab" | "local-dual";

/**
 * Một thiết bị đồng đội đã từng gặp (Peer Preset) để gửi nhanh lần sau.
 */
export interface PeerPreset {
  /** ID duy nhất của peer. */
  id: string;
  /** Tên gợi nhớ của peer (tối đa 48 ký tự khi lưu). */
  alias: string;
  /** Lần cuối gặp/tương tác (ms kể từ epoch), dùng để sắp xếp. */
  lastSeen: number;
  /** Hồ sơ Relay ưu tiên cho peer này (tùy chọn). */
  preferredRelayProfile?: RelayProfileMode;
  /** Ghi chú thêm (tùy chọn). */
  notes?: string;
}

/** Khóa localStorage cho lịch sử truyền tệp. */
const HISTORY_KEY = "crocflow-transfer-history-v1";
/** Khóa localStorage cho bí danh thiết bị. */
const DEVICE_ALIAS_KEY = "crocflow-device-alias-v1";
/** Khóa localStorage cho danh sách peer preset. */
const PEER_PRESETS_KEY = "crocflow-peer-presets-v1";

/**
 * Xác định đối tượng Storage sẽ dùng.
 *
 * Đầu vào:
 * - storage: storage tùy chọn được inject.
 *
 * Đầu ra:
 * - storage nếu được truyền; nếu không, dùng localStorage toàn cục (nếu tồn tại);
 *   cuối cùng là undefined (môi trường SSR/test không có storage).
 */
function getStorage(storage?: Storage): Storage | undefined {
  if (storage) return storage;
  if (typeof localStorage !== "undefined") return localStorage;
  return undefined;
}

/**
 * Sinh bí danh thiết bị mặc định dựa trên User-Agent (đoán hệ điều hành).
 *
 * Đầu ra:
 * - Chuỗi như "Android CrocFlow", "iOS CrocFlow", "MacBook CrocFlow",
 *   "Windows CrocFlow", "Linux CrocFlow" hoặc "CrocFlow Device" nếu không có navigator.
 */
export function defaultDeviceAlias(): string {
  // Bước 1: Nếu không có navigator (SSR) -> trả về tên trung tính.
  if (typeof navigator === "undefined") return "CrocFlow Device";
  // Bước 2: Chuẩn hóa userAgent chữ thường và nhận diện OS theo thứ tự ưu tiên.
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("android")) return "Android CrocFlow";
  if (ua.includes("iphone") || ua.includes("ipad")) return "iOS CrocFlow";
  if (ua.includes("mac")) return "MacBook CrocFlow";
  if (ua.includes("win")) return "Windows CrocFlow";
  return "Linux CrocFlow";
}

/**
 * Đọc bí danh thiết bị đã lưu; nếu chưa có hoặc lỗi thì trả về bí danh mặc định.
 *
 * Đầu vào:
 * - storage: storage tùy chọn.
 *
 * Đầu ra:
 * - Chuỗi bí danh đã trim, không rỗng.
 */
export function loadDeviceAlias(storage?: Storage): string {
  const store = getStorage(storage);
  try {
    // Bước 1: Đọc giá trị đã lưu và trim; nếu có nội dung thì trả về.
    const saved = store?.getItem(DEVICE_ALIAS_KEY)?.trim();
    if (saved) return saved;
  } catch {
    // Ignore storage read errors
  }
  // Bước 2: Không có dữ liệu hoặc lỗi -> dùng bí danh mặc định theo thiết bị.
  return defaultDeviceAlias();
}

/**
 * Lưu bí danh thiết bị sau khi chuẩn hóa.
 *
 * Đầu vào:
 * - alias: chuỗi người dùng nhập.
 * - storage: storage tùy chọn.
 *
 * Đầu ra:
 * - Bí danh đã chuẩn hóa (trim, cắt tối đa 48 ký tự; rỗng thì dùng mặc định)
 *   để UI cập nhật state khớp với giá trị thực sự được lưu.
 */
export function saveDeviceAlias(alias: string, storage?: Storage): string {
  const store = getStorage(storage);
  // Bước 1: Chuẩn hóa: trim, giới hạn 48 ký tự, fallback về mặc định nếu rỗng.
  const clean = alias.trim().slice(0, 48) || defaultDeviceAlias();
  try {
    // Bước 2: Ghi vào storage (bỏ qua lỗi ghi).
    store?.setItem(DEVICE_ALIAS_KEY, clean);
  } catch {
    // Ignore storage write errors
  }
  // Bước 3: Trả về giá trị đã chuẩn hóa.
  return clean;
}

/**
 * Đọc lịch sử truyền tệp từ storage.
 *
 * Đầu ra:
 * - Mảng TransferHistoryEntry; [] nếu chưa có, JSON lỗi, hoặc không phải mảng.
 */
export function loadTransferHistory(storage?: Storage): TransferHistoryEntry[] {
  const store = getStorage(storage);
  try {
    // Bước 1: Đọc chuỗi JSON thô.
    const raw = store?.getItem(HISTORY_KEY);
    if (!raw) return [];
    // Bước 2: Parse và kiểm tra kiểu mảng trước khi trả về.
    const parsed = JSON.parse(raw) as TransferHistoryEntry[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // Bước 3: Lỗi parse/truy cập -> trả về mảng rỗng.
    return [];
  }
}

/**
 * Thêm một mục mới vào đầu lịch sử truyền tệp, giữ tối đa 100 mục gần nhất.
 *
 * Đầu vào:
 * - entry: dữ liệu mục mới (chưa có id và timestamp).
 * - storage: storage tùy chọn.
 *
 * Đầu ra:
 * - Mảng lịch sử đã cập nhật (mục mới ở vị trí đầu).
 */
export function appendTransferHistory(
  entry: Omit<TransferHistoryEntry, "id" | "timestamp">,
  storage?: Storage,
): TransferHistoryEntry[] {
  const store = getStorage(storage);
  // Bước 1: Đọc lịch sử hiện có.
  const current = loadTransferHistory(store);
  // Bước 2: Tạo mục mới với id ngẫu nhiên "tx-<time>-<rand>" và timestamp hiện tại.
  const next: TransferHistoryEntry = {
    ...entry,
    id: `tx-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
  };
  // Bước 3: Chèn lên đầu và cắt còn tối đa 100 mục.
  const updated = [next, ...current].slice(0, 100);
  try {
    // Bước 4: Ghi lại vào storage (bỏ qua lỗi ghi).
    store?.setItem(HISTORY_KEY, JSON.stringify(updated));
  } catch {
    // Ignore storage write errors
  }
  // Bước 5: Trả về danh sách mới cho người gọi cập nhật state.
  return updated;
}

/**
 * Xoá toàn bộ lịch sử truyền tệp khỏi storage.
 */
export function clearTransferHistory(storage?: Storage): void {
  const store = getStorage(storage);
  try {
    store?.removeItem(HISTORY_KEY);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Đọc danh sách peer preset từ storage kèm bước kiểm tra/chuẩn hóa từng bản ghi.
 *
 * Vì sao cần kiểm tra kỹ: dữ liệu trong localStorage có thể bị người dùng sửa tay
 * hoặc đến từ phiên bản cũ; chỉ giữ các bản ghi có id và alias hợp lệ.
 *
 * Đầu ra:
 * - Mảng PeerPreset đã làm sạch, sắp xếp theo lastSeen giảm dần (mới nhất trước).
 */
export function loadPeerPresets(storage?: Storage): PeerPreset[] {
  const store = getStorage(storage);
  try {
    // Bước 1: Đọc JSON thô; nếu không phải mảng thì trả về rỗng.
    const raw = store?.getItem(PEER_PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    // Bước 2: Duyệt từng phần tử và chỉ giữ bản ghi có id + alias là chuỗi không rỗng.
    const valid: PeerPreset[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        item.id.trim() &&
        typeof item.alias === "string" &&
        item.alias.trim()
      ) {
        // Bước 2a: lastSeen hợp lệ là số hữu hạn; nếu không dùng thời điểm hiện tại.
        const lastSeen =
          typeof item.lastSeen === "number" && !isNaN(item.lastSeen)
            ? item.lastSeen
            : Date.now();
        // Bước 2b: Chỉ chấp nhận preferredRelayProfile thuộc 3 giá trị hợp lệ.
        const preferredRelayProfile =
          item.preferredRelayProfile === "public" ||
          item.preferredRelayProfile === "local-lab" ||
          item.preferredRelayProfile === "local-dual"
            ? item.preferredRelayProfile
            : undefined;
        // Bước 2c: notes là chuỗi không rỗng thì trim, ngược lại undefined.
        const notes = typeof item.notes === "string" && item.notes.trim() ? item.notes.trim() : undefined;
        // Bước 2d: Chuẩn hóa id/alias (trim, alias tối đa 48 ký tự) rồi thêm vào kết quả.
        valid.push({
          id: item.id.trim(),
          alias: item.alias.trim().slice(0, 48),
          lastSeen,
          preferredRelayProfile,
          notes,
        });
      }
    }
    // Bước 3: Sắp xếp giảm dần theo lastSeen để peer dùng gần nhất đứng đầu.
    return valid.sort((a, b) => b.lastSeen - a.lastSeen);
  } catch {
    return [];
  }
}

/**
 * Lưu (tạo mới hoặc cập nhật) một peer preset.
 *
 * Quy tắc tìm bản ghi để cập nhật:
 * 1. Nếu preset.id được truyền -> tìm theo id.
 * 2. Nếu không có id -> tìm bản ghi có alias trùng (không phân biệt hoa thường).
 * 3. Nếu vẫn không tìm thấy -> tạo mới với id "peer-<time>-<rand>" và chèn đầu danh sách.
 *
 * Trường không truyền (undefined) ở bản ghi đã tồn tại sẽ giữ nguyên giá trị cũ;
 * notes = "" sẽ xoá ghi chú.
 *
 * Đầu vào:
 * - preset: dữ liệu peer (id và lastSeen có thể vắng; id sẽ được sinh/tìm).
 * - storage: storage tùy chọn.
 *
 * Đầu ra:
 * - PeerPreset đã lưu (đầy đủ id, lastSeen, alias đã chuẩn hóa).
 */
export function savePeerPreset(
  preset: Omit<PeerPreset, "id" | "lastSeen"> & { id?: string },
  storage?: Storage,
): PeerPreset {
  const store = getStorage(storage);
  // Bước 1: Đọc danh sách hiện tại và chuẩn hóa alias (mặc định "Peer Device").
  const current = loadPeerPresets(store);
  const cleanAlias = preset.alias.trim().slice(0, 48) || "Peer Device";
  const now = Date.now();

  // Bước 2: Xác định id mục tiêu: ưu tiên id truyền vào, nếu không có thì dò theo alias.
  let targetId = preset.id?.trim();
  if (!targetId) {
    const existingByAlias = current.find(
      (p) => p.alias.toLowerCase() === cleanAlias.toLowerCase(),
    );
    if (existingByAlias) {
      targetId = existingByAlias.id;
    }
  }

  // Bước 3: Cập nhật bản ghi đã có hoặc tạo bản ghi mới.
  let savedItem: PeerPreset;
  if (targetId) {
    const index = current.findIndex((p) => p.id === targetId);
    if (index >= 0) {
      // Bước 3a: Đã tồn tại -> cập nhật alias, giữ preferredRelayProfile/notes cũ
      // nếu không được truyền, và làm mới lastSeen.
      savedItem = {
        ...current[index],
        alias: cleanAlias,
        preferredRelayProfile:
          preset.preferredRelayProfile !== undefined
            ? preset.preferredRelayProfile
            : current[index].preferredRelayProfile,
        notes:
          preset.notes !== undefined
            ? preset.notes?.trim() || undefined
            : current[index].notes,
        lastSeen: now,
      };
      current[index] = savedItem;
    } else {
      // Bước 3b: Có id nhưng chưa có trong danh sách -> tạo mới với id đó, chèn đầu.
      savedItem = {
        id: targetId,
        alias: cleanAlias,
        preferredRelayProfile: preset.preferredRelayProfile,
        notes: preset.notes?.trim() || undefined,
        lastSeen: now,
      };
      current.unshift(savedItem);
    }
  } else {
    // Bước 3c: Hoàn toàn mới -> sinh id "peer-<time>-<rand>" và chèn đầu.
    savedItem = {
      id: `peer-${now}-${Math.random().toString(36).slice(2, 7)}`,
      alias: cleanAlias,
      preferredRelayProfile: preset.preferredRelayProfile,
      notes: preset.notes?.trim() || undefined,
      lastSeen: now,
    };
    current.unshift(savedItem);
  }

  // Bước 4: Sắp xếp lại theo lastSeen giảm dần.
  current.sort((a, b) => b.lastSeen - a.lastSeen);

  // Bước 5: Ghi danh sách đã cập nhật vào storage (bỏ qua lỗi ghi).
  try {
    store?.setItem(PEER_PRESETS_KEY, JSON.stringify(current));
  } catch {
    // Ignore storage write errors
  }

  // Bước 6: Trả về bản ghi vừa lưu.
  return savedItem;
}

/**
 * Xoá một peer preset theo id.
 *
 * Đầu ra:
 * - true nếu tìm thấy và xoá/ghi thành công; false nếu không tồn tại hoặc lỗi ghi.
 */
export function deletePeerPreset(id: string, storage?: Storage): boolean {
  const store = getStorage(storage);
  // Bước 1: Đọc danh sách và lọc bỏ mục có id khớp.
  const current = loadPeerPresets(store);
  const filtered = current.filter((p) => p.id !== id);
  // Bước 2: Nếu độ dài không đổi -> không có gì bị xoá.
  if (filtered.length === current.length) {
    return false;
  }
  try {
    // Bước 3: Ghi danh sách mới; trả về true khi thành công.
    store?.setItem(PEER_PRESETS_KEY, JSON.stringify(filtered));
    return true;
  } catch {
    return false;
  }
}

/**
 * Cập nhật lastSeen = hiện tại cho peer khớp theo id HOẶC alias (không phân biệt hoa thường).
 *
 * Dùng khi người dùng vừa tương tác với một peer đã có trong danh sách, giúp peer đó
 * nổi lên đầu danh sách gợi ý.
 *
 * Đầu vào:
 * - idOrAlias: id hoặc alias của peer; rỗng thì bỏ qua.
 * - storage: storage tùy chọn.
 */
export function touchPeerPreset(idOrAlias: string, storage?: Storage): void {
  // Bước 1: Bỏ qua đầu vào rỗng.
  if (!idOrAlias || !idOrAlias.trim()) return;
  const store = getStorage(storage);
  // Bước 2: Đọc danh sách và tìm peer theo id chính xác hoặc alias (lowercase).
  const current = loadPeerPresets(store);
  const query = idOrAlias.trim().toLowerCase();
  const target = current.find(
    (p) => p.id === idOrAlias.trim() || p.alias.toLowerCase() === query,
  );
  if (!target) return;
  // Bước 3: Cập nhật thời điểm gặp và sắp xếp lại.
  target.lastSeen = Date.now();
  current.sort((a, b) => b.lastSeen - a.lastSeen);
  try {
    // Bước 4: Ghi lại vào storage (bỏ qua lỗi ghi).
    store?.setItem(PEER_PRESETS_KEY, JSON.stringify(current));
  } catch {
    // Ignore storage write errors
  }
}
