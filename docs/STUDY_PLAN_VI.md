# Study Plan — CrocFlow (phần kiến thức chung)

> Tài liệu này chỉ chứa **kiến thức chung** của dự án. Phần việc riêng của từng người nằm ở file tạm cá nhân (không commit, đã ignore).
> Đọc kèm `docs/BIG_PICTURE_VI.md` — bản đồ luồng code kèm evidence `file:dòng`.
> Mục tiêu: hiểu **cơ chế** để vấn đáp. Chỉ cần đọc **code**; không bắt buộc đọc test.

---

## 0. Cách dùng tài liệu

1. Đọc mục 1–4 để nắm bối cảnh và thuật ngữ.
2. Đi theo lộ trình 8 chặng ở mục 5 — mỗi chặng có: file cần mở, ý cần hiểu, thứ cần bỏ qua, câu hỏi tự kiểm.
3. Đọc mục 6 để hiểu sâu từng cơ chế (đây là phần trả lời vấn đáp).
4. Học thuộc bảng hằng số mục 7, nhẩm 2 sơ đồ tuần tự mục 8.
5. Tự kiểm bằng câu hỏi mục 9 và Q&A mục 10; đọc kỹ mục 11 (điểm dễ nhầm).
6. Trước buổi vấn đáp chạy checklist mục 12.

---

## 1. Mục tiêu & phạm vi

**CrocFlow là gì:** web app (PWA + Android APK + Electron desktop) truyền file/text ngang hàng qua hạ tầng relay của Croc, với 2 chế độ:

- **Standard Mode**: tương thích wire với `croc` CLI v11 (dùng relay công khai `1..4.getcroc.com:9009`).
- **Enhanced Mode**: hai relay song song (dual-relay), chia chunk chẵn/lẻ, có `chunk-ack`, resume bằng IndexedDB, failover tự động; **không tương thích `croc` CLI**.

**Phạm vi cần hiểu (cơ chế, không cần UI):**
- Cách một phiên bắt đầu và kết thúc.
- Tầng nào gọi tầng nào, vì sao.
- Mã hoá/bắt tay hoạt động thế nào ở mức khái niệm + tên hàm/khái niệm chính.
- Bridge server, allowlist, relay profile, Android direct TCP.
- Enhanced: lane, scheduler, ack, failover, manifest, resume.

**Không cần:** CSS, theme, hiệu ứng, i18n chi tiết, packaging/CI, chi tiết SSH nâng cao.

---

## 2. Chuẩn bị môi trường

| Việc | Lệnh | Ghi chú |
|---|---|---|
| Cài dependency | `npm install` | Node + npm |
| Chạy dev (server + Vite) | `npm run dev` | `tsx server.ts` |
| Chạy production | `npm start` | `NODE_ENV=production tsx server.ts` |
| Chạy test | `npm test` | `tsx --test "src/**/*.test.ts" "server/**/*.test.ts"` |
| Kiểm kiểu | `npm run lint` | `tsc --noEmit` |
| Build web | `npm run build` | `vite build` |

**Tài liệu trong repo:**
- `README.md`, `GLOSSARY.md` — thuật ngữ và tổng quan.
- `docs/adr/0001…0005` — 5 quyết định kiến trúc (vì sao React/TS; vì sao 2 chế độ; vì sao bridge + local dual-relay; vì sao Enhanced dual-relay + idempotent handshake; vì sao Android direct TCP).
- `src/data/learn-guide.ts` — bản giảng tiếng Việt do tác giả viết, rất hữu ích để đối chiếu cách diễn đạt.
- `docs/BIG_PICTURE_VI.md` — bức tranh toàn cảnh + evidence.
- `docs/STUDY_PLAN_VI.md` — tài liệu này.

**Ghi chú khi chạy thử:** cần 2 tab/2 máy; tab thứ 2 phải cùng origin hoặc cùng Relay Profile. Mạng trường có thể chặn port TCP 9009–9017 → dùng profile `local-lab` (`/ws-dual`) để demo ổn định.

---

## 3. Kiến trúc tổng thể & bản đồ file

### 3.1 Sơ đồ tầng

```
┌──────────────────────── Vỏ ứng dụng ────────────────────────┐
│ src/components/*  ·  App.tsx  ·  i18n  ·  CSS                 │
└──────────────────────────┬───────────────────────────────────┘
                           │ gọi hàm điều phối
        ┌──────────────────┴───────────────────┐
        ▼                                      ▼
┌────────────────────┐               ┌────────────────────────┐
│ Standard (croc)    │               │ Enhanced               │
│ src/protocol/croc  │               │ src/protocol/enhanced  │
│ ~4.7k dòng / 27 file│              │ ~2.9k dòng / 4 file    │
│ tương thích CLI    │               │ 2 relay + resume       │
└─────────┬──────────┘               └───────────┬────────────┘
          │           ┌──────────────────────────┘
          └─────┬─────┘
                ▼
┌───────────────────────────────────────┐
│ Transport: transport.ts / framing.ts  │
│ CrocSocket (framed / handoff / raw)   │
│ native-tcp.ts (Android APK)           │
└────────────────────┬──────────────────┘
                     │ WebSocket (hoặc TCP native)
┌────────────────────▼──────────────────────────────┐
│ server.ts (Node):                                  │
│  /ws      → WebSocket ⇄ TCP (allowlist)            │──TCP──► 1..4.getcroc.com:9009–9017
│  /ws-dual → 2 relay giả trong RAM (alpha, beta)    │
│  /api/relays/status · /ping · /healthz · /config.js│
└────────────────────────────────────────────────────┘
```

### 3.2 Bản đồ file chính

**Protocol — Standard (`src/protocol/croc/`):**

| File | Vai trò |
|---|---|
| `client.ts` | Điều phối phiên Standard: `prepareFiles`, `sendFiles`, `receiveFiles`, `DataReceiver`, `waitForHandshake`, `openDataConnections`, `sendFileData` |
| `relay.ts` | `connectRelay`, `measureRelayLatency`, `sendControl`, `receiveControl`, `relayAddress`, `controlPort`; admission với relay |
| `codephrase.ts` | Sinh/kiểm codephrase, `roomFromSecret`/`relayIndex` (hash room, chọn relay) |
| `framing.ts` | `encodeFrame`, `FrameDecoder`, `MAX_FRAME_SIZE = 64 MiB`, magic `"croc"` |
| `transport.ts` | `CrocSocket` (3 mode), chọn WebSocket bridge vs `connectNativeRelaySocket` |
| `native-tcp.ts` | Cầu WebSocket-giả lập sang `window.CrocDirectTcp` (Java) |
| `pake.ts` | `Pake` (SPAKE2, wire-compatible Go `schollz/pake/v3`; curve p256/p384/p521/ed25519/siec) |
| `key.ts` | `identities`, `deriveKey` (PBKDF2 100 vòng cho relay), `derivePeerKeys` (HKDF-HMAC thủ công 96 byte → key + confirmA + confirmB), `confirmPeerKey`, `encryptAEAD`/`decryptAEAD` (AES-GCM) |
| `operations.ts` | `ProtocolOperations` — giữ Map handle (Pake/CryptoKey/XXH64) trong worker |
| `engine.ts` | `CrocProtocolEngine` / `protocolEngine()` — proxy postMessage tới worker |
| `engine-worker.ts` | Worker nhận message, gọi `operations[method]` tuần tự |
| `metadata.ts` | Validate tên file/thư mục, chống path traversal, collision key |
| `storage.ts` | `DirectoryDestination`, `DownloadDestination`, `TextDestination`, `verifySink`, chọn đích lưu |
| `hash.ts`, `xxh64.ts`, `sha256.ts`, `sha256-worker.ts` | Hash file: XXH64 qua engine (worker), SHA-256 qua worker riêng |
| `compression.ts` | `CompressionStream`/`DecompressionStream` deflate-raw có giới hạn byte |
| `bundle.ts`, `bundle-storage.ts`, `bundle-progress.ts` | Gộp nhiều file nhỏ thành 1 bundle (tính năng phụ, không bắt buộc) |
| `codec.ts`, `bytes.ts`, `types.ts`, `engine-types.ts`, `unicode-casefold.ts`, `eff-wordlist.ts` | Tiện ích encode/decode, kiểu dữ liệu, danh sách từ codephrase |

**Protocol — Enhanced (`src/protocol/enhanced/`):**

| File | Vai trò |
|---|---|
| `enhanced-client.ts` | `prepareEnhancedRelayContext`, `deriveEnhancedRoom`, `resolvePublicDualRelayPlan`, `openEnhancedChannels`, `sendEnhancedTransfer`, `receiveEnhancedTransfer`, 2 demo loopback |
| `dual-relay-scheduler.ts` | `DualRelayScheduler` — state machine chunk: pending/in-flight/delivered/failover, chẵn→alpha, lẻ→beta |
| `manifest.ts` | `buildFolderManifest`, `computeResumePlan`, `makeChunkCacheKey`, `sha256Hex` |
| `resume-cache.ts` | IndexedDB `crocflow-resume-db`: `saveVerifiedChunk`, `loadVerifiedChunkMap`, `clearResumeCache` |

**Protocol — chung:** `event-bus.ts` — `protocolEventBus` (singleton), phát event tới Protocol Inspector.

**Server & Bridge:**
- `server.ts` — Express + HTTP + 2 `WebSocketServer` (`/ws`, `/ws-dual`), endpoint `/healthz`, `/config.js`, `/api/runtime-config`, `/api/relays/status`, `/api/relays/ping`, Vite dev/prod.
- `server/bridge-allowlist.ts` — `parseBridgeConfig`, `sanitizeRelayHost`, `isPrivateOrLoopbackHost`, `resolveAllowedTarget`.
- `server/local-dual-relay.ts` — `LocalDualRelayNode` (alpha/beta trong RAM).

**Android:** `native/android/CrocDirectTcpBridge.java`, `src/protocol/croc/native-tcp.ts`, `src/lib/android-native-bridge.ts`, `scripts/prepare-android-native.mjs`.

**Lib cấu hình/tiện ích:** `src/lib/bridge-origin.ts`, `bridge-client.ts`, `relay-manager.ts`, `metrics.ts`, `zip.ts`, `group-passphrase.ts`, `history-store.ts`, `format.ts`.

---

## 4. Thuật ngữ nền tảng

| Thuật ngữ | Nghĩa ngắn |
|---|---|
| **Codephrase (secret)** | Chuỗi từ người dùng chia sẻ (vd `1234-word-…`). Vừa tạo tên room vừa là mật khẩu PAKE. |
| **Room** | Tên phòng trên relay. Standard: `SHA-256(selector ‖ "croc")`. Enhanced: `"cf-" + sha256("crocflow-enhanced-room::" + codephrase)`. |
| **Relay** | Máy chủ ghép cặp 2 peer theo room và chuyển byte qua lại (không thấy plaintext). |
| **Relay index** | Chỉ số relay công khai được chọn từ hash room (`relayIndex`). |
| **Admission** | Bước client chứng minh biết room với relay: `siec` + PBKDF2 khoá yếu `[1,2,3]`; chỉ là cổng chào chống spam. |
| **Snapshot/selector** | Phần codephrase dùng để suy room (chuẩn croc CLI). |
| **Frame** | Gói byte chuyển trên socket: 4 byte magic `"croc"` + 4 byte `u32 LE` length + payload (max 64 MiB). |
| **`CrocSocket`** | Lớp gửi/nhận gói byte trên WebSocket/native TCP; 3 chế độ `framed`, `handoff`, `raw`. |
| **PAKE / SPAKE2** | Giao thức thoả thuận khoá từ mật khẩu yếu (password-authenticated key exchange) không cho kẻ nghe lén brute-force offline. |
| **Holder/receiver/sender role** | Vai trò PAKE: role 0 = khởi tạo (trong Standard là receiver), role 1 = trả lời (sender). |
| **Purpose** | Ngữ cảnh PAKE: `"peer-transfer"` (phiên thật), `"local-ip-probe"` (probe tương thích CLI), `"peer-ssh"`. |
| **HKDF / shared key** | Từ khoá SPAKE2 + transcript sửa 96 byte: 32 byte key AES-GCM + 32 byte confirmationA + 32 byte confirmationB. |
| **Confirm tag** | Hai nhãn HMAC để 2 bên xác nhận cùng khoá (chống MITM/sai codephrase). |
| **AEAD** | AES-GCM: mã hoá + xác thực; nonce 12 byte đặt trước ciphertext + tag 16 byte. |
| **Worker / handle** | Toán mật mã chạy trong Web Worker; bên ngoài chỉ cầm số `handle` (không cầm khoá/đối tượng). |
| **Data channel** | Standard: các kết nối thứ cấp tới `${room}-${index}` (port lấy từ banner relay) chở chunk. |
| **Chunk** | Đơn vị dữ liệu: Standard 32 KiB; Enhanced 64 KiB mặc định (tuỳ chọn 16/64/256 KiB). |
| **Frame data (Standard)** | Payload chunk = 8 byte vị trí (u64 LE) + bytes (có thể nén), mã hoá AEAD. |
| **Lane (Enhanced)** | `alpha` / `beta` — hai kênh song song trong Enhanced. |
| **Manifest** | Danh sách file + chunk descriptor (fileIndex, chunkIndexInFile, offset, size, sha256) gửi trước dữ liệu. |
| **Resume-plan** | Receiver trả về chunk còn thiếu (`missingIndices`), số đã có (`skippedCount`), `activeLanes`, `dualRelayAccepted`. |
| **`chunk-ack`** | Receiver xác nhận từng chunk sau khi verify SHA-256; sender mới đánh dấu delivered. |
| **`complete`** | Receiver gửi sau khi ghép + verify toàn file (cả 2 lane + flush); sender nhận → `markRemainingDelivered()`. |
| **`lane-down`** | Thông báo một lane chết (gửi ở kênh còn sống) để bên kia dừng chờ. |
| **Failover** | Tự chuyển chunk pending/in-flight sang lane còn sống khi lane kia đóng hoặc stall. |
| **Stall watchdog** | Vòng kiểm 500 ms: lane chưa confirmed im ≥ 2500 ms, hoặc đã confirmed im ≥ 12000 ms → failover. |
| **Bridge** | `server.ts` — cầu WebSocket ⇄ TCP vì browser không mở TCP thô. |
| **Allowlist** | Danh sách host/port được phép nối ở bridge (chống SSRF). |
| **Local Dual-Relay Lab** | 2 relay giả trong bộ nhớ server (`/ws-dual`, kênh `alpha`/`beta`) để demo offline/không cần TCP. |
| **Relay Profile** | Cấu hình đường đi: `public` (relay thật qua bridge/native), `local-lab`/`local-dual` (`/ws-dual`). |
| **Bundle** | Gộp cả bộ file nhỏ vào 1 gói để giảm round-trip (tính năng phụ). |
| **Protocol Inspector** | UI đọc event từ `protocolEventBus` để vẽ timeline room → pake → hkdf → confirm → stream. |

---

## 5. Lộ trình đọc code chung — 8 chặng

### Chặng 0 — Chạy được đã (nửa ngày)
- Chạy `npm install`, `npm run dev`, `npm test`, `npm run lint`.
- Đọc `README.md`, `GLOSSARY.md`, 5 ADR, lướt `src/data/learn-guide.ts`.
- Đọc `docs/BIG_PICTURE_VI.md` mục 1–2.
- **Tự kiểm:** Standard khác Enhanced ở đâu? Vì sao cần 2 chế độ? Một phiên bắt đầu ở đâu và kết thúc ở đâu?

### Chặng 1 — Server & Bridge (0.5 ngày)
- Mở `server.ts` (từ `createCrocFlowServer`), `server/bridge-allowlist.ts`, `server/local-dual-relay.ts`.
- Đọc luồng: request `/ws?relay=…&port=…` → `resolveAllowedTarget` → `net.createConnection` → pipe hai chiều; `/ws-dual?channel=&room=&role=` → `LocalDualRelayNode.join`; `httpServer.on("upgrade")`.
- Đọc các HTTP endpoint phụ: `/healthz`, `/config.js`, `/api/runtime-config`, `/api/relays/status`, `/api/relays/ping`.
- **Bỏ qua:** Vite middleware, SPA fallback, CORS chi tiết (chỉ biết có CORS cho Capacitor).
- **Tự kiểm:** Vì sao browser cần bridge? Bỏ allowlist thì nguy hiểm gì? `/ws-dual` khác `/ws` thế nào?

### Chặng 2 — Định danh phiên & room (0.5 ngày)
- Mở `src/protocol/croc/codephrase.ts`, `relay.ts`.
- Nắm: `room` suy từ codephrase thế nào; chọn `relayIndex` thế nào; admission `connectRelay` gửi `siec` PAKE với `WEAK_RELAY_KEY`, `deriveKey` (PBKDF2 100 vòng), gửi tên room, nhận `"ok"`; `relay.ts` trả `{ socket, banner, externalIP }`.
- **Tự kiểm:** Vì sao relay không biết codephrase? Vì sao khoá admission yếu vẫn chấp nhận được? Banner relay dùng để làm gì?

### Chặng 3 — Khung truyền & transport (0.5 ngày)
- Mở `framing.ts`, `transport.ts`, `native-tcp.ts`.
- Nắm: frame header 8 byte, `MAX_FRAME_SIZE`; `CrocSocket` 3 mode và chuyển mode (`send`/`sendRaw`/`receive`/`receiveRaw`/`prepareRawHandoff`); `CrocSocket.connect` chọn `new WebSocket(bridgeForPort(...))` hay `connectNativeRelaySocket(...)`; `socket.receive` skip ping.
- **Tự kiểm:** Vì sao header có magic? Vì sao max 64 MiB? Mode `handoff`/`raw` dùng cho việc gì (SSH/raw stream)?

### Chặng 4 — Mật mã: SPAKE2, key, worker (1 ngày — khó nhất)
- Mở `pake.ts`, `key.ts`, `operations.ts`, `engine.ts`, `engine-worker.ts`.
- Nắm: `Pake` constructor (password, role 0/1, curve, purpose, room) và các field trao đổi; `identities(purpose, room)`; `derivePeerKeys` (transcript + HMAC-HKDF thủ công → key/confirmA/confirmB); `confirmPeerKey`; `encryptAEAD`/`decryptAEAD`; `ProtocolOperations` giữ handle; worker serialize tuần tự.
- **Tự kiểm:** Vì sao dùng PAKE? `confirmationA`/`confirmationB` khác gì `key`? Vì sao crypto nằm trong worker? Handle là gì?

### Chặng 5 — Standard: truyền file (1.5 ngày)
- Mở `client.ts` đọc theo 4 nhóm: `prepareFiles`; `sendFiles`; `receiveFiles`; `DataReceiver`; kèm `metadata.ts`, `storage.ts`, `hash.ts`, `xxh64.ts`, `sha256.ts`, `compression.ts`.
- Nắm thứ tự: vào room control → `waitForHandshake` (sender) / `HANDSHAKE` + PAKE (receiver) → PAKE `peer-transfer` → `cipherInit` → `openDataConnections` → `externalip` → `fileinfo` → `recipientready` → chunk 32 KiB trên data socket → `close-sender`/`close-recipient` → verify XXH64 (`verifySink`) → `finished` → `finishSession`.
- **Bỏ qua bước đọc sâu:** luồng bundle (`bundle-request/offer/ready/done/closed`) — chỉ cần biết nó là tính năng gộp file nhỏ.
- **Tự kiểm:** Vì sao có 2 loại kênh (control + data)? Vị trí chunk nằm ở đâu trong payload? Chống path traversal thế nào?

### Chặng 6 — Enhanced: dual-relay, scheduler, resume (2 ngày)
- Mở `enhanced-client.ts` theo 6 khối: (A) hằng số; (B) room/lane; (C) `RelayChannelConnection` + `openEnhancedChannels`; (D) handshake idempotent; (E) worker loop + ack + watchdog failover; (F) complete/flush + finally.
- Mở `dual-relay-scheduler.ts`, `manifest.ts`, `resume-cache.ts`.
- Nắm: kênh public (qua `connectRelay` 2 relay) vs lab (`/ws-dual`); envelope JSON `pake-init/pake-reply/pake-confirm/encrypted/peer_count`; payload `manifest/resume-plan/chunk/chunk-ack/lane-down/complete/error`; chẵn/lẻ; 4 in-flight/lane; stall 2500/12000; `complete` do receiver gửi; `markRemainingDelivered` phía sender.
- **Tự kiểm:** Vì sao cần idempotent `pake-init`? Vì sao `chunk-ack`? Resume hoạt động thế nào? Failover 3 kiểu?

### Chặng 7 — Quan sát, cấu hình, UI glue (0.5 ngày)
- Mở `event-bus.ts` (các method chính), `lib/metrics.ts` (`RollingMetricsTracker`), `ProtocolInspector.tsx` (chỉ `subscribe`), `lib/relay-manager.ts`, `bridge-origin.ts`, `bridge-client.ts`.
- Xem điểm gọi protocol trong `SendView.tsx`/`ReceiveView.tsx`.
- **Tự kiểm:** Protocol có import React không? Event đi từ protocol tới Inspector thế nào? Relay Profile ảnh hưởng đường đi ra sao?

---

## 6. Giải thích cơ chế chi tiết

### 6.1 Codephrase → room → relayIndex → admission

1. **Room:** Standard dùng `room = SHA-256(selector ‖ "croc")` (xem `codephrase.ts`). Enhanced dùng `deriveEnhancedRoom(codephrase)` = `"cf-" + sha256("crocflow-enhanced-room::" + codephrase.trim())` (`enhanced-client.ts:192-193`) để tách hẳn namespace.
2. **Relay index:** `relayIndex(room)` (trong `codephrase.ts`) → hash room chia lấy dư để chọn 1 trong 4 relay mặc định (`1..4.getcroc.com:9009`).
3. **Admission** (`relay.ts:54` `connectRelay`):
   - Mở `CrocSocket.connect(...)` tới control port của relay.
   - Chạy SPAKE2 với khoá công khai yếu `WEAK_RELAY_KEY = [1,2,3]`, curve `"siec"`, role 0: gửi `pake.bytes`, nhận reply, `engine.pakeUpdate`, sinh `salt` 8 byte, `engine.deriveKey(finished.key, salt)` (PBKDF2-SHA256, 100 vòng, 32 byte).
   - Gửi `salt`, rồi gửi `encrypt(relayPassword)`; nhận `response` dạng `"banner|||externalIP"`.
   - Gửi `encrypt(room)`; nhận `"ok"` → phòng được mở. Không phải `"ok"` → lỗi.
   - Trả `{ socket, banner, externalIP }`. `banner` chứa danh sách data port (`dataPorts(banner)`) cho Standard; `externalIP` được trao đổi với peer qua message `externalip`.
4. **Vì sao khoá yếu?** Admission chỉ để relay xác nhận client biết room/tên phòng (chống spam, chống đoán bừa), không bảo vệ nội dung. Nội dung được bảo vệ bởi PAKE `peer-transfer` riêng ở sau.

### 6.2 Frame & `CrocSocket`

- **Frame:** `framing.ts`: `MAGIC = [0x63,0x72,0x6f,0x63]` ("croc"), `MAX_FRAME_SIZE = 64 * 1024 * 1024`. `encodeFrame(payload)` = `magic(4) + length(u32 LE, 4) + payload`. `FrameDecoder` ghép buffer, kiểm magic, chờ đủ length, cắt frame; length > max → lỗi.
- **`CrocSocket`** (`transport.ts`):
  - Thuộc tính chính: `decoder = new FrameDecoder()`.
  - 3 mode: `framed` (mặc định, tự encode/decode frame), `handoff` (nhận frame cuối rồi nhường raw — dùng cho SSH/raw stream), `raw` (gửi/nhận byte thẳng, không frame).
  - `send(payload)` yêu cầu mode `framed`: `sendBytes(encodeFrame(payload))`; `receive()` trả payload đã decode, bỏ qua ping của relay nếu có.
  - `prepareRawHandoff()`: đảm bảo không còn control message chưa đọc, chuyển mode `handoff`; sau đó `receiveRaw()` đọc byte raw.
  - `connect(bridge, relayIndex, port, signal, relayAddress)`: chọn `connectNativeRelaySocket(relayAddress, port)` nếu `hasNativeDirectTcp() && relayAddress`, còn lại `new WebSocket(bridgeForPort(bridge, relayIndex, port))`.
- **`native-tcp.ts`:** `hasNativeDirectTcp()` kiểm tra `window.CrocDirectTcp`; `connectNativeRelaySocket` giả lập API WebSocket (open/message/close/error) trên cầu Java; allowlist cứng `PUBLIC_CROC_HOSTS = 1..4.getcroc.com`, `MIN_CROC_PORT = 9009`, `MAX_CROC_PORT = 9017`.

### 6.3 PAKE SPAKE2 (`pake.ts`)

- Wire/scalar-compatible với `github.com/schollz/pake/v3`.
- Hỗ trợ curve: `p256`, `p384`, `p521`, `ed25519`, `siec` (đường cong riêng của Croc cho relay). Có masking point cố định `u`, `v` cho từng curve.
- Constructor `new Pake(password, role, curve, purpose?, room?)`:
  - `role = 0` (khởi tạo): sinh secret ngẫu nhiên 32 byte, điểm `X = u·password + G·secret`.
  - `role = 1` (trả lời): sinh điểm `Y` tương ứng.
  - Nếu có `purpose`, tính `ids = identities(purpose, room)` để ràng buộc ngữ cảnh (chống ghép phiên).
- Message: `pake.bytes()` (điểm gửi đi), `pakeUpdate(handle, peerBytes)` → `{ key, bytes }`; hai bên tính ra cùng shared key. Trong Standard, JSON trao đổi giữa CLI và app còn chứa field `Uᵤ,Uᵥ,Vᵤ,Vᵥ,Xᵤ,Xᵥ,Yᵤ,Yᵥ` (định dạng Go) — phần tương thích wire.
- Trong chuẩn app: message control `{t:"pake", v:2, b:<bytes>, b2:<curve|salt>}`; salt 32 byte (`PAKE_SALT_SIZE`) gửi kèm message sender → receiver.
- **Vì sao PAKE:** codephrase là mật khẩu yếu; SPAKE2 bảo đảm kẻ nghe lén không thể thử offline hàng loạt; chỉ có thể đoán online từng phiên. Confirm tag sau đó phát hiện sai codephrase/MITM.

### 6.4 Key derivation & confirm (`key.ts`)

- `identities(purpose, room)`:
  - Chỉ chấp nhận `purpose` ∈ `["peer-transfer", "local-ip-probe", "peer-ssh"]`.
  - Tạo 2 identity `receiver` và `sender` bằng `frame(...)` (mỗi field prefix 8 byte u64 LE length) của các trường: `"croc/spake2/participant/v2"`, version 8 byte `[2,0,0,0,0,0,0,0]`, `purpose`, `room`, role.
- `derivePeerKeys(sharedKey, salt, purpose, room, curve, initiator, responder)`:
  - Kiểm `salt.length === 32`.
  - Transcript = `frame("croc/spake2/channel/v2", version, purpose, room, curve, idA, idB, initiator, responder, salt)`.
  - **HKDF thủ công** (vì Web Crypto HKDF info cap 1024 byte): `prk = HMAC-SHA256(salt, sharedKey)`; expand 3 block: `prev = HMAC(prk, prev ‖ transcript ‖ i)` với i=1..3; `material` = 96 byte.
  - `key = material[0..32]` (AES-GCM); `confirmationA = HMAC(material[32..64], transcript)`; `confirmationB = HMAC(material[64..96], transcript)`.
  - Trả `{ key, confirmationA, confirmationB }`.
- `confirmPeerKey(expected, received)` = so sánh hằng thời gian `bytesEqual` (32 byte).
- `deriveKey(password, salt)` = PBKDF2-SHA256 100 vòng, 32 byte — dùng riêng cho admission với relay/SSH, không dùng cho dữ liệu.
- **AEAD:** `importCipher(key)` (AES-GCM); `encryptAEAD` sinh `iv = randomBytes(12)`, trả `iv ‖ ciphertext+tag`; `decryptAEAD` yêu cầu tối thiểu 28 byte (12 IV + 16 tag), tách `iv = input[0..12]`, decrypt phần còn lại.

### 6.5 Web Worker & `ProtocolOperations`

- `engine.ts`: `CrocProtocolEngine` lazy-tạo worker (`new Worker(new URL("./engine-worker.ts", import.meta.url), {type:"module"})`), giữ bảng request id → resolve/reject; `protocolEngine()` trả singleton.
- `engine-worker.ts`: nhận `{id, method, args}`, chuỗi promise `tail = tail.then(...)` để gọi tuần tự; kiểm `methods.has(method)` và chặn `constructor/get/start`.
- `operations.ts`: `ProtocolOperations` giữ:
  - `pakes: Map<number, Pake>`, `ciphers: Map<number, CryptoKey>`, `hashes: Map<number, XXH64>`.
  - `pakeInit`/`pakeInitWithIdentities` → tạo handle tăng dần, trả `{handle, bytes}`; `pakeUpdate`, `pakeRelease`.
  - `deriveKey`, `derivePeerKeys`, `confirmPeerKey` (truyền vào worker).
  - `cipherInit` → import AES-GCM key → trả handle; `encrypt`/`decrypt`; `cipherRelease`.
  - `hashInit`/`hashUpdate`/`hashFinal`/`hashRelease` cho XXH64.
  - `encodeChunk`/`decodeChunk`? (xem file — nhóm encrypt + compress chunk) và `compress`/`decompress`.
- Lợi ích: không block UI; main thread không giữ `CryptoKey`/state PAKE; release handle để giải phóng.
- Enhanced khác Standard ở điểm này: Enhanced dùng thẳng `new Pake(...)` và `derivePeerKeys`/`confirmPeerKey` trong `enhanced-client.ts` (`1188, 1202, 1253, 1881, 1967, 1988`), không qua `ProtocolOperations`.

### 6.6 Standard Mode — luồng chi tiết

**Chuẩn bị (sender):** `prepareFiles` (`client.ts:236`) — hash từng file (XXH64/SHA-256 tuỳ), chuẩn hoá đường dẫn/tên (`metadata.ts`), kiểm giới hạn, thử nén mẫu (`compress(sample)`) để chọn `compressed`.

**Vào phòng & bắt tay:**
1. `sendFiles` (`client.ts:387`) tạo engine, gọi `connectRelay` (`:433`) vào control socket của relay; phát `setPakeStep("room")`.
2. Sender: `waitForHandshake(control, room, passphrase)` (`:450`, def `:117`):
   - Lặp `socket.receive()`; gặp đúng byte `HANDSHAKE` (`"handshake"`, `:58`, `:128`) → xong.
   - Trong lúc chờ, nếu nhận byte `IP_REQUEST` (`"ips?"`) đã mã hoá bằng localKey → trả JSON `[]` đã mã hoá (`:138-142`).
   - Nếu nhận JSON probe `{Kind:"pake1", Bytes, Curve, Version}` (croc CLI dò) → `pakeInitWithIdentities(..., purpose="local-ip-probe")` (`:162`), `pakeUpdate`, `derivePeerKeys`, lưu `localKey`, trả JSON `{Kind:"pake2", Bytes, Bytes2:salt, …}` (`:182-192`).
3. Receiver: sau `connectRelay` (`:930`), gửi ngay byte `HANDSHAKE` (`:940`), rồi chạy PAKE thật (`:942-1000`):
   - `engine.pakeInitWithIdentities(passphrase, role 0, "p256", "peer-transfer", room)` (`:945`), gửi `{t:"pake", v:2, b: pake.bytes, b2: encode("p256"), f:[BUNDLE_FEATURE]}` (`:954-960`).
4. Sender nhận message `t:"pake"` (`:453`), kiểm `requirePakeVersion(v===2)`, đọc curve từ `b2`, chạy `engine.pakeInitWithIdentities(passphrase, role 1, curve, "peer-transfer", room)` (`:459`), `engine.pakeUpdate(pake.handle, peerPake.b)` (`:468`), sinh `salt = randomBytes(32)`, `engine.derivePeerKeys(finished.key, salt, "peer-transfer", room, curve, peerPake.b, finished.bytes)` (`:472`), gửi `{t:"pake", v:2, b: finished.bytes, b2: salt, f:[BUNDLE_FEATURE]}` (`:483-489`).
5. Receiver nhận `pake` thứ 2, kiểm salt 32 byte, `pakeUpdate` (`:971`), `derivePeerKeys(finished.key, peerPake.b2, …)` (`:974`), gửi `{t:"pake-confirm", b: confirmationA}` (`:985-989`), rồi nhận `pake-confirm` từ sender (`:990`), `confirmPeerKey(confirmationB, received)` (`:996`).
6. Sender nhận `pake-confirm` (`:490`), `confirmPeerKey(confirmationA, received)` (`:496`), gửi `pake-confirm` với `confirmationB` (`:500-504`). Cả hai gọi `engine.cipherInit(key)` (sender `:514`, receiver `:1009`).

**Kênh dữ liệu & metadata:**
7. Hai bên `openDataConnections(settings, room, dataPorts(banner), relayIndex)` (`:517`, `:1011`, def `:196`): mở thêm N kết nối `connectRelay(settings, \`${room}-${index}\`, port, relayIndex)` (`:205`).
8. Trao đổi `externalip`: receiver gửi `{t:"externalip"}` (`:1018-1024`), sender nhận (`:525`), sender gửi lại `relay.externalIP` (`:528`).
9. Sender gửi `fileinfo` (`:529-536`) chứa JSON `senderInfo(...)` (FilesToTransfer, kích thước, hash XXH64, cấu trúc thư mục, tên, …).
10. Receiver nhận `fileinfo` (`:1032-1038`), hiện offer (hoặc auto nếu `onOffer`), từ chối → gửi `{t:"error", m:"refusing files"}` (`:1043`). Nhận → tạo `new DataReceiver(data, key, offer.noCompress, cipherHandle)` (`:1052`).

**Truyền dữ liệu:**
11. Với từng file, receiver gửi `{t:"recipientready", b: JSON({CurrentFileChunkRanges, FilesToTransferCurrentNum, MachineID, ReconnectVersion, Features})}` (`:1240-1256`).
12. Sender nhận `recipientready` (`:655-661`), gọi `sendFileData(prepared, ranges, data, cipherHandle, compressed, onProgress, signal)` (`:682`, def `:346`):
    - Chia file thành chunk 32 KiB (`CHUNK_SIZE = 32 * 1024`, `:55`).
    - Mỗi chunk: `position` (8 byte LE) + bytes; nén nếu bật; mã hoá AEAD bằng cipherHandle; gửi qua data socket (cân bằng giữa các socket).
    - `onProgress` báo `fileBytes`, `totalBytes`; `protocolEventBus.recordThroughput`, `updateChunkState`.
13. Receiver `DataReceiver` (class `:754`):
    - Constructor gọi `read(socket)` cho từng data socket (`:765`).
    - `read` (`:804`): `socket.receive()` → `engine.decodeChunk(cipherHandle, encrypted, compressed, MAX_DECOMPRESSED_CHUNK_SIZE=32 KiB+8)` (`:814`) hoặc `decodeLegacy` (`engine.decrypt` + `decompress`, `:841-850`).
    - Đọc `position` = BigUint64 LE 8 byte đầu (`:822-830`), `bytes = payload.subarray(8)`.
    - `accept(position, bytes)` (`:859`): chặn trùng, kiểm vị trí hợp lệ (bội `CHUNK_SIZE`, trong phạm vi file), `await active.sink.writeAt(position, bytes)` (`:880`), cộng bytes, gọi `progress`/`chunkProgress`; đủ `payload.size` → resolve (`:884-886`).
14. Xong file: receiver `await sink.finalize()` (`:1258`), gửi `close-sender` (`:1259`), chờ `close-recipient` (`:1260-1263`), `verifySink(sink, file.hash, signal)` (`:1266` — XXH64 hoặc SHA-256 tuỳ file), `sink.commit()` (`:1267`). Sender nhận `close-sender` (`:717`), gửi `close-recipient` (`:722`).
15. Kết thúc: receiver gửi `{t:"finished"}` (`:1277`), chờ sender trả `{t:"finished"}` (`:1278-1281`); sender nhận `finished` (`:548`), gửi lại `finished` (`:549`), `finishSession(true)` (`:551`), trả kết quả. Receiver `finishSession(true)` (`:1283`), `return offer` (`:1288`).
16. Lỗi: `catch` → `finishSession(false)`, `reportPeerError` (gửi `{t:"error", m}` nếu còn kênh); `finally` → `pakeRelease`, `cipherRelease`, `closeAll` (sender `:729-736`; receiver `:1293-1301`).

**Bundle (tính năng phụ):** nếu cả 2 hỗ trợ `BUNDLE_FEATURE` và có nhiều file nhỏ hợp lệ, sau `fileinfo` receiver có thể gửi `bundle-request` → sender `bundle-offer` → receiver `bundle-ready` → sender gửi `bundle` (chunk chung) → receiver `bundle-done` → sender `bundle-closed`. Giới hạn ở `bundle.ts`: mỗi file ≤ 1 MiB, tổng ≤ 8 MiB, ≤ 128 file.

### 6.7 Enhanced Mode — luồng chi tiết

**Room & lane:**
- `deriveEnhancedRoom(codephrase)` → `"cf-" + sha256("crocflow-enhanced-room::" + codephrase.trim())`.
- Profile `public`: `resolvePublicDualRelayPlan(codephrase, relayAddresses)` → `alphaIndex = relayIndex(room)`, `betaIndex = (alphaIndex + 1) % N`; mỗi lane mở qua `openPublicCrocChannel` → `connectRelay` + `CrocSocket` (2 kênh tới 2 relay khác nhau), room chung là `room`.
- Profile `local-lab`/`local-dual`: `openLocalWsChannel` mở WebSocket tới `${baseWsUrl}?channel=${lane}&room=${encodeURIComponent(room)}&role=${role}` (`/ws-dual`); server dùng `LocalDualRelayNode` ghép cặp theo `(channel, room, role)`.
- `openEnhancedChannels` trả `{ alphaConn, betaConn, effectiveDualRelay, routeDetail, betaFallbackReason? }`; nếu client tắt `dualRelay` hoặc chỉ có 1 relay khả dụng → chỉ mở/giữ alpha, `effectiveDualRelay=false`.

**Envelope:** mọi message trên Enhanced là JSON:
- Control chưa mã hoá: `{ type: "pake-init", sessionId, pakeB64 }`, `{ type: "pake-reply", sessionId, pakeB64, confirmB64 }`, `{ type: "pake-confirm", sessionId, confirmB64 }`, `{ type: "peer_count", channel, roomId, count }` (chỉ lab), `{ type: "encrypted", payload… }`.
- Trong `encrypted` (sau khi có `keys.aesKey`): plain object có `kind` ∈ `manifest | resume-plan | chunk | chunk-ack | lane-down | complete | error`. `encryptPayload` (AES-GCM, base64) / `decryptPayload`.

**Handshake:**
- Receiver tạo `new Pake(codephrase, 0, "p256", "peer-transfer", room)` (`:1881`), tạo `pakeInitMsg` với `sessionId` ngẫu nhiên 12 byte base64 (`:1880`, `:1916-1920`).
- Gửi `pake-init` trên mọi kênh sống ngay khi mở kênh, gửi lại khi nhận `peer_count ≥ 2`, và lặp theo `scheduleAdaptiveRetry` (chu kỳ `PAKE_INIT_RETRY_MS = 350 ms`, giãn dần khi chờ lâu) cho tới khi nhận `pake-reply` khớp `sessionId` (`:1933-1941`).
- Sender chờ `pake-init` (`:1178-1181`), tạo `new Pake(codephrase, 1, "p256", "peer-transfer", room)` (`:1188`), `derivePeerKeys` (`:1202`), tạo `pake-reply` (một bộ khoá PAKE dùng lại idempotent, phát lại trên mọi kênh sống), chờ `pake-confirm` (`:1235-1238`), `confirmPeerKey(keys.confirmationA, …)` (`:1253`).
- Receiver nhận `pake-reply`, `derivePeerKeys` (`:1967`), `confirmPeerKey(keys.confirmationB, …)` (`:1988`), gửi `pake-confirm` (`:2008-2011`, retry tới khi nhận manifest).
- Cả 2 có `keys.aesKey` (dùng trong `encryptPayload`/`decryptPayload`).

**Manifest & resume-plan:**
- Sender `buildFolderManifest(files, chunkSize)` (`manifest.ts:107`): mỗi file chia chunk, `sha256Hex` từng chunk và toàn file; trả `FolderManifest` gồm `files[]`, `chunks[]` (globalIndex, fileIndex, chunkIndexInFile, offset, size, sha256), `totalChunks`, `totalBytes`.
- Sender gửi `encrypted{kind:"manifest", manifest, dualRelay, senderLanes}` trên mọi kênh sống (`:1274-1281`), chờ trong loop (`:1286-1340`):
  - Có thể nhận `lane-down` trước resume-plan → loại lane đã chết, tính lại `effectiveDualRelay`.
  - Nhận `resume-plan`: `missingIndices`, `skippedCount`; chốt `wantAlpha/wantBeta` theo `activeLanes` của receiver → chọn lane thực sự dùng.
- Receiver nhận manifest (`:2017-2029`), `reconcileLanes()` (`:2044-2066`): lấy giao giữa lane receiver còn sống và `senderLanes` → `activeLanes`/`negotiatedDual`.
- Receiver `cache.loadMap()` (`:2073`) đọc IndexedDB (`loadVerifiedChunkMap`, DB `crocflow-resume-db`); `computeResumePlan(manifest, knownKeys)` (`:2075`) → `skippedChunks` (đã có cache), `missingChunks`, `newFilePaths`. Các chunk đã có được nạp sẵn vào `chunkBuffers` (`:2090-2100`).
- Receiver gửi `resume-plan{missingIndices, skippedCount, newFilePaths, dualRelayAccepted, activeLanes}` (`:2114-2123`).

**Scheduler & worker loop:**
- Sender tạo `new DualRelayScheduler(missingIndices, effectiveDualRelay, singleLane)` (`:1404`). Scheduler nhận danh sách chunk còn thiếu; chia lane: chunk index chẵn → `alpha`, lẻ → `beta` (khi dual); nếu single lane thì tất cả về lane còn sống.
- Hai `runLaneWorker("alpha")` và `runLaneWorker("beta")` chạy song song (`Promise.all`, `:1636`):
  - Nếu `inFlightCountForLane(lane) >= MAX_IN_FLIGHT_PER_LANE (4)` → chờ tín hiệu `waitForWorkerSignal()` (event-driven; đánh thức khi có `chunk-ack`, failover, complete, abort).
  - `scheduler.nextForLane(lane)` lấy chunk kế tiếp (pending → in-flight); nếu không còn mà lane khác còn việc/chưa xong → chờ tiếp.
  - Lấy bytes chunk từ file gốc; `encryptPayload(keys.aesKey, {kind:"chunk", globalIndex, lane, rerouted, dataB64})` (`:1602`); `conn.sendJson(...)` (`:1611`).
  - Gửi lỗi trên lane đang dual và lane kia sống → `triggerLaneFailover(lane, …)`.
- `ackLoop` đọc message đến (`:1436-1490`): `decryptPayload`:
  - `kind:"chunk-ack"` → `scheduler.markDelivered(globalIndex, payload.lane)` (chuyển in-flight → delivered, giải phóng cửa sổ in-flight, đánh thức worker).
  - `kind:"lane-down"` → `triggerLaneFailover(lane, "Máy nhận mất kết nối kênh Relay …")`.
  - `kind:"complete"` → `scheduler.markRemainingDelivered()` (`:1471-1473`) — đánh dấu các chunk chưa có ack (có thể vì `complete` vượt mặt ack trên lane chậm) là delivered; kết thúc chờ.
- **`complete` chiều:** receiver sau khi nhận đủ chunk, ghép từng file, `sha256Hex(assembled)` so `fileEntry.fileSha256` (`:2253-2270`) → mới tạo `complete{totalVerified}` (`:2282-2285`), gửi trên **cả alphaConn và betaConn còn sống** (`:2288-2304`), rồi `await flush()` cả 2 (`:2308-2311`) để đảm bảo frame cuối đã ghi xong trước khi đóng socket.

**Watchdog & failover:**
- `stallWatchdogTimer = setInterval(..., 500ms)` khi có `effectiveDualRelay && alphaAlive && betaAlive && missingIndices.length > 0` (`:1511-1544`):
  - Lane có in-flight > 0, lane kia còn sống, và chưa `laneConfirmedPeer[lane]` (chưa từng nhận ack/peer_count?) với `now - transferStartedAt >= UNCONFIRMED_LANE_STALL_MS (2500 ms)` → `triggerLaneFailover(lane, …)`.
  - Đã confirmed cả 2 lane nhưng `now - lastLaneAckAt[lane] >= CONFIRMED_LANE_STALL_MS (12000 ms)` → `triggerLaneFailover(lane, …)`.
- `triggerLaneFailover(failedLane, reason)` (`:1004`): tắt lane, gọi `scheduler.triggerAlphaFailover()` hoặc `triggerBetaFailover()` → scheduler chuyển các chunk `pending` + `in-flight` của lane chết thành `pending` đánh dấu `rerouted` (để worker lane còn lại gửi lại), phát event `protocolEventBus` (chunk state `failover`, log `failover`).
- Ngoài ra: khi socket đóng (`onClose` handlers `:1085/:1091`) hoặc receiver gửi `lane-down` khi kênh receiver đứt (`:1824`) → cũng gọi failover.
- `markRemainingDelivered()` cần thiết vì `complete` có thể đến trước `chunk-ack` cuối trên lane chậm — không thể chờ ack mãi.

**Receiver xử lý chunk (`:2142-2210`):**
- Vòng `while (chunkBuffers.size < manifest.totalChunks)`:
  - `decryptPayload`; `kind === "chunk"`; tra `desc = chunkLookup.get(globalIndex)`; nếu trùng → gửi lại `chunk-ack` (để giải phóng in-flight bên sender khi ack cũ rơi mất lúc failover) (`:2157-2168`).
  - `sha256Hex(bytes)` so `desc.sha256`; sai → throw lỗi chunk hỏng (`:2172-2177`).
  - Lưu `chunkBuffers.set(globalIndex, bytes)`; cập nhật counter lane; `await cache.save({...})` (ghi ngay vào IndexedDB để đứt vẫn giữ tiến độ) (`:2188-2194`); gửi `chunk-ack` qua đúng lane nhận (`:2197-2204`); phát event chunk state `verified`/`failover`.
- Sau khi đủ: verify từng file bằng SHA-256 toàn file, build `outputFiles`, gửi `complete`, `finishSession`, return.

**Demo loopback:** `runLoopbackDualRelayFailoverDemo` (`:2396`) chạy sender + receiver trong cùng trang qua `/ws-dual` (room ngẫu nhiên, cache in-memory), có hook kích ngắt lane; `runLoopbackFolderResumeDemo` (`:2456`) chạy 2 giai đoạn, giai đoạn 1 cache 50% rồi ngắt, giai đoạn 2 thêm file mới, dùng `clearResumeCache()` và `ephemeralCache` để kiểm resume.

### 6.8 Bảng message

**Standard (`src/protocol/croc/types.ts` `MessageType`):**
`bundle-request`, `bundle-offer`, `bundle-ready`, `bundle-done`, `bundle-closed`, `pake`, `pake-confirm`, `ssh-authorize`, `ssh-offer`, `externalip`, `finished`, `error`, `close-recipient`, `close-sender`, `recipientready`, `fileinfo`.
Chuỗi chính: `pake` (receiver→sender) → `pake` (sender→receiver) → `pake-confirm` (2 chiều) → `externalip` (receiver→sender rồi sender→receiver) → `fileinfo` (sender→receiver) → `recipientready` (receiver→sender) → dữ liệu → `close-sender` (receiver→sender) → `close-recipient` (sender→receiver) → `finished` (2 chiều).

**Enhanced envelope:** `pake-init`, `pake-reply`, `pake-confirm`, `encrypted`, `peer_count`; payload kind: `manifest`, `resume-plan`, `chunk`, `chunk-ack`, `lane-down`, `complete`, `error`.

### 6.9 Server & Bridge chi tiết

- **`server.ts` `createCrocFlowServer()`:**
  - `parseBridgeConfig(process.env)`: env quy định relay host/port/password; fallback `1..4.getcroc.com`, ports `9009..9017`.
  - HTTP: `/healthz` trả `"ok\n"`; `/config.js` trả JS gán `window.__CROC_RUNTIME_CONFIG__`; `/api/runtime-config` bản JSON; `/api/relays/status` trả danh sách relay công khai + stats local dual relay + allowedPorts; `/api/relays/ping` đo RTT (alpha/beta giả lập, public qua `resolveAllowedTarget` + `measureTcpRtt` TCP connect).
  - `httpServer.on("upgrade")`:
    - `/ws`: `resolveAllowedTarget(bridgeConfig, relayParam, portParam)` kiểm index/port/host; không hợp lệ → 400/403 rồi hủy socket; hợp lệ → `net.createConnection({host, port})` TCP tới relay, timeout 10s; khi TCP connect → `wssBridge.handleUpgrade` nhận WebSocket → heartbeat ping 20s; `ws.on("message")` ghi vào TCP; TCP `data` gửi binary về ws; teardown khi bên nào đóng/lỗi.
    - `/ws-dual`: kiểm `isValidLocalChannel(channel)` ∈ `alpha|beta` và `isValidRoomId(room)`; `wssDual.handleUpgrade` → `dualRelayNode.join(channel, room, role, ws)`.
  - Vite middleware ở dev hoặc `express.static(dist)` + SPA fallback ở production.
  - `listen()` mở HTTP server; `close()` đóng websocket servers + vite + http.
- **`bridge-allowlist.ts`:**
  - `DEFAULT_PUBLIC_RELAY_HOSTS` = `1..4.getcroc.com`; `DEFAULT_ALLOWED_PORTS` 9009..9017 (mặc định), `relayPassword` default.
  - `isPrivateOrLoopbackHost(rawHost)`: chặn localhost, IP private (10/8, 172.16/12, 192.168/16), link-local 169.254 (cloud metadata), loopback 127/8, ::1, fc00::/7, fe80::/10, v.v.
  - `sanitizeRelayHost(raw)`: chuẩn hoá hostname hợp lệ (không scheme/path/port lạ).
  - `parseBridgeConfig(env)`: đọc env, sanitize + lọc private; fallback mặc định; parse ports; trả `{relayHosts, allowedPorts, relayPassword}`.
  - `resolveAllowedTarget(config, indexParam, portParam)`: index phải là số nguyên trong `[0, relayHosts.length)`; port phải trong `allowedPorts`; host không private/loopback; trả `{ok:true, host, port, relayIndex}` hoặc `{ok:false, statusCode 400/403, error}`.
- **`local-dual-relay.ts` `LocalDualRelayNode`:**
  - Khoá ghép cặp theo `(channel, roomId)`; mỗi phòng giữ tối đa 2 peer (sender/receiver); `join` đăng ký ws, gửi `peer_count` cho các peer còn lại (`notifyPeerCount`, message JSON `{type:"peer_count", channel, roomId, count}`); khi một peer gửi message → chuyển cho peer còn lại (pipe).
  - Hỗ trợ ping: text `"__ping__"` → trả `"__pong__"` (đo RTT lab).
  - `getStats()`: `{online, activeRooms, activeConnections, bytesRelayed, chunksRelayed}` cho từng channel alpha/beta.
- **Vì sao bridge an toàn:** allowlist chỉ cho phép đúng 4 host Croc + 4 port; chặn private/loopback → không thể biến server thành proxy SSRF tới mạng nội bộ/cloud metadata; không đọc nội dung (chỉ pipe byte).

### 6.10 Relay Profile & Android direct TCP

- `src/lib/relay-manager.ts`:
  - `RelayProfileMode = "public" | "local-lab" | "local-dual"`; `isLocalLabProfile`.
  - Storage keys: `crocflow-replay-profile-v1`? (xem code: `RELAY_PROFILE_KEY`, `RELAY_LATENCIES_KEY`, `CUSTOM_RELAYS_KEY`), hàm `loadRelayProfile/saveRelayProfile`, `getRelayProfileEndpoints`, `loadRelayLatencies/saveRelayLatencies`, `probePublicRelays`, `findFastestRelay`, `rankRelaysByLatency`, `resolveStreamPairRtts`, `pingRelayNode`.
- `src/lib/bridge-origin.ts`:
  - Xác định origin của Bridge Server theo thứ tự: override lưu trong storage (per-device) → env `VITE_CROCFLOW_BRIDGE_ORIGIN` (baked) → origin hiện tại (web) → native shell không có origin → `null`.
  - `deriveBridgeURL(protocol, host, path="/ws")`; `bridgeWsURL`/`bridgeHttpURL`; `resolveBridgeOrigin`, `needsBridgeOrigin`.
- `src/lib/bridge-client.ts`: `fetchBridgeStatus` GET `/api/relays/status`, `fetchBridgeHealth` `/healthz`, `ensureRuntimeConfig` (đọc `/config.js` hoặc runtime config), `extractBridgePublicConfig`, `publicRelayUnavailableMessage`.
- **Android native:**
  - `CrocSocket.connect` thấy `hasNativeDirectTcp()` → `connectNativeRelaySocket(relayAddress, port)` thay vì WebSocket bridge.
  - `native-tcp.ts` tạo wrapper kiểu WebSocket gửi lệnh vào `window.CrocDirectTcp` (Java `@JavascriptInterface`), nhận event qua `window.__crocDirectTcpEvent` (`open/data/error/close`, data base64).
  - `CrocDirectTcpBridge.java`: `ALLOWED_HOSTS` = `{1..4}.getcroc.com`; `connect` kiểm host + port 9009..9017 (`:51`), mở thread gọi `open()` → `new Socket()`, `socket.connect(InetSocketAddress(host, port), CONNECT_TIMEOUT_MS=15_000)`; đọc stream → emit event base64; `close`; ngoài ra có `saveToDownloads` (lưu file nhận vào Downloads qua MediaStore) cho Android.
  - `scripts/prepare-android-native.mjs`: copy Java bridge vào project Capacitor Android sinh tự động (thư mục `android/` không commit).
- **Hai đường ra mạng:** (1) Web bridge `server.ts /ws` (hoặc `/ws-dual` cho lab); (2) Android native TCP thẳng tới relay công khai. Mọi lớp phía trên không cần biết đang dùng đường nào.

### 6.11 An toàn đường dẫn, nén, hash, lưu trữ

- **`metadata.ts`:**
  - Cấm thành phần `.ssh`, `.gnupg` (`forbiddenComponents`).
  - Cấm tên thiết bị Windows: `CON, PRN, AUX, NUL, CLOCK$, CONIN$, CONOUT$`, `COM1..COM9/¹²³`, `LPT1..9/¹²³` (`windowsDeviceNames`).
  - Chuẩn hoá Unicode NFC (`normalize("NFC")`), `collisionKey` dùng `foldCase` để phát hiện trùng tên không phân biệt hoa thường (tránh ghi đè trên FS không phân biệt case).
  - `validateSenderInfo`/`normalizeOutgoingFileName` kiểm dữ liệu `fileinfo` đến từ peer.
- **`storage.ts`:** `DirectoryDestination` ghi vào thư mục người dùng chọn (File System Access API, tạo thư mục con, `writeAt`), `DownloadDestination`/`StreamingDownloadDestination` gom chunk thành Blob/stream tải xuống, `TextDestination` cho tin nhắn; `verifySink(sink, expectedHash)` kiểm hash sau khi ghi; `chooseReceiveDestination`/`chooseStoredReceiveDestination` chọn nơi lưu.
- **`hash.ts`:** `hashFileContents(file, "xxhash"|"sha256")`; XXH64 qua engine worker, SHA-256 qua `SHA256Hasher` + worker riêng (`sha256-worker.ts`). `waitForHash` hỗ trợ abort.
- **`compression.ts`:** `compress`/`decompress` dùng `CompressionStream`/`DecompressionStream` `"deflate-raw"`; `decompress` có `limit` byte tối đa (chống zip-bomb; mặc định safe integer, trong DataReceiver giới hạn `CHUNK_SIZE+8`); `checkProtocolCapabilities()` kiểm trình duyệt có hỗ trợ.
- **`bundle.ts`:** `BUNDLE_FEATURE = "small-file-bundles-v1"`, `BUNDLE_LIMITS = {maxBytes: 8 MiB, maxFiles: 128}`, `BUNDLE_MAX_FILE_BYTES = 1 MiB`; `BundleControlGuard`, `BundleLifecycle`, `planBundles`, `validateBundleRequest/Offer/Ack`.

### 6.12 Quan sát & metrics

- **`event-bus.ts`:** class `ProtocolEventBus` với `snapshot: InspectorSnapshot` (session, pakeSteps, events, chunks, throughput samples…); API `startSession`, `setPakeStep(step,status)` (steps: `room → pake → hkdf → confirm → stream`), `initChunks`, `updateChunkState(index, state)` (state: `pending/alpha/beta/verified/resumed/failover`), `recordThroughput`, `logEvent`, `finishSession(success, detail)`, `reset`, `getSnapshot`, `subscribe(listener)`; export singleton `protocolEventBus`.
- **Chiều đi:** protocol gọi `protocolEventBus.*` trong suốt phiên; `ProtocolInspector.tsx` lấy snapshot ban đầu + `subscribe(setSnap)`; đây là observer thuần, không ảnh hưởng logic phiên.
- **`lib/metrics.ts`:** `RollingMetricsTracker` (cửa sổ mặc định 3000 ms, ngưỡng stall; `record(transferred, total)`, `getSnapshot()` → `{speedBps, etaSeconds, isStalled}`), `useRollingMetrics` hook UI; `calculateFileProgress`/`calculateManifestFileProgress` (Enhanced dùng để tính tiến độ từ scheduler snapshot, tính cả chunk đã skip do resume); `formatSpeed`, `formatEta`.

---

## 7. Bảng hằng số & số liệu quan trọng

| Hằng / số liệu | Giá trị | Nơi định nghĩa / ý nghĩa |
|---|---|---|
| `MAX_FRAME_SIZE` | `64 * 1024 * 1024` (64 MiB) | `framing.ts:3`; `server.ts:179-180` `maxPayload` cùng mức |
| Magic frame | `63 72 6f 63` = `"croc"` | `framing.ts:4` |
| Frame header | 4 magic + 4 length (u32 LE) = 8 byte | `framing.ts:6+` |
| `CHUNK_SIZE` (Standard) | `32 * 1024` | `client.ts:55` |
| `MAX_DECOMPRESSED_CHUNK_SIZE` | `CHUNK_SIZE + 8` | `client.ts:56` |
| `HANDSHAKE` / `IP_REQUEST` | `"handshake"` / `"ips?"` | `client.ts:58-59` |
| `PAKE_PROTOCOL_VERSION` | 2 | `client.ts:60` |
| `PAKE_SALT_SIZE` | 32 byte | `client.ts:61` |
| Purpose PAKE | `"peer-transfer"`, `"local-ip-probe"`, `"peer-ssh"` | `client.ts:62-63`, `key.ts:14` |
| PBKDF2 admission | 100 vòng, SHA-256, 256 bit | `key.ts:31-47` |
| HKDF material | 96 byte: key 32 + confirmA 32 + confirmB 32 | `key.ts:86-111` |
| AES-GCM IV / tag | IV 12 byte đặt trước; tag 16 byte | `key.ts:122-139` |
| Chunk Enhanced mặc định | `64 * 1024` (tuỳ chọn 16/64/256 KiB) | `enhanced-client.ts:891` |
| `MAX_IN_FLIGHT_PER_LANE` | 4 | `enhanced-client.ts` (vùng hằng số ~`:286-290`, dùng `:1561`) |
| `PAKE_INIT_RETRY_MS` | 350 ms (giãn dần) | `enhanced-client.ts:290`, `:303` |
| `UNCONFIRMED_LANE_STALL_MS` | 2500 ms | `enhanced-client.ts:1524` |
| `CONFIRMED_LANE_STALL_MS` | 12000 ms | `enhanced-client.ts:1534` |
| `PUBLIC_CONNECT_TIMEOUT_MS` | 12000 ms | `enhanced-client.ts` (hằng đầu file) |
| Watchdog interval | 500 ms | `enhanced-client.ts:1543` |
| Chờ receiver complete | timeout 30 s | `enhanced-client.ts:1657-1659` |
| Enhanced sessionId | 12 byte base64 | `enhanced-client.ts:1880` |
| IndexedDB | tên `crocflow-resume-db`, version 1 | `resume-cache.ts:3-4` |
| Android direct | hosts `1..4.getcroc.com`, ports `9009–9017`, connect timeout 15 s | `native-tcp.ts:3-10`, `CrocDirectTcpBridge.java:34, :51, :33` |
| Bundle limits | file ≤ 1 MiB, tổng ≤ 8 MiB, ≤ 128 file | `bundle.ts:68-70` |
| Metrics window | 3000 ms | `lib/metrics.ts:30` |
| Relay mặc định | `1..4.getcroc.com`, control port 9009 | `bridge-allowlist.ts`, `bridge-client.ts:9-14` |

---

## 8. Sơ đồ tuần tự (nhẩm lại)

### 8.1 Standard

```
S (sender)                        Relay                        R (receiver)
  │ 1. room = SHA256(selector‖"croc"); relayIndex = hash % N
  │ 2. WS /ws → bridge allowlist → TCP relay
  │──── admission: PAKE siec (khoá yếu) + PBKDF2 ────────────►│
  │                            │◄──── admission tương tự ────│
  │                            │  relay báo peer_count=2     │
  │                            │◄──── "handshake" ───────────│
  │ 3. ◄──────────── pake (role 0, từ R) ──────────────────── │
  │    ──────────── pake (role 1, kèm salt 32B) ────────────► │
  │    cả hai derivePeerKeys → key + confirmA + confirmB     │
  │ 4. ◄─────────── pake-confirm (confirmA) ────────────────► │
  │    ──────────── pake-confirm (confirmB) ────────────────► │
  │ 5. mở data channels (`${room}-N`), trao đổi externalip   │
  │ 6. ──────────── fileinfo ────────────────────────────────► │
  │ 7. ◄─────────── recipientready (fileIndex, ranges) ────── │
  │ 8. ═══════════ chunk 32 KiB, AES-GCM, 8B offset ════════► │ DataReceiver.writeAt→verify
  │ 9. ◄─────────── close-sender ──────────────────────────── │
  │    ──────────── close-recipient ────────────────────────► │
  │10. ◄─────────── finished ────────────────────────────────► │
  │    closeAll                                               │
```

### 8.2 Enhanced

```
S (sender)                                   R (receiver)
  │ 1. room = "cf-"+sha256(...) ; mở 2 kênh (α, β)          │
  │ 2. ◄──────────── pake-init (retry 350ms / peer_count≥2) ─│
  │    ──────────── pake-reply (idempotent) ───────────────► │
  │ 3. ◄──────────── pake-confirm ───────────────────────── │
  │ 4. ──────────── encrypted{manifest} ────────────────────► │
  │    (nếu lane chết: ◄──── lane-down ────  trước resume-plan)
  │ 5. ◄──────────── encrypted{resume-plan, activeLanes, missing} ─
  │ 6. scheduler: chẵn→α, lẻ→β; mỗi lane tối đa 4 in-flight │
  │ 7. ═══════════ encrypted{chunk} trên α/β ═══════════════► │
  │    ◄─────────── encrypted{chunk-ack} ─────────────────── │  (sau verify chunk)
  │    nếu lane kia im: 2500ms chưa confirm / 12000ms đã confirm → failover reroute
  │ 8. (R gom đủ) ghép file, verify SHA-256 toàn file        │
  │ 9. ◄─────────── encrypted{complete} trên α + β + flush() │
  │10. S markRemainingDelivered() → finish                   │
```

---

## 9. Câu hỏi tự kiểm chung

1. Vì sao browser cần bridge? Vì sao server không cho nối host/port tuỳ ý?
2. `room` Standard và Enhanced được tính khác nhau thế nào? Vì sao tách?
3. Admission `siec` + PBKDF2 bảo vệ cái gì, không bảo vệ cái gì?
4. Vì sao frame có magic + length? Giới hạn 64 MiB để làm gì?
5. `CrocSocket` có 3 mode nào? Mode `handoff`/`raw` dùng cho việc gì?
6. Vì sao Standard dùng SPAKE2 thay vì gửi mật khẩu? `confirmationA/B` khác `key` chỗ nào?
7. Vì sao crypto chạy trong Web Worker? "Handle" là gì?
8. Vì sao Standard có 2 vòng bắt tay (`local-ip-probe` và `peer-transfer`)?
9. Vì sao mở thêm data channels ngoài control channel?
10. Chunk Standard có cấu trúc gì? DataReceiver chống trùng/lệch bằng cách nào?
11. Vì sao Enhanced chia chunk chẵn/lẻ? `MAX_IN_FLIGHT_PER_LANE=4` để làm gì?
12. Vì sao cần `chunk-ack` thay vì cứ thế gửi? Vì sao `complete` có thể vượt mặt `chunk-ack`?
13. `markRemainingDelivered()` giải quyết vấn đề gì?
14. 3 kiểu failover là gì? Hai mốc thời gian 2500 ms / 12000 ms áp cho trường hợp nào?
15. Resume cache lưu gì, khoá gì? Đổi file thì chunk cũ có bị dùng nhầm không? Vì sao?
16. Vì sao `pake-init` phải idempotent? Receiver vào trước sender thì sao?
17. Khi sender bật `dualRelay` mà receiver tắt (và ngược lại) thì hệ thống thoả thuận thế nào?
18. Chống path traversal và ghi đè file thế nào?
19. Vì sao Protocol Inspector có thể hoạt động mà không ảnh hưởng phiên?
20. Vì sao core protocol không import React?

*(Đáp án chi tiết ở mục 10.)*

---

## 10. Q&A chi tiết

**1. Vì sao browser cần bridge?**
Browser sandbox chỉ cho WebSocket/HTTP, không mở TCP thô. Croc relay nói TCP port 9009–9017. `server.ts` nhận WebSocket từ client rồi mở `net.createConnection` TCP tới relay, pipe byte hai chiều. Android APK có `CrocDirectTcpBridge.java` mở `Socket` TCP thật nên bỏ qua bridge.

**2. Sao không cho client tự nhập host/port?**
Một proxy tuỳ ý là lỗ hổng SSRF: quét LAN (`192.168.x.x`), gọi cloud metadata (`169.254.169.254`), pivot nội bộ. Server chỉ cho `relayIndex` và `port` khớp allowlist, host phải không private/loopback (`resolveAllowedTarget` + `isPrivateOrLoopbackHost`).

**3. Vì sao room Standard và Enhanced khác nhau?**
Standard `SHA-256(selector ‖ "croc")` để trùng room với `croc` CLI thật (liên thông). Enhanced `"cf-" + sha256("crocflow-enhanced-room::" + codephrase)` để tách namespace: app Standard và app Enhanced dùng cùng codephrase cũng không rơi nhầm vào cùng phòng.

**4. Admission bảo vệ cái gì?**
Relay dùng `siec` SPAKE2 với `WEAK_RELAY_KEY=[1,2,3]` + PBKDF2 để client chứng minh biết tên room mà không gửi thẳng room/codephrase. Nó chống spam/đoán bừa ở mức relay, **không** bảo mật nội dung — nội dung được bảo vệ bởi PAKE `peer-transfer` sinh khoá phiên.

**5. Vì sao PAKE SPAKE2?**
Codephrase do người dùng nhập (yếu, dễ đoán). SPAKE2 đảm bảo kẻ nghe lén không có khả năng thử offline từng khả năng codephrase dựa trên transcript; mỗi lần đoán phải tương tác trực tiếp. Confirm tag `confirmationA/B` kiểm hai bên thực sự tính ra cùng `key` → phát hiện sai codephrase hoặc MITM. `key` dùng để mã hoá; confirm tag chỉ để xác nhận.

**6. Vì sao header 8 byte?**
4 byte magic `"croc"` để nhận diện/đồng bộ đầu frame, 4 byte length `u32 LE` để cắt đúng payload. Tổng 8 byte là tối thiểu. `length > 64 MiB` bị chặn để tránh kẻ xấu khai length khổng lồ (DoS bộ nhớ). `server.ts` cũng đặt `maxPayload` 64 MiB cho WebSocket.

**7. Vì sao crypto chạy trong worker?**
Hoạt động PAKE/HKDF/AEAD/XXH64 nặng; chạy worker để không block UI thread. Đồng thời cô lập khoá: `Pake`, `CryptoKey`, `XXH64` sống trong `Map` của `ProtocolOperations` trong worker; main thread chỉ giữ số `handle` (ví dụ `pakeHandle`, `cipherHandle`) và gọi `pakeRelease/cipherRelease` khi xong. Worker serialize lời gọi tuần tự (`tail = tail.then(...)`) để giữ đúng thứ tự context.

**8. Vì sao Standard có 2 vòng bắt tay?**
Receiver gửi byte `HANDSHAKE` + khởi tạo PAKE thật (`purpose="peer-transfer"`, role 0). Sender gọi `waitForHandshake` chờ byte `HANDSHAKE`; nếu gặp probe từ `croc` CLI (`Kind:"pake1"`) thì trả lời bằng PAKE với `purpose="local-ip-probe"` (để CLI nhận diện, kiểm IP). Sau đó mới chạy PAKE thật `"peer-transfer"`. Tách purpose để transcript/derived key của probe không bao giờ trùng phiên thật.

**9. Vì sao có data channels riêng?**
Control channel dùng cho bắt tay/message JSON nhỏ (`fileinfo`, `recipientready`, `finished`…). Dữ liệu file đi trên các kết nối riêng (`${room}-${index}`, port lấy từ banner relay) để đơn giản hoá framing/điều tiết luồng và tương thích CLI. Mọi kết nối dùng chung khoá phiên; DataReceiver đọc song song các socket.

**10. Chunk Standard cấu trúc thế nào?**
Mỗi chunk = 8 byte `position` (u64 LE) + bytes dữ liệu (có thể nén deflate-raw rồi AEAD AES-GCM). Kích thước chunk tối đa 32 KiB. DataReceiver kiểm: `position % CHUNK_SIZE === 0`, không trùng, không vượt size file, đủ byte; trùng → lỗi "duplicate chunk"; vượt → lỗi "chunk outside advertised size". Ghi `sink.writeAt(position, bytes)` để ghi theo offset.

**11. Enhanced chia chẵn/lẻ thế nào?**
`DualRelayScheduler` chia theo thứ tự chunk index: chẵn → lane `alpha`, lẻ → lane `beta`; mỗi lane tối đa `MAX_IN_FLIGHT_PER_LANE = 4` chunk chưa được ack (windowed pipelining). Khi chỉ còn 1 lane (`singleLane`), tất cả chunk đi lane đó. Mục tiêu: tăng throughput (2 relay song song) và tạo dự phòng tự nhiên.

**12. Failover hoạt động ra sao?**
Kích hoạt khi: (a) socket lane đóng (onClose hoặc `lane-down` từ receiver), (b) lỗi gửi frame trên lane khi lane kia sống, (c) watchdog 500 ms phát hiện lane có in-flight nhưng chưa confirmed im ≥ 2500 ms, hoặc đã confirmed im ≥ 12000 ms. `triggerLaneFailover` gọi `scheduler.triggerAlphaFailover()/triggerBetaFailover()` để chuyển tất cả chunk pending + in-flight của lane chết thành pending đánh dấu `rerouted` cho lane còn lại gửi lại. Chunk gửi lại có cờ `rerouted:true` để receiver/thống kê biết.

**13. `chunk-ack`, `complete`, `markRemainingDelivered`?**
Receiver chỉ gửi `chunk-ack` sau khi chunk qua `sha256Hex` khớp `desc.sha256` và lưu cache; sender chỉ `markDelivered` khi nhận ack → "delivered" = đã verify. Receiver khi đủ chunk thì ghép file, verify SHA-256 toàn file rồi gửi `complete` trên cả hai lane còn sống + `flush()` (đảm bảo frame cuối ghi xong trước khi đóng). Sender nhận `complete` có thể trước `chunk-ack` cuối của lane chậm → gọi `markRemainingDelivered()` đánh dấu các chunk còn kẹt là xong để scheduler kết thúc, không treo chờ ack.

**14. Resume cache?**
Receiver sau khi verify chunk gọi `cache.save(...)` ghi vào IndexedDB `crocflow-resume-db` (khoá `makeChunkCacheKey(filePath, chunkIndexInFile, sha256)`). Lần sau `loadVerifiedChunkMap()` nạp Map; `computeResumePlan(manifest, knownKeys)` so sánh manifest mới với cache → chunk trùng (cùng path+index+sha256) vào `skippedChunks`, còn lại `missingChunks`/`newFilePaths`. Đổi nội dung file → `fileSha256` và chunk `sha256` đổi → không trùng key → không dùng nhầm dữ liệu cũ. Enhanced receiver gửi `resume-plan` cho sender biết `missingIndices`; sender chỉ gửi thiếu. Standard không có cơ chế này.

**15. Vì sao `pake-init` idempotent?**
Enhanced có thể receiver vào phòng trước sender, hoặc kênh mở chậm. Receiver gửi cùng một `pake-init` (cùng `sessionId`, cùng `pakeB64`) lặp lại: ngay khi kênh mở, khi nhận `peer_count ≥ 2`, và theo `scheduleAdaptiveRetry` 350 ms giãn dần tới khi có `pake-reply` khớp `sessionId`. Sender nhận nhiều bản giống nhau → chỉ cần trả `pake-reply` dùng đúng một bộ khoá PAKE (phát lại idempotent trên mọi kênh sống); receiver nhận nhiều `pake-reply` kiểm `sessionId` để lọc. Không bị deadlock dù thứ tự vào phòng bất kỳ.

**16. Lệch cài đặt `dualRelay`?**
Receiver nhận `manifest` kèm `dualRelay` + `senderLanes`; nó `reconcileLanes()` lấy giao lane còn sống của nó với `senderLanes` → `activeLanes` + `negotiatedDual`, gửi trong `resume-plan`. Sender nhận `resume-plan` → chỉ dùng các lane nằm trong `activeLanes` của receiver (tắt lane còn lại nếu bị loại, gửi `lane-down` nếu cần). Kết quả: cả 2 thu hẹp về đúng tập lane chung (hoặc 1 lane), không kẹt.

**17. Chống path traversal?**
`metadata.ts`: cấm thành phần `.ssh`/`.gnupg`, cấm tên thiết bị Windows (`CON, PRN, AUX, NUL, CLOCK$, CONIN$, CONOUT$, COM1..9, LPT1..9` kể cả biến thể `¹²³`), chuẩn hoá Unicode NFC, `collisionKey` dùng `foldCase` để phát hiện trùng không phân biệt hoa/thường; `validateSenderInfo`/`normalizeOutgoingFileName` kiểm phía gửi và phía nhận; `storage.ts` tạo thư mục/file qua File System Access API theo từng segment đã kiểm.

**18. Vì sao Protocol Inspector không ảnh hưởng phiên?**
Protocol chỉ gọi `protocolEventBus.*` (ghi snapshot + gọi listener); `ProtocolInspector` chỉ đọc `getSnapshot()` + `subscribe(setSnap)`. Không có đường ngược từ event-bus vào quyết định gửi/nhận. Test chạy được không cần UI (có thể set `emitInspector:false`).

**19. Vì sao crypto/engine không import React, UI không import transport?**
Tách lớp để protocol/service test được trong Node, tái dùng cho PWA/Electron/Android. UI chỉ gọi các hàm điều phối (`sendFiles`, `receiveFiles`, `sendEnhancedTransfer`, `receiveEnhancedTransfer`, `prepareFiles`, `prepareEnhancedRelayContext`) và lắng nghe callbacks/event-bus.

**20. Tại sao Worker là `ProtocolOperations` cho Standard mà Enhanced lại dùng `new Pake` trực tiếp?**
Standard dùng engine worker vì đường code dùng chung với CLI-probe/compat, cần handle + release tập trung. Enhanced viết bằng async Web Crypto trực tiếp, có sẵn `Pake` + `derivePeerKeys` + `confirmPeerKey` từ `key.ts` nên giữ nguyên module mật mã, tự gọi trực tiếp; `encryptPayload/decryptPayload` dùng `crypto.subtle` AES-GCM. Cả hai cùng dùng chung `pake.ts`/`key.ts` nên tương thích thuật toán.

**21. Vì sao Enhanced dùng `CrocSocket` cho public mà `/ws-dual` thì không?**
Relay công khai nói giao thức frame Croc (magic `"croc"` + length), nên `openPublicCrocChannel` tạo `CrocSocket` với `connectRelay` để tương thích admission/room. `/ws-dual` là WebSocket thuần giữa client-server nội bộ (ghép cặp trong RAM), nên dùng JSON/text trực tiếp + `__ping__/__pong__`.

**22. Vì sao server `/ws-dual` không cần allowlist?**
`/ws-dual` không mở kết nối ra ngoài mạng; nó chỉ nhận WebSocket vào và ghép với peer khác trong RAM theo `(channel, room)` đã kiểm `isValidLocalChannel`/`isValidRoomId`. Allowlist chỉ cần cho `/ws` vì chỗ đó server mở TCP ra ngoài.

**23. Vì sao `PUBLIC_CONNECT_TIMEOUT_MS` và `CONNECT_TIMEOUT_MS` (Java)?**
Tránh treo vô hạn khi mạng chặn port/relay chết: client public chờ tối đa 12 s, Android native `socket.connect(..., 15000)`, server TCP connect timeout 10 s trả 504.

---

## 11. Những điểm dễ nhầm

| Dễ nhầm | Đúng là |
|---|---|
| "Receiver gọi `waitForHandshake`" | **Không.** Receiver gửi byte `HANDSHAKE` (`"handshake"`) và tự khởi tạo PAKE; **sender** gọi `waitForHandshake` chờ byte đó, đồng thời trả lời probe `pake1`/`pake2` kiểu CLI bằng purpose `"local-ip-probe"`. |
| "Sender gửi `complete`" | **Receiver** gửi `complete` sau khi ghép + verify SHA-256 toàn file, trên mọi lane sống + `flush()`. Sender nhận `complete` → `markRemainingDelivered()`. |
| "HKDF tạo 2 khoá mã hoá" | HKDF tạo 96 byte: 32 byte `key` (AES-GCM, dùng 1 khoá với IV ngẫu nhiên mỗi lần) + 32 byte `confirmationA` + 32 byte `confirmationB` (tag xác thực PAKE, không phải khoá mã hoá). |
| "Purpose probe là `local-probe`" | Đúng là **`local-ip-probe`** (`client.ts:63`), danh sách hợp lệ ở `key.ts:14`: `peer-transfer`, `local-ip-probe`, `peer-ssh`. |
| "Relay giải mã được" | Relay chỉ thấy tên room (đã mã hoá bằng khoá admission) và byte đã mã hoá giữa 2 peer; không có khoá phiên. |
| "Allowlist chặn bằng tên miền thôi" | Còn chặn private/loopback/link-local IP, sanitize host, port phải trong danh sách, index relay hợp lệ. |
| "Enhanced lưu file chunk như Standard" | Enhanced giữ chunk trong `chunkBuffers` Map + IndexedDB cache; trả `files` (bytes đã ghép + sha256) cho UI; Standard ghi trực tiếp vào `sink` (`writeAt`). |
| "`pake-init` gửi 1 lần là xong" | Gửi lại nhiều lần (idempotent) tới khi có `pake-reply` khớp `sessionId`, và gửi ngay khi `peer_count ≥ 2` hoặc kênh mở. |
| "Chunk Enhanced gửi xong là xong" | Phải chờ `chunk-ack` sau khi receiver verify SHA-256 từng chunk + lưu cache. |
| "Chunk rơi mất khi failover là mất luôn" | Scheduler đánh dấu `rerouted` và gửi lại; receiver nhận trùng thì gửi lại `chunk-ack`, không ghi lại. |
| "`/ws` và `/ws-dual` cùng đường" | `/ws` ra TCP relay công khai qua allowlist; `/ws-dual` là lab 2 relay trong RAM, dùng cho profile `local-lab`/`local-dual`. |
| "Room Enhanced dùng chung công thức Standard" | Standard `SHA-256(selector‖"croc")`; Enhanced `"cf-"+sha256("crocflow-enhanced-room::"+codephrase)`. |

---

## 12. Checklist chung trước buổi vấn đáp

- [ ] `npm test` xanh, `npm run lint` sạch trên máy.
- [ ] Chạy được `npm run dev`, mở 2 tab và tự demo Standard (relay public hoặc local-lab nếu dùng Enhanced).
- [ ] Kể được luồng Standard trong ≤ 2 phút, không mở code.
- [ ] Kể được luồng Enhanced trong ≤ 2 phút, không mở code.
- [ ] Thuộc 6 con số: `64 MiB` frame, `32 KiB / 64 KiB` chunk, `4` in-flight/lane, `2500 ms`, `12000 ms`, `350 ms`.
- [ ] Giải thích được mục 11 (điểm dễ nhầm) mà không cần xem tài liệu.
- [ ] Biết chạy 2 demo loopback: `runLoopbackDualRelayFailoverDemo`, `runLoopbackFolderResumeDemo`.
- [ ] Biết chỉ đúng file/hàm cho các mốc: `connectRelay`, `CrocSocket.connect`, `sendFiles`, `receiveFiles`, `DataReceiver`, `sendEnhancedTransfer`, `receiveEnhancedTransfer`, `DualRelayScheduler`, `computeResumePlan`, `openEnhancedChannels`, `protocolEventBus`.

---

## 13. Tài liệu tham khảo nhanh

| Chủ đề | Xem ở |
|---|---|
| Bản đồ luồng + evidence từng dòng | `docs/BIG_PICTURE_VI.md` |
| Vì sao chọn React/TS, 2 chế độ, bridge, Enhanced handshake, Android | `docs/adr/0001…0005` |
| Thuật ngữ EN/VI | `GLOSSARY.md` |
| Giải thích tiếng Việt của tác giả | `src/data/learn-guide.ts` |
| Code Standard | `src/protocol/croc/` |
| Code Enhanced | `src/protocol/enhanced/` |
| Event bus | `src/protocol/event-bus.ts` |
| Bridge + lab server | `server.ts`, `server/` |
| Relay profile + bridge config | `src/lib/relay-manager.ts`, `bridge-origin.ts`, `bridge-client.ts` |
| Android native | `native/android/CrocDirectTcpBridge.java`, `src/protocol/croc/native-tcp.ts` |
