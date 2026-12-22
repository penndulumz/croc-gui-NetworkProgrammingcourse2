# CrocFlow

[English](README.md) | [Tiếng Việt](README_VI.md)

CrocFlow là ứng dụng truyền tệp, thư mục và văn bản mã hóa đầu cuối đa nền tảng được xây dựng bằng React 19, TypeScript và Node.js. Ứng dụng triển khai bộ giao thức Croc v11 tương thích dây với công cụ dòng lệnh Go `croc` CLI và `getcroc.com`, đồng thời cung cấp Chế độ Nâng cao với thỏa thuận khóa SPAKE2 P-256, truyền song song hai relay có chuyển lỗi đối xứng và khôi phục dữ liệu theo mã băm SHA-256 trên IndexedDB.

## Điểm Nổi Bật Kỹ Thuật

- **Tương thích giao thức dây Croc v11 bằng TypeScript**: Triển khai bộ đóng khung tiền tố độ dài 8 byte `"croc"` (`0x63726f63`, `MAX_FRAME_SIZE = 64 MiB`), phân mảnh `32 KiB`, nén `DEFLATE` thô (`deflate-raw`), gộp tệp nhỏ và kiểm tra toàn vẹn `XXH64` để giao tiếp trực tiếp với Go `croc` v11 CLI.
- **Mã hóa đầu cuối SPAKE2 (NIST P-256) + AES-256-GCM tại máy khách**: Thực thi SPAKE2 tương thích `pake/v3` (`"p256"`, ngữ cảnh `"peer-transfer"`) ngoài luồng giao diện qua Web Worker (`src/protocol/croc/engine-worker.ts`) và Web Crypto, dẫn xuất khóa theo RFC 5869 HKDF-SHA-256 (`derivePeerKeys` với thẻ xác thực hai chiều `confirmationA`/`confirmationB`) và mã hóa từng khung bằng AES-256-GCM với IV ngẫu nhiên 12 byte.
- **Truyền song song Dual-Relay & chuyển lỗi đối xứng**: `DualRelayScheduler` phân bổ Chunk chẵn (`0, 2, 4…`) qua Relay Alpha và Chunk lẻ (`1, 3, 5…`) qua Relay Beta với cửa sổ gối đầu giới hạn (`MAX_IN_FLIGHT_PER_LANE = 4`, `chunkDelayMs = 0`), thương lượng năng lực (`dualRelayAccepted`), phát lại PAKE bất biến khi bên nhận vào trước, và chuyển hướng đối xứng `triggerAlphaFailover()` / `triggerBetaFailover()` khi đứt kết nối, nhận `lane-down` hoặc phát hiện nghẽn.
- **Khôi phục phiên truyền theo SHA-256 trên IndexedDB**: `buildFolderManifest` tính mã băm SHA-256 cho từng Chunk (mặc định `64 KiB`; tùy chọn `16 KB` / `64 KB` / `256 KB`) và toàn bộ tệp, lưu các Chunk đã xác thực vào IndexedDB (`crocflow-resume-db`) để `computeResumePlan` bỏ qua phần dữ liệu đã nhận khi kết nối lại.
- **Máy Chủ Cầu Nối WebSocket-TCP chống SSRF**: `server.ts` và `server/bridge-allowlist.ts` chuyển tiếp khung WebSocket (`/ws`) sang các Croc TCP Relay trong danh sách cho phép chỉ thông qua chỉ số nguyên, chặn toàn bộ dải địa chỉ riêng tư, loopback, CGNAT, link-local và metadata đám mây, đồng thời vận hành `LocalDualRelayNode` trong bộ nhớ tại `/ws-dual`.
- **Đóng gói đa nền tảng từ một mã nguồn**: Triển khai thành Vite PWA, ứng dụng Electron Desktop (`packaging/desktop/`) kèm Bridge Server đóng gói sẵn bằng `esbuild`, và Capacitor Android APK (`native/android/CrocDirectTcpBridge.java`) mở socket TCP trực tiếp tới Croc Relay công cộng và tới Custom Relay mà người dùng đã lưu trên thiết bị.

## So Sánh Hai Chế Độ Truyền

| Thành phần | Chế Độ Chuẩn Croc v11 (Standard Mode) | Chế Độ Nâng Cao CrocFlow (Enhanced Mode) |
| :--- | :--- | :--- |
| Khả năng tương thích | `croc` v11 CLI chính thức và `getcroc.com` | Giữa các ứng dụng CrocFlow với nhau |
| Trao đổi khóa hai đầu | SPAKE2 (NIST P-256) + HKDF-SHA-256 (`confirmationA` / `confirmationB`) | SPAKE2 (NIST P-256) + HKDF-SHA-256 (`confirmationA` / `confirmationB`) |
| Mã hóa dữ liệu | AES-256-GCM (IV ngẫu nhiên 12 byte), nén `DEFLATE` thô | AES-256-GCM (IV ngẫu nhiên 12 byte cho mỗi thông điệp) |
| Phân mảnh & toàn vẹn | Chunk `32 KiB`, mã băm `XXH64` toàn tệp, gộp tệp nhỏ | Chunk mặc định `64 KiB` (`16 KB` / `64 KB` / `256 KB`), `SHA-256` từng Chunk & toàn tệp |
| Thư mục & khôi phục | Đóng gói theo khung Croc v11 | `FolderManifest` phân cấp + `ResumeCache` trên IndexedDB (`crocflow-resume-db`) |
| Định tuyến Relay | Một Relay Node thống nhất: mục đầu tiên của danh sách cấu hình (`1.getcroc.com:9009`, cùng host với mặc định của CLI) hoặc Relay Hint trong liên kết chia sẻ | Đơn kênh hoặc Dual-Relay (`alphaIdx`, `(alphaIdx + 1) % N` hoặc `/ws-dual`) + failover đối xứng |
| Chẩn đoán | Bảng Soi Giao Thức (bắt tay, tiến độ truyền) | Bảng Soi Giao Thức (mốc PAKE, số Chunk Alpha/Beta, RTT đo thực tế, trạng thái failover) |

## Kiến Trúc Hệ Thống

```text
+-----------------------------------------------------------------------------+
|                  Ứng Dụng CrocFlow (React 19 + TypeScript)                  |
|  Chế độ Chuẩn:    src/protocol/croc/* (Web Worker engine-worker.ts)         |
|  Chế độ Nâng cao: src/protocol/enhanced/* (DualRelayScheduler, ResumeCache) |
+-------------------+-----------------------------------+---------------------+
                    | WebSocket /ws                     | WebSocket /ws-dual
                    v                                   v
+-----------------------------------------------------------------------------+
|                   Máy Chủ Cầu Nối Node.js (server.ts)                       |
|  /ws                  Cầu nối WS-TCP theo allowlist (bridge-allowlist.ts)   |
|  /ws-dual             LocalDualRelayNode trong bộ nhớ (kênh Alpha & Beta)   |
|  /api/relays/status   Danh sách relay công cộng & bộ đếm kênh Alpha/Beta    |
|  /api/relays/ping     Đo TCP RTT (công cộng) & đo vòng lặp (alpha/beta)     |
|  /api/runtime-config  Cấu hình JSON runtime (+ /config.js)                  |
|  /healthz             Điểm kiểm tra trạng thái dạng văn bản thuần           |
+-------------------+---------------------------------------------------------+
                    | TCP thuần (cổng 9009-9017)
                    ^
                    |  (Android APK bỏ qua /ws nhờ CrocDirectTcpBridge.java, trừ relay nhúng của LAN Host)
                    v
+-----------------------------------------------------------------------------+
|            Cụm Relay Croc Công Cộng (1.getcroc.com .. 4.getcroc.com)        |
|            Tương thích giao thức dây với Go croc CLI & getcroc.com          |
+-----------------------------------------------------------------------------+
```

- **Public Croc Relays**: Web/PWA và Electron Desktop kết nối qua `/ws` trên Bridge Server; Android APK sử dụng `CrocDirectTcpBridge.java` để mở kết nối TCP thuần trực tiếp tới `1.getcroc.com`–`4.getcroc.com` qua các cổng `9009–9017`, cùng mọi Custom Relay người dùng đã lưu trên thiết bị đó. Chế độ Chuẩn luôn dùng Relay đầu tiên trong danh sách cấu hình (hoặc Relay Hint trong liên kết chia sẻ) để cả hai bên — kể cả `croc` CLI chưa cấu hình trên `croc.schollz.com:9009` — gặp nhau trong cùng một phòng. Ở Chế độ Nâng cao, Dual-Relay ghép cặp chỉ số relay xác định `(alphaIndex, (alphaIndex + 1) % N)` (tự thu gọn về một kênh Alpha nếu có ít hơn hai relay).
- **Local Dual-Relay Lab**: Định tuyến Chế độ Nâng cao qua `/ws-dual` vào hai phòng tách biệt trong bộ nhớ (`alpha` và `beta`) thuộc `LocalDualRelayNode` (`server/local-dual-relay.ts`) để kiểm thử truyền hai kênh và chuyển lỗi trên mạng nội bộ hoặc khi ngoại tuyến.
- **LAN Host ngoại tuyến**: Một máy desktop phục vụ ứng dụng qua HTTPS trong mạng LAN với chứng chỉ tự ký sinh tự động, công bố địa chỉ tham gia dạng QR / `https://<ip>:<port>`, và chạy relay Croc nhúng, nên cả Chế độ Chuẩn lẫn Chế độ Nâng cao đều truyền được giữa các thiết bị gần nhau mà không cần Internet. Android có thể làm máy chủ cho API bridge/relay ở Chế độ Nâng cao (điện thoại là máy chủ, thiết bị khác là bên tham gia). Xem ADR 0006, 0007 và 0008.

## Mô Hình Bảo Mật

- **Relay không đọc được dữ liệu & Thỏa thuận khóa PAKE**: Codephrase không bao giờ đi qua mạng. Cả Chế độ Chuẩn và Chế độ Nâng cao đều tạo bí mật chung qua SPAKE2 trên đường cong NIST P-256 (`purpose = "peer-transfer"`), gắn ngữ cảnh phiên và salt ngẫu nhiên 32 byte bằng RFC 5869 HKDF-SHA-256 (`croc/spake2/channel/v2`), đối chiếu thẻ HMAC-SHA-256 hai chiều (`confirmationA`, `confirmationB`) và mã hóa luồng bằng AES-256-GCM. Xác thực phòng trên relay công cộng ở Chế độ Chuẩn dùng PAKE đường cong `siec` + `PBKDF2-SHA-256`; Chế độ Nâng cao dùng định danh phòng băm `cf-<sha256>`.
- **Chống SSRF trên Máy Chủ Cầu Nối (`server/bridge-allowlist.ts`)**: `/ws` và `/api/relays/ping` chỉ nhận chỉ số nguyên của relay đã cấu hình và cổng hợp lệ (`9009–9017`, mặc định `1.getcroc.com`–`4.getcroc.com`). Hàm `isPrivateOrLoopbackHost()` chặn `localhost`, `.local`, `.internal`, `127.0.0.0/8`, dải riêng RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), CGNAT (`100.64.0.0/10`), link-local/metadata đám mây (`169.254.0.0/16`), và IPv6 ULA/link-local (`fc00::/7`, `fe80::/10`). Relay riêng/LAN chỉ dùng được khi operator khai báo rõ trong `CROC_PRIVATE_RELAY_HOSTS`; nếu cấu hình tường minh không còn host hợp lệ, máy chủ báo lỗi cấu hình thay vì âm thầm quay về cụm công cộng. CORS cho `/healthz` và `/api/*` giới hạn theo origin của Capacitor WebView.
- **Chống leo thư mục (`src/protocol/enhanced/manifest.ts`)**: `sanitizeRelativePath()` chuẩn hóa dấu phân cách và chặn `..`, đường dẫn bắt đầu bằng `/`, ký tự ổ đĩa Windows (`C:`) và ký tự điều khiển ASCII (CWE-22).
- **Mật Mã Nhóm Xoay Vòng Hàng Tháng (`src/lib/group-passphrase.ts`)**: `deriveMonthlyGroupCode()` sử dụng Web Crypto HKDF-SHA-256 với salt theo chu kỳ UTC `crocflow-group-v1:YYYY-MM` và info `"monthly-rotating-codephrase"` để dẫn xuất cụm 3 từ EFF kèm dấu vân tay kiểm chứng 4 byte hex.

## Nền Tảng Triển Khai & Khởi Chạy Nhanh

Yêu cầu: Node.js 20 LTS hoặc 22 LTS và npm.

```bash
git clone https://github.com/<org>/croc-gui-networkprogrammingcourse.git
cd croc-gui-networkprogrammingcourse
npm install
npm run dev
```

Lệnh `npm run dev` khởi chạy `tsx server.ts` tại `0.0.0.0:3000` tích hợp Vite dev middleware (`http://localhost:3000` trên máy cục bộ). Dev server dùng HTTP thuần, nên trình duyệt trên thiết bị khác mở `http://<lan-ip>:3000` **không** phải secure context và quá trình truyền sẽ từ chối khởi chạy (không có Web Crypto). Muốn truyền trong LAN, hãy bật LAN Host HTTPS (`CROCFLOW_LAN_HOST=1`, hoặc nút bật trên desktop) rồi mở địa chỉ tham gia `https://<ip>:<port>`.

```bash
npm run lint   # Kiểm tra kiểu TypeScript (tsc --noEmit)
npm test       # Chạy kiểm thử đơn vị và tích hợp (tsx --test "src/**/*.test.ts" "server/**/*.test.ts")
npm run build  # Build bản tĩnh frontend + PWA service worker vào dist/ (vite build)
npm start      # Chạy máy chủ production (NODE_ENV=production tsx server.ts)
```

| Nền tảng | Vị trí / Lệnh thực thi | Chi tiết |
| :--- | :--- | :--- |
| **Web PWA** | `npm run build && npm start` | Bản đóng gói Vite + `vite-plugin-pwa` (Workbox) do `server.ts` phục vụ. |
| **Desktop (Electron)** | `packaging/desktop/` (`npm run bundle:server`, `npm start`, `dist:win`, `dist:mac`, `dist:linux`) | Đóng gói `server.ts` thành `server.mjs` qua `esbuild` cùng `dist/`, chạy Bridge Server cục bộ trên loopback. |
| **Android APK (Capacitor)** | `capacitor.config.ts`, `scripts/prepare-android-native.mjs`, `native/android/CrocDirectTcpBridge.java`, `native/android/CrocLanHostServer.java` | Chạy `npm run build`, khởi tạo Capacitor (`npx cap add android`), chạy `node scripts/prepare-android-native.mjs` để gắn bridge TCP trực tiếp và LAN Host server vào `MainActivity.java`, sau đó chạy `npx cap sync android`. |
| **CI/CD** | `.github/workflows/build-releases.yml` | Tự động chạy `npm run lint`, kiểm thử, `npm run build`, đóng gói Android debug APK bằng Capacitor và build Electron (Windows, macOS, Linux). |

## Cấu Trúc Dự Án & Tài Liệu Kiến Trúc

```text
├── server.ts                  # Máy chủ Express + WebSocket hợp nhất (/ws, /ws-dual, /api/*, /healthz)
├── server/
│   ├── bridge-allowlist.ts    # Bộ lọc chống SSRF, allowlist host/port và đọc cấu hình env
│   ├── croc-relay.ts          # Relay Croc nhúng dùng bởi LAN Host
│   ├── lan-host.ts            # Listener HTTPS của LAN Host, chứng chỉ, địa chỉ tham gia
│   └── local-dual-relay.ts    # LocalDualRelayNode trong bộ nhớ phục vụ /ws-dual
├── src/
│   ├── protocol/croc/         # Client tương thích Croc v11, Web Worker, SPAKE2, XXH64, DEFLATE
│   ├── protocol/enhanced/     # Enhanced client, DualRelayScheduler, FolderManifest, IndexedDB ResumeCache
│   ├── components/            # Giao diện React 19 (Gửi, Nhận, Relay, Lịch sử/Nhóm, Tài liệu, Bảng Soi)
│   ├── hooks/                 # Nhận diện trạng thái cài đặt PWA
│   └── lib/                   # Đa ngôn ngữ (EN/VI), tính chỉ số, đóng gói ZIP, mật mã nhóm HKDF, quản lý relay
├── packaging/desktop/         # Vỏ Electron và script đóng gói server bằng esbuild
├── native/android/            # Bridge TCP trực tiếp và LAN Host server thuần JDK cho Android
├── scripts/                   # Script sinh bộ icon đa nền tảng và tích hợp native Android
├── public/                    # Bộ icon SVG/PNG và tài nguyên PWA
├── GLOSSARY.md                # Bảng thuật ngữ chuẩn hóa song ngữ Anh - Việt
└── docs/adr/                  # Hồ sơ quyết định kiến trúc (ADR 0001–0009)
```

Tài liệu thuật ngữ và quyết định kiến trúc (ADR):

- [Bảng Thuật Ngữ Dự Án (GLOSSARY.md)](GLOSSARY.md)
- [ADR 0001: Chọn React + TypeScript hợp nhất thay cho Fyne](docs/adr/0001-unified-react-ts-codebase-over-fyne.md)
- [ADR 0002: Tách biệt Chế Độ Chuẩn và Chế Độ Nâng Cao](docs/adr/0002-dual-mode-interop-and-enhanced-protocol.md)
- [ADR 0003: Máy Chủ Cầu Nối Node.js hợp nhất và Phòng Lab 2 Relay cục bộ](docs/adr/0003-embedded-bridge-and-local-dual-relay.md)
- [ADR 0004: Truyền Tải Dual-Relay Theo Hồ Sơ Relay và Bắt Tay Ổn Định](docs/adr/0004-enhanced-dual-relay-transport-and-handshake.md)
- [ADR 0005: Kết Nối Android Trực Tiếp tới Croc Relay Công Cộng](docs/adr/0005-android-direct-public-relay-transport.md)
- [ADR 0006: LAN Host qua Listener HTTPS với Chứng Chỉ Tự Ký](docs/adr/0006-lan-host-https-listener.md)
- [ADR 0007: Relay Croc Nhúng cho Chế Độ Chuẩn trên LAN Host](docs/adr/0007-embedded-croc-wire-relay.md)
- [ADR 0008: LAN Host trên Android với Server HTTPS và WebSocket thuần JDK](docs/adr/0008-android-lan-host-plain-jdk-server.md)
- [ADR 0009: Chính Sách SSRF và Relay Riêng](docs/adr/0009-ssrf-private-relay-policy.md)
- [Runbook nghiệm thu tương thích Chế độ Chuẩn](docs/standard-mode-interop-runbook.md)
