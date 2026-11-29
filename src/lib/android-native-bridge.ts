export interface AndroidNativeBridge {
  connect(connectionId: string, host: string, port: number): void;
  send(connectionId: string, base64Data: string): void;
  close(connectionId: string): void;
  saveFile?(filename: string, mimeType: string, base64Data: string): string;
}

declare global {
  interface Window {
    CrocDirectTcp?: AndroidNativeBridge;
  }
}

export function hasAndroidFileSaver() {
  return typeof window !== "undefined" && typeof window.CrocDirectTcp?.saveFile === "function";
}

function toBase64(bytes: Uint8Array) {
  let binary = "";
  const stride = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += stride) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + stride, bytes.length)));
  }
  return btoa(binary);
}

/** Saves a completed file to Android's public Downloads folder via MediaStore. */
export async function saveBlobToAndroidDownloads(filename: string, blob: Blob) {
  const saveFile = window.CrocDirectTcp?.saveFile;
  if (!saveFile) return false;

  const bytes = new Uint8Array(await blob.arrayBuffer());
  const resultJson = saveFile.call(
    window.CrocDirectTcp,
    filename,
    blob.type || "application/octet-stream",
    toBase64(bytes),
  );
  let result: { saved?: boolean; supported?: boolean; error?: string };
  try {
    result = JSON.parse(resultJson) as { saved?: boolean; supported?: boolean; error?: string };
  } catch {
    throw new Error("Android không trả về trạng thái lưu tệp hợp lệ.");
  }
  if (result.supported === false) return false;
  if (!result.saved) throw new Error(result.error || "Android không thể lưu tệp.");
  return true;
}
