export interface AndroidNativeBridge {
  connect(connectionId: string, host: string, port: number): void;
  send(connectionId: string, base64Data: string): void;
  close(connectionId: string): void;
  /** Replaces the set of Custom Relay `host:port` targets the native bridge may dial. */
  configureAllowedRelays?(relaysJson: string): void;
  enableFlowControl?(connectionId: string): void;
  ackData?(connectionId: string, byteCount: number): void;
  saveFile?(filename: string, mimeType: string, base64Data: string): string;
  beginSaveStream?(streamId: string, filename: string, mimeType: string): string;
  writeSaveStream?(streamId: string, offset: number, base64Data: string): string;
  readSaveStream?(streamId: string, offset: number, length: number): string;
  finishSaveStream?(streamId: string, expectedSha256: string): string;
  abortSaveStream?(streamId: string): void;
  supportsStreamingSave?(): boolean;
}

declare global {
  interface Window {
    CrocDirectTcp?: AndroidNativeBridge;
    CrocLanHost?: AndroidLanHostBridge;
  }
}

/**
 * Native LAN Host owned by the Android APK (`CrocLanHostBridge.java`).
 *
 * Android cannot run the Node server, so the phone hosts the Enhanced Mode
 * relay itself: a plain-JDK HTTPS listener with a generated self-signed
 * certificate, `/healthz`, `/api/lan-host` and a `/ws-dual`-compatible
 * WebSocket endpoint. Every call is synchronous (like the TCP bridge) and
 * returns the same status JSON the desktop LAN Host serves.
 */
export interface AndroidLanHostBridge {
  /** Starts the HTTPS listener and returns its status snapshot as JSON. */
  start(): string;
  /** Stops the listener, closing the port and every peer socket. */
  stop(): string;
  /** Current status snapshot as JSON. */
  status(): string;
  /** False on APKs built before the LAN Host existed. */
  isSupported?(): boolean;
}

export function hasAndroidFileSaver() {
  return typeof window !== "undefined" && typeof window.CrocDirectTcp?.saveFile === "function";
}

export function hasAndroidStreamingFileSaver() {
  const bridge = typeof window !== "undefined" ? window.CrocDirectTcp : undefined;
  return Boolean(
    bridge?.beginSaveStream &&
      bridge.writeSaveStream &&
      bridge.readSaveStream &&
      bridge.finishSaveStream &&
      bridge.abortSaveStream &&
      bridge.supportsStreamingSave?.() !== false,
  );
}

function toBase64(bytes: Uint8Array) {
  let binary = "";
  const stride = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += stride) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + stride, bytes.length)));
  }
  return btoa(binary);
}

function parseNativeSaveResult(resultJson: string) {
  let result: { saved?: boolean; id?: string; path?: string; dataB64?: string; supported?: boolean; error?: string };
  try {
    result = JSON.parse(resultJson) as typeof result;
  } catch {
    throw new Error("Android không trả về trạng thái lưu tệp hợp lệ.");
  }
  if (result.supported === false) return result;
  if (!result.saved) throw new Error(result.error || "Android không thể lưu tệp.");
  return result;
}

export function beginAndroidDownloadStream(id: string, filename: string, mimeType: string) {
  const bridge = window.CrocDirectTcp;
  if (!bridge?.beginSaveStream) throw new Error("APK chưa hỗ trợ ghi tệp theo luồng. Hãy cài bản APK mới.");
  const result = parseNativeSaveResult(bridge.beginSaveStream(id, filename, mimeType));
  if (result.supported === false) throw new Error(result.error || "Phiên bản Android này không hỗ trợ lưu tệp.");
}

export function writeAndroidDownloadStream(id: string, offset: number, bytes: Uint8Array) {
  const bridge = window.CrocDirectTcp;
  if (!bridge?.writeSaveStream) throw new Error("APK chưa hỗ trợ ghi tệp theo luồng.");
  parseNativeSaveResult(bridge.writeSaveStream(id, offset, toBase64(bytes)));
}

export function readAndroidDownloadStream(id: string, offset: number, length: number) {
  const bridge = window.CrocDirectTcp;
  if (!bridge?.readSaveStream) throw new Error("APK chưa hỗ trợ đọc tệp tạm theo luồng.");
  const result = parseNativeSaveResult(bridge.readSaveStream(id, offset, length));
  if (!result.dataB64) throw new Error("Android không trả về chunk tệp tạm hợp lệ.");
  const binary = atob(result.dataB64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function finishAndroidDownloadStream(id: string, expectedSha256: string) {
  const bridge = window.CrocDirectTcp;
  if (!bridge?.finishSaveStream) throw new Error("APK chưa hỗ trợ hoàn tất lưu tệp theo luồng.");
  parseNativeSaveResult(bridge.finishSaveStream(id, expectedSha256));
}

export function abortAndroidDownloadStream(id: string) {
  window.CrocDirectTcp?.abortSaveStream?.(id);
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
