import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("crocflowDesktop", {
  platform: process.platform,
  isDesktopApp: true,
  // Start/stop the LAN Host listener, which the main process owns. The
  // per-launch control token stays in main; this bridge only forwards calls.
  lanHost: {
    start: () => ipcRenderer.invoke("lan-host:start"),
    stop: () => ipcRenderer.invoke("lan-host:stop"),
    status: () => ipcRenderer.invoke("lan-host:status"),
  },
});
