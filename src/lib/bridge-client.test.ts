/**
 * Kiểm thử hàm deriveBridgeURL (src/lib/bridge-client.ts).
 *
 * Hệ thống dưới kiểm thử: suy ra URL WebSocket của bridge (/ws hoặc đường dẫn tùy chỉnh)
 * từ protocol và host của trang. Giao thức http/ws -> ws://, https/wss -> wss:// đảm bảo
 * không bị hạ cấp bảo mật khi trang chạy HTTPS (trình duyệt chặn mixed content).
 *
 * Tổ chức: 3 test độc lập cho ánh xạ giao thức, đường dẫn tùy chỉnh và chuẩn hóa dấu "/" cuối.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { deriveBridgeURL } from "./bridge-client.ts";

// Kịch bản: các cặp protocol/host phổ biến (có và không có dấu ":").
// Kỳ vọng: http/ws -> ws://, https/wss -> wss://, luôn nối thêm "/ws".
test("deriveBridgeURL derives ws:// for http: and wss:// for https:", () => {
  assert.equal(deriveBridgeURL("http:", "localhost:3000"), "ws://localhost:3000/ws");
  assert.equal(deriveBridgeURL("http", "localhost:3000"), "ws://localhost:3000/ws");
  assert.equal(deriveBridgeURL("https:", "crocflow.example.com"), "wss://crocflow.example.com/ws");
  assert.equal(deriveBridgeURL("https", "crocflow.example.com"), "wss://crocflow.example.com/ws");
  assert.equal(deriveBridgeURL("ws:", "127.0.0.1:8080"), "ws://127.0.0.1:8080/ws");
  assert.equal(deriveBridgeURL("wss:", "127.0.0.1:8080"), "wss://127.0.0.1:8080/ws");
});

// Kịch bản: đường dẫn tùy chỉnh có hoặc không có dấu "/" đứng đầu ("/ws-dual" và "ws-dual").
// Kỳ vọng: cả hai đều được chuẩn hóa thành đúng một dấu "/" trước đường dẫn.
test("deriveBridgeURL supports custom paths with or without leading slash", () => {
  assert.equal(
    deriveBridgeURL("http:", "127.0.0.1:3000", "/ws-dual"),
    "ws://127.0.0.1:3000/ws-dual",
  );
  assert.equal(
    deriveBridgeURL("https:", "127.0.0.1:3000", "ws-dual"),
    "wss://127.0.0.1:3000/ws-dual",
  );
});

// Kịch bản: host có nhiều dấu "/" ở cuối. Kỳ vọng: bị cắt sạch trước khi ghép đường dẫn,
// tránh tạo URL lỗi như "ws://localhost:3000////ws".
test("deriveBridgeURL trims trailing slashes from host", () => {
  assert.equal(
    deriveBridgeURL("http:", "localhost:3000///", "/ws"),
    "ws://localhost:3000/ws",
  );
});
