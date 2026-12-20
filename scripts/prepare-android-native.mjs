// =============================================================================
// scripts/prepare-android-native.mjs — Chuẩn bị project Android native (Capacitor)
// =============================================================================
// Script được chạy trước khi build APK (ví dụ qua npm script) để:
//   1. Ghim Gradle wrapper về phiên bản tương thích (8.14.3).
//   2. Tìm MainActivity.java do Capacitor sinh ra và lấy tên package.
//   3. Chép CrocDirectTcpBridge.java vào đúng package, đổi dòng `package`.
//   4. Chèn override onCreate vào MainActivity để đăng ký JavascriptInterface
//      `CrocDirectTcp` trên WebView (một lần duy nhất).
//   5. Thêm quyền CAMERA và meta-data ML Kit barcode vào AndroidManifest.xml.
//   6. Chép thư mục icon/res launcher (nếu có) từ native/android/res sang android/.
// Mọi thao tác đều idempotent (chạy lại nhiều lần không nhân đôi nội dung).
// =============================================================================

import { cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Bước 0: xác định các đường dẫn gốc và file đích dựa trên vị trí script (scripts/..).
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const androidRoot = path.join(root, "android");
const javaRoot = path.join(androidRoot, "app", "src", "main", "java");
const resSourceDir = path.join(root, "native", "android", "res");
const resTargetDir = path.join(androidRoot, "app", "src", "main", "res");
const wrapperPropertiesPath = path.join(androidRoot, "gradle", "wrapper", "gradle-wrapper.properties");
const androidManifestPath = path.join(androidRoot, "app", "src", "main", "AndroidManifest.xml");

// Bước 1: đọc gradle-wrapper.properties và ghim distributionUrl về Gradle 8.14.3.
const wrapperProperties = await readFile(wrapperPropertiesPath, "utf8");
if (!/^distributionUrl=.*$/m.test(wrapperProperties)) {
  throw new Error("Could not find distributionUrl in gradle-wrapper.properties");
}
// Thay URL phân phối Gradle (escape dấu ':' theo định dạng properties của Java).
const compatibleWrapperProperties = wrapperProperties.replace(
  /^distributionUrl=.*$/m,
  "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.14.3-bin.zip",
);
// Chỉ ghi lại nếu nội dung thực sự thay đổi (tránh chạm file không cần thiết).
if (compatibleWrapperProperties !== wrapperProperties) {
  await writeFile(wrapperPropertiesPath, compatibleWrapperProperties);
}

/**
 * Đệ quy duyệt cây thư mục Java để tìm đường dẫn file MainActivity.java.
 * Đầu vào: thư mục gốc cần quét.
 * Đầu ra: đường dẫn tuyệt đối tới MainActivity.java, hoặc null nếu không thấy.
 */
async function findMainActivity(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    // Nếu là thư mục con -> duyệt tiếp; nếu tìm thấy thì trả về ngay (dừng sớm).
    if (entry.isDirectory()) {
      const found = await findMainActivity(target);
      if (found) return found;
    } else if (entry.name === "MainActivity.java") {
      return target;
    }
  }
  return null;
}

// Bước 2: tìm MainActivity.java và đọc package để đặt bridge cùng package.
const activityPath = await findMainActivity(javaRoot);
if (!activityPath) throw new Error("Capacitor MainActivity.java was not found");

let activity = await readFile(activityPath, "utf8");
// Lấy tên package từ dòng `package a.b.c;` trong MainActivity.java.
const packageName = activity.match(/^package\s+([\w.]+);/m)?.[1];
if (!packageName) throw new Error("Could not read the Android package from MainActivity.java");

// Bước 3: đọc template bridge Java, thay dòng package cho khớp app thực tế rồi ghi cạnh MainActivity.
const bridgeTemplate = await readFile(path.join(root, "native", "android", "CrocDirectTcpBridge.java"), "utf8");
const bridgeSource = bridgeTemplate.replace(/^package\s+[^;]+;/m, `package ${packageName};`);
await writeFile(path.join(path.dirname(activityPath), "CrocDirectTcpBridge.java"), bridgeSource);

// Bước 4: nếu MainActivity chưa tham chiếu bridge, chèn override onCreate đăng ký JS interface.
if (!activity.includes("CrocDirectTcpBridge")) {
  const classPattern = /(public\s+class\s+MainActivity\s+extends\s+BridgeActivity\s*\{)/;
  if (!classPattern.test(activity)) throw new Error("Could not locate the generated MainActivity class declaration");
  // Chèn onCreate ngay sau dấu mở class; thêm JavascriptInterface tên "CrocDirectTcp".
  activity = activity.replace(classPattern, `$1\n  @Override\n  public void onCreate(android.os.Bundle savedInstanceState) {\n    super.onCreate(savedInstanceState);\n    getBridge().getWebView().addJavascriptInterface(new CrocDirectTcpBridge(getBridge().getWebView()), "CrocDirectTcp");\n  }`);
  await writeFile(activityPath, activity);
}

// Bước 5: đảm bảo AndroidManifest.xml có quyền CAMERA và meta-data ML Kit (barcode scanner).
let androidManifest = await readFile(androidManifestPath, "utf8");
if (!androidManifest.includes('android.permission.CAMERA')) {
  // Chèn thẻ uses-permission ngay sau thẻ <manifest ...>.
  androidManifest = androidManifest.replace(
    /(<manifest\b[^>]*>)/,
    '$1\n    <uses-permission android:name="android.permission.CAMERA" />',
  );
}
if (!androidManifest.includes('com.google.mlkit.vision.DEPENDENCIES')) {
  // Chèn meta-data ngay sau thẻ <application ...> để yêu cầu model barcode_ui tải sẵn.
  androidManifest = androidManifest.replace(
    /(<application\b[^>]*>)/,
    '$1\n        <meta-data android:name="com.google.mlkit.vision.DEPENDENCIES" android:value="barcode_ui" />',
  );
}
await writeFile(androidManifestPath, androidManifest);

// Bước 6: chép thư mục res (icon launcher/adaptive) nếu tồn tại; bỏ qua nếu không có.
try {
  const resStat = await stat(resSourceDir);
  if (resStat.isDirectory()) {
    await mkdir(resTargetDir, { recursive: true });
    await cp(resSourceDir, resTargetDir, { recursive: true, force: true });
    console.log("Copied CrocFlow Android launcher icons and adaptive resources.");
  }
} catch {
  // Ignore when native/android/res is absent
}

// Hoàn tất: thông báo cho người chạy script.
console.log("Installed CrocFlow Android direct TCP transport.");
