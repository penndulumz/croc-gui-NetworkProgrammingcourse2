# CrocFlow Domain Glossary / Thuật Ngữ Nghiệp Vụ

Canonical domain vocabulary for CrocFlow, a cross-platform end-to-end encrypted file transfer system interoperable with the Croc ecosystem and extended for computer networking education and high-reliability data exchange.

Bảng thuật ngữ chuẩn hóa cho CrocFlow, hệ thống truyền tệp mã hóa đầu cuối đa nền tảng tương thích với hệ sinh thái Croc và mở rộng cho nghiên cứu, đào tạo mạng máy tính.

---

## 1. Core Transfer Concepts / Khái Niệm Truyền Tệp Cốt Lõi

### Transfer Session (Phiên Truyền)
- **EN**: A single active or completed exchange of files, a folder, or direct text between a sender and one or more receivers.
- **VI**: Một phiên trao đổi dữ liệu đang diễn ra hoặc đã hoàn tất (gửi tệp, thư mục hoặc văn bản) giữa bên gửi và một hoặc nhiều bên nhận.
- _Avoid / Tránh_: Job, task, upload job, tiến trình gửi

### Codephrase (Mã Bí Mật)
- **EN**: A human-readable secret phrase (typically three or four EFF words) used both to derive the relay room identifier and to authenticate the end-to-end encryption key via PAKE.
- **VI**: Cụm từ bí mật dễ đọc (thường gồm 3 hoặc 4 từ chuẩn EFF) dùng để vừa tính toán định danh phòng trên Relay, vừa xác thực khóa mã hóa đầu cuối qua PAKE.
- _Avoid / Tránh_: PIN, invite link, room key, mã phòng, password

### Standard Mode (Chế Độ Chuẩn Croc v11)
- **EN**: The wire-compatible Croc v11 transfer mode that interoperates byte-for-byte with the official `croc` CLI and `getcroc.com` web client.
- **VI**: Chế độ truyền tương thích byte-for-byte với giao thức dây Croc v11 chính thức của `croc` CLI và web client `getcroc.com`.
- _Avoid / Tránh_: Legacy mode, basic mode, CLI mode, chế độ cũ

### Enhanced Mode (Chế Độ Nâng Cao CrocFlow)
- **EN**: The CrocFlow app-to-app transfer mode that adds application-layer folder manifests, per-chunk SHA-256 resume, and optional dual-relay delivery without altering Standard Mode compatibility.
- **VI**: Chế độ truyền chuyên dụng giữa các ứng dụng CrocFlow, bổ sung bản kê thư mục tầng ứng dụng, cơ chế resume từng chunk bằng SHA-256 và truyền song song 2 relay.
- _Avoid / Tránh_: Pro mode, custom mode, experimental mode, chế độ thử nghiệm

### Folder Manifest (Bản Kê Thư Mục)
- **EN**: An application-layer descriptor listing every file's sanitized relative path, byte size, chunk size, total chunk count, and per-chunk SHA-256 digests for a folder transfer.
- **VI**: Bản mô tả tầng ứng dụng liệt kê đường dẫn tương đối an toàn, kích thước byte, kích thước chunk, tổng số chunk và mã băm SHA-256 của từng chunk trong thư mục.
- _Avoid / Tránh_: File index, directory list, metadata blob, danh sách tệp

### Chunk (Mảnh Dữ Liệu)
- **EN**: A fixed-index slice of a file's bytes transferred, verified, and cached independently to support resume and multi-relay splitting.
- **VI**: Một lát cắt dữ liệu có chỉ số cố định của tệp, được truyền tải, kiểm tra tính toàn vẹn và lưu bộ nhớ đệm độc lập phục vụ resume và chia tải đa relay.
- _Avoid / Tránh_: Packet, segment, block, gói tin, đoạn

### Resume Cache (Bộ Nhớ Đệm Khôi Phục)
- **EN**: Client-side persistent storage holding verified received chunks keyed by manifest identity, relative path, and chunk index so interrupted transfers continue without re-downloading completed data.
- **VI**: Bộ lưu trữ bền vững phía máy khách (IndexedDB) lưu các chunk đã kiểm tra tính toàn vẹn theo ID manifest, đường dẫn và chỉ số chunk để tiếp tục tải khi mất mạng.
- _Avoid / Tránh_: Temp storage, draft store, offline buffer, bộ nhớ tạm

---

## 2. Network & Relay Concepts / Khái Niệm Mạng & Relay

### Bridge Server (Máy Chủ Cầu Nối)
- **EN**: The server component that forwards opaque encrypted binary streams between browser WebSocket connections and allowlisted Croc TCP relays while defending against SSRF.
- **VI**: Thành phần máy chủ chuyển tiếp luồng nhị phân mã hóa giữa kết nối WebSocket của trình duyệt và cổng TCP của Croc Relay, đồng thời phòng chống tấn công SSRF.
- _Avoid / Tránh_: Proxy server, gateway daemon, backend relay, cổng trung gian

### Relay Node (Nút Chuyển Tiếp)
- **EN**: An addressable intermediary server (public Croc relay, embedded local lab relay, or custom relay) that pairs peers inside a room without inspecting encrypted payloads.
- **VI**: Máy chủ trung gian có địa chỉ định tuyến (relay công cộng, relay lab cục bộ hoặc relay tự dựng) ghép cặp hai máy trong cùng một phòng mà không đọc nội dung mã hóa.
- _Avoid / Tránh_: Broker, hub, mirror, máy chủ proxy

### Relay Profile (Hồ Sơ Relay)
- **EN**: The active routing selection (`Public Croc Relays`, `Local Dual-Relay Lab`, or `LAN Host`) governing whether both Standard Mode and Enhanced Mode traverse the Bridge Server to public Croc relays, the embedded local dual-relay lab, or the LAN Host's embedded relay.
- **VI**: Cấu hình định tuyến đang chọn (`Public Croc Relays`, `Local Dual-Relay Lab` hoặc `LAN Host`) quyết định cả Chế độ Chuẩn và Chế độ Nâng cao đi qua Bridge Server tới cụm Croc công cộng, phòng lab 2 relay cục bộ hay relay nhúng của LAN Host.
- _Avoid / Tránh_: Network mode, server preset, transport profile, chế độ mạng

### Relay Hint (Gợi Ý Relay)
- **EN**: The Relay Node a Transfer Session is explicitly pinned to by its share link or QR code. It carries the relay host, port, and optional password so both peers use the same Relay Node without syncing relay lists; an empty hint keeps the public pool default.
- **VI**: Relay Node mà Phiên Truyền được ghim rõ ràng qua liên kết chia sẻ hoặc mã QR. Gợi ý mang theo host, port và mật khẩu tùy chọn để hai bên dùng cùng một Relay Node mà không cần đồng bộ danh sách relay; gợi ý rỗng giữ mặc định là cụm relay công cộng.
- _Avoid / Tránh_: Relay override, selected relay, relay URL, relay mặc định

### Custom Relay (Relay Tự Dựng)
- **EN**: A Relay Node the user self-hosts and saves on the device (name, host, port, password), selectable per transfer. It is dialled only when the Bridge Server lists its host (the private/LAN opt-in) or, on Android, when the device saved it in the native allowlist; a host supplied only by a share link stays rejected.
- **VI**: Relay Node do người dùng tự dựng và lưu trên thiết bị (tên, host, port, mật khẩu), có thể chọn cho từng phiên truyền. Chỉ được kết nối khi Bridge Server khai báo host đó (opt-in cho LAN/nội bộ) hoặc, trên Android, khi thiết bị đã lưu nó trong allowlist native; host chỉ đến từ liên kết chia sẻ vẫn bị từ chối.
- _Avoid / Tránh_: Public relay, external relay, relay tùy chỉnh, relay công cộng

### LAN Host (Máy Chủ LAN)
- **EN**: A CrocFlow instance that serves the web app and its WebSocket endpoints over HTTPS on the local network so peers on the same Wi-Fi can join it directly and transfer without Internet access. While active it also runs an embedded Croc-wire relay for Standard Mode and advertises it as the only Relay Node. The host reports a join address (QR plus typeable `https://<ip>:<port>`); joining clients are read-only and cannot start or stop the host. On Android the host is a plain-JDK HTTPS/WebSocket server inside the APK that serves the bridge/relay API only (Enhanced Mode); the phone is the host and other devices are the peers.
- **VI**: Một phiên bản CrocFlow phát ứng dụng web và các endpoint WebSocket qua HTTPS trong mạng LAN để các thiết bị cùng Wi-Fi kết nối trực tiếp và truyền tệp mà không cần Internet. Khi hoạt động, máy chủ cũng chạy relay Croc nhúng cho Chế độ Chuẩn và công bố nó là Relay Node duy nhất. Máy chủ công bố địa chỉ tham gia (mã QR kèm địa chỉ `https://<ip>:<port>` gõ được); thiết bị tham gia chỉ đọc trạng thái, không thể bật/tắt máy chủ. Trên Android, máy chủ là một server HTTPS/WebSocket thuần JDK nằm trong APK, chỉ phục vụ API bridge/relay (Chế độ Nâng cao); điện thoại là máy chủ còn các thiết bị khác là bên tham gia.
- _Avoid / Tránh_: Hotspot server, local server, master node, máy chủ chính

### LAN Transport (Giao Thức Truyền LAN)
- **EN**: The HTTPS/WebSocket path a joining client uses to reach a LAN Host, including the self-signed certificate that makes the page a secure context so Web Crypto works, and the Origin-checked WebSocket upgrade that keeps the host from becoming an open proxy.
- **VI**: Đường truyền HTTPS/WebSocket mà thiết bị tham gia dùng để tới LAN Host, bao gồm chứng chỉ tự ký giúp trang trở thành secure context để Web Crypto hoạt động, và bước nâng cấp WebSocket có kiểm tra Origin để máy chủ không trở thành proxy mở.
- _Avoid / Tránh_: Offline mode, direct mode, localhost tunnel, chế độ ngoại tuyến

### Embedded Croc Relay (Relay Croc Nhúng)
- **EN**: The Croc-wire-compatible TCP relay the LAN Host runs on loopback while it is active. It performs Croc relay admission (PAKE, PBKDF2 password check, banner and data-port list), pairs peers 1:1 in rooms, sends `[1]` keepalives, and then pipes raw bytes. The Bridge Server resolves Standard Mode relay index 0 to it only on the control/data ports it actually bound.
- **VI**: Relay TCP tương thích Croc-wire do LAN Host chạy trên loopback khi hoạt động. Relay thực hiện admission của Croc (PAKE, kiểm tra mật khẩu bằng PBKDF2, banner kèm danh sách cổng dữ liệu), ghép cặp 1:1 trong phòng, gửi keepalive `[1]`, rồi chuyển tiếp byte thô. Bridge Server chỉ phân giải relay index 0 của Chế độ Chuẩn tới relay này trên đúng các cổng điều khiển/dữ liệu mà nó đã mở.
- _Avoid / Tránh_: Local relay proxy, fake relay, relay giả, proxy loopback

### Dual-Relay Transfer (Truyền Song Song 2 Relay)
- **EN**: An Enhanced Mode delivery strategy that streams even-indexed chunks (`0, 2, 4...`) over Relay Alpha and odd-indexed chunks (`1, 3, 5...`) over Relay Beta concurrently.
- **VI**: Chiến lược truyền dữ liệu trong Chế độ Nâng cao chia đồng thời các chunk chẵn qua Relay Alpha và chunk lẻ qua Relay Beta.
- _Avoid / Tránh_: Split transfer, load-balanced transfer, multi-server upload, chia file tải lên

### Failover (Chuyển Lỗi Tự Động)
- **EN**: The automatic rerouting of remaining in-flight or pending chunks from a disconnected Relay Node to the surviving Relay Node during a Dual-Relay Transfer.
- **VI**: Cơ chế tự động điều phối các chunk đang truyền hoặc đang chờ từ một Relay bị mất kết nối sang Relay còn hoạt động trong phiên truyền song song 2 Relay.
- _Avoid / Tránh_: Retry, fallback, reconnect, thử lại kết nối

### Protocol Inspector (Bảng Soi Giao Thức)
- **EN**: The real-time diagnostic view that surfaces live PAKE handshake milestones, per-chunk relay assignment, and measured throughput emitted by the active transfer engine.
- **VI**: Bảng chẩn đoán trực tiếp hiển thị các mốc bắt tay PAKE, trạng thái gán chunk theo relay và tốc độ truyền thực tế do engine phát ra.
- _Avoid / Tránh_: Debug console, network log, telemetry panel, bảng điều khiển lỗi

---

## 3. Collaboration & Identity Concepts / Khái Niệm Nhận Diện & Nhóm

### Device Alias (Tên Định Danh Thiết Bị)
- **EN**: A user-chosen friendly name identifying the current phone or desktop inside transfer history and peer address books.
- **VI**: Tên thân thiện do người dùng đặt để nhận diện điện thoại hoặc máy tính trong nhật ký truyền và danh bạ thiết bị quen thuộc.
- _Avoid / Tránh_: Hostname, username, profile name, tên người dùng

### Group Passphrase (Mật Mã Nhóm Xoay Vòng)
- **EN**: A shared team secret that automatically derives a time-scoped room and encryption secret bound to a calendar rotation cycle (such as `YYYY-MM`).
- **VI**: Khóa bí mật chung của nhóm tự động dẫn xuất mã phòng và khóa mã hóa theo chu kỳ lịch (ví dụ hàng tháng `YYYY-MM`) mà không cần gửi lại mật mã mỗi ngày.
- _Avoid / Tránh_: Static password, team key, persistent code, mật khẩu vĩnh viễn
