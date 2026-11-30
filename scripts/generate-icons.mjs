/**
 * Generates the complete CrocFlow multi-platform icon suite from SVG sources
 * using headless Chrome/Edge CDP + pure-Node multi-size ICO encoding.
 *
 * Outputs:
 * - public/: favicon-16x16.png, favicon-32x32.png, favicon.ico, apple-touch-icon.png,
 *            pwa-192x192.png, pwa-512x512.png, pwa-maskable-512x512.png
 * - packaging/desktop/build/: icon.png, icon-1024.png, icon.ico
 * - native/android/res/: mipmap-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}/ic_launcher{,_round}.png,
 *                        drawable-nodpi/ic_launcher_foreground.png,
 *                        mipmap-anydpi-v26/ic_launcher{,_round}.xml,
 *                        values/ic_launcher_background.xml
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function findBrowserExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("Could not find Chrome or Edge binary for icon rasterization.");
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to resolve free TCP port")));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function waitForCdpTarget(port, timeoutMs = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {
      // Browser still starting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Timed out waiting for headless browser CDP endpoint.");
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.ws.close();
  }
}

/**
 * Encodes multiple PNG buffers (each at a given square size) into a Windows .ico container.
 * Uses PNG-compressed entries (valid for Vista+, Electron, and all modern browsers).
 */
function encodeIco(entries) {
  const headerSize = 6;
  const dirEntrySize = 16;
  const count = entries.length;
  let offset = headerSize + count * dirEntrySize;

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(count, 4);

  const dirBuffers = [];
  const dataBuffers = [];

  for (const { size, png } of entries) {
    const dir = Buffer.alloc(dirEntrySize);
    const dim = size >= 256 ? 0 : size;
    dir.writeUInt8(dim, 0); // width (0 = 256)
    dir.writeUInt8(dim, 1); // height (0 = 256)
    dir.writeUInt8(0, 2); // color palette count
    dir.writeUInt8(0, 3); // reserved
    dir.writeUInt16LE(1, 4); // color planes
    dir.writeUInt16LE(32, 6); // bits per pixel
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);

    dirBuffers.push(dir);
    dataBuffers.push(png);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirBuffers, ...dataBuffers]);
}

function buildRoundSvg(maskableSvg) {
  return maskableSvg.replace(
    "</defs>",
    `  <clipPath id="cf-round-clip"><circle cx="256" cy="256" r="244" /></clipPath>\n  </defs>`,
  ).replace(
    "<!-- Full-bleed safe-zone canvas for maskable & iOS icons -->",
    `<g clip-path="url(#cf-round-clip)">`,
  ).replace(
    "</svg>",
    `</g>\n</svg>`,
  );
}

function buildAndroidForegroundSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" fill="none">
  <defs>
    <linearGradient id="cf-shield-fg" x1="256" y1="104" x2="256" y2="408" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#1D4ED8" stop-opacity="0.45" />
      <stop offset="100%" stop-color="#0F172A" stop-opacity="0.9" />
    </linearGradient>
    <linearGradient id="cf-alpha-fg" x1="176" y1="215" x2="338" y2="215" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#38BDF8" />
      <stop offset="100%" stop-color="#60A5FA" />
    </linearGradient>
    <linearGradient id="cf-beta-fg" x1="176" y1="297" x2="338" y2="297" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#22C55E" />
      <stop offset="100%" stop-color="#4ADE80" />
    </linearGradient>
  </defs>
  <g transform="translate(256 256) scale(0.76) translate(-256 -256)">
    <path
      d="M256 102 L388 156 V264 C388 334 332 384 256 410 C180 384 124 334 124 264 V156 Z"
      fill="url(#cf-shield-fg)"
      stroke="#3B82F6"
      stroke-width="24"
      stroke-linejoin="round"
    />
    <path d="M178 186 H294 L338 215 L294 244 H178 L214 215 Z" fill="url(#cf-alpha-fg)" />
    <path d="M178 268 H294 L338 297 L294 326 H178 L214 297 Z" fill="url(#cf-beta-fg)" />
  </g>
</svg>
`;
}

async function renderSvgToPng(cdp, svgMarkup, size, transparent = true) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: size,
    height: size,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.send("Emulation.setDefaultBackgroundColorOverride", {
    color: transparent ? { r: 0, g: 0, b: 0, a: 0 } : { r: 15, g: 23, b: 42, a: 1 },
  });

  const html = `<!doctype html>
<html>
<head><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}svg{display:block;width:100%;height:100%;}</style></head>
<body>${svgMarkup}</body>
</html>`;

  const { frameTree } = await cdp.send("Page.getFrameTree");
  await cdp.send("Page.setDocumentContent", {
    frameId: frameTree.frame.id,
    html,
  });

  // Allow brief paint settle without relying on requestAnimationFrame (which headless tabs can throttle)
  await cdp.send("Runtime.evaluate", {
    expression: "new Promise(r => setTimeout(r, 25))",
    awaitPromise: true,
  });

  const { data } = await cdp.send("Page.captureScreenshot", {
    format: "png",
    omitBackground: transparent,
  });
  return Buffer.from(data, "base64");
}

async function main() {
  const standardSvg = await readFile(path.join(root, "public", "icon.svg"), "utf8");
  const maskableSvg = await readFile(path.join(root, "public", "icon-maskable.svg"), "utf8");
  const roundSvg = buildRoundSvg(maskableSvg);
  const androidForegroundSvg = buildAndroidForegroundSvg();

  const browserPath = findBrowserExecutable();
  const port = await getFreePort();
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "crocflow-icons-"));

  const child = spawn(
    browserPath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let cdp;
  try {
    const wsUrl = await waitForCdpTarget(port);
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    cdp = new CdpClient(ws);
    await cdp.send("Page.enable");

    const pngCache = new Map();
    const getPng = async (key, svg, size, transparent) => {
      const cacheKey = `${key}:${size}:${transparent}`;
      if (!pngCache.has(cacheKey)) {
        pngCache.set(cacheKey, await renderSvgToPng(cdp, svg, size, transparent));
      }
      return pngCache.get(cacheKey);
    };

    // 1. Web / iOS / PWA icons
    const publicDir = path.join(root, "public");
    await mkdir(publicDir, { recursive: true });

    const fav16 = await getPng("std", standardSvg, 16, true);
    const fav32 = await getPng("std", standardSvg, 32, true);
    const fav48 = await getPng("std", standardSvg, 48, true);
    const apple180 = await getPng("mask", maskableSvg, 180, false);
    const pwa192 = await getPng("std", standardSvg, 192, true);
    const pwa512 = await getPng("std", standardSvg, 512, true);
    const pwaMask512 = await getPng("mask", maskableSvg, 512, false);

    await writeFile(path.join(publicDir, "favicon-16x16.png"), fav16);
    await writeFile(path.join(publicDir, "favicon-32x32.png"), fav32);
    await writeFile(
      path.join(publicDir, "favicon.ico"),
      encodeIco([
        { size: 16, png: fav16 },
        { size: 32, png: fav32 },
        { size: 48, png: fav48 },
      ]),
    );
    await writeFile(path.join(publicDir, "apple-touch-icon.png"), apple180);
    await writeFile(path.join(publicDir, "pwa-192x192.png"), pwa192);
    await writeFile(path.join(publicDir, "pwa-512x512.png"), pwa512);
    await writeFile(path.join(publicDir, "pwa-maskable-512x512.png"), pwaMask512);

    // 2. Desktop Electron icons
    const desktopBuildDir = path.join(root, "packaging", "desktop", "build");
    await mkdir(desktopBuildDir, { recursive: true });

    const desk24 = await getPng("std", standardSvg, 24, true);
    const desk64 = await getPng("std", standardSvg, 64, true);
    const desk128 = await getPng("std", standardSvg, 128, true);
    const desk256 = await getPng("std", standardSvg, 256, true);
    const desk1024 = await getPng("std", standardSvg, 1024, true);

    await writeFile(path.join(desktopBuildDir, "icon.png"), pwa512);
    await writeFile(path.join(desktopBuildDir, "icon-1024.png"), desk1024);
    await writeFile(
      path.join(desktopBuildDir, "icon.ico"),
      encodeIco([
        { size: 16, png: fav16 },
        { size: 24, png: desk24 },
        { size: 32, png: fav32 },
        { size: 48, png: fav48 },
        { size: 64, png: desk64 },
        { size: 128, png: desk128 },
        { size: 256, png: desk256 },
      ]),
    );

    // 3. Android mipmap & adaptive resources
    const androidResDir = path.join(root, "native", "android", "res");
    const densities = [
      { folder: "mipmap-mdpi", size: 48 },
      { folder: "mipmap-hdpi", size: 72 },
      { folder: "mipmap-xhdpi", size: 96 },
      { folder: "mipmap-xxhdpi", size: 144 },
      { folder: "mipmap-xxxhdpi", size: 192 },
    ];

    for (const { folder, size } of densities) {
      const dir = path.join(androidResDir, folder);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "ic_launcher.png"), await getPng("std", standardSvg, size, true));
      await writeFile(path.join(dir, "ic_launcher_round.png"), await getPng("round", roundSvg, size, true));
    }

    const drawableNodpiDir = path.join(androidResDir, "drawable-nodpi");
    await mkdir(drawableNodpiDir, { recursive: true });
    await writeFile(
      path.join(drawableNodpiDir, "ic_launcher_foreground.png"),
      await getPng("android-fg", androidForegroundSvg, 432, true),
    );

    const anydpiDir = path.join(androidResDir, "mipmap-anydpi-v26");
    await mkdir(anydpiDir, { recursive: true });
    const adaptiveXml = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
  <background android:drawable="@color/ic_launcher_background" />
  <foreground android:drawable="@drawable/ic_launcher_foreground" />
</adaptive-icon>
`;
    await writeFile(path.join(anydpiDir, "ic_launcher.xml"), adaptiveXml);
    await writeFile(path.join(anydpiDir, "ic_launcher_round.xml"), adaptiveXml);

    const valuesDir = path.join(androidResDir, "values");
    await mkdir(valuesDir, { recursive: true });
    await writeFile(
      path.join(valuesDir, "ic_launcher_background.xml"),
      `<?xml version="1.0" encoding="utf-8"?>
<resources>
  <color name="ic_launcher_background">#0F172A</color>
</resources>
`,
    );

    console.log("Generated CrocFlow icon suite for Web/PWA, Desktop Electron, and Android.");
  } finally {
    if (cdp) cdp.close();
    child.kill();
    await new Promise((r) => setTimeout(r, 250));
    await rm(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  }
}

await main();
