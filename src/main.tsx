/**
 * main.tsx
 * ---------------------------------------------------------------------------
 * Điểm khởi động (entry point) của ứng dụng React CrocFlow.
 *
 * Luồng khởi động:
 * 1) Import React, ReactDOM client, CSS toàn cục và component gốc <App />.
 * 2) Tìm phần tử DOM có id="root" trong index.html.
 * 3) Mount <App /> vào root trong chế độ <React.StrictMode> để React cảnh báo
 *    các vấn đề tiềm ẩn trong quá trình phát triển.
 */
import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import { App } from "./App";

// Bước 1: Tạo root React từ phần tử #root (dấu ! khẳng định phần tử tồn tại do index.html cung cấp).
// Bước 2: Render <App /> bọc trong <React.StrictMode> để bật kiểm tra bổ sung của React.
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
