/**
 * learn-guide.ts — Nội dung tĩnh (song ngữ Việt/Anh) cho mục "Tìm hiểu & Cài đặt".
 *
 * Mục đích:
 * - Chứa toàn bộ văn bản giải thích giao thức (Relay/NAT, PAKE & AES, Dual-Relay & Resume,
 *   Bridge an toàn & CLI) dưới dạng dữ liệu có kiểu (LearnGuideContent), tách khỏi component UI.
 * - Mỗi ngôn ngữ có một bản nội dung riêng (VI_CONTENT / EN_CONTENT) cùng schema.
 * - getLearnGuide(locale) chọn bản theo locale, mặc định tiếng Việt.
 *
 * Lưu ý: Nội dung chuỗi là dữ liệu hiển thị — không sửa trong file này khi không có yêu cầu
 * thay đổi nội dung; chỉ cập nhật khi tài liệu/UI LearnGuide thực sự thay đổi.
 */

import type { Locale } from "../lib/i18n";

/** Danh sách ID các phần lớn của trang hướng dẫn (dùng cho điều hướng/neo). */
export type LearnSectionId =
  | "relay-nat"
  | "pake-crypto"
  | "dual-relay-resume"
  | "bridge-and-cli";

/** Một nút trong sơ đồ luồng kết nối (ví dụ: máy gửi -> Bridge -> Relay -> máy nhận). */
export interface LearnFlowNode {
  id: string;
  label: string;
  sublabel: string;
  role: "peer" | "bridge" | "relay";
}

/** Một bước trong stepper 4 bước bắt tay mật mã (phòng, PAKE, HKDF, khoá AES-GCM). */
export interface HandshakeStep {
  step: number;
  id: "room" | "pake" | "hkdf" | "lockbox";
  title: string;
  analogy: string;
  wireDetail: string;
  packetSample: string;
}

/** Một dòng trong bảng so sánh Chế độ Chuẩn (Croc v11) và Chế độ Nâng cao (CrocFlow). */
export interface ComparisonRow {
  feature: string;
  standard: string;
  enhanced: string;
}

/** Một mẫu chunk (0–7) cho phần mô phỏng Dual-Relay và Resume trong Learn Guide. */
export interface CourierChunkSample {
  index: number;
  parity: "even" | "odd";
  normalLane: "alpha" | "beta";
  failoverLane: "alpha" | "beta";
  failoverStatus: "delivered-alpha" | "delivered-beta" | "rerouted-beta";
  resumeStatus: "cached" | "downloaded";
}

/** Một đoạn lệnh mẫu để tương tác với croc CLI chính thức. */
export interface CliSnippet {
  id: string;
  label: string;
  command: string;
  note: string;
}

/** Một mục hướng dẫn cài đặt/chạy theo nền tảng (PWA, CLI, local server, Android, Desktop). */
export interface PlatformGuideItem {
  id: "pwa" | "cli" | "local-server" | "android" | "desktop";
  title: string;
  summary: string;
  detail: string;
  command?: string;
}

/** Schema đầy đủ cho nội dung trang Learn Guide của một ngôn ngữ. */
export interface LearnGuideContent {
  heroTitle: string;
  heroSubtitle: string;
  sections: Array<{
    id: LearnSectionId;
    title: string;
    shortLabel: string;
  }>;
  relayNat: {
    title: string;
    analogyTitle: string;
    analogyBody: string;
    technicalNote: string;
    flowTitle: string;
    flowNodes: LearnFlowNode[];
    codeSplitTitle: string;
    codeSplitExample: string;
    codeSplitStandard: string;
    codeSplitEnhanced: string;
  };
  pakeCrypto: {
    title: string;
    analogyTitle: string;
    analogyBody: string;
    stepperTitle: string;
    steps: HandshakeStep[];
    compareTitle: string;
    compareHeaders: {
      feature: string;
      standard: string;
      enhanced: string;
    };
    compareRows: ComparisonRow[];
  };
  dualRelayResume: {
    title: string;
    analogyTitle: string;
    analogyBody: string;
    rules: string[];
    visualTitle: string;
    visualModes: {
      normal: string;
      failover: string;
      resume: string;
    };
    visualLegend: {
      alpha: string;
      beta: string;
      rerouted: string;
      cached: string;
      downloaded: string;
    };
    samples: CourierChunkSample[];
    labCalloutTitle: string;
    labCalloutBody: string;
  };
  bridgeAndCli: {
    title: string;
    bridgeTitle: string;
    bridgeBody: string;
    ssrfRuleTitle: string;
    ssrfAllowed: string;
    ssrfBlocked: string;
    groupTitle: string;
    groupBody: string;
    groupFormula: string;
    platformsTitle: string;
    platforms: PlatformGuideItem[];
    cliTitle: string;
    cliSnippets: CliSnippet[];
  };
}

// ============================================================================
// NỘI DUNG TIẾNG VIỆT (mặc định) — bản dịch đầy đủ của LearnGuideContent.
// Các khối: sections (4 phần), relayNat, pakeCrypto, dualRelayResume, bridgeAndCli.
// ============================================================================
const VI_CONTENT: LearnGuideContent = {
  heroTitle: "Tìm hiểu & Cài đặt CrocFlow",
  heroSubtitle:
    "Giải thích cách truyền tệp mã hóa đầu cuối bằng hình ảnh gần gũi, đúng từng chi tiết trong mã nguồn.",
  sections: [
    { id: "relay-nat", title: "1. Vì sao cần Relay?", shortLabel: "Relay & NAT" },
    {
      id: "pake-crypto",
      title: "2. Bắt tay không lộ mật khẩu",
      shortLabel: "PAKE & AES",
    },
    {
      id: "dual-relay-resume",
      title: "3. Hai người đưa thư & Đánh dấu trang",
      shortLabel: "2 Relay & Resume",
    },
    {
      id: "bridge-and-cli",
      title: "4. Cầu nối an toàn, Mã nhóm & Cài đặt",
      shortLabel: "Bridge & CLI",
    },
  ],
  relayNat: {
    title: "1. Vì sao hai máy không gửi thẳng cho nhau mà cần Relay?",
    analogyTitle: "Ví dụ: Chung cư có bảo vệ (NAT)",
    analogyBody:
      "Router Wi-Fi ở nhà hoặc trường học cấp cho điện thoại và laptop một địa chỉ nội bộ như 192.168.1.5. Địa chỉ này giống số phòng trong một khu chung cư: người ở khu khác không thể tự đi thẳng vào gõ cửa vì tường lửa và NAT chặn lại. Giải pháp là cả hai cùng đi ra một bưu điện công cộng ở ngoài Internet gọi là Relay Node, gặp nhau đúng ô hòm thư (Room) rồi chuyển gói hàng qua đó.",
    technicalNote:
      "Cụm mã bí mật (Codephrase) mặc định gồm 3 từ ngẫu nhiên lấy từ danh sách 1.296 từ EFF. Cả hai máy tự tính ra cùng một tên phòng mà không cần máy chủ trung tâm xếp lịch.",
    flowTitle: "Đường đi của kết nối qua Bưu điện Relay",
    flowNodes: [
      {
        id: "sender",
        label: "Máy gửi (Trình duyệt / APK)",
        sublabel: "IP nội bộ sau NAT (ví dụ 192.168.1.5)",
        role: "peer",
      },
      {
        id: "bridge",
        label: "Bridge Server (/ws)",
        sublabel: "Đổi WebSocket sang TCP (Web/Desktop; APK gọi TCP thẳng)",
        role: "bridge",
      },
      {
        id: "relay",
        label: "Relay Node (1..4.getcroc.com:9009)",
        sublabel: "Ghép cặp theo mã phòng, không đọc được dữ liệu mã hóa",
        role: "relay",
      },
      {
        id: "receiver",
        label: "Máy nhận (CrocFlow hoặc croc CLI)",
        sublabel: "Chủ động kết nối ra ngoài tới đúng phòng đó",
        role: "peer",
      },
    ],
    codeSplitTitle: "Một Codephrase làm hai việc cùng lúc",
    codeSplitExample: "apple-river-cloud",
    codeSplitStandard:
      "Chế độ Chuẩn (Croc v11): Lấy từ đầu ('apple') + 'croc' băm SHA-256 làm tên phòng; phần còn lại ('river-cloud') làm mật khẩu bắt tay PAKE. Chọn Relay theo SHA-256(mã) % số Relay.",
    codeSplitEnhanced:
      "Chế độ Nâng cao (CrocFlow): Băm SHA-256('crocflow-enhanced-room::apple-river-cloud') lấy tiền tố 'cf-...' làm phòng, và dùng trọn Codephrase làm bí mật PAKE P-256.",
  },
  pakeCrypto: {
    title: "2. Chứng minh biết chung mật khẩu mà không gửi mật khẩu đi",
    analogyTitle: "Ví dụ: Pha màu khóa két sắt (PAKE)",
    analogyBody:
      "Nếu bạn gửi thẳng mật khẩu qua Relay, người nghe lén trên đường truyền có thể đọc trộm. Thay vào đó, hai máy dùng thuật toán PAKE v2 (SPAKE2 trên đường cong NIST P-256): mỗi bên trộn một số bí mật ngẫu nhiên của riêng mình với Codephrase thành một điểm công khai đã che mờ rồi mới gửi qua Relay. Nhờ toán học đường cong elliptic, hai máy có đúng Codephrase sẽ tính ra cùng một khóa chung; kẻ nghe lén không biết số ngẫu nhiên nên không thể dò ra mật khẩu.",
    stepperTitle: "4 bước bắt tay mật mã trong CrocFlow",
    steps: [
      {
        step: 1,
        id: "room",
        title: "Bước 1: Vào chung phòng trên Relay",
        analogy: "Hai người bước tới đúng số quầy hẹn trước ở bưu điện.",
        wireDetail:
          "Chuẩn Croc v11 xác thực phòng Relay bằng PAKE đường cong siec + PBKDF2-SHA-256 (100 vòng) cho mật khẩu relay mặc định 'pass123'. Nâng cao vào thẳng phòng 'cf-...' qua /ws hoặc /ws-dual.",
        packetSample: "room = sha256(selector + 'croc')  |  cf-<20 hex>",
      },
      {
        step: 2,
        id: "pake",
        title: "Bước 2: Trao đổi điểm PAKE P-256 đã che mờ",
        analogy: "Mỗi bên trộn màu bí mật với màu chung rồi gửi mẫu đã trộn.",
        wireDetail:
          "Cả chế độ Chuẩn và Nâng cao đều dùng SPAKE2 (github.com/schollz/pake/v3) trên NIST P-256. Máy nhận gửi điểm X (pake-init), máy gửi tính điểm Y + salt ngẫu nhiên 32 byte rồi gửi lại (pake-reply).",
        packetSample: "SPAKE2 P-256: Receiver X -> Sender -> Y + salt(32B)",
      },
      {
        step: 3,
        id: "hkdf",
        title: "Bước 3: Tạo khóa AES-256 & xác nhận 2 chiều",
        analogy: "Hai bên thử tra chìa xem có mở cùng một ổ khóa hay không.",
        wireDetail:
          "Hàm derivePeerKeys chạy HKDF-SHA-256 (RFC 5869) trên bản ghi bắt tay để sinh 96 byte: 32 byte khóa AES-256-GCM và 2 khóa HMAC-SHA-256 tạo thẻ confirmationA / confirmationB. Sai Codephrase sẽ dừng ngay.",
        packetSample: "HKDF-SHA-256 -> 32B AES Key + confirmationA/B (32B)",
      },
      {
        step: 4,
        id: "lockbox",
        title: "Bước 4: Khóa mọi gói dữ liệu bằng AES-256-GCM",
        analogy: "Mỗi trang sách bỏ vào hộp sắt có ổ khóa riêng trước khi gửi.",
        wireDetail:
          "Mỗi thông điệp điều khiển và từng Chunk dữ liệu đều được mã hóa bằng AES-256-GCM kèm IV ngẫu nhiên 12 byte mới tinh. Relay chỉ thấy các khối byte ngẫu nhiên, không thể giải mã hay sửa trộm.",
        packetSample: "Frame = [IV 12B] + [AES-256-GCM Ciphertext + Tag 16B]",
      },
    ],
    compareTitle: "So sánh Chế độ Chuẩn (Croc v11) và Chế độ Nâng cao (CrocFlow)",
    compareHeaders: {
      feature: "Thành phần",
      standard: "Chuẩn Croc v11",
      enhanced: "Nâng cao CrocFlow",
    },
    compareRows: [
      {
        feature: "Thiết bị tương thích",
        standard: "Tương thích croc CLI chính thức và getcroc.com",
        enhanced: "Giữa các trình duyệt / app CrocFlow với nhau",
      },
      {
        feature: "Trao đổi khóa & Mã hóa",
        standard: "PAKE v2 (SPAKE2 P-256) + HKDF-SHA-256 + AES-256-GCM (IV 12B)",
        enhanced: "PAKE v2 (SPAKE2 P-256) + HKDF-SHA-256 + AES-256-GCM (IV 12B)",
      },
      {
        feature: "Kích thước mỗi mảnh (Chunk)",
        standard: "32 KiB cố định (kèm vị trí byte 64-bit) + nén DEFLATE thô",
        enhanced: "64 KiB mặc định (chọn được 16 / 64 / 256 KiB trong giao diện)",
      },
      {
        feature: "Kiểm tra toàn vẹn",
        standard: "Mã băm XXH64 cho toàn bộ tệp",
        enhanced: "SHA-256 cho từng Chunk và toàn bộ tệp sau khi ghép",
      },
      {
        feature: "Đóng khung & Truyền tải",
        standard: "Header 8 byte ('croc' + độ dài uint32 LE), gom tệp nhỏ (bundle)",
        enhanced: "Folder Manifest chống leo thư mục (..), song song 2 Relay",
      },
      {
        feature: "Khôi phục khi rớt mạng",
        standard: "Yêu cầu lại dải chunk còn thiếu trong phiên đang chạy",
        enhanced: "Lưu Chunk đạt chuẩn SHA-256 vào IndexedDB để resume sau khi mất mạng",
      },
    ],
  },
  dualRelayResume: {
    title: "3. Hai người đưa thư song song & Đánh dấu trang khi mất mạng",
    analogyTitle: "Ví dụ: Chia đôi cuốn sách & Kẹp bookmark",
    analogyBody:
      "Thay vì gửi nguyên tệp lớn một mạch (đứt mạng ở 95% là mất công), Chế độ Nâng cao cắt tệp thành các mảnh đánh số 0, 1, 2, 3... Nếu bật Dual-Relay, người đưa thư Alpha chở các mảnh chẵn (0, 2, 4...), người đưa thư Beta chở các mảnh lẻ (1, 3, 5...), mỗi tuyến chạy gối đầu tối đa 4 mảnh một lúc. Nếu Alpha bị đứt đường, Beta lập tức nhận nốt các mảnh chẵn chưa tới nơi. Ở máy nhận, mỗi mảnh kiểm tra đúng SHA-256 sẽ được kẹp bookmark vào bộ nhớ trình duyệt (IndexedDB) để lần sau tải tiếp đúng phần còn thiếu.",
    rules: [
      "Chia tải chẵn/lẻ: globalIndex % 2 === 0 qua Relay Alpha; số lẻ qua Relay Beta (cửa sổ pipelining tối đa 4 chunk/kênh).",
      "Chuyển lỗi tự động (Failover) đối xứng: Khi một kênh đóng socket, báo 'lane-down', hoặc quá 2,5 giây không phản hồi ban đầu / 12 giây mất ACK giữa chừng, DualRelayScheduler chuyển ngay chunk chưa xong sang kênh còn sống.",
      "Đánh dấu trang IndexedDB ('crocflow-resume-db'): Lưu theo khóa đường dẫn + chỉ số + SHA-256. Mở lại phiên truyền hoặc thêm tệp mới vào thư mục, computeResumePlan chỉ gửi những chunk còn thiếu.",
    ],
    visualTitle: "Mô phỏng trực quan 8 mảnh dữ liệu (Chunk 0–7)",
    visualModes: {
      normal: "Bình thường (2 Relay)",
      failover: "Alpha đứt sau Chunk #2",
      resume: "Mất mạng & Resume lại",
    },
    visualLegend: {
      alpha: "Alpha (Chẵn)",
      beta: "Beta (Lẻ)",
      rerouted: "Chuyển hướng sang Beta",
      cached: "Đã có trong IndexedDB",
      downloaded: "Chỉ tải phần thiếu",
    },
    samples: [
      {
        index: 0,
        parity: "even",
        normalLane: "alpha",
        failoverLane: "alpha",
        failoverStatus: "delivered-alpha",
        resumeStatus: "cached",
      },
      {
        index: 1,
        parity: "odd",
        normalLane: "beta",
        failoverLane: "beta",
        failoverStatus: "delivered-beta",
        resumeStatus: "cached",
      },
      {
        index: 2,
        parity: "even",
        normalLane: "alpha",
        failoverLane: "alpha",
        failoverStatus: "delivered-alpha",
        resumeStatus: "cached",
      },
      {
        index: 3,
        parity: "odd",
        normalLane: "beta",
        failoverLane: "beta",
        failoverStatus: "delivered-beta",
        resumeStatus: "cached",
      },
      {
        index: 4,
        parity: "even",
        normalLane: "alpha",
        failoverLane: "beta",
        failoverStatus: "rerouted-beta",
        resumeStatus: "downloaded",
      },
      {
        index: 5,
        parity: "odd",
        normalLane: "beta",
        failoverLane: "beta",
        failoverStatus: "delivered-beta",
        resumeStatus: "downloaded",
      },
      {
        index: 6,
        parity: "even",
        normalLane: "alpha",
        failoverLane: "beta",
        failoverStatus: "rerouted-beta",
        resumeStatus: "downloaded",
      },
      {
        index: 7,
        parity: "odd",
        normalLane: "beta",
        failoverLane: "beta",
        failoverStatus: "delivered-beta",
        resumeStatus: "downloaded",
      },
    ],
    labCalloutTitle: "Phòng thực hành WebSocket trực tiếp (/ws-dual)",
    labCalloutBody:
      "Bạn có thể bấm chạy 2 bài thử nghiệm thật ngay bên dưới (không đụng vào lịch sử truyền cá nhân) để xem Dual-Relay Failover và IndexedDB Resume hoạt động từng bước.",
  },
  bridgeAndCli: {
    title: "4. Bảo mật Bridge Server, Mã nhóm xoay vòng & Cách chạy",
    bridgeTitle: "Tại sao Bridge Server chỉ mở cho danh sách Relay cho phép?",
    bridgeBody:
      "Trình duyệt web chỉ nói chuyện được qua HTTP/WebSocket chứ không tự mở socket TCP thô tới cổng 9009. Vì vậy server.ts đóng vai trò cầu nối WebSocket sang TCP tại /ws. Nếu cầu nối cho phép trình duyệt nhập bừa địa chỉ IP bất kỳ, kẻ xấu có thể lợi dụng nó để quét mạng nội bộ (tấn công SSRF).",
    ssrfRuleTitle: "Quy tắc chống SSRF trong bridge-allowlist.ts",
    ssrfAllowed:
      "Chỉ chấp nhận chỉ số Relay nguyên (0..3 tương ứng 1..4.getcroc.com hoặc biến CROC_RELAY_HOSTS) và các cổng Croc 9009–9017.",
    ssrfBlocked:
      "Chặn tuyệt đối localhost, 127.0.0.0/8, mạng nội bộ (10.x, 172.16–31.x, 192.168.x), CGNAT (100.64.0.0/10), IPv6 nội bộ và địa chỉ metadata đám mây 169.254.169.254.",
    groupTitle: "Mã nhóm xoay vòng hàng tháng (Group Passphrase)",
    groupBody:
      "Trong mục Lịch sử & Nhóm, cả nhóm chỉ cần thống nhất 1 mật khẩu gốc một lần. Sang ngày 01 mỗi tháng (giờ UTC), ứng dụng tự tính ra một mã 3 từ EFF mới tinh mà không cần nhắn lại cho nhau.",
    groupFormula:
      "HKDF-SHA-256(ikm = mật khẩu nhóm, salt = 'crocflow-group-v1:YYYY-MM', info = 'monthly-rotating-codephrase') -> đọc 3 số 32-bit tại byte 0, 4, 8 chia lấy dư cho 1.296 từ EFF.",
    platformsTitle: "Chạy CrocFlow trên các thiết bị",
    platforms: [
      {
        id: "pwa",
        title: "Ứng dụng Web (PWA)",
        summary: "Cài trực tiếp từ trình duyệt Chrome, Edge hoặc Safari.",
        detail:
          "Chạy toàn màn hình và lưu sẵn giao diện ngoại tuyến qua Service Worker. Dùng nút Cài ứng dụng bên dưới để cài trên máy tính hoặc điện thoại.",
      },
      {
        id: "local-server",
        title: "Chạy máy chủ Bridge cục bộ (Node.js)",
        summary: "Phục vụ giao diện Web, cầu nối /ws và phòng Lab /ws-dual trên cổng 3000.",
        detail:
          "Cần Node.js 20 hoặc 22 LTS. Điện thoại cùng Wi-Fi có thể truy cập qua http://<IP-LAN>:3000.",
        command: "npm install && npm run dev",
      },
      {
        id: "android",
        title: "Ứng dụng Android (Capacitor APK)",
        summary: "Kết nối TCP trực tiếp tới Relay công cộng, không cần Bridge cho hồ sơ Public.",
        detail:
          "Đóng gói từ mã nguồn Android (Capacitor) qua cổng native CrocDirectTcp (cổng 9009–9017). Nếu muốn dùng Local Dual-Relay Lab trong mạng LAN, nhập địa chỉ máy chạy server.ts ở tab Relay.",
      },
      {
        id: "desktop",
        title: "Ứng dụng Desktop (Electron)",
        summary: "Đóng gói sẵn giao diện và Bridge Server cục bộ chạy ngầm.",
        detail:
          "Phù hợp khi muốn chạy ứng dụng cửa sổ độc lập trên Windows, macOS hoặc Linux mà không cần gõ lệnh mỗi lần mở.",
      },
    ],
    cliTitle: "Trao đổi trực tiếp với công cụ dòng lệnh croc CLI",
    cliSnippets: [
      {
        id: "cli-recv",
        label: "Nhận tệp từ CrocFlow (Chế độ Chuẩn) bằng terminal",
        command: "croc <codephrase>",
        note: "Hoạt động với đúng mã 3 từ hiển thị ở tab Gửi khi chọn Chuẩn Croc v11.",
      },
      {
        id: "cli-send",
        label: "Gửi tệp từ terminal để CrocFlow nhận ở tab Nhận",
        command: "croc send path/to/file.zip",
        note: "Nhập mã croc in ra vào ô Codephrase ở tab Nhận trên CrocFlow.",
      },
    ],
  },
};

// ============================================================================
// NỘI DUNG TIẾNG ANH — cùng cấu trúc với VI_CONTENT, dùng khi locale = "en".
// ============================================================================
const EN_CONTENT: LearnGuideContent = {
  heroTitle: "Learn & Install CrocFlow",
  heroSubtitle:
    "How encrypted peer-to-peer file transfer works, explained in plain language and grounded in the exact code.",
  sections: [
    { id: "relay-nat", title: "1. Why a Relay?", shortLabel: "Relay & NAT" },
    {
      id: "pake-crypto",
      title: "2. Secret Handshake",
      shortLabel: "PAKE & AES",
    },
    {
      id: "dual-relay-resume",
      title: "3. Two Couriers & Bookmarks",
      shortLabel: "2 Relays & Resume",
    },
    {
      id: "bridge-and-cli",
      title: "4. Bridge Safety, Team Codes & Setup",
      shortLabel: "Bridge & CLI",
    },
  ],
  relayNat: {
    title: "1. Why can't two laptops connect straight to each other?",
    analogyTitle: "Analogy: Apartment Buildings & Post Offices (NAT)",
    analogyBody:
      "Your home or school Wi-Fi router uses NAT, giving your device a private address like 192.168.1.5. That is like an apartment number inside a locked building—a friend on another network cannot walk up and knock directly. Instead, both peers make an outbound connection to a shared public post office called a Relay Node, meet in a numbered locker (Room), and pass locked boxes through it.",
    technicalNote:
      "A default Codephrase picks 3 random words from the 1,296-word EFF list. Both devices compute the exact same room name on their own without any central coordinator.",
    flowTitle: "How traffic reaches the Relay Node",
    flowNodes: [
      {
        id: "sender",
        label: "Sender (Browser / APK)",
        sublabel: "Behind NAT with private IP (e.g. 192.168.1.5)",
        role: "peer",
      },
      {
        id: "bridge",
        label: "Bridge Server (/ws)",
        sublabel: "WebSocket-to-TCP translator (Web/Desktop; APK uses native TCP)",
        role: "bridge",
      },
      {
        id: "relay",
        label: "Relay Node (1..4.getcroc.com:9009)",
        sublabel: "Matches peers by room ID; cannot read encrypted bytes",
        role: "relay",
      },
      {
        id: "receiver",
        label: "Receiver (CrocFlow or croc CLI)",
        sublabel: "Connects outbound to the same room",
        role: "peer",
      },
    ],
    codeSplitTitle: "One Codephrase does two jobs",
    codeSplitExample: "apple-river-cloud",
    codeSplitStandard:
      "Standard Mode (Croc v11): Hashes the first word ('apple' + 'croc') with SHA-256 to pick the room ID, and uses the rest ('river-cloud') as the PAKE password. Picks the relay index via SHA-256(code) % N.",
    codeSplitEnhanced:
      "Enhanced Mode (CrocFlow): Computes room 'cf-' + SHA-256('crocflow-enhanced-room::apple-river-cloud')[:20], and uses the full Codephrase as the PAKE P-256 secret.",
  },
  pakeCrypto: {
    title: "2. Proving you share the secret without sending it",
    analogyTitle: "Analogy: Locked Color Mixing (PAKE)",
    analogyBody:
      "If you sent the codephrase in plain text, anyone watching the relay could steal it. Instead, both peers run PAKE v2 (SPAKE2 on the NIST P-256 curve): each side blends its own random number with the shared codephrase into a blinded curve point and sends only that point. Using elliptic-curve math, two peers with the same codephrase arrive at the exact same shared secret—while an eavesdropper learns nothing about the password.",
    stepperTitle: "4-step cryptographic handshake",
    steps: [
      {
        step: 1,
        id: "room",
        title: "Step 1: Meet in the Relay Room",
        analogy: "Both friends walk to the same post-office locker number.",
        wireDetail:
          "Standard Mode authenticates with the relay using SPAKE2 on curve 'siec' + PBKDF2-SHA-256 (100 iterations) for the public relay password ('pass123') and joins the hashed room. Enhanced Mode joins 'cf-...' on /ws or /ws-dual.",
        packetSample: "room = sha256(selector + 'croc')  |  cf-<20 hex>",
      },
      {
        step: 2,
        id: "pake",
        title: "Step 2: Exchange Blinded PAKE P-256 Points",
        analogy: "Each side mixes its secret number with the codephrase and trades the mix.",
        wireDetail:
          "Both Standard and Enhanced Modes run SPAKE2 (github.com/schollz/pake/v3 compatible) on NIST P-256. The receiver sends point X (pake-init); the sender computes point Y plus a random 32-byte salt and replies (pake-reply).",
        packetSample: "SPAKE2 P-256: Receiver X -> Sender -> Y + salt(32B)",
      },
      {
        step: 3,
        id: "hkdf",
        title: "Step 3: Derive Keys & Confirm Both Ways",
        analogy: "Both friends test their keys before putting files inside.",
        wireDetail:
          "derivePeerKeys runs RFC 5869 HKDF-SHA-256 over the full handshake transcript to expand 96 bytes: a 32-byte AES-256-GCM key plus two 32-byte HMAC-SHA-256 keys producing confirmationA and confirmationB tags. Wrong codephrases fail right here.",
        packetSample: "HKDF-SHA-256 -> 32B AES Key + confirmationA/B (32B)",
      },
      {
        step: 4,
        id: "lockbox",
        title: "Step 4: Seal Every Frame with AES-256-GCM",
        analogy: "Every page goes into a tamper-evident lockbox with a unique key spin.",
        wireDetail:
          "Every control message and file chunk is encrypted client-side with AES-256-GCM using a fresh 12-byte random IV. The relay only forwards random-looking ciphertext.",
        packetSample: "Frame = [12B IV] + [AES-256-GCM Ciphertext + 16B Tag]",
      },
    ],
    compareTitle: "Standard Mode (Croc v11) vs. Enhanced Mode (CrocFlow)",
    compareHeaders: {
      feature: "Capability",
      standard: "Standard (Croc v11)",
      enhanced: "Enhanced (CrocFlow)",
    },
    compareRows: [
      {
        feature: "Peer compatibility",
        standard: "Official croc CLI and getcroc.com",
        enhanced: "CrocFlow-to-CrocFlow apps and browsers",
      },
      {
        feature: "Key exchange & cipher",
        standard: "PAKE v2 (SPAKE2 P-256) + HKDF-SHA-256 + AES-256-GCM (12B IV)",
        enhanced: "PAKE v2 (SPAKE2 P-256) + HKDF-SHA-256 + AES-256-GCM (12B IV)",
      },
      {
        feature: "Chunk size & compression",
        standard: "Fixed 32 KiB chunks (8B byte offset) + raw DEFLATE",
        enhanced: "64 KiB default (16 / 64 / 256 KiB selectable in UI)",
      },
      {
        feature: "Integrity check",
        standard: "Whole-file XXH64 checksum",
        enhanced: "Per-chunk SHA-256 and whole-file SHA-256",
      },
      {
        feature: "Framing & folders",
        standard: "8B header ('croc' + uint32 LE), small-file bundles",
        enhanced: "Folder Manifest with path-traversal guard (..), Dual-Relay",
      },
      {
        feature: "Disconnect recovery",
        standard: "Requests missing byte ranges within active session",
        enhanced: "Saves SHA-256 verified chunks in IndexedDB across reconnects",
      },
    ],
  },
  dualRelayResume: {
    title: "3. Two Couriers & Page Bookmarks",
    analogyTitle: "Analogy: Splitting a Book Across Two Couriers",
    analogyBody:
      "Sending a huge file in one giant piece means losing Wi-Fi at 95% forces a restart. Enhanced Mode slices files into numbered chunks (0, 1, 2, 3...). With Dual-Relay enabled, Courier Alpha carries even chunks (0, 2, 4...) and Courier Beta carries odd chunks (1, 3, 5...), pipelining up to 4 in-flight chunks per lane. If Alpha drops, Beta takes over the remaining even chunks automatically. On the receiver side, every chunk that passes SHA-256 is bookmarked in IndexedDB so reconnecting skips everything already saved.",
    rules: [
      "Even/odd lane split: globalIndex % 2 === 0 goes to Relay Alpha; odd indices go to Relay Beta (up to 4 in-flight chunks per lane).",
      "Symmetric failover: On socket close, an encrypted 'lane-down' notice, or stall timeout (2.5s unconfirmed / 12s stalled with a healthy peer), DualRelayScheduler marks remaining chunks 'rerouted' onto the surviving lane.",
      "IndexedDB bookmarks ('crocflow-resume-db'): Keyed by filePath::chunkIndexInFile::sha256. Reconnecting or adding new files to the folder skips verified chunks and fetches only what is missing.",
    ],
    visualTitle: "Visual model: 8 numbered chunks (Chunk 0–7)",
    visualModes: {
      normal: "Normal Dual-Relay",
      failover: "Alpha drops after #2",
      resume: "Reconnect & Resume",
    },
    visualLegend: {
      alpha: "Alpha (Even)",
      beta: "Beta (Odd)",
      rerouted: "Rerouted to Beta",
      cached: "Saved in IndexedDB",
      downloaded: "Fetched on resume",
    },
    samples: [
      {
        index: 0,
        parity: "even",
        normalLane: "alpha",
        failoverLane: "alpha",
        failoverStatus: "delivered-alpha",
        resumeStatus: "cached",
      },
      {
        index: 1,
        parity: "odd",
        normalLane: "beta",
        failoverLane: "beta",
        failoverStatus: "delivered-beta",
        resumeStatus: "cached",
      },
      {
        index: 2,
        parity: "even",
        normalLane: "alpha",
        failoverLane: "alpha",
        failoverStatus: "delivered-alpha",
        resumeStatus: "cached",
      },
      {
        index: 3,
        parity: "odd",
        normalLane: "beta",
        failoverLane: "beta",
        failoverStatus: "delivered-beta",
        resumeStatus: "cached",
      },
      {
        index: 4,
        parity: "even",
        normalLane: "alpha",
        failoverLane: "beta",
        failoverStatus: "rerouted-beta",
        resumeStatus: "downloaded",
      },
      {
        index: 5,
        parity: "odd",
        normalLane: "beta",
        failoverLane: "beta",
        failoverStatus: "delivered-beta",
        resumeStatus: "downloaded",
      },
      {
        index: 6,
        parity: "even",
        normalLane: "alpha",
        failoverLane: "beta",
        failoverStatus: "rerouted-beta",
        resumeStatus: "downloaded",
      },
      {
        index: 7,
        parity: "odd",
        normalLane: "beta",
        failoverLane: "beta",
        failoverStatus: "delivered-beta",
        resumeStatus: "downloaded",
      },
    ],
    labCalloutTitle: "Live WebSocket Lab (/ws-dual)",
    labCalloutBody:
      "Run the two real loopback simulations below (kept separate from your personal transfer history) to watch Dual-Relay Failover and IndexedDB Resume happen live.",
  },
  bridgeAndCli: {
    title: "4. Bridge Safety, Monthly Team Codes & Setup",
    bridgeTitle: "Why does the Bridge Server enforce a strict allowlist?",
    bridgeBody:
      "Web browsers speak HTTP and WebSockets—they cannot open raw TCP sockets to port 9009. So server.ts translates WebSocket frames to TCP at /ws. If a bridge blindly connected to any host a browser asked for, attackers could abuse it to probe private LAN devices or cloud metadata (an SSRF attack).",
    ssrfRuleTitle: "SSRF rules in server/bridge-allowlist.ts",
    ssrfAllowed:
      "Allows only integer relay indices (0..3 for 1..4.getcroc.com or CROC_RELAY_HOSTS) and Croc ports 9009–9017.",
    ssrfBlocked:
      "Blocks localhost, 127.0.0.0/8, private subnets (10.x, 172.16–31.x, 192.168.x), CGNAT (100.64.0.0/10), local IPv6 ranges, and 169.254.169.254.",
    groupTitle: "Monthly Rotating Group Passphrase",
    groupBody:
      "In History & Groups, teammates agree on one shared secret once. On the 1st of each UTC month, both sides deterministically derive a brand-new 3-word EFF codephrase without sending anything over chat.",
    groupFormula:
      "HKDF-SHA-256(ikm = teamSecret, salt = 'crocflow-group-v1:YYYY-MM', info = 'monthly-rotating-codephrase') -> reads 3 big-endian uint32 values at bytes 0, 4, 8 modulo 1,296 EFF words.",
    platformsTitle: "Running CrocFlow on your devices",
    platforms: [
      {
        id: "pwa",
        title: "Web App (PWA)",
        summary: "Install straight from Chrome, Edge, or Safari.",
        detail:
          "Runs standalone without browser bars and caches offline assets via Workbox. Use the Install App button below on phone or desktop.",
      },
      {
        id: "local-server",
        title: "Local Bridge Server (Node.js)",
        summary: "Serves the web UI, /ws TCP bridge, and /ws-dual lab on port 3000.",
        detail:
          "Requires Node.js 20 or 22 LTS. Other devices on the same Wi-Fi can open http://<LAN-IP>:3000.",
        command: "npm install && npm run dev",
      },
      {
        id: "android",
        title: "Android App (Capacitor APK)",
        summary: "Connects over native TCP directly to public Croc relays—no Bridge needed.",
        detail:
          "Uses the native CrocDirectTcp plugin for ports 9009–9017 on public relays. To test Local Dual-Relay Lab on your LAN, enter your computer's Bridge URL in the Relays tab.",
      },
      {
        id: "desktop",
        title: "Desktop App (Electron)",
        summary: "Bundles the static UI with an embedded loopback Bridge Server.",
        detail:
          "Packages the web build and server.mjs together for Windows, macOS, and Linux without needing a terminal each time.",
      },
    ],
    cliTitle: "Interoperating with the official croc CLI",
    cliSnippets: [
      {
        id: "cli-recv",
        label: "Receive a Standard Croc v11 transfer in your terminal",
        command: "croc <codephrase>",
        note: "Matches the 3-word codephrase shown on the Send tab when Standard (Croc v11) is selected.",
      },
      {
        id: "cli-send",
        label: "Send from terminal to CrocFlow's Receive tab",
        command: "croc send path/to/file.zip",
        note: "Paste the codephrase printed by croc into CrocFlow's Receive tab.",
      },
    ],
  },
};

// Bảng tra nội dung theo Locale (vi | en).
const LEARN_GUIDES: Record<Locale, LearnGuideContent> = {
  vi: VI_CONTENT,
  en: EN_CONTENT,
};

/**
 * Lấy nội dung Learn Guide theo locale; nếu locale không có trong bảng thì rơi về tiếng Việt.
 */
export function getLearnGuide(locale: Locale): LearnGuideContent {
  return LEARN_GUIDES[locale] ?? LEARN_GUIDES.vi;
}
