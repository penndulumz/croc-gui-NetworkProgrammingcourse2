# Bức tranh toàn cảnh — luồng hoạt động của CrocFlow (kèm evidence)

> Mục tiêu: hiểu **code chạy từ đâu tới đâu, hàm nào gọi hàm nào, vì sao tầng này gọi tầng kia**.
> Mọi nhận định đều có evidence dạng `file:dòng — hàm/câu lệnh`. Dòng có thể xê dịch ±vài dòng nếu file sửa về sau; tên hàm là mốc chính.
> Đọc kèm `docs/STUDY_PLAN_VI.md`.

---

## 1. Tóm tắt một câu

Người dùng bấm gửi/nhận trong UI → **lớp điều phối protocol** (`client.ts` hoặc `enhanced-client.ts`) mở đường tới **relay** qua **lớp truyền** (`transport.ts` → `server.ts` hoặc TCP native), **lớp mật mã** (`pake/key/engine`) bắt tay để hai máy có khoá chung, rồi đường điều phối đẩy file qua relay; relay chỉ chuyển tiếp byte mù, không giải mã.

**Evidence:** `SendView.tsx:339` `handleStartSend()` gọi `sendFiles` (`SendView.tsx:385`) hoặc `sendEnhancedTransfer` (`SendView.tsx:472`); `ReceiveView.tsx:549` `handleStartReceive()` gọi `receiveFiles` (`ReceiveView.tsx:581`) hoặc `receiveEnhancedTransfer` (`ReceiveView.tsx:664`); UI chỉ import các hàm điều phối, không import gì từ `transport.ts`/`relay.ts` (`SendView.tsx:19-30`, `ReceiveView.tsx:24-32`).

---

## 2. Bắt đầu từ đâu, kết thúc ở đâu

**Cửa vào (entry points):**

| # | Cửa vào | Hàm gọi | Evidence |
|---|---|---|---|
| 1 | `SendView.tsx` | `handleStartSend()` → Standard: `prepareFiles` + `sendFiles`; Enhanced: `prepareEnhancedRelayContext` + `sendEnhancedTransfer` | `src/components/SendView.tsx:339` khai báo `const handleStartSend = async () =>`; nhánh Standard `:354`; `:381` `await prepareFiles(selectedFiles, …, controller.signal)`; `:385` `await sendFiles({…})`; nhánh Enhanced `:449` `let relayContext…`; `:451` `await prepareEnhancedRelayContext({…})`; `:472` `const res = await sendEnhancedTransfer({…})` |
| 2 | `ReceiveView.tsx` | `handleStartReceive()` → Standard: `receiveFiles`; Enhanced: `prepareEnhancedRelayContext` + `receiveEnhancedTransfer` | `src/components/ReceiveView.tsx:549` khai báo `const handleStartReceive = async () =>`; `:581` `const offer = await receiveFiles({…})`; `:655` `const relayContext = await prepareEnhancedRelayContext({…})`; `:664` `const res = await receiveEnhancedTransfer({…})` |
| 3 | `AppDocsHubView.tsx` (nút demo) | `handleRunDualRelayDemo()` → `runLoopbackDualRelayFailoverDemo()`; `handleRunResumeDemo()` → `runLoopbackFolderResumeDemo()` | `src/components/AppDocsHubView.tsx:163` `handleRunDualRelayDemo`; `:180` `await runLoopbackDualRelayFailoverDemo({…})`; `:228` `handleRunResumeDemo`; `:244` `await runLoopbackFolderResumeDemo({…})`; hai hàm demo định nghĩa tại `src/protocol/enhanced/enhanced-client.ts:2396` và `:2456` |
| 4 | `server.ts` | Tiến trình Node: `npm run dev` → `tsx server.ts` → `createCrocFlowServer()` → `listen()` | `package.json` scripts `"dev": "tsx server.ts"`, `"start": "NODE_ENV=production tsx server.ts"`; `server.ts:60` `export async function createCrocFlowServer`; `:348-351` `if (isEntrypoint) { … createCrocFlowServer({ port, host: "0.0.0.0" }).then((server) => server.listen(port, "0.0.0.0")) }` |

**Cửa ra (exit points):**

| # | Cửa ra | Hàm / dòng | Evidence |
|---|---|---|---|
| 1 | Standard nhận xong: trả `offer`, UI báo thành công | `receiveFiles` return `offer` → `ReceiveView` `setSuccessText` / `onHistoryUpdated` | `src/protocol/croc/client.ts:1288` `return offer;`; `src/components/ReceiveView.tsx:630-631` `onHistoryUpdated(); setSuccessText(…);` |
| 1b | Standard gửi xong: trả về sau `finished` | `sendFiles` return | `src/protocol/croc/client.ts:548` `if (message.t === "finished")`; `:549` `await sendControl(control, { t: "finished" }, key)`; `:551-555` `finishSession(true, …); callbacks.onStatus?.("Transfer complete"); return;`; UI `SendView.tsx:430` `setSuccessText(t.send.standardSuccess)` |
| 1c | Enhanced gửi xong: trả `EnhancedSendResult` | `sendEnhancedTransfer` return | `src/protocol/enhanced/enhanced-client.ts:1672-1675` `finishSession(true, …)`; `:1679-1686` `return { manifest, resumedChunks, alphaDelivered, betaDelivered, failoverRerouted, durationMs };`; UI `SendView.tsx:517` `setSuccessText(…)` |
| 1d | Enhanced nhận xong: trả `EnhancedReceiveResult` | `receiveEnhancedTransfer` return | `src/protocol/enhanced/enhanced-client.ts:2315-2318` `finishSession(true, …)`; `:2322-2329` `return { manifest, resumePlan, files: outputFiles, alphaReceived, betaReceived, durationMs };`; UI `ReceiveView.tsx:705` `setSuccessText(…)` |
| 2 | Session kết thúc: event + đóng socket | `protocolEventBus.finishSession(...)` → `finally { closeAll(...) }` / `conn.close()` | `src/protocol/event-bus.ts:217` `finishSession(success, detail)`; gọi tại `client.ts:551`, `:726`, `:1283`, `:1290`; `enhanced-client.ts:1672`, `:1689`, `:2315`, `:2332`; đóng socket: `client.ts:211-213` `closeAll(control, data)` gọi `socket.close()`, gọi trong `finally` `client.ts:735`, `:1300`; Enhanced `enhanced-client.ts:1695-1696` `alphaConn?.close(); betaConn?.close();` và `:2343-2344` |
| 3 | Lỗi: throw lên UI → `setErrorText`; Standard báo peer; đóng tài nguyên | `reportPeerError()` → `throw`; UI `catch` → `setErrorText` | `src/protocol/croc/client.ts:216` `async function reportPeerError`; `:223` `await sendControl(...)`; gọi `:727` (sender) và `:1291` (receiver) sau `finishSession(false, …)` `:726`/`:1290`; UI `SendView.tsx:433`/`:522`, `ReceiveView.tsx:638`/`:710` `setErrorText(err instanceof Error ? err.message : String(err))`; Enhanced chỉ throw từ `catch` `:1687-1691`/`:2330-2334` rồi `finally` đóng kênh |
| 4 | `server.ts` không kết thúc; quay lại lắng nghe | `httpServer.listen(...)` | `server.ts:328-330` `async listen(...) { await new Promise((resolve) => { httpServer.listen(port, host, () => resolve()); }); }`; gọi từ `:351`; đóng chủ động chỉ trong test qua `close()` `:336-341` |

**Ghi chú Điểm vào #1/#2:** UI còn gọi `prepareFiles` (`src/protocol/croc/client.ts:236`) trước `sendFiles` để băm + chuẩn hoá metadata; `prepareEnhancedRelayContext` (`src/protocol/enhanced/enhanced-client.ts:383`) chạy trước Enhanced để chọn relay cặp α/β — bên trong gọi `resolvePublicDualRelayPlan` (`:403`) và `bridgeWsURL("/ws")` (`:406`).

---

## 3. Các tầng (abstraction) và nhiệm vụ một câu

| Tầng | File | Làm gì | Không làm gì | Evidence vị trí chính |
|---|---|---|---|---|
| **UI** | `src/components/*` | Thu file, codephrase, hiện tiến độ/lỗi | Không biết gì về byte/wire | `SendView.tsx:339-385`; `ReceiveView.tsx:549-581` |
| **Điều phối (Orchestration)** | `client.ts`, `enhanced-client.ts` | State machine một phiên: vào room → bắt tay → gửi/nhận → kết thúc | Không tự viết frame, không tự làm toán crypto | `client.ts:387` `sendFiles`, `:900` `receiveFiles`; `enhanced-client.ts:867` `sendEnhancedTransfer`, `:1717` `receiveEnhancedTransfer` |
| **Mật mã (Crypto engine)** | `pake.ts`, `key.ts`, `operations.ts`, `engine.ts`, `engine-worker.ts` | SPAKE2, HKDF, AEAD, hash, nén — chạy trong Web Worker (Standard); Enhanced gọi trực tiếp `Pake`/`key.ts` | Không biết mạng, không biết file | `engine.ts:268` `protocolEngine()` → `new Worker(...)` `:56`; `engine-worker.ts:16` `addEventListener("message")` → `operations[method](...)` `:25-26`; `operations.ts:14` `class ProtocolOperations`; Enhanced `new Pake(...)` tại `enhanced-client.ts:1188`, `:1881` |
| **Truyền (Transport)** | `transport.ts`, `framing.ts`, `native-tcp.ts` | Biến "gửi/nhận gói byte" thành lời gọi `socket.send/receive`; đóng/mở khung; chọn WebSocket bridge hay TCP native | Không biết nội dung gói tin | `transport.ts:32` `class CrocSocket`; `static connect` `:94`; `new WebSocket(bridgeForPort(...))` `:110`; `connectNativeRelaySocket(...)` `:109`; `send()` `:141` → `encodeFrame` `:145`; `receive()` `:169`; `framing.ts:6` `encodeFrame`, `:17` `class FrameDecoder` |
| **Cầu nối (Bridge)** | `server.ts`, `bridge-allowlist.ts` | WebSocket ⇄ TCP tới relay công khai, kiểm allowlist | Không đọc nội dung | `server.ts:182` `httpServer.on("upgrade")`; `/ws` `:192` → `resolveAllowedTarget` `:193` → `net.createConnection` `:205` → pipe `:235-253`; `bridge-allowlist.ts:149` `resolveAllowedTarget` |
| **Relay** | `1..4.getcroc.com` (ngoài repo) hoặc `server/local-dual-relay.ts` | Ghép 2 peer theo tên room, chuyển byte | Không giải mã được | `server/local-dual-relay.ts:63` `class LocalDualRelayNode`; `join` `:81`; `notifyPeerCount` `:157`; server gọi `dualRelayNode.join(...)` tại `server.ts:284` |
| **Quan sát** | `event-bus.ts`, `metrics.ts` | Nhận event từ tầng điều phối/transport đẩy ra UI Inspector | Không tham gia quyết định phiên | `event-bus.ts:234` `export const protocolEventBus = new ProtocolEventBus()`; `setPakeStep` `:158`, `logEvent` `:207`, `finishSession` `:217`; `ProtocolInspector.tsx:110` `return protocolEventBus.subscribe(setSnap)` |

---

## 4. Trục chính Standard Mode — chuỗi gọi hàm

### 4.1 Gửi (sender) — `client.ts:387` `sendFiles()`

```
SendView (UI)
├─ handleStartSend()                    SendView.tsx:339
├─ prepareFiles()                       SendView.tsx:381 → client.ts:236   — hash file, đọc metadata, nén thử
└─ sendFiles()                          SendView.tsx:385 → client.ts:387
   ├─ protocolEngine()                  client.ts:404 → engine.ts:268      — singleton engine (Web Worker)
   ├─ connectRelay()                    client.ts:433 → relay.ts:54        — mở phòng control trên relay
   │  ├─ CrocSocket.connect()           relay.ts:66 → transport.ts:94
   │  │  ├─ new WebSocket(bridgeForPort())   transport.ts:110 → server.ts /ws → resolveAllowedTarget(server.ts:193) → TCP relay
   │  │  └─ connectNativeRelaySocket()       transport.ts:108-109 (chỉ Android APK, đi thẳng TCP)
   │  ├─ engine.pakeInit(WEAK_RELAY_KEY, 0, "siec")   relay.ts:73      — bắt tay với CHÍNH RELAY
   │  ├─ engine.pakeUpdate(...)         relay.ts:77
   │  ├─ engine.deriveKey(finished.key, salt)         relay.ts:79
   │  ├─ engine.encrypt(room) / decrypt(confirmation) relay.ts:93-96
   │  └─ return { socket, banner, externalIP }        relay.ts:100
   ├─ protocolEventBus.setPakeStep("room", "done")    client.ts:441
   ├─ waitForHandshake(control, room, passphrase)     client.ts:450 (def :117)
   │  ├─ loop socket.receive() tới khi nhận HANDSHAKE  client.ts:127-128
   │  └─ nếu peer là croc CLI probe: JSON kèm Kind="pake1" → pakeInitWithIdentities(purpose="local-probe") :162
   │                                   → pakeUpdate :170 → derivePeerKeys :172 → trả "pake2" :182-192
   ├─ receiveControl(control)           client.ts:453   — chờ message t:"pake" từ receiver
   ├─ engine.pakeInitWithIdentities(..., role 1, curve, "peer-transfer", room)   client.ts:459
   ├─ engine.pakeUpdate(pake.handle, peerPake.b)      client.ts:468
   ├─ engine.derivePeerKeys(finished.key, salt, ...)  client.ts:472
   ├─ sendControl({t:"pake", v, b, b2:salt})          client.ts:483-489
   ├─ receiveControl() → t:"pake-confirm"             client.ts:490
   ├─ engine.confirmPeerKey(peerKeys.confirmationA, confirmationA.b)  client.ts:496
   ├─ sendControl({t:"pake-confirm", b: confirmationB})               client.ts:500-504
   ├─ engine.cipherInit(key)            client.ts:514
   ├─ openDataConnections()             client.ts:517 (def :196) — mỗi data port gọi connectRelay(settings, `${room}-${index}`, port, relayIndex) :205
   ├─ receiveControl() → t:"externalip"               client.ts:525-527
   ├─ sendControl({t:"externalip", m: relay.externalIP})              client.ts:528
   ├─ sendControl({t:"fileinfo", b: JSON(senderInfo(...))}, key)      client.ts:529-536
   ├─ loop: receiveControl(control, key)              client.ts:543-545
   │  ├─ t:"bundle-request" → bundle-offer → chờ bundle-ready → sendFileData() → chờ bundle-done → bundle-closed
   │  │                                                 client.ts:558-653
   │  ├─ t:"recipientready" → parse request            client.ts:655-661
   │  ├─ sendFileData(prepared, ranges, data, ...)     client.ts:682 (def :346) — chunk 32 KiB, mã hoá, ghi lên data socket
   │  ├─ chờ t:"close-sender" → gửi "close-recipient"  client.ts:714-722
   │  └─ t:"finished" → gửi "finished" → finishSession(true) → return   client.ts:548-556
   ├─ catch: finishSession(false) → reportPeerError()  client.ts:726-727
   └─ finally: pakeRelease / cipherRelease / closeAll  client.ts:729-736
```

### 4.2 Nhận (receiver) — `client.ts:900` `receiveFiles()`

```
ReceiveView (UI)
├─ handleStartReceive()                 ReceiveView.tsx:549
└─ receiveFiles()                       ReceiveView.tsx:581 → client.ts:900
   ├─ protocolEngine()                  client.ts:908
   ├─ connectRelay()                    client.ts:930 → relay.ts:54 — vào cùng room
   ├─ protocolEventBus.setPakeStep("room", "done")   client.ts:938
   ├─ control.send(HANDSHAKE)           client.ts:940 — đánh thức waitForHandshake() phía sender
   ├─ engine.pakeInitWithIdentities(..., role 0, "p256", "peer-transfer", room)   client.ts:945
   ├─ sendControl({t:"pake", b: pake.bytes, b2: encode("p256")})                  client.ts:954-960
   ├─ receiveControl() → t:"pake" (từ sender)        client.ts:961-963
   ├─ engine.pakeUpdate(pake.handle, peerPake.b)     client.ts:971
   ├─ engine.derivePeerKeys(finished.key, peerPake.b2, ...)                       client.ts:974-982
   ├─ sendControl({t:"pake-confirm", b: confirmationA})                           client.ts:985-989
   ├─ receiveControl() → t:"pake-confirm"            client.ts:990-993
   ├─ engine.confirmPeerKey(peerKeys.confirmationB, confirmationB.b)              client.ts:996
   ├─ engine.cipherInit(key)            client.ts:1009
   ├─ openDataConnections()             client.ts:1011 (def :196)
   ├─ sendControl({t:"externalip", …})  client.ts:1018-1024
   ├─ receiveControl() → t:"externalip" client.ts:1027
   ├─ receiveControl() → t:"fileinfo"   client.ts:1032-1035
   ├─ (tuỳ chọn) hiện offer / onOffer chờ user   client.ts:1040+ ; từ chối → gửi "error" :1043
   ├─ new DataReceiver(data, key, offer.noCompress, cipherHandle)  client.ts:1052 (class :754)
   │  ├─ constructor: mỗi socket → void this.read(socket)          client.ts:765 → read() :804
   │  ├─ read(): socket.receive() → engine.decodeChunk() / decrypt() :808-819, 846
   │  ├─ accept(): kiểm vị trí/kích thước → sink.writeAt(position, bytes) :859-882
   │  └─ đủ byte → resolve() :884-886
   ├─ (nếu bundle) bundle-request → bundle-offer → bundle-ready → nhận bundle → bundle-done   client.ts:1086-1174
   ├─ sendControl({t:"recipientready", b: JSON(request)})          client.ts:1249-1256
   ├─ await receivePromise → sink.finalize()                       client.ts:1257-1258
   ├─ sendControl({t:"close-sender"})                              client.ts:1259
   ├─ receiveControl() → t:"close-recipient"                       client.ts:1260-1263
   ├─ verifySink(sink, file.hash, signal)                          client.ts:1266
   ├─ sink.commit()                                                client.ts:1267
   ├─ sendControl({t:"finished"}) → receiveControl() → t:"finished" client.ts:1277-1281
   ├─ finishSession(true) → return offer                           client.ts:1283-1288
   ├─ catch: finishSession(false) → reportPeerError()              client.ts:1289-1292
   └─ finally: receiver.stop() / pakeRelease / cipherRelease / closeAll  client.ts:1293-1301
```

> **Vì sao chỉ sender có `waitForHandshake`?** Receiver gửi byte `HANDSHAKE` (`client.ts:940`) rồi **là bên khởi tạo PAKE** (`role 0`, `client.ts:945-954`). Sender chờ `HANDSHAKE` trong `waitForHandshake` (`client.ts:127-128`); nếu trong lúc chờ gặp probe `croc` CLI (`Kind:"pake1"`) thì trả lời `pake2` bằng ngữ cảnh `"local-probe"` (`client.ts:157-192`), rồi sau đó mới chạy PAKE thật `"peer-transfer"` với receiver (`client.ts:453-500`). Hai ngữ cảnh tách biệt để probe không đụng khoá phiên thật.

---

## 5. Trục chính Enhanced Mode — chuỗi gọi hàm

### 5.1 Chuẩn bị và Gửi — `enhanced-client.ts:867` `sendEnhancedTransfer()`

```
SendView (UI)
├─ handleStartSend()                    SendView.tsx:339
├─ prepareEnhancedRelayContext()        SendView.tsx:451 → enhanced-client.ts:383 (def :383)
│  ├─ isLocalLabProfile(relayProfile)   :395
│  ├─ resolvePublicDualRelayPlan()      :403 (def :352) — tính cặp α/β
│  ├─ bridgeWsURL("/ws")                :406
│  └─ resolveStreamPairRtts()           :397, :410
└─ sendEnhancedTransfer()               SendView.tsx:472 → enhanced-client.ts:867 (def :867)
   ├─ buildFolderManifest(files, chunkSize)   :907 → manifest.ts:107 (mặc định chunkSize=64*1024 :891)
   ├─ deriveEnhancedRoom(codephrase)          :908 (def :192; công thức sha256 "crocflow-enhanced-room::…" :193)
   ├─ protocolEventBus.startSession / setPakeStep("room")   :911, :918
   ├─ openEnhancedChannels()                  :1108 (def :661)
   │  ├─ resolvePublicDualRelayPlan()         :692
   │  ├─ openPublicCrocChannel()              :695, :719 (def :533)
   │  │  └─ connectRelay()                    :21 import → relay.ts:54 → CrocSocket → CrocSocket.connect
   │  ├─ openLocalWsChannel()                 :745 (def :425) → wsFactory(`/ws-dual?channel=…&room=…&role=…`) :437-438
   │  └─ trả { alphaConn, betaConn, effectiveDualRelay, routeDetail }   :675-681
   ├─ setPakeStep / logEvent                  :825, :835, :847
   ├─ chờ message t:"pake-init"               :1178-1181
   ├─ new Pake(codephrase, 1, "p256", "peer-transfer", room)  :1188
   ├─ derivePeerKeys(...)                     :1202
   ├─ tạo message t:"pake-reply"              :1222-1230
   ├─ chờ t:"pake-confirm"                    :1235-1238
   ├─ confirmPeerKey(keys.confirmationA, confirmB64)   :1253
   ├─ broadcastControlMsg(encryptPayload(keys.aesKey, {kind:"manifest", manifest, dualRelay, senderLanes}))  :1274-1281
   ├─ loop chờ resume-plan                    :1286-1340
   │  ├─ kind:"lane-down" → đánh dấu lane chết, cập nhật effectiveDualRelay   :1290-1322
   │  ├─ kind:"resume-plan" → missingIndices = decMsg.missingIndices           :1324-1327
   │  └─ tính wantAlpha / wantBeta theo activeLanes                            :1329-1349
   ├─ new DualRelayScheduler(missingIndices, effectiveDualRelay, singleLane)   :1404 → dual-relay-scheduler.ts:62 (ctor :77)
   ├─ ackLoop: decryptPayload → kind:"chunk-ack" → scheduler.markDelivered(globalIndex, lane)   :1442-1449
   │  ├─ kind:"lane-down" → triggerLaneFailover(lane)        :1464-1469
   │  └─ kind:"complete" → scheduler.markRemainingDelivered() :1471-1473
   ├─ stallWatchdog = setInterval(..., 500)   :1511-1544
   │  ├─ chưa confirmed & ≥ 2500ms → triggerLaneFailover     :1524-1528
   │  └─ đã confirmed & im ≥ 12000ms → triggerLaneFailover   :1534-1539
   ├─ triggerLaneFailover def :1004 → scheduler.triggerAlphaFailover() :1009 / triggerBetaFailover() :1031
   ├─ runLaneWorker("alpha") & runLaneWorker("beta") song song  :1636
   │  ├─ scheduler.inFlightCountForLane(lane) ≥ MAX_IN_FLIGHT_PER_LANE → waitForWorkerSignal   :1561
   │  ├─ scheduler.nextForLane(lane)                    :1566 (def dual-relay-scheduler.ts:108)
   │  ├─ encryptPayload(keys.aesKey, {kind:"chunk", globalIndex, lane, dataB64})   :1602-1608
   │  └─ conn.sendJson(encryptedFrame)                  :1611
   ├─ chờ finishedPromise (timeout 30s)                 :1654-1662
   ├─ finishSession(true)                               :1672
   ├─ return { manifest, resumedChunks, alphaDelivered, betaDelivered, failoverRerouted, durationMs }   :1679-1686
   ├─ catch: finishSession(false) → throw              :1687-1691
   └─ finally: clearStallWatchdog / alphaConn.close / betaConn.close   :1692-1697
```

### 5.2 Nhận — `enhanced-client.ts:1717` `receiveEnhancedTransfer()`

```
ReceiveView (UI)
├─ handleStartReceive()                 ReceiveView.tsx:549
├─ prepareEnhancedRelayContext()        ReceiveView.tsx:655 → enhanced-client.ts:383
└─ receiveEnhancedTransfer()            ReceiveView.tsx:664 → enhanced-client.ts:1717
   ├─ deriveEnhancedRoom()              :1737
   ├─ openEnhancedChannels(room, "receiver", ...)   :1840-1854 (onPeerCount: handlePeerCount :1851)
   ├─ new Pake(codephrase, 0, "p256", "peer-transfer", room)   :1881
   ├─ tạo pakeInitMsg { type:"pake-init", sessionId, pakeB64 }  :1916-1920
   ├─ scheduleAdaptiveRetry(gửi pake-init)   :1933 (def :303, chu kỳ PAKE_INIT_RETRY_MS=350ms)
   ├─ chờ t:"pake-reply"               :1937-1941
   ├─ derivePeerKeys(...)              :1967
   ├─ confirmPeerKey(keys.confirmationB, replyMsg.confirmB64)  :1988
   ├─ broadcastControlMsg(pakeConfirmMsg)   :2008-2011 (retry qua scheduleAdaptiveRetry)
   ├─ loop chờ manifest: decryptPayload → kind:"manifest"   :2017-2029
   ├─ reconcileLanes()                 :2044-2066 — giao lane sống 2 đầu
   ├─ protocolEventBus.initChunks(...) :2069
   ├─ cache.loadMap()                  :2073 → default adapter :59 → resume-cache.ts:94 loadVerifiedChunkMap()
   │                                   (indexedDB.open("crocflow-resume-db") resume-cache.ts:36)
   ├─ computeResumePlan(manifest, new Set(cachedMap.keys()))   :2074-2075 → manifest.ts:185
   ├─ onManifestOffer?(manifest, resumePlan)                   :2077-2078
   ├─ ghép các chunk đã có trong cache → skips   :2090-2100
   ├─ missingIndices = chunks chưa có   :2102-2104
   ├─ broadcastControlMsg(encryptPayload(keys.aesKey, {kind:"resume-plan", missingIndices, skippedCount, dualRelayAccepted, activeLanes}))  :2114-2123
   ├─ loop nhận chunk (while chunkBuffers.size < totalChunks)  :2142-2152
   │  ├─ decryptPayload(keys.aesKey, next.msg)   :2148
   │  ├─ trùng chunk → gửi lại chunk-ack         :2157-2168
   │  ├─ sha256Hex(bytes) == desc.sha256         :2172-2177 (manifest.ts:96)
   │  ├─ chunkBuffers.set(globalIndex, bytes)    :2179
   │  ├─ cache.save({sessionKey: room, filePath, chunkIndexInFile, sha256, data})  :2188-2194
   │  │   → default adapter :60 → resume-cache.ts:49 saveVerifiedChunk()
   │  └─ sendControlMsg(encryptPayload({kind:"chunk-ack", globalIndex, lane}), next.lane)  :2197-2204
   ├─ ghép file theo manifest.files             :2253-2265
   ├─ sha256Hex(assembled) == fileEntry.fileSha256  :2267-2270
   ├─ encryptPayload({kind:"complete", totalVerified})   :2282-2285
   ├─ gửi complete trên alphaConn + betaConn (mọi lane sống)   :2288-2304
   ├─ await alphaConn?.flush?.() & betaConn?.flush?.()         :2308-2311
   ├─ finishSession(true)                        :2315
   ├─ return { manifest, resumePlan, files, alphaReceived, betaReceived, durationMs }  :2322-2329
   ├─ catch: finishSession(false) → throw        :2330-2334
   └─ finally: cancel retries / pakeInstance.release() / close alpha & beta   :2335-2345
```

> Enhanced **không viết lại transport**: nó gọi lại `connectRelay`/`CrocSocket` của Standard cho profile `public` (`enhanced-client.ts:21`, `:533`→`connectRelay`), và gọi thẳng `/ws-dual` cho profile lab (`openLocalWsChannel` `:425`). Nó cũng gọi lại `Pake`, `derivePeerKeys`, `confirmPeerKey` của Standard (`:19-20`, `:1188`, `:1881`, `:1202`, `:1253`, `:1967`, `:1988`).
>
> **Chiều `complete`:** receiver gửi `complete` sau khi ghép + verify toàn file (`:2253-2311`); sender nhận `complete` ở `ackLoop` và gọi `scheduler.markRemainingDelivered()` (`:1471-1473`) cho các chunk chưa kịp có `chunk-ack` trên lane chậm, rồi mới `finishSession` (`:1672`).

---

## 6. Phía server — chuỗi gọi hàm trong `server.ts`

```
createCrocFlowServer()                    server.ts:60
├─ parseBridgeConfig(process.env)         :61 → bridge-allowlist.ts:119
├─ new LocalDualRelayNode()               :62 → local-dual-relay.ts:63
├─ app.get("/healthz")                    :103 → res.status(200).send("ok\n") :105
├─ app.get("/api/runtime-config")         :109 → res.json(buildRuntimeConfig()) :111
├─ app.get("/config.js")                  :114 → res.send(`window.__CROC_RUNTIME_CONFIG__ = ${JSON.stringify(runtimeConfig)};`) :119
├─ app.get("/api/relays/status")          :122 → res.json({ publicRelays: bridgeConfig.relayHosts.map(...), localDualRelay: dualRelayNode.getStats(), allowedPorts }) :124-136
├─ app.get("/api/relays/ping")            :139
│  ├─ target alpha|beta → fake RTT        :141-151
│  └─ target public → resolveAllowedTarget() :157 → measureTcpRtt() :162 (def :34, net.createConnection :37)
├─ httpServer = http.createServer(app)     :178
├─ wssBridge / wssDual = new WebSocketServer({ noServer: true, maxPayload: 64*1024*1024 })   :179-180
├─ httpServer.on("upgrade")               :182
│  ├─ path "/ws"                          :192
│  │  ├─ resolveAllowedTarget(bridgeConfig, relay, port)   :193 → nếu !ok → socket.write(403/400) :198-203
│  │  ├─ upstream = net.createConnection({host: target.host, port: target.port})   :205
│  │  ├─ upstream.once("connect") → wssBridge.handleUpgrade(req, socket, head, (ws) => {   :223-227
│  │  │  ├─ ws.on("message") → upstream.write(data)        :235-247
│  │  │  ├─ upstream.on("data") → ws.send(chunk, {binary:true})   :249-253
│  │  │  └─ teardown(): destroy upstream + close ws        :255-266
│  │  │  } :267
│  │  └─ return
│  └─ path "/ws-dual"                     :272
│     ├─ isValidLocalChannel(channel) || isValidRoomId(room)  :277 (local-dual-relay.ts:36, :43)
│     └─ wssDual.handleUpgrade(...) → dualRelayNode.join(channel, room, role, ws)   :283-285
└─ listen(port, host)                     :328-330 → httpServer.listen(...) :330
```

`server/bridge-allowlist.ts` — chuỗi kiểm tra duy nhất cho mọi kết nối ra ngoài:
- `parseBridgeConfig(env)` — `bridge-allowlist.ts:119`; gọi `sanitizeRelayHost` `:124` (def `:100`), lọc `isPrivateOrLoopbackHost` `:125` (def `:64`), fallback host mặc định `:127`, ports mặc định `:134`, trả `{ relayHosts, allowedPorts, relayPassword }` `:138`.
- `resolveAllowedTarget(config, indexParam, portParam)` — `bridge-allowlist.ts:149`; kiểm index `:159`, port nằm trong `allowedPorts` `:168`, host không private/loopback `:176-177`.

---

## 7. Tầng crypto chạy xa (Web Worker) — vì sao

```
UI / Orchestration
   └─ protocolEngine()           engine.ts:268 (class CrocProtocolEngine :16)
        ├─ startWorker()         engine.ts:53 → new Worker(new URL("./engine-worker.ts", import.meta.url), …) :56
        └─ postMessage({id, method, args})   engine.ts:93
             └─ engine-worker.ts:16 addEventListener("message")  (tuần tự hoá bằng tail = tail.then :15, :18)
                  ├─ kiểm methods.has(method) :20-24 (chặn constructor/get/start :22)
                  └─ operations[method](...args) :25-26
                       └─ ProtocolOperations   operations.ts:14
                            ├─ pakes  = new Map<number, Pake>()     operations.ts:16
                            ├─ ciphers = new Map<number, CryptoKey>() :17
                            ├─ hashes  = new Map<number, XXH64>()  :18
                            ├─ pakeInit/pakeInitWithIdentities → start(new Pake(...)) :19-29
                            ├─ cipherInit → ciphers.set(handle, cipher) :63
                            └─ hashInit → hashes.set(handle, new XXH64()) :85-87
```

Lý do tách (kèm vị trí trong code):
1. **Không chặn UI**: worker riêng, mọi lời gọi từ UI/main thread chỉ là `postMessage` (`engine.ts:93`); worker serialize tuần tự (`engine-worker.ts:15`).
2. **Cô lập khoá**: `CryptoKey`/`Pake`/`XXH64` chỉ nằm trong `Map` của `ProtocolOperations` (`operations.ts:16-18`); main thread cầm số `handle`, giải phóng bằng `pakeRelease` (`operations.ts:45`) / `cipherRelease` (`:66`) / `hashRelease` (`:98`).
3. **Một cơ chế chung**: Standard gọi qua engine (`client.ts:404`, `:459`, `:472`, `:514`; `relay.ts:73-93`); Enhanced gọi thẳng `new Pake(...)` (`enhanced-client.ts:1188`, `:1881`) và `derivePeerKeys`/`confirmPeerKey` (`:1202`, `:1253`, `:1967`, `:1988`) — cùng module `pake.ts`/`key.ts`.

Luồng tính hash file lặp lại mô hình worker: `hashFileContents()` (`hash.ts:26`) → nếu `"sha256"` gọi `hashSHA256Blob` (`:32`) → `SHA256Hasher` (`sha256.ts:8`, tạo worker `new Worker(new URL("./sha256-worker.ts", ...))` `:22`); nếu `"xxhash"` gọi `engine.hashInit/hashUpdate/hashFinal` (`hash.ts:34`, `:43`, `:46` → `operations.ts:85-95`).

---

## 8. Đường ngược: từ protocol về UI

```
client.ts / enhanced-client.ts
   ├─ protocolEventBus.setPakeStep(step, state)       event-bus.ts:158  — room → pake → hkdf → confirm → stream
   │     gọi tại: client.ts:420, :441, :452, :469-470, :481-482, :505-506, :916, :938, :942, :972-973, :983-984, :1000-1001, :1282
   │              enhanced-client.ts:835, :847, :918, :1197-1198, :1218-1219, :1258-1259, :1671, :1745, :1963-1964, :1984-1985, :2000-2001, :2314
   ├─ protocolEventBus.logEvent({kind: "relay" | "pake" | "manifest" | "chunk" | "failover" | ...})   event-bus.ts:207
   │     gọi tại: client.ts:442, :507, :1002 ; enhanced-client.ts:825, :919, :1260, :1308, :1361, :1386…
   ├─ protocolEventBus.finishSession(ok, message)     event-bus.ts:217
   │     gọi tại: client.ts:551, :726, :1283, :1290 ; enhanced-client.ts:1672, :1689, :2315, :2332
   │        │
   │        ▼  (event-bus.ts:111 getSnapshot(); :115 subscribe(listener))
   │   ProtocolInspector.tsx:105 useState(() => protocolEventBus.getSnapshot())
   │                          :110 return protocolEventBus.subscribe(setSnap)
   │
   ├─ callbacks.onStatus / onProgress / onFileComplete  → SendView/ReceiveView setState → thanh tiến độ
   │     ví dụ: client.ts:672-680 onProgress (sender), :702-710 onProgress (chunk), :1212-1230 onProgress (receiver)
   │            enhanced-client.ts reportProgress :958 → onProgress / onFileProgress (calculateManifestFileProgress :977, :2226)
   └─ RollingMetricsTracker (lib/metrics.ts:30)  ← nuôi bởi progress → speed/ETA/stall
         dùng trong UI metrics (useRollingMetrics metrics.ts:264); Enhanced dùng calculateFileProgress :194 / calculateManifestFileProgress :229
```

Đây là lý do tầng điều phối **không import React**: nó chỉ phát event/callback (`client.ts:53 import { protocolEventBus }`; `enhanced-client.ts:13`), UI tự subscribe (`ProtocolInspector.tsx:110`).

---

## 9. Ba trục phụ cần biết sơ

### A. Chọn đường đi (Relay Profile)
```
UI chọn profile
  → relay-manager.ts:232 saveRelayProfile(...) / :216 loadRelayProfile(...)
  → relay-manager.ts:254 getRelayProfileEndpoints(...) :89 probePublicRelays(...) :164 findFastestRelay(...)
  → bridge-origin.ts:160 resolveBridgeOrigin(...) :178 bridgeHttpURL(...) :188 bridgeWsURL(...) :41 deriveBridgeURL(...)
  → bridge-client.ts:109 fetchBridgeStatus(...) :102 fetchBridgeHealth(...) :131 ensureRuntimeConfig(...) :72 extractBridgePublicConfig(...)
  → App.tsx:11-17 import các hàm trên; truyền `relayProfile` xuống:
      client.ts — Standard dùng bridge /ws qua connectRelay → CrocSocket.connect (transport.ts:110)
      enhanced-client.ts — Enhanced: public → connectRelay (openPublicCrocChannel :533, :695)
                                      local-lab → openLocalWsChannel (:425, :745) → WebSocket /ws-dual
      native-tcp.ts:43 hasNativeDirectTcp() → transport.ts:108-109 rẽ sang TCP thẳng
```
Evidence biến thể: `prepareEnhancedRelayContext` chọn nhánh lab/public tại `enhanced-client.ts:395-403`; `sendEnhancedTransfer` truyền `relayProfile` xuống `openEnhancedChannels` tại `:1108-1120`; `receiveEnhancedTransfer` tại `:1840-1854`.

### B. Android native
```
CrocSocket.connect()                     transport.ts:94
  ├─ hasNativeDirectTcp() && relayAddress  transport.ts:108 → native-tcp.ts:43
  └─ connectNativeRelaySocket(relayAddress, port)   transport.ts:109 → native-tcp.ts:169
       └─ dùng window.CrocDirectTcp (native-tcp.ts:106, :125 send, :131 close)
            └─ Java CrocDirectTcpBridge.java
                 ├─ ALLOWED_HOSTS = 1..4.getcroc.com                 :34
                 ├─ connect(connectionId, host, port)                :49
                 │    kiểm host∈ALLOWED_HOSTS && 9009 ≤ port ≤ 9017  :51
                 ├─ open(): new Socket() → socket.connect(InetSocketAddress, CONNECT_TIMEOUT_MS)  :179-184
                 └─ đọc/ghi luồng → emit("open" | "data" | "close" | "error")  :189, :197, :202, :208
```
Client đăng ký callback `window.__crocDirectTcpEvent = (eventJson) => …` (`native-tcp.ts:31`); kiểm tra tồn tại bridge `typeof window === "undefined" || !window.CrocDirectTcp` (`:30`). Mọi lớp phía trên (`relay.ts`, `client.ts`, Enhanced) không đổi gì — chứng minh bằng `client.ts:433` `connectRelay(settings, …)` không hề rẽ nhánh native.

### C. Resume
```
Enhanced receiver:
  cache.loadMap()                       enhanced-client.ts:2073 → resume-cache.ts:94 loadVerifiedChunkMap()
  computeResumePlan(manifest, knownKeys) enhanced-client.ts:2075 → manifest.ts:185
  lưu chunk đã verify: cache.save(...)   enhanced-client.ts:2188-2194 → resume-cache.ts:49 saveVerifiedChunk()
  DB: indexedDB.open("crocflow-resume-db", 1)   resume-cache.ts:3-4, :36
  seed cache lúc bắt đầu demo: ephemeralCache enhanced-client.ts:2466 → clearResumeCache() (resume-cache.ts:137)
Standard: không có module resume; receiveFiles chỉ nhận từ đầu (client.ts:900; không import resume-cache — `client.ts:1-53`).
```

---

## 10. Vì sao tầng này gọi tầng kia (hợp đồng giữa các lớp)

| Lời gọi | Vì sao tách lớp như vậy | Evidence |
|---|---|---|
| UI → `sendFiles` / `sendEnhancedTransfer` | UI chỉ biết "file + codephrase"; state machine, huỷ, retry nằm ở lớp điều phối để UI đơn giản và test được không cần DOM | `SendView.tsx:385`, `:472`; test gọi trực tiếp `sendEnhancedTransfer`/`receiveEnhancedTransfer` tại `enhanced-transfer.test.ts:8-13` |
| Điều phối → `protocolEngine()` | Toán mật mã nặng/nhạy cảm; đẩy sang worker để không block UI và cô lập khoá | `client.ts:404`, `:459`, `:472`, `:514`; `engine.ts:56`, `:93`; `operations.ts:16-18` |
| Điều phối → `connectRelay` / `CrocSocket` | Điều phối chỉ cần "gửi/nhận gói byte"; đóng khung và chọn WebSocket hay TCP native do transport lo | `client.ts:433`, `:930`; `relay.ts:66`; `transport.ts:108-110` |
| `CrocSocket` → `server.ts` `/ws` | Browser không mở TCP thô; server làm cầu và chịu trách nhiệm allowlist (một chỗ kiểm soát duy nhất) | `transport.ts:110` (WebSocket tới `/ws`); `server.ts:192-197`; `bridge-allowlist.ts:149-177` |
| `server.ts` → TCP relay | Relay chỉ là bên ghép phòng; server không cần hiểu protocol, chỉ pipe byte | `server.ts:205`, `:235-247`, `:249-253` |
| Enhanced → lại `connectRelay`/`CrocSocket`/`Pake`/`key` | Tái dùng toàn bộ transport + crypto của Standard, chỉ thêm lớp "2 lane + ack + resume" phía trên | `enhanced-client.ts:19-21`, `:533`, `:695`, `:1188`, `:1202` |
| Điều phối → `event-bus` (một chiều) | Tách quan sát khỏi logic: test chạy được không cần UI; Inspector chỉ là một subscriber | `client.ts:53`, `:551`; `enhanced-client.ts:13`, `:1672`; `event-bus.ts:115`, `:217`; `ProtocolInspector.tsx:110` |

---

## 11. Tóm tắt bằng lời (12 dòng)

1. Người dùng bấm gửi/nhận → UI (`SendView.tsx:339`/`ReceiveView.tsx:549`) gọi đúng một hàm điều phối (Standard `client.ts:387`/`:900` hoặc Enhanced `enhanced-client.ts:867`/`:1717`).
2. Hàm điều phối lấy `protocolEngine()` (`engine.ts:268`) để có sẵn công cụ crypto trong worker.
3. Nó gọi `connectRelay()` (`relay.ts:54`) để vào phòng; hàm này dùng `CrocSocket.connect` (`transport.ts:94`) mở WebSocket tới `server.ts` `/ws` (`server.ts:192`), server kiểm `resolveAllowedTarget` (`bridge-allowlist.ts:149`) rồi `net.createConnection` (`server.ts:205`) tới relay; trên Android, `transport.ts:108-109` rẽ sang `connectNativeRelaySocket` (`native-tcp.ts:169`).
4. `connectRelay` tự bắt tay nhẹ với relay (`relay.ts:73-96`: `pakeInit` `"siec"` → `pakeUpdate` → `deriveKey` → gửi room → nhận `"ok"` `:97`).
5. Hai máy gặp nhau: receiver gửi `HANDSHAKE` (`client.ts:940`) và khởi tạo PAKE (`:945`, `:954`); sender `waitForHandshake` (`:450`) rồi chạy PAKE (`:459` → `pakeUpdate` `:468` → `derivePeerKeys` `:472` → `confirmPeerKey` `:496`) → có khoá AEAD (`cipherInit` `:514`).
6. Standard mở kênh dữ liệu (`openDataConnections` `client.ts:517`/`:1011`), gửi `fileinfo` (`:529-536`/nhận `:1032`), chờ/gửi `recipientready` (`:655`/`:1249`), bắn chunk 32 KiB qua `sendFileData` (`:682`, def `:346`); receiver `DataReceiver.read` (`:804`) → `decodeChunk` (`:814`) → `writeAt` (`:880`), `verifySink` (`:1266`); xong `finished` (`:548-549`/`:1277-1281`).
7. Enhanced mở 2 lane (`openEnhancedChannels` `enhanced-client.ts:1108`/`:1840`) → receiver gửi `pake-init` retry 350ms (`:1919`, `:1933`) → sender gửi `manifest` (`:1274-1281`) → receiver tính `resume-plan` (`:2073-2075`) và gửi lại (`:2114-2123`) → sender `new DualRelayScheduler` (`:1404`) chia chẵn/lẻ (`dual-relay-scheduler.ts:108`), mỗi chunk chờ `chunk-ack` (`enhanced-client.ts:1442-1449`); lane lỗi/stall thì `triggerLaneFailover` (`:1004`, `:1511-1544`); receiver verify từng chunk (`:2172`), lưu cache (`:2188`), ghép + verify toàn file (`:2253-2270`), rồi gửi `complete` cả 2 lane + `flush()` (`:2282-2311`); sender nhận `complete` → `markRemainingDelivered()` (`:1471-1473`).
8. Trong suốt phiên, cả hai chế độ phát event qua `protocolEventBus` (`setPakeStep` `event-bus.ts:158`, `logEvent` `:207`, `finishSession` `:217`) — `ProtocolInspector.tsx:110` subscribe và tiến độ UI đọc từ callbacks.
9. Kết thúc: file đã lưu + hash khớp, `finishSession` (`client.ts:1283`/`enhanced-client.ts:2315`), socket đóng trong `finally` (`client.ts:735`, `:1300`; `enhanced-client.ts:1695-1696`, `:2343-2344`); nếu lỗi thì `reportPeerError` (`client.ts:216`, gọi `:727`, `:1291`) và đóng tài nguyên.
10. Relay và server không bao giờ thấy nội dung file hay codephrase; chúng chỉ thấy tên room và byte đã mã hoá — server chỉ pipe byte (`server.ts:235-253`), relay chỉ nhận `engine.encrypt(room)` (`relay.ts:81-93`).
11. Mọi con đường ra mạng đi qua một trong hai chỗ: `server.ts` `/ws` (allowlist `bridge-allowlist.ts:149`) hoặc `CrocDirectTcpBridge.java:49-59` (APK, allowlist `:34`, `:51`).
12. Vì vậy muốn truy một lỗi: bắt đầu từ hàm điều phối (`client.ts:387`/`:900` hoặc `enhanced-client.ts:867`/`:1717`) → xem event trong Inspector (`ProtocolInspector.tsx:105-110`) → kiểm transport (`transport.ts:94` nhánh `:108-110`) và đường vào (`/ws` `server.ts:192` hay `/ws-dual` `server.ts:272`) → kiểm relay/room (`relay.ts:54`, `local-dual-relay.ts:81`) → cuối cùng mới vào crypto (`engine.ts:93`, `operations.ts:14`).
