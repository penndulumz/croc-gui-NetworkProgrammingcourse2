/**
 * Internationalization (i18n) Engine for CrocFlow.
 * Provides type-safe bilingual support (English and Vietnamese)
 * with reactive locale switching, persistence in localStorage, and fallback handling.
 */

export type Locale = "vi" | "en";

export interface Translations {
  common: {
    appName: string;
    tagline: string;
    loading: string;
    success: string;
    error: string;
    cancel: string;
    confirm: string;
    copy: string;
    copied: string;
    save: string;
    saved: string;
    delete: string;
    clear: string;
    refresh: string;
    close: string;
    open: string;
    all: string;
    bytes: string;
    speed: string;
    eta: string;
    status: string;
    actions: string;
    online: string;
    offline: string;
    connected: string;
    disconnected: string;
    active: string;
    idle: string;
    themeLight: string;
    themeDark: string;
    language: string;
    vietnamese: string;
    english: string;
    switchLang: string;
    installed: string;
    installApp: string;
    skipToMain: string;
    mainNavAria: string;
    mobileNavAria: string;
    homeAria: string;
    switchToDark: string;
    switchToLight: string;
    bridgeAndroidDirect: string;
    bridgeConnecting: string;
    bridgeLocal: string;
    bridgeDisconnected: string;
    relayStatusPill: string;
    relayManageHint: string;
    relayLocalLabel: string;
    relayPublicLabel: string;
    stalled: string;
    clipboardError: string;
  };
  pwa: {
    installedStatus: string;
    installAria: string;
    installCompactBtn: string;
    installFullBtn: string;
    modalAria: string;
    modalTitle: string;
    modalSubtitle: string;
    closeModalAria: string;
    iosStep1Prefix: string;
    iosStep1Strong: string;
    iosStep1Suffix: string;
    iosStep2Prefix: string;
    iosStep2Strong: string;
    iosStep3Prefix: string;
    iosStep3Strong: string;
    iosStep3Suffix: string;
    androidStepLabel: string;
    androidStepBody: string;
    androidStepStrong: string;
    desktopStepLabel: string;
    desktopStepBody: string;
    desktopStepStrong: string;
    localTipLabel: string;
    localTipBody: string;
    understoodBtn: string;
    offlineBanner: string;
  };
  nav: {
    send: string;
    sendShort: string;
    sendSummary: string;
    receive: string;
    receiveShort: string;
    receiveSummary: string;
    relays: string;
    relaysShort: string;
    relaysSummary: string;
    history: string;
    historyShort: string;
    historySummary: string;
    docs: string;
    docsShort: string;
    docsSummary: string;
    protocolInspector: string;
    hideInspector: string;
    showInspector: string;
    mobileInspectorToggle: string;
  };
  send: {
    title: string;
    subtitle: string;
    modeStandardTitle: string;
    modeStandardDesc: string;
    modeEnhancedTitle: string;
    modeEnhancedDesc: string;
    fileTab: string;
    folderTab: string;
    textTab: string;
    dragDropText: string;
    dragDropFolderText: string;
    browseFiles: string;
    browseFolders: string;
    selectedCount: string;
    totalSize: string;
    clearFiles: string;
    textPlaceholder: string;
    textCharCount: string;
    secretPhrase: string;
    regeneratePhrase: string;
    phraseHint: string;
    optionsTitle: string;
    dualRelayTitle: string;
    dualRelayDesc: string;
    fastestRelayTitle: string;
    fastestRelayDesc: string;
    chunkSizeLabel: string;
    frequentPeersTitle: string;
    quickSendTo: string;
    startSendBtn: string;
    sendingBusy: string;
    cancelBtn: string;
    simulateFailoverBtn: string;
    switchRelayBtn: string;
    qrTitle: string;
    qrHint: string;
    cliCommandHint: string;
    sendSuccess: string;
    sendError: string;
    payloadFiles: string;
    payloadText: string;
    payloadTextTitle: string;
    dualRelayOption: string;
    fastestRelayOption: string;
    relaySelectLabel: string;
    relaySelectAuto: string;
    relaySelectCustomGroup: string;
    chunk16k: string;
    chunk64k: string;
    chunk256k: string;
    textFieldLabel: string;
    textFieldPlaceholder: string;
    textFieldHint: string;
    dropTitle: string;
    dropSubtitle: string;
    removeFileAriaPrefix: string;
    peerSelectPlaceholder: string;
    clearPeerTitle: string;
    qrBtn: string;
    copyCliPrefix: string;
    copyLinkBtn: string;
    closeModalAria: string;
    transferring: string;
    cancelledStatus: string;
    invalidCodeError: string;
    noFilesStandardError: string;
    noTextError: string;
    textLimitError: string;
    noFilesEnhancedError: string;
    standardSuccess: string;
    textHistoryName: string;
    perFileProgress: string;
    doneCount: string;
    moreFilesSuffix: string;
  };
  receive: {
    title: string;
    subtitle: string;
    enterCodeLabel: string;
    codePlaceholder: string;
    connectBtn: string;
    connectingBusy: string;
    modeAutoDetected: string;
    offerTitle: string;
    offerFilesCount: string;
    offerTotalSize: string;
    acceptBtn: string;
    rejectBtn: string;
    downloadingTitle: string;
    downloadSuccess: string;
    downloadError: string;
    downloadZipBtn: string;
    saveFolderBtn: string;
    folderTreeTitle: string;
    resumeCacheTitle: string;
    resumeCacheSummary: string;
    clearResumeCacheBtn: string;
    chunksCached: string;
    bytesCached: string;
    noCachedData: string;
    previewText: string;
    codeInputLabel: string;
    scanQrBtn: string;
    scanQrTitle: string;
    scanQrInstruction: string;
    qrScannedSuccess: string;
    invalidQrError: string;
    cameraPermissionError: string;
    qrScanError: string;
    dualRelayOption: string;
    relayHintLabel: string;
    receivingStatus: string;
    cancelledStatus: string;
    invalidCodeError: string;
    confirmTextOffer: string;
    confirmFilesOffer: string;
    filesUnit: string;
    resumeMatchesPrefix: string;
    chunksAvailable: string;
    saveFileBtn: string;
    saveAllFilesBtn: string;
    savedToFolderPrefix: string;
    savedToFolderSuffix: string;
    decryptedTextLabel: string;
    verifiedFilesHeading: string;
    savedToDownloads: string;
    originalFolderPrefix: string;
    resumeRefreshAria: string;
    cachedChunksLabel: string;
    cachedSizeLabel: string;
    cachedSessionsLabel: string;
    textSuccess: string;
    standardFilesPrefix: string;
    enhancedFilesPrefix: string;
    skippedChunksSuffix: string;
  };
  relays: {
    title: string;
    subtitle: string;
    profilePublic: string;
    profilePublicDesc: string;
    profileLocalLab: string;
    profileLocalLabDesc: string;
    profileCustom: string;
    profileCustomDesc: string;
    measureRttBtn: string;
    measuring: string;
    addCustomRelayBtn: string;
    rankTitle: string;
    fastestNode: string;
    latencyMs: string;
    bytesRelayed: string;
    framesRelayed: string;
    customModalTitle: string;
    customNameLabel: string;
    customHostLabel: string;
    customPortLabel: string;
    customPasswordLabel: string;
    customTitle: string;
    customDesc: string;
    customEmpty: string;
    customEditBtn: string;
    customDeleteBtn: string;
    customProbeBtn: string;
    customCancelBtn: string;
    customInvalidHost: string;
    customInvalidPort: string;
    customNotAllowedBadge: string;
    customTag: string;
    saveRelayBtn: string;
    bridgeOriginTitle: string;
    bridgeOriginDesc: string;
    bridgeOriginLabel: string;
    bridgeOriginSaveBtn: string;
    bridgeOriginTestBtn: string;
    bridgeOriginClearBtn: string;
    bridgeOriginNativeNotice: string;
    bridgeOriginSameOrigin: string;
    bridgeOriginActive: string;
    bridgeOriginInvalid: string;
    bridgeOriginTesting: string;
    bridgeOriginTestOk: string;
    bridgeOriginTestFail: string;
    androidDirectBanner: string;
    androidLocalLabDisabled: string;
    alphaCardTitle: string;
    betaCardTitle: string;
    activeRooms: string;
    chunks: string;
    colNode: string;
    colAddress: string;
    colLatency: string;
    defaultTag: string;
    pingError: string;
    localAlphaName: string;
    localBetaName: string;
    publicPrimaryName: string;
    publicNodePrefix: string;
    selfHostedTitle: string;
    selfHostedDesc: string;
    selfHostGuideTitle: string;
    selfHostGuideDesc: string;
    selfHostCommandLabel: string;
    selfHostServerLabel: string;
    selfHostCopyBtn: string;
    selfHostCopied: string;
    lanHostTitle: string;
    lanHostDesc: string;
    lanHostRunningBadge: string;
    lanHostStoppedTitle: string;
    lanHostStoppedDesc: string;
    lanHostUnknown: string;
    lanHostJoinLabel: string;
    lanHostCopyBtn: string;
    lanHostCopied: string;
    lanHostJoinHint: string;
    lanHostCertNote: string;
    lanHostAddressesLabel: string;
    lanHostUseProfileBtn: string;
    lanHostProfileActive: string;
    lanHostServerHint: string;
    lanHostStartBtn: string;
    lanHostStopBtn: string;
    lanHostStartingBtn: string;
    lanHostStoppingBtn: string;
    lanHostDesktopHint: string;
    lanHostDesktopStoppedDesc: string;
    lanHostAndroidDesc: string;
    lanHostAndroidHint: string;
    lanHostAndroidStoppedDesc: string;
  };
  history: {
    title: string;
    subtitle: string;
    deviceAliasTitle: string;
    deviceAliasHint: string;
    saveAliasBtn: string;
    groupPassphraseTitle: string;
    groupPassphraseDesc: string;
    newGroupBtn: string;
    groupNameLabel: string;
    groupSecretLabel: string;
    deriveCodeBtn: string;
    currentMonthCode: string;
    useForSendBtn: string;
    useForReceiveBtn: string;
    peerPresetsTitle: string;
    peerPresetsDesc: string;
    addPeerBtn: string;
    peerAliasLabel: string;
    peerNotesLabel: string;
    transferHistoryTitle: string;
    filterAll: string;
    filterSend: string;
    filterReceive: string;
    searchPlaceholder: string;
    clearHistoryBtn: string;
    noHistoryYet: string;
    currentAliasLabel: string;
    groupSecretPlaceholder: string;
    groupValidationError: string;
    groupEmpty: string;
    groupRotatesLabel: string;
    groupFingerprintLabel: string;
    groupDeriving: string;
    searchPeersPlaceholder: string;
    searchPeersAria: string;
    editPeerTitle: string;
    addPeerTitle: string;
    profileSelectAria: string;
    profileDefaultOption: string;
    profilePublicOption: string;
    profileLocalOption: string;
    quickSendBtn: string;
    lastSeenPrefix: string;
    noPeersMatch: string;
    noPeersYet: string;
    peerAliasError: string;
    peerUpdatedPrefix: string;
    peerSavedPrefix: string;
    searchHistoryAria: string;
    colDirectionPayload: string;
    colProtocolVerify: string;
    colTimestamp: string;
    modeDualRelay: string;
    modeManifest: string;
    failoverTriggeredTag: string;
    resumedChunksTag: string;
    freshTransferTag: string;
    badgeLocalLab: string;
    badgePublic: string;
  };
  inspector: {
    title: string;
    subtitle: string;
    pakeHandshake: string;
    chunkGrid: string;
    throughputGraph: string;
    eventLog: string;
    exportLogBtn: string;
    legendAlpha: string;
    legendBeta: string;
    legendVerified: string;
    legendResumed: string;
    legendFailover: string;
    legendPending: string;
    liveEngineHint: string;
    statusRunning: string;
    statusDone: string;
    exportShortBtn: string;
    resetAria: string;
    sectionHandshake: string;
    handshakeTag: string;
    sectionChunks: string;
    chunksEmpty: string;
    sectionThroughput: string;
    throughputEmpty: string;
    sectionEvents: string;
    eventsEmpty: string;
    pakeSteps: {
      room: string;
      pake: string;
      hkdf: string;
      confirm: string;
      stream: string;
    };
    busEvents: {
      sendStarted: string;
      receiveStarted: string;
      sessionComplete: string;
      sessionError: string;
    };
    chunkTitles: {
      pending: string;
      alpha: string;
      beta: string;
      verified: string;
      resumed: string;
      failover: string;
    };
  };
  docs: {
    title: string;
    subtitle: string;
    tabNetworking: string;
    tabArchitecture: string;
    tabDemo: string;
    downloadsTitle: string;
    pwaTitle: string;
    androidTitle: string;
    desktopTitle: string;
    exportReportBtn: string;
    interactiveDemoTitle: string;
    runFailoverDemoBtn: string;
    runResumeDemoBtn: string;
    severAlphaBtn: string;
    demoRunning: string;
    demoSuccess: string;
    sandboxBadge: string;
    sandboxNote: string;
    stopDemoBtn: string;
    cliInteropTitle: string;
    cliInteropBody: string;
    pwaCardDesc: string;
    installSectionTitle: string;
  };
  modeSelector: {
    ariaLabel: string;
    standardTab: string;
    enhancedTab: string;
    compareTitle: string;
    standardTitle: string;
    standardPoint1: string;
    standardPoint2: string;
    standardPoint3: string;
    enhancedTitle: string;
    enhancedPoint1: string;
    enhancedPoint2: string;
    enhancedPoint3: string;
    understoodBtn: string;
    compareBtnTitle: string;
    closeBtn: string;
  };
  streamInspector: {
    toggleBtn: string;
    relayAlpha: string;
    relayBeta: string;
    evenChunks: string;
    oddChunks: string;
    failover: string;
    failoverRerouted: string;
    resumeDb: string;
    cachedSkip: string;
    rttLabel: string;
    statusNormal: string;
    statusSevered: string;
  };
  relayProfile: {
    activeLabel: string;
    localLabTitle: string;
    lanHostTitle: string;
    publicRelaysTitle: string;
    switchBtn: string;
    switchToLocalTitle: string;
    switchToPublicTitle: string;
    standardLocalNoticeTitle: string;
    standardLocalNoticeBody: string;
    standardLanHostNotice: string;
  };
}

export const DICTIONARY: Record<Locale, Translations> = {
  vi: {
    common: {
      appName: "CrocFlow",
      tagline: "Truyền tệp mã hóa đầu-cuối",
      loading: "Đang tải...",
      success: "Thành công",
      error: "Đã xảy ra lỗi",
      cancel: "Hủy bỏ",
      confirm: "Xác nhận",
      copy: "Sao chép",
      copied: "Đã chép!",
      save: "Lưu lại",
      saved: "Đã lưu!",
      delete: "Xóa",
      clear: "Xóa sạch",
      refresh: "Làm mới",
      close: "Đóng",
      open: "Mở",
      all: "Tất cả",
      bytes: "Dung lượng",
      speed: "Tốc độ",
      eta: "Thời gian còn",
      status: "Trạng thái",
      actions: "Thao tác",
      online: "Trực tuyến",
      offline: "Ngoại tuyến",
      connected: "Đã kết nối",
      disconnected: "Mất kết nối",
      active: "Hoạt động",
      idle: "Chờ",
      themeLight: "Giao diện Sáng",
      themeDark: "Giao diện Tối",
      language: "Ngôn ngữ",
      vietnamese: "Tiếng Việt",
      english: "English",
      switchLang: "Switch to English",
      installed: "Đã cài đặt",
      installApp: "Cài ứng dụng",
      skipToMain: "Bỏ qua, tới nội dung chính",
      mainNavAria: "Điều hướng chính",
      mobileNavAria: "Thanh điều hướng di động",
      homeAria: "CrocFlow — về trang Gửi",
      switchToDark: "Chuyển sang giao diện Tối",
      switchToLight: "Chuyển sang giao diện Sáng",
      bridgeAndroidDirect: "Android · TCP Relay trực tiếp",
      bridgeConnecting: "Đang kết nối bridge…",
      bridgeLocal: "Bridge cục bộ · cổng 3000",
      bridgeDisconnected: "Chưa kết nối bridge",
      relayStatusPill: "Relay",
      relayManageHint: "Bấm để xem cấu hình relay",
      relayLocalLabel: "Local Lab",
      relayPublicLabel: "Công cộng",
      stalled: "Tạm nghẽn",
      clipboardError: "Trình duyệt không cho phép sao chép tự động — hãy bôi đen và copy thủ công.",
    },
    pwa: {
      installedStatus: "Đã cài đặt ứng dụng",
      installAria: "Cài đặt ứng dụng CrocFlow",
      installCompactBtn: "Cài App",
      installFullBtn: "Cài ứng dụng",
      modalAria: "Hướng dẫn cài đặt ứng dụng CrocFlow",
      modalTitle: "Cài đặt CrocFlow lên thiết bị",
      modalSubtitle: "Mở như ứng dụng riêng trên điện thoại hoặc máy tính, không vướng thanh địa chỉ.",
      closeModalAria: "Đóng hộp thoại cài đặt",
      iosStep1Prefix: "Nhấn biểu tượng",
      iosStep1Strong: "Chia sẻ (Share)",
      iosStep1Suffix: "ở thanh công cụ Safari.",
      iosStep2Prefix: "Chọn",
      iosStep2Strong: "Thêm vào Màn hình chính",
      iosStep3Prefix: "Nhấn",
      iosStep3Strong: "Thêm",
      iosStep3Suffix: "để mở CrocFlow toàn màn hình.",
      androidStepLabel: "Trên Android (Chrome):",
      androidStepBody: "Mở menu ⋮ góc trên phải rồi chọn",
      androidStepStrong: "Cài đặt ứng dụng / Thêm vào màn hình chính",
      desktopStepLabel: "Trên Máy tính (Chrome / Edge):",
      desktopStepBody: "Nhấn biểu tượng cài đặt ở cuối thanh địa chỉ rồi chọn",
      desktopStepStrong: "Install CrocFlow",
      localTipLabel: "Hoặc chạy bản cục bộ:",
      localTipBody: "Xem hướng dẫn chạy server và bản di động tại tab Tìm hiểu.",
      understoodBtn: "Đã hiểu",
      offlineBanner: "Đang ngoại tuyến — Tài liệu, Lịch sử và Resume Cache vẫn sẵn sàng.",
    },
    nav: {
      send: "Gửi tệp & thư mục",
      sendShort: "Gửi",
      sendSummary: "Chọn tệp, thư mục hoặc văn bản ngắn rồi chia sẻ mã nhận hoặc mã QR.",
      receive: "Nhận tệp & Resume",
      receiveShort: "Nhận",
      receiveSummary: "Nhập mã bí mật từ CrocFlow hoặc croc CLI để nhận tệp và tiếp tục phần dở dang.",
      relays: "Relay & Mạng",
      relaysShort: "Relay",
      relaysSummary: "Đo độ trễ Ping RTT các máy chủ Relay và theo dõi phòng Lab 2 Relay.",
      history: "Lịch sử & Nhóm",
      historyShort: "Lịch sử",
      historySummary: "Xem lịch sử truyền, đặt tên thiết bị và tạo mã nhóm đổi theo tháng.",
      docs: "Tìm hiểu & Cài đặt",
      docsShort: "Tìm hiểu",
      docsSummary: "Cách CrocFlow mã hóa và truyền tệp qua mạng, giải thích dễ hiểu với mọi người.",
      protocolInspector: "Soi giao thức",
      hideInspector: "Ẩn bảng soi",
      showInspector: "Soi giao thức",
      mobileInspectorToggle: "Bảng soi giao thức (PAKE · Chunk · Tốc độ)",
    },
    send: {
      title: "Gửi tệp & dữ liệu",
      subtitle: "Mã hóa đầu-cuối PAKE · Dùng chung được với croc CLI · Gửi song song 2 relay",
      modeStandardTitle: "Chuẩn Croc v11",
      modeStandardDesc: "Tương thích với croc CLI và getcroc.com (PAKE P-256 + AES-256-GCM)",
      modeEnhancedTitle: "Nâng cao CrocFlow",
      modeEnhancedDesc: "Nguyên thư mục · Chunk SHA-256 · Song song 2 Relay · Resume IndexedDB",
      fileTab: "Tệp tin",
      folderTab: "Nguyên thư mục",
      textTab: "Văn bản",
      dragDropText: "Kéo thả tệp vào đây, hoặc",
      dragDropFolderText: "Kéo thả thư mục vào đây, hoặc",
      browseFiles: "Chọn tệp",
      browseFolders: "Chọn thư mục",
      selectedCount: "tệp đã chọn",
      totalSize: "Tổng dung lượng",
      clearFiles: "Xóa hết",
      textPlaceholder: "Nhập tin nhắn hoặc văn bản cần gửi...",
      textCharCount: "ký tự",
      secretPhrase: "Mã bí mật (Codephrase)",
      regeneratePhrase: "Mã mới",
      phraseHint: "Người nhận chỉ cần nhập mã này hoặc quét mã QR để bắt đầu tải",
      optionsTitle: "Tùy chọn truyền",
      dualRelayTitle: "Truyền song song 2 Relay (Alpha + Beta)",
      dualRelayDesc: "Chia chunk chẵn qua Relay Alpha, chunk lẻ qua Relay Beta và tự chuyển hướng nếu 1 kênh ngắt.",
      fastestRelayTitle: "Ưu tiên Relay có Ping thấp nhất",
      fastestRelayDesc: "Chọn mã codephrase khớp với relay công cộng có độ trễ RTT thấp nhất.",
      chunkSizeLabel: "Kích thước Chunk",
      frequentPeersTitle: "Gửi nhanh tới thiết bị quen thuộc",
      quickSendTo: "Gửi tới",
      startSendBtn: "Gửi tệp",
      sendingBusy: "Đang gửi...",
      cancelBtn: "Hủy",
      simulateFailoverBtn: "Mô phỏng ngắt",
      switchRelayBtn: "Đổi Relay",
      qrTitle: "Quét mã để nhận nhanh",
      qrHint: "Trên Android, vào tab Nhận và chạm Quét QR. Thiết bị khác có thể quét để đọc Codephrase.",
      cliCommandHint: "Hoặc nhận từ croc CLI bằng lệnh:",
      sendSuccess: "Đã gửi xong.",
      sendError: "Lỗi trong quá trình truyền",
      payloadFiles: "Tệp tin",
      payloadText: "Văn bản",
      payloadTextTitle: "Văn bản nhanh (tối đa 1 MiB)",
      dualRelayOption: "Chế độ 2 Relay (Alpha Chẵn / Beta Lẻ)",
      fastestRelayOption: "Ưu tiên Relay có Ping thấp nhất",
      relaySelectLabel: "Relay cho phiên này",
      relaySelectAuto: "Tự động (nhóm Relay công cộng)",
      relaySelectCustomGroup: "Relay tự dựng",
      chunk16k: "16 KB (Dễ soi lưới)",
      chunk64k: "64 KB (Cân bằng)",
      chunk256k: "256 KB (Tệp lớn)",
      textFieldLabel: "Nội dung văn bản gửi mã hóa",
      textFieldPlaceholder: "Nhập ghi chú, cấu hình hoặc đoạn mã cần gửi…",
      textFieldHint: "Bên nhận sẽ xem trực tiếp trên màn hình thay vì tự tải xuống.",
      dropTitle: "Kéo thả tệp hoặc thư mục vào đây",
      dropSubtitle: "hoặc chọn từ thiết bị của bạn",
      removeFileAriaPrefix: "Bỏ tệp",
      peerSelectPlaceholder: "Gửi tới bạn bè…",
      clearPeerTitle: "Bỏ chọn thiết bị",
      qrBtn: "Mã QR",
      copyCliPrefix: "Lệnh CLI:",
      copyLinkBtn: "Chép liên kết",
      closeModalAria: "Đóng hộp thoại mã QR",
      transferring: "Đang truyền…",
      cancelledStatus: "Đã hủy phiên gửi.",
      invalidCodeError: "Mã bí mật chưa hợp lệ (ít nhất 6 ký tự, chỉ gồm chữ cái, số và dấu gạch ngang).",
      noFilesStandardError: "Hãy chọn ít nhất 1 tệp để gửi qua chuẩn Croc v11.",
      noTextError: "Hãy nhập nội dung văn bản cần gửi.",
      textLimitError: "Văn bản gửi nhanh vượt quá giới hạn 1 MiB.",
      noFilesEnhancedError: "Hãy chọn ít nhất 1 tệp hoặc 1 thư mục cần gửi.",
      standardSuccess: "Đã gửi xong qua chuẩn Croc v11 (tương thích croc CLI).",
      textHistoryName: "Tin nhắn văn bản (Croc v11)",
      perFileProgress: "Tiến độ từng tệp",
      doneCount: "hoàn tất",
      moreFilesSuffix: "tệp",
    },
    receive: {
      title: "Nhận tệp & Dữ liệu",
      subtitle: "Nhập mã bí mật từ người gửi để kết nối và nhận tệp.",
      enterCodeLabel: "Mã bí mật (Codephrase)",
      codePlaceholder: "ví dụ: 4281-croc-flow-demo",
      connectBtn: "Nhận tệp",
      connectingBusy: "Đang nhận...",
      modeAutoDetected: "Chế độ truyền:",
      offerTitle: "Yêu cầu gửi tệp đến",
      offerFilesCount: "Số lượng tệp",
      offerTotalSize: "Tổng dung lượng",
      acceptBtn: "Chấp nhận",
      rejectBtn: "Từ chối",
      downloadingTitle: "Đang tải dữ liệu...",
      downloadSuccess: "Đã nhận và kiểm tra toàn vẹn tệp.",
      downloadError: "Lỗi nhận tệp",
      downloadZipBtn: "Tải ZIP",
      saveFolderBtn: "Lưu thư mục",
      folderTreeTitle: "Cấu trúc thư mục nhận được",
      resumeCacheTitle: "Bộ nhớ đệm khôi phục (Resume Cache IndexedDB)",
      resumeCacheSummary: "Lưu các chunk đã kiểm tra SHA-256 để tiếp tục nhận khi mất mạng mà không tải lại từ đầu.",
      clearResumeCacheBtn: "Xóa đệm",
      chunksCached: "Chunk đã lưu",
      bytesCached: "Dung lượng cache",
      noCachedData: "Chưa có dữ liệu cache nào trong IndexedDB",
      previewText: "Nội dung văn bản nhận được:",
      codeInputLabel: "Nhập Codephrase từ máy gửi",
      scanQrBtn: "Quét QR",
      scanQrTitle: "Quét mã nhận",
      scanQrInstruction: "Đưa mã QR Codephrase vào trong khung để quét.",
      qrScannedSuccess: "Đã điền Codephrase. Chạm Nhận tệp để kết nối.",
      invalidQrError: "Mã QR không chứa Codephrase CrocFlow hợp lệ.",
      cameraPermissionError: "Cần cấp quyền camera cho CrocFlow để quét mã QR.",
      qrScanError: "Không thể mở camera quét mã QR.",
      dualRelayOption: "Mở song song 2 kênh nhận (Relay Alpha Chẵn & Relay Beta Lẻ)",
      relayHintLabel: "Relay từ liên kết",
      receivingStatus: "Đang nhận dữ liệu…",
      cancelledStatus: "Đã hủy phiên nhận.",
      invalidCodeError: "Vui lòng nhập Codephrase hợp lệ (tối thiểu 6 ký tự, chỉ gồm chữ cái, số và gạch ngang).",
      confirmTextOffer: "Xác nhận nhận văn bản",
      confirmFilesOffer: "Xác nhận nhận",
      filesUnit: "tệp",
      resumeMatchesPrefix: "Resume Cache khớp",
      chunksAvailable: "chunks đã có sẵn · Cần tải",
      saveFileBtn: "Lưu tệp",
      saveAllFilesBtn: "Lưu từng tệp",
      savedToFolderPrefix: "Đã lưu trực tiếp",
      savedToFolderSuffix: "tệp vào thư mục đã chọn.",
      decryptedTextLabel: "Văn bản đã giải mã",
      verifiedFilesHeading: "Tệp đã ghép & kiểm tra SHA-256",
      savedToDownloads: "Tệp đã xác minh và lưu vào thư mục Downloads trên thiết bị.",
      originalFolderPrefix: "Cấu trúc thư mục gốc:",
      resumeRefreshAria: "Làm mới Resume Cache",
      cachedChunksLabel: "Chunk đã xác thực",
      cachedSizeLabel: "Dung lượng lưu cục bộ",
      cachedSessionsLabel: "Phiên đang lưu",
      textSuccess: "Đã nhận văn bản mã hóa — xem nội dung bên dưới.",
      standardFilesPrefix: "Đã nhận & kiểm tra XXH64 xong",
      enhancedFilesPrefix: "Đã nhận & kiểm tra SHA-256",
      skippedChunksSuffix: "chunk bỏ qua từ Resume Cache.",
    },
    relays: {
      title: "Quản lý Relay & Mạng",
      subtitle: "Kiểm tra tình trạng mạng, đo Ping RTT thực tế và xem lưu lượng các Relay Node",
      profilePublic: "Relay Công cộng",
      profilePublicDesc: "Kết nối cụm relay công cộng (1..4.getcroc.com) qua Bridge Server của ứng dụng",
      profileLocalLab: "Phòng Lab 2 Relay Cục bộ",
      profileLocalLabDesc: "Chạy cặp Relay Alpha & Beta cục bộ qua /ws-dual để thử nghiệm Dual-Relay & Failover",
      profileCustom: "Relay Tự dựng",
      profileCustomDesc: "Cấu hình qua biến môi trường CROC_RELAY_HOSTS trên máy chạy Bridge Server",
      measureRttBtn: "Đo Ping",
      measuring: "Đang đo...",
      addCustomRelayBtn: "Thêm Relay",
      rankTitle: "Bảng xếp hạng độ trễ RTT",
      fastestNode: "Nhanh nhất",
      latencyMs: "ms",
      bytesRelayed: "Lưu lượng",
      framesRelayed: "Gói tin",
      customModalTitle: "Cấu hình Relay Tự dựng",
      customNameLabel: "Tên hiển thị",
      customHostLabel: "Địa chỉ Host / IP",
      customPortLabel: "Cổng TCP",
      customPasswordLabel: "Mật khẩu Relay",
      customTitle: "Relay tự dựng của bạn",
      customDesc: "Thêm Croc Relay do bạn tự chạy (máy tính trong LAN hoặc VPS) để chọn riêng cho từng phiên truyền. Relay đã lưu sẽ xuất hiện trong danh sách chọn Relay khi gửi/nhận.",
      customEmpty: "Chưa có Relay tự dựng nào. Thêm một Relay bên dưới để bắt đầu.",
      customEditBtn: "Sửa",
      customDeleteBtn: "Xóa",
      customProbeBtn: "Đo Ping",
      customCancelBtn: "Hủy",
      customInvalidHost: "Host không hợp lệ. Chỉ nhập tên miền hoặc IP, không kèm http:// hay đường dẫn.",
      customInvalidPort: "Cổng không hợp lệ. Nhập số từ 1 đến 65535.",
      customNotAllowedBadge: "Chưa được máy chủ cho phép",
      customTag: "Tự dựng",
      saveRelayBtn: "Lưu Relay",
      bridgeOriginTitle: "Địa chỉ Bridge Server",
      bridgeOriginDesc: "Bản Android dùng TCP trực tiếp với Relay công cộng. Nếu chạy web/LAN tới Bridge riêng, nhập địa chỉ máy tính đang chạy CrocFlow server, ví dụ http://192.168.1.10:3000.",
      bridgeOriginLabel: "Địa chỉ (origin)",
      bridgeOriginSaveBtn: "Lưu",
      bridgeOriginTestBtn: "Kiểm tra",
      bridgeOriginClearBtn: "Xóa",
      bridgeOriginNativeNotice: "Đang chạy trên ứng dụng nhưng chưa có Bridge Server. Hãy chạy CrocFlow server trên máy tính cùng mạng LAN và nhập địa chỉ bên dưới.",
      bridgeOriginSameOrigin: "Đang dùng Bridge Server phục vụ trang này",
      bridgeOriginActive: "Đang dùng Bridge Server",
      bridgeOriginInvalid: "Địa chỉ không hợp lệ. Dùng dạng http://IP:cổng, ví dụ http://192.168.1.10:3000.",
      bridgeOriginTesting: "Đang kiểm tra...",
      bridgeOriginTestOk: "Bridge Server phản hồi /healthz thành công",
      bridgeOriginTestFail: "Không kết nối được Bridge Server",
      androidDirectBanner: "APK Android kết nối TCP trực tiếp tới Croc Public Relays. Không cần Bridge Server; hai thiết bị cần Internet và mạng cho phép TCP cổng 9009–9017.",
      androidLocalLabDisabled: "Cần Bridge Server cục bộ; chế độ APK trực tiếp chỉ dùng Croc Public Relays.",
      alphaCardTitle: "Relay Alpha · Luồng Chẵn (0, 2, 4…)",
      betaCardTitle: "Relay Beta · Luồng Lẻ (1, 3, 5…) + Failover",
      activeRooms: "Phòng mở",
      chunks: "Chunks",
      colNode: "Relay Node",
      colAddress: "Địa chỉ",
      colLatency: "Độ trễ RTT",
      defaultTag: "Mặc định",
      pingError: "Lỗi đo mạng",
      localAlphaName: "Relay Alpha (Local Lab · Chunk Chẵn 0,2,4…)",
      localBetaName: "Relay Beta (Local Lab · Chunk Lẻ 1,3,5…)",
      publicPrimaryName: "Croc Public Relay #1 (Chính)",
      publicNodePrefix: "Croc Public Relay #",
      selfHostedTitle: "Dùng Relay tự dựng (Cấu hình trên Bridge Server)",
      selfHostedDesc: "Để chặn tấn công SSRF, Bridge Server chỉ nối TCP tới các host và cổng được cấp phép ở phía máy chủ. Muốn thêm relay riêng trong phòng lab, hãy đặt biến môi trường khi khởi động CrocFlow server:",
      selfHostGuideTitle: "Hướng dẫn tự dựng Croc Relay",
      selfHostGuideDesc: "Chạy relay chính thức của Croc trên máy tính hoặc VPS của bạn, rồi khai báo host đó cho Bridge Server. Hai máy gửi/nhận chỉ cần chọn cùng một Relay tự dựng.",
      selfHostCommandLabel: "1. Chạy relay (cổng 9009–9013, mật khẩu tùy chọn)",
      selfHostServerLabel: "2. Cho Bridge Server phép host này",
      selfHostCopyBtn: "Sao chép",
      selfHostCopied: "Đã sao chép",
      lanHostTitle: "LAN Host · Máy chủ trong mạng LAN",
      lanHostDesc: "Máy này phát ứng dụng CrocFlow qua HTTPS cho các thiết bị cùng Wi-Fi. Thiết bị khác mở địa chỉ bên dưới (hoặc quét mã QR), chấp nhận cảnh báo chứng chỉ tự ký, rồi truyền tệp bằng Chế độ Nâng cao mà không cần Internet.",
      lanHostRunningBadge: "Đang chạy",
      lanHostStoppedTitle: "LAN Host đang tắt",
      lanHostStoppedDesc: "Bật LAN Host khi khởi động máy chủ bằng biến môi trường bên dưới (ứng dụng desktop sẽ có nút bật/tắt riêng). Khi chạy, máy này phát ứng dụng qua HTTPS cho mọi thiết bị trong mạng LAN.",
      lanHostUnknown: "Chưa đọc được trạng thái LAN Host từ Bridge Server.",
      lanHostJoinLabel: "Địa chỉ tham gia (Join address)",
      lanHostCopyBtn: "Sao chép",
      lanHostCopied: "Đã sao chép",
      lanHostJoinHint: "Trên thiết bị kia: mở địa chỉ này bằng trình duyệt và chấp nhận cảnh báo chứng chỉ một lần. Nếu thiết bị đó đã cài CrocFlow, hãy nhập đúng địa chỉ HTTPS này vào ô “Địa chỉ Bridge Server” ở tab Relay.",
      lanHostCertNote: "Chứng chỉ tự ký chỉ dùng trong mạng LAN. Trình duyệt sẽ cảnh báo “Not secure” — chọn Proceed/Advanced để tiếp tục. Kết nối vẫn được mã hóa TLS và PAKE bảo vệ khóa đầu cuối.",
      lanHostAddressesLabel: "Địa chỉ khả dụng",
      lanHostUseProfileBtn: "Dùng LAN Host",
      lanHostProfileActive: "Đang dùng hồ sơ LAN Host",
      lanHostServerHint: "CROCFLOW_LAN_HOST=1 CROCFLOW_LAN_HOST_PORT=3443 npm run dev",
      lanHostStartBtn: "Bật LAN Host",
      lanHostStopBtn: "Tắt LAN Host",
      lanHostStartingBtn: "Đang bật...",
      lanHostStoppingBtn: "Đang tắt...",
      lanHostDesktopHint: "Ứng dụng desktop bật/tắt máy chủ này ngay tại đây. Thiết bị khác trong mạng chỉ đọc được trạng thái, không thể bật/tắt.",
      lanHostDesktopStoppedDesc: "Bật LAN Host để phát ứng dụng qua HTTPS cho các thiết bị cùng Wi-Fi. Khi tắt, địa chỉ tham gia và mã QR sẽ được xoá.",
      lanHostAndroidDesc: "Điện thoại này phát relay LAN cho Chế độ Nâng cao qua HTTPS. Thiết bị khác mở CrocFlow đã cài (hoặc bản desktop), nhập địa chỉ bên dưới rồi truyền tệp mà không cần Internet.",
      lanHostAndroidHint: "Điện thoại chỉ làm máy chủ: hãy mở CrocFlow trên thiết bị khác và trỏ tới địa chỉ HTTPS này. Thiết bị tham gia phải tin cậy chứng chỉ tự ký của máy chủ (chấp nhận cảnh báo một lần). Chế độ Chuẩn cần relay Croc nên chỉ chạy khi máy tính làm máy chủ.",
      lanHostAndroidStoppedDesc: "Bật LAN Host để điện thoại phát relay LAN qua HTTPS. Khi chạy, thiết bị cùng Wi-Fi có thể truyền tệp mà không cần Internet.",
    },
    history: {
      title: "Lịch sử & Nhóm làm việc",
      subtitle: "Đặt tên thiết bị, tạo mã nhóm đổi theo tháng và xem nhật ký truyền tệp",
      deviceAliasTitle: "Tên thiết bị (Device Alias)",
      deviceAliasHint: "Tên hiển thị để phân biệt thiết bị này trong lịch sử truyền.",
      saveAliasBtn: "Lưu tên",
      groupPassphraseTitle: "Mã nhóm xoay vòng theo tháng (HKDF-SHA-256)",
      groupPassphraseDesc: "Cả nhóm thống nhất 1 khóa chung. Mỗi tháng ứng dụng tự sinh mã 3 từ mới mà không cần gửi lại mật khẩu gốc.",
      newGroupBtn: "Tạo nhóm",
      groupNameLabel: "Tên nhóm",
      groupSecretLabel: "Mật khẩu gốc bí mật",
      deriveCodeBtn: "Tạo mã",
      currentMonthCode: "Mã tháng hiện tại",
      useForSendBtn: "Dùng gửi",
      useForReceiveBtn: "Dùng nhận",
      peerPresetsTitle: "Thiết bị quen thuộc",
      peerPresetsDesc: "Lưu tên thiết bị hay gửi để chọn nhanh.",
      addPeerBtn: "Thêm thiết bị",
      peerAliasLabel: "Tên thiết bị bạn bè",
      peerNotesLabel: "Ghi chú (tùy chọn)",
      transferHistoryTitle: "Nhật ký truyền",
      filterAll: "Tất cả",
      filterSend: "Đã gửi",
      filterReceive: "Đã nhận",
      searchPlaceholder: "Tìm theo tên tệp hoặc codephrase...",
      clearHistoryBtn: "Xóa lịch sử",
      noHistoryYet: "Chưa có phiên truyền nào được ghi nhận.",
      currentAliasLabel: "Tên thiết bị hiện tại",
      groupSecretPlaceholder: "Khóa gốc (≥ 6 ký tự)",
      groupValidationError: "Cần nhập tên nhóm và khóa gốc tối thiểu 6 ký tự.",
      groupEmpty: "Chưa có mã nhóm nào. Tạo một nhóm để cả đội có chung mã tự đổi mỗi tháng.",
      groupRotatesLabel: "Đổi mã:",
      groupFingerprintLabel: "Vân tay",
      groupDeriving: "Đang tạo mã…",
      searchPeersPlaceholder: "Tìm thiết bị…",
      searchPeersAria: "Tìm kiếm thiết bị quen thuộc",
      editPeerTitle: "Chỉnh sửa thiết bị",
      addPeerTitle: "Thêm thiết bị quen thuộc",
      profileSelectAria: "Hồ sơ Relay ưu tiên",
      profileDefaultOption: "Hồ sơ: Mặc định",
      profilePublicOption: "Public Croc Relays",
      profileLocalOption: "Local Dual-Relay Lab",
      quickSendBtn: "Gửi nhanh",
      lastSeenPrefix: "Lần cuối:",
      noPeersMatch: "Không tìm thấy thiết bị nào khớp từ khóa.",
      noPeersYet: "Chưa lưu thiết bị nào. Thêm máy hay gửi để chọn nhanh khi cần.",
      peerAliasError: "Vui lòng nhập tên thiết bị.",
      peerUpdatedPrefix: "Đã cập nhật thiết bị",
      peerSavedPrefix: "Đã lưu thiết bị",
      searchHistoryAria: "Tìm kiếm lịch sử truyền",
      colDirectionPayload: "Hướng & Nội dung",
      colProtocolVerify: "Giao thức & Xác thực",
      colTimestamp: "Thời gian",
      modeDualRelay: "Nâng cao Dual-Relay",
      modeManifest: "Nâng cao Manifest",
      failoverTriggeredTag: "Có Failover Alpha→Beta",
      resumedChunksTag: "Resume",
      freshTransferTag: "Truyền mới",
      badgeLocalLab: "Local Lab",
      badgePublic: "Công cộng",
    },
    inspector: {
      title: "Soi giao thức trực tiếp",
      subtitle: "Theo dõi bắt tay PAKE, lưới Chunk và tốc độ truyền",
      pakeHandshake: "Các bước bắt tay PAKE (SPAKE2 P-256)",
      chunkGrid: "Bản đồ phân bổ Chunk",
      throughputGraph: "Đồ thị thông lượng",
      eventLog: "Nhật ký sự kiện",
      exportLogBtn: "Xuất báo cáo",
      legendAlpha: "Relay Alpha (Chẵn)",
      legendBeta: "Relay Beta (Lẻ)",
      legendVerified: "Đã xác thực SHA-256",
      legendResumed: "Khôi phục từ Cache",
      legendFailover: "Failover sang Beta",
      legendPending: "Đang chờ",
      liveEngineHint: "Dữ liệu trực tiếp từ engine",
      statusRunning: "Đang chạy",
      statusDone: "Hoàn tất",
      exportShortBtn: "Xuất Log",
      resetAria: "Đặt lại bảng soi",
      sectionHandshake: "1. Bắt tay mã hóa E2E",
      handshakeTag: "PAKE P-256",
      sectionChunks: "2. Bản đồ phân bổ Chunk",
      chunksEmpty: "Chưa có Chunk nào. Hãy gửi/nhận tệp để xem phân luồng Chẵn / Lẻ.",
      sectionThroughput: "3. Thông lượng thực tế",
      throughputEmpty: "Biểu đồ tốc độ sẽ hiện khi có dữ liệu truyền",
      sectionEvents: "4. Nhật ký sự kiện",
      eventsEmpty: "Chờ sự kiện bắt tay PAKE, Resume Cache và Failover.",
      pakeSteps: {
        room: "Kết nối phòng Relay (Room Join)",
        pake: "Trao đổi khóa PAKE (SPAKE2 P-256)",
        hkdf: "Sinh khóa phiên HKDF-SHA-256",
        confirm: "Xác thực khóa 2 chiều (HMAC)",
        stream: "Truyền luồng mã hóa AES-256-GCM",
      },
      busEvents: {
        sendStarted: "Khởi tạo phiên Gửi",
        receiveStarted: "Khởi tạo phiên Nhận",
        sessionComplete: "Hoàn tất phiên truyền",
        sessionError: "Phiên kết thúc có lỗi",
      },
      chunkTitles: {
        pending: "Chờ gửi",
        alpha: "Đang đi qua Relay Alpha (Chẵn)",
        beta: "Đang đi qua Relay Beta (Lẻ)",
        verified: "Đã xác thực SHA-256 / XXH64",
        resumed: "Bỏ qua — lấy từ Resume Cache (IndexedDB)",
        failover: "Failover — chuyển hướng từ Alpha sang Beta",
      },
    },
    docs: {
      title: "Tìm hiểu & Cài đặt",
      subtitle: "Cách CrocFlow mã hóa và truyền tệp qua mạng, giải thích dễ hiểu.",
      tabNetworking: "Nguyên lý Mạng",
      tabArchitecture: "Cấu trúc Mã nguồn",
      tabDemo: "Thử nghiệm Lab",
      downloadsTitle: "Cài đặt & Sử dụng",
      pwaTitle: "Ứng dụng Web (PWA)",
      androidTitle: "Bản Android (.apk)",
      desktopTitle: "Bản Desktop",
      exportReportBtn: "Xuất Log",
      interactiveDemoTitle: "Phòng Lab Trực tiếp (/ws-dual)",
      runFailoverDemoBtn: "Chạy Failover",
      runResumeDemoBtn: "Chạy Resume",
      severAlphaBtn: "Ngắt Alpha",
      demoRunning: "Đang chạy thử nghiệm...",
      demoSuccess: "Thử nghiệm hoàn tất!",
      sandboxBadge: "Sandbox WebSocket thật (/ws-dual)",
      sandboxNote: "Thử nghiệm cô lập — không ghi vào Lịch sử truyền thật của bạn.",
      stopDemoBtn: "Dừng thử",
      cliInteropTitle: "Dùng chung với croc CLI",
      cliInteropBody: "Chọn chế độ Chuẩn Croc v11 khi gửi hoặc nhận để trao đổi trực tiếp với công cụ dòng lệnh croc trên Linux, macOS và Windows:",
      pwaCardDesc: "Cài đặt trực tiếp từ trình duyệt Chrome, Edge hoặc Safari để mở toàn màn hình và dùng ngoại tuyến.",
      installSectionTitle: "Cài đặt ứng dụng & Dùng với croc CLI",
    },
    modeSelector: {
      ariaLabel: "Chế độ giao thức",
      standardTab: "Chuẩn Croc v11",
      enhancedTab: "Nâng cao CrocFlow",
      compareTitle: "So sánh hai chế độ truyền",
      standardTitle: "Chuẩn Croc v11 (Tương thích CLI)",
      standardPoint1: "Tương thích trực tiếp với croc CLI và getcroc.com.",
      standardPoint2: "Bắt tay PAKE (SPAKE2 P-256) và mã hóa AES-256-GCM qua một luồng.",
      standardPoint3: "Phù hợp khi trao đổi với máy dùng dòng lệnh croc hoặc thiết bị chưa cài CrocFlow.",
      enhancedTitle: "Nâng cao CrocFlow (2 Relay + Resume)",
      enhancedPoint1: "Chia luồng song song: Chunk chẵn qua Relay Alpha, chunk lẻ qua Relay Beta.",
      enhancedPoint2: "Tự động Failover: Nếu Relay Alpha ngắt, chunk còn lại chuyển sang Relay Beta.",
      enhancedPoint3: "Resume qua IndexedDB: Bỏ qua các chunk SHA-256 đã lưu khi nối mạng lại.",
      understoodBtn: "Đã hiểu",
      compareBtnTitle: "So sánh hai chế độ truyền",
      closeBtn: "Đóng",
    },
    streamInspector: {
      toggleBtn: "Chi tiết luồng",
      relayAlpha: "Relay Alpha",
      relayBeta: "Relay Beta",
      evenChunks: "Chunk chẵn",
      oddChunks: "Chunk lẻ",
      failover: "Failover",
      failoverRerouted: "Đã chuyển tuyến",
      resumeDb: "Resume DB",
      cachedSkip: "Đã có sẵn",
      rttLabel: "RTT",
      statusNormal: "Bình thường",
      statusSevered: "Đã ngắt kết nối",
    },
    relayProfile: {
      activeLabel: "Hồ sơ Relay:",
      localLabTitle: "Local Dual-Relay Lab (Offline/LAN)",
      lanHostTitle: "LAN Host (Offline LAN)",
      publicRelaysTitle: "Public Croc Relays",
      switchBtn: "Đổi Relay",
      switchToLocalTitle: "Đổi sang Local Dual-Relay Lab",
      switchToPublicTitle: "Đổi sang Public Croc Relays",
      standardLocalNoticeTitle: "Lưu ý khi dùng Chuẩn Croc v11 với Local Dual-Relay Lab:",
      standardLocalNoticeBody: "Chế độ Nâng cao chạy trực tiếp trên /ws-dual trong mạng LAN/offline; còn Chuẩn Croc v11 vẫn cần nối TCP tới cổng relay công cộng.",
      standardLanHostNotice: "Chuẩn Croc v11 dùng relay Croc nhúng trong LAN Host này, nên không cần Internet hay relay công cộng.",
    },
  },
  en: {
    common: {
      appName: "CrocFlow",
      tagline: "End-to-end encrypted file transfer",
      loading: "Loading...",
      success: "Success",
      error: "An error occurred",
      cancel: "Cancel",
      confirm: "Confirm",
      copy: "Copy",
      copied: "Copied!",
      save: "Save",
      saved: "Saved!",
      delete: "Delete",
      clear: "Clear",
      refresh: "Refresh",
      close: "Close",
      open: "Open",
      all: "All",
      bytes: "Size",
      speed: "Speed",
      eta: "ETA",
      status: "Status",
      actions: "Actions",
      online: "Online",
      offline: "Offline",
      connected: "Connected",
      disconnected: "Disconnected",
      active: "Active",
      idle: "Idle",
      themeLight: "Light Theme",
      themeDark: "Dark Theme",
      language: "Language",
      vietnamese: "Tiếng Việt",
      english: "English",
      switchLang: "Chuyển sang Tiếng Việt",
      installed: "Installed",
      installApp: "Install App",
      skipToMain: "Skip to main content",
      mainNavAria: "Main navigation",
      mobileNavAria: "Mobile navigation",
      homeAria: "CrocFlow — go to Send",
      switchToDark: "Switch to Dark theme",
      switchToLight: "Switch to Light theme",
      bridgeAndroidDirect: "Android · Direct Relay TCP",
      bridgeConnecting: "Connecting bridge…",
      bridgeLocal: "Local bridge · port 3000",
      bridgeDisconnected: "Bridge disconnected",
      relayStatusPill: "Relay",
      relayManageHint: "Click to manage relays",
      relayLocalLabel: "Local Lab",
      relayPublicLabel: "Public",
      stalled: "Stalled",
      clipboardError: "Clipboard permission denied — please select and copy manually.",
    },
    pwa: {
      installedStatus: "App installed",
      installAria: "Install CrocFlow app",
      installCompactBtn: "Install",
      installFullBtn: "Install App",
      modalAria: "CrocFlow app installation guide",
      modalTitle: "Install CrocFlow on your device",
      modalSubtitle: "Open CrocFlow as a standalone app without browser toolbars.",
      closeModalAria: "Close install dialog",
      iosStep1Prefix: "Tap the",
      iosStep1Strong: "Share",
      iosStep1Suffix: "icon in the Safari toolbar.",
      iosStep2Prefix: "Choose",
      iosStep2Strong: "Add to Home Screen",
      iosStep3Prefix: "Tap",
      iosStep3Strong: "Add",
      iosStep3Suffix: "to launch CrocFlow full-screen.",
      androidStepLabel: "On Android (Chrome):",
      androidStepBody: "Open the ⋮ menu in the top-right and pick",
      androidStepStrong: "Install app / Add to Home screen",
      desktopStepLabel: "On Desktop (Chrome / Edge):",
      desktopStepBody: "Click the install icon in the address bar and choose",
      desktopStepStrong: "Install CrocFlow",
      localTipLabel: "Or run locally:",
      localTipBody: "See local server and mobile setup steps in the Learn & Install tab.",
      understoodBtn: "Got it",
      offlineBanner: "Offline — Learn guide, History, and Resume Cache remain available.",
    },
    nav: {
      send: "Send Files & Folders",
      sendShort: "Send",
      sendSummary: "Pick files, a folder, or short text and share a codephrase or QR code.",
      receive: "Receive & Resume",
      receiveShort: "Receive",
      receiveSummary: "Enter a codephrase from CrocFlow or croc CLI to download and resume.",
      relays: "Relays & Network",
      relaysShort: "Relays",
      relaysSummary: "Measure relay RTT latency and watch local dual-relay traffic.",
      history: "History & Groups",
      historyShort: "History",
      historySummary: "Browse transfer history, set your device alias, and manage monthly group codes.",
      docs: "Learn & Install",
      docsShort: "Learn",
      docsSummary: "How CrocFlow encrypts and moves files over the network, explained simply.",
      protocolInspector: "Protocol Inspector",
      hideInspector: "Hide Inspector",
      showInspector: "Inspect Protocol",
      mobileInspectorToggle: "Live Protocol Inspector (PAKE · Chunks · Speed)",
    },
    send: {
      title: "Send Files & Text",
      subtitle: "End-to-end PAKE encryption · Works with croc CLI · Optional dual-relay",
      modeStandardTitle: "Standard Croc v11",
      modeStandardDesc: "Compatible with croc CLI and getcroc.com (PAKE P-256 + AES-256-GCM)",
      modeEnhancedTitle: "Enhanced CrocFlow",
      modeEnhancedDesc: "Full folders · SHA-256 chunks · Dual-Relay · IndexedDB resume",
      fileTab: "Files",
      folderTab: "Folder",
      textTab: "Text",
      dragDropText: "Drag & drop files here, or",
      dragDropFolderText: "Drag & drop a folder here, or",
      browseFiles: "Browse Files",
      browseFolders: "Browse Folder",
      selectedCount: "files selected",
      totalSize: "Total size",
      clearFiles: "Clear All",
      textPlaceholder: "Enter notes or text to send securely...",
      textCharCount: "characters",
      secretPhrase: "Secret Codephrase",
      regeneratePhrase: "New Code",
      phraseHint: "The recipient enters this codephrase or scans the QR code to start",
      optionsTitle: "Transfer Options",
      dualRelayTitle: "Dual-Relay Transfer (Alpha + Beta)",
      dualRelayDesc: "Sends even chunks via Relay Alpha and odd chunks via Relay Beta, failing over if one drops.",
      fastestRelayTitle: "Prefer Lowest-Latency Relay",
      fastestRelayDesc: "Picks a codephrase that hashes to the public relay with the lowest RTT.",
      chunkSizeLabel: "Chunk Size",
      frequentPeersTitle: "Quick send to saved peers",
      quickSendTo: "Send to",
      startSendBtn: "Send",
      sendingBusy: "Sending...",
      cancelBtn: "Cancel",
      simulateFailoverBtn: "Test Failover",
      switchRelayBtn: "Switch Relay",
      qrTitle: "Scan QR to Receive",
      qrHint: "On Android, open Receive and tap Scan QR. Other devices can scan to read the codephrase.",
      cliCommandHint: "Or receive via croc CLI with:",
      sendSuccess: "Transfer complete.",
      sendError: "Error encountered during transfer",
      payloadFiles: "Files",
      payloadText: "Text",
      payloadTextTitle: "Quick text (up to 1 MiB)",
      dualRelayOption: "Dual-Relay mode (Alpha Even / Beta Odd)",
      fastestRelayOption: "Prefer lowest-latency Relay",
      relaySelectLabel: "Relay for this session",
      relaySelectAuto: "Automatic (public relay pool)",
      relaySelectCustomGroup: "Custom relays",
      chunk16k: "16 KB (Granular grid)",
      chunk64k: "64 KB (Balanced)",
      chunk256k: "256 KB (Large files)",
      textFieldLabel: "Encrypted text message",
      textFieldPlaceholder: "Enter notes, config, or snippet to send securely…",
      textFieldHint: "The recipient views this text on screen instead of downloading a file.",
      dropTitle: "Drop files or folders here",
      dropSubtitle: "or browse from your device",
      removeFileAriaPrefix: "Remove file",
      peerSelectPlaceholder: "Send to peer…",
      clearPeerTitle: "Clear selected peer",
      qrBtn: "QR Code",
      copyCliPrefix: "CLI command:",
      copyLinkBtn: "Copy link",
      closeModalAria: "Close QR dialog",
      transferring: "Transferring…",
      cancelledStatus: "Send transfer cancelled.",
      invalidCodeError: "Invalid codephrase (at least 6 characters: letters, numbers, and hyphens only).",
      noFilesStandardError: "Select at least 1 file to send via Standard Croc v11.",
      noTextError: "Enter some text to send.",
      textLimitError: "Text message exceeds the 1 MiB limit.",
      noFilesEnhancedError: "Select at least 1 file or folder to send.",
      standardSuccess: "Sent via Standard Croc v11 (croc CLI compatible).",
      textHistoryName: "Text message (Croc v11)",
      perFileProgress: "Per-file progress",
      doneCount: "done",
      moreFilesSuffix: "files",
    },
    receive: {
      title: "Receive Files & Text",
      subtitle: "Enter the sender's codephrase to connect and download.",
      enterCodeLabel: "Secret Codephrase",
      codePlaceholder: "e.g., 4281-croc-flow-demo",
      connectBtn: "Receive",
      connectingBusy: "Connecting...",
      modeAutoDetected: "Protocol mode:",
      offerTitle: "Incoming Transfer Offer",
      offerFilesCount: "File count",
      offerTotalSize: "Total payload size",
      acceptBtn: "Accept",
      rejectBtn: "Decline",
      downloadingTitle: "Receiving payload...",
      downloadSuccess: "Files received and verified.",
      downloadError: "Error receiving payload",
      downloadZipBtn: "Download ZIP",
      saveFolderBtn: "Save Folder",
      folderTreeTitle: "Received Folder Structure",
      resumeCacheTitle: "IndexedDB Resume Cache",
      resumeCacheSummary: "Stores SHA-256 verified chunks locally so interrupted transfers resume without restarting.",
      clearResumeCacheBtn: "Clear Cache",
      chunksCached: "Cached chunks",
      bytesCached: "Cached size",
      noCachedData: "No cached chunks found in IndexedDB",
      previewText: "Received text content:",
      codeInputLabel: "Enter codephrase from sender",
      scanQrBtn: "Scan QR",
      scanQrTitle: "Scan receive code",
      scanQrInstruction: "Place the Codephrase QR inside the frame to scan it.",
      qrScannedSuccess: "Codephrase filled in. Tap Receive to connect.",
      invalidQrError: "This QR code does not contain a valid CrocFlow codephrase.",
      cameraPermissionError: "Allow CrocFlow to use the camera to scan QR codes.",
      qrScanError: "Could not open the QR scanner camera.",
      dualRelayOption: "Open 2 parallel receive channels (Alpha Even & Beta Odd)",
      relayHintLabel: "Relay from link",
      receivingStatus: "Receiving data…",
      cancelledStatus: "Receive transfer cancelled.",
      invalidCodeError: "Enter a valid codephrase (at least 6 characters: letters, numbers, and hyphens only).",
      confirmTextOffer: "Confirm incoming text",
      confirmFilesOffer: "Confirm incoming",
      filesUnit: "files",
      resumeMatchesPrefix: "Resume Cache matches",
      chunksAvailable: "chunks cached · Remaining",
      saveFileBtn: "Save file",
      saveAllFilesBtn: "Save files",
      savedToFolderPrefix: "Saved",
      savedToFolderSuffix: "files directly to the chosen folder.",
      decryptedTextLabel: "Decrypted text",
      verifiedFilesHeading: "Verified & assembled files",
      savedToDownloads: "Files verified and saved to the device's Downloads folder.",
      originalFolderPrefix: "Original folder layout:",
      resumeRefreshAria: "Refresh Resume Cache",
      cachedChunksLabel: "Verified chunks",
      cachedSizeLabel: "Local cache size",
      cachedSessionsLabel: "Cached sessions",
      textSuccess: "Encrypted text received — see content below.",
      standardFilesPrefix: "Received & XXH64-verified",
      enhancedFilesPrefix: "Received & SHA-256-verified",
      skippedChunksSuffix: "chunks skipped from Resume Cache.",
    },
    relays: {
      title: "Relays & Network",
      subtitle: "Check connection health, measure RTT latency, and monitor relay traffic",
      profilePublic: "Public Relays",
      profilePublicDesc: "Connect to public Croc relays (1..4.getcroc.com) through the app Bridge Server",
      profileLocalLab: "Local Dual-Relay Lab",
      profileLocalLabDesc: "Run local Alpha & Beta relays over /ws-dual to test Dual-Relay & Failover",
      profileCustom: "Self-Hosted Relay",
      profileCustomDesc: "Configured via CROC_RELAY_HOSTS on the Bridge Server host",
      measureRttBtn: "Test Ping",
      measuring: "Testing...",
      addCustomRelayBtn: "Add Relay",
      rankTitle: "RTT Latency Leaderboard",
      fastestNode: "Fastest",
      latencyMs: "ms",
      bytesRelayed: "Traffic",
      framesRelayed: "Packets",
      customModalTitle: "Configure Custom Relay",
      customNameLabel: "Display Name",
      customHostLabel: "Host / IP Address",
      customPortLabel: "TCP Port",
      customPasswordLabel: "Relay Password",
      customTitle: "Your custom relays",
      customDesc: "Add a Croc Relay you run yourself (a LAN computer or a VPS) and pick it per transfer session. Saved relays appear in the relay picker when sending or receiving.",
      customEmpty: "No custom relays yet. Add one below to get started.",
      customEditBtn: "Edit",
      customDeleteBtn: "Delete",
      customProbeBtn: "Probe",
      customCancelBtn: "Cancel",
      customInvalidHost: "Invalid host. Enter a domain or IP only, without http:// or a path.",
      customInvalidPort: "Invalid port. Enter a number between 1 and 65535.",
      customNotAllowedBadge: "Not allowed by server",
      customTag: "Custom",
      saveRelayBtn: "Save Relay",
      bridgeOriginTitle: "Bridge Server Address",
      bridgeOriginDesc: "Android connects directly over TCP to public relays. If pointing a web client at a separate Bridge Server on your LAN, enter its origin such as http://192.168.1.10:3000.",
      bridgeOriginLabel: "Address (origin)",
      bridgeOriginSaveBtn: "Save",
      bridgeOriginTestBtn: "Test",
      bridgeOriginClearBtn: "Clear",
      bridgeOriginNativeNotice: "Running without a configured Bridge Server. Start the CrocFlow server on a computer on the same LAN and enter its address below.",
      bridgeOriginSameOrigin: "Using the Bridge Server that serves this page",
      bridgeOriginActive: "Using Bridge Server",
      bridgeOriginInvalid: "Invalid address. Use http://IP:port, e.g. http://192.168.1.10:3000.",
      bridgeOriginTesting: "Testing...",
      bridgeOriginTestOk: "Bridge Server answered /healthz",
      bridgeOriginTestFail: "Could not reach the Bridge Server",
      androidDirectBanner: "The Android APK connects directly to public Croc relays over TCP. No Bridge Server is needed; both devices need Internet and TCP ports 9009–9017 allowed.",
      androidLocalLabDisabled: "Requires a local Bridge Server; direct APK mode uses public Croc relays.",
      alphaCardTitle: "Relay Alpha · Even Stream (0, 2, 4…)",
      betaCardTitle: "Relay Beta · Odd Stream (1, 3, 5…) + Failover",
      activeRooms: "Active rooms",
      chunks: "Chunks",
      colNode: "Relay Node",
      colAddress: "Address",
      colLatency: "RTT Latency",
      defaultTag: "Default",
      pingError: "Ping error",
      localAlphaName: "Relay Alpha (Local Lab · Even Chunks 0,2,4…)",
      localBetaName: "Relay Beta (Local Lab · Odd Chunks 1,3,5…)",
      publicPrimaryName: "Croc Public Relay #1 (Primary)",
      publicNodePrefix: "Croc Public Relay #",
      selfHostedTitle: "Self-Hosted Relays (Bridge Server Allowlist)",
      selfHostedDesc: "To prevent SSRF, the Bridge Server only opens TCP sockets to allowlisted hosts and ports configured on the server. To add your own relay in a lab, set these environment variables when starting the CrocFlow server:",
      selfHostGuideTitle: "Self-host a Croc Relay",
      selfHostGuideDesc: "Run the official Croc relay on your laptop or VPS, then allow that host on the Bridge Server. Both peers just select the same custom relay.",
      selfHostCommandLabel: "1. Run the relay (ports 9009–9013, optional password)",
      selfHostServerLabel: "2. Allow this host on the Bridge Server",
      selfHostCopyBtn: "Copy",
      selfHostCopied: "Copied",
      lanHostTitle: "LAN Host · Share on your local network",
      lanHostDesc: "This machine serves CrocFlow over HTTPS to devices on the same Wi-Fi. The other device opens the address below (or scans the QR code), accepts the self-signed certificate once, and transfers with Enhanced Mode — no Internet required.",
      lanHostRunningBadge: "Running",
      lanHostStoppedTitle: "LAN Host is off",
      lanHostStoppedDesc: "Enable the LAN Host when starting the server with the environment variable below (the desktop app will get its own toggle). While running, this machine serves the app over HTTPS to every device on the LAN.",
      lanHostUnknown: "Could not read the LAN Host status from the Bridge Server.",
      lanHostJoinLabel: "Join address",
      lanHostCopyBtn: "Copy",
      lanHostCopied: "Copied",
      lanHostJoinHint: "On the other device: open this address in a browser and accept the certificate warning once. If CrocFlow is already installed there, enter this exact HTTPS address in the “Bridge Server Address” field on the Relays tab.",
      lanHostCertNote: "The self-signed certificate is for the LAN only. The browser will show a “Not secure” warning — choose Proceed/Advanced to continue. The connection is still TLS-encrypted and PAKE protects the end-to-end key.",
      lanHostAddressesLabel: "Reachable addresses",
      lanHostUseProfileBtn: "Use LAN Host",
      lanHostProfileActive: "LAN Host profile active",
      lanHostServerHint: "CROCFLOW_LAN_HOST=1 CROCFLOW_LAN_HOST_PORT=3443 npm run dev",
      lanHostStartBtn: "Start LAN Host",
      lanHostStopBtn: "Stop LAN Host",
      lanHostStartingBtn: "Starting...",
      lanHostStoppingBtn: "Stopping...",
      lanHostDesktopHint: "The desktop app starts and stops this server here. Other devices on the network can only read its status.",
      lanHostDesktopStoppedDesc: "Start the LAN Host to serve the app over HTTPS to devices on the same Wi-Fi. Stopping it clears the join address and QR code.",
      lanHostAndroidDesc: "This phone serves the LAN relay for Enhanced Mode over HTTPS. Other devices open their installed CrocFlow app (or the desktop build), enter the address below, and transfer without Internet.",
      lanHostAndroidHint: "This phone is only the host: open CrocFlow on the other device and point it at this HTTPS address. The joining device must trust this host's self-signed certificate (accept the warning once). Standard Mode needs a Croc relay, so it runs only when a computer hosts.",
      lanHostAndroidStoppedDesc: "Turn on the LAN Host to serve the relay from this phone over HTTPS. While it runs, devices on the same Wi-Fi can transfer without Internet.",
    },
    history: {
      title: "History & Groups",
      subtitle: "Set your device name, manage monthly rotating group codes, and review past transfers",
      deviceAliasTitle: "Device Alias",
      deviceAliasHint: "Identifies this device in transfer history.",
      saveAliasBtn: "Save Alias",
      groupPassphraseTitle: "Monthly Rotating Group Code (HKDF-SHA-256)",
      groupPassphraseDesc: "Agree on one shared secret once. Each calendar month derives a fresh 3-word codephrase automatically without sharing new secrets.",
      newGroupBtn: "New Group",
      groupNameLabel: "Group Name",
      groupSecretLabel: "Shared Secret",
      deriveCodeBtn: "Generate Code",
      currentMonthCode: "Active Code for Current Month",
      useForSendBtn: "Use to Send",
      useForReceiveBtn: "Use to Receive",
      peerPresetsTitle: "Frequent Devices",
      peerPresetsDesc: "Save frequent devices for quick selection.",
      addPeerBtn: "Add Peer",
      peerAliasLabel: "Peer Alias",
      peerNotesLabel: "Notes (Optional)",
      transferHistoryTitle: "Transfer History",
      filterAll: "All",
      filterSend: "Sent",
      filterReceive: "Received",
      searchPlaceholder: "Search by filename or codephrase...",
      clearHistoryBtn: "Clear History",
      noHistoryYet: "No transfer sessions recorded yet.",
      currentAliasLabel: "Current device alias",
      groupSecretPlaceholder: "Shared secret (≥ 6 chars)",
      groupValidationError: "Enter a group name and a shared secret of at least 6 characters.",
      groupEmpty: "No groups yet. Add one so your team shares a codephrase that rotates every month.",
      groupRotatesLabel: "Rotates:",
      groupFingerprintLabel: "FP",
      groupDeriving: "Deriving…",
      searchPeersPlaceholder: "Search peers…",
      searchPeersAria: "Search saved peers",
      editPeerTitle: "Edit saved peer",
      addPeerTitle: "Add saved peer",
      profileSelectAria: "Preferred relay profile",
      profileDefaultOption: "Profile: Default",
      profilePublicOption: "Public Croc Relays",
      profileLocalOption: "Local Dual-Relay Lab",
      quickSendBtn: "Quick send",
      lastSeenPrefix: "Last seen:",
      noPeersMatch: "No saved peers match your search.",
      noPeersYet: "No saved peers yet. Save frequent devices for quick selection.",
      peerAliasError: "Please enter a device alias.",
      peerUpdatedPrefix: "Updated peer",
      peerSavedPrefix: "Saved peer",
      searchHistoryAria: "Search transfer history",
      colDirectionPayload: "Direction & Payload",
      colProtocolVerify: "Protocol & Check",
      colTimestamp: "Time",
      modeDualRelay: "Enhanced Dual-Relay",
      modeManifest: "Enhanced Manifest",
      failoverTriggeredTag: "Failover triggered",
      resumedChunksTag: "Resumed",
      freshTransferTag: "Fresh transfer",
      badgeLocalLab: "Local Lab",
      badgePublic: "Public",
    },
    inspector: {
      title: "Live Protocol Inspector",
      subtitle: "Watch PAKE handshake steps, chunk lanes, and transfer speed",
      pakeHandshake: "PAKE Handshake (SPAKE2 P-256)",
      chunkGrid: "Chunk Allocation Map",
      throughputGraph: "Throughput Graph",
      eventLog: "Event Log",
      exportLogBtn: "Export Log",
      legendAlpha: "Relay Alpha (Even)",
      legendBeta: "Relay Beta (Odd)",
      legendVerified: "Verified SHA-256",
      legendResumed: "Cached from Resume DB",
      legendFailover: "Failover to Beta",
      legendPending: "Pending",
      liveEngineHint: "Live engine stream",
      statusRunning: "Active",
      statusDone: "Idle",
      exportShortBtn: "Export",
      resetAria: "Reset inspector",
      sectionHandshake: "1. E2E Handshake",
      handshakeTag: "PAKE P-256",
      sectionChunks: "2. Chunk Allocation Map",
      chunksEmpty: "No chunks yet. Start a transfer to watch even/odd lane routing.",
      sectionThroughput: "3. Live Throughput",
      throughputEmpty: "Speed graph renders while data is flowing",
      sectionEvents: "4. Event Log",
      eventsEmpty: "Waiting for PAKE handshake, resume cache, and failover events.",
      pakeSteps: {
        room: "Join relay room",
        pake: "PAKE key exchange (SPAKE2 P-256)",
        hkdf: "Derive session key (HKDF-SHA-256)",
        confirm: "Mutual key confirmation (HMAC)",
        stream: "Encrypted stream (AES-256-GCM)",
      },
      busEvents: {
        sendStarted: "Send session started",
        receiveStarted: "Receive session started",
        sessionComplete: "Transfer completed",
        sessionError: "Transfer failed",
      },
      chunkTitles: {
        pending: "Pending dispatch",
        alpha: "Streaming via Relay Alpha (Even)",
        beta: "Streaming via Relay Beta (Odd)",
        verified: "Verified SHA-256 / XXH64",
        resumed: "Skipped — Cached in IndexedDB",
        failover: "Failover — Rerouted from Alpha to Beta",
      },
    },
    docs: {
      title: "Learn & Install",
      subtitle: "How CrocFlow encrypts and transfers files over the network, explained simply.",
      tabNetworking: "How It Works",
      tabArchitecture: "Code Map",
      tabDemo: "Live Sandbox",
      downloadsTitle: "Install & CLI Interop",
      pwaTitle: "Web App (PWA)",
      androidTitle: "Android (.apk)",
      desktopTitle: "Desktop",
      exportReportBtn: "Export Log",
      interactiveDemoTitle: "Live WebSocket Sandbox (/ws-dual)",
      runFailoverDemoBtn: "Run Failover",
      runResumeDemoBtn: "Run Resume",
      severAlphaBtn: "Sever Alpha",
      demoRunning: "Running sandbox...",
      demoSuccess: "Sandbox finished!",
      sandboxBadge: "Live WebSocket Sandbox (/ws-dual)",
      sandboxNote: "Isolated sandbox — does not add entries to your real Transfer History.",
      stopDemoBtn: "Stop",
      cliInteropTitle: "Works with croc CLI",
      cliInteropBody: "Choose Standard Croc v11 mode when sending or receiving to interoperate directly with the upstream croc CLI on Linux, macOS, and Windows:",
      pwaCardDesc: "Install straight from Chrome, Edge, or Safari to launch full-screen and keep this guide available offline.",
      installSectionTitle: "Install App & Use with croc CLI",
    },
    modeSelector: {
      ariaLabel: "Protocol mode",
      standardTab: "Standard (Croc v11)",
      enhancedTab: "Enhanced (CrocFlow)",
      compareTitle: "Transfer Protocol Comparison",
      standardTitle: "Standard Croc v11 (CLI Compatible)",
      standardPoint1: "Directly interoperable with official croc CLI and getcroc.com.",
      standardPoint2: "PAKE (SPAKE2 P-256) handshake + AES-256-GCM over a single stream.",
      standardPoint3: "Best when exchanging files with terminal users running upstream croc CLI.",
      enhancedTitle: "Enhanced CrocFlow (Dual-Relay + Resume)",
      enhancedPoint1: "Dual-Relay lanes: even chunks on Relay Alpha, odd chunks on Relay Beta.",
      enhancedPoint2: "Automatic Failover: if Relay Alpha disconnects, pending chunks switch to Relay Beta.",
      enhancedPoint3: "Delta Resume via IndexedDB: skips verified SHA-256 chunks after reconnecting.",
      understoodBtn: "Got it",
      compareBtnTitle: "Compare protocol modes",
      closeBtn: "Close",
    },
    streamInspector: {
      toggleBtn: "Stream Stats",
      relayAlpha: "Relay Alpha",
      relayBeta: "Relay Beta",
      evenChunks: "Even chunks",
      oddChunks: "Odd chunks",
      failover: "Failover",
      failoverRerouted: "Rerouted",
      resumeDb: "Resume DB",
      cachedSkip: "Cached skip",
      rttLabel: "RTT",
      statusNormal: "Normal",
      statusSevered: "Severed",
    },
    relayProfile: {
      activeLabel: "Relay Profile:",
      localLabTitle: "Local Dual-Relay Lab (Offline/LAN)",
      lanHostTitle: "LAN Host (Offline LAN)",
      publicRelaysTitle: "Public Croc Relays",
      switchBtn: "Switch Relay",
      switchToLocalTitle: "Switch to Local Dual-Relay Lab",
      switchToPublicTitle: "Switch to Public Croc Relays",
      standardLocalNoticeTitle: "Using Standard Croc v11 with Local Dual-Relay Lab:",
      standardLocalNoticeBody: "Enhanced mode runs directly over /ws-dual in LAN/offline mode; Standard Croc v11 still opens TCP sockets to public relay ports.",
      standardLanHostNotice: "Standard Croc v11 uses this LAN Host's embedded Croc relay, so no Internet or public relay is required.",
    },
  },
};

const STORAGE_KEY = "crocflow-locale";

/**
 * Resolves the initial locale:
 * 1. Checks localStorage for a previously saved preference ('vi' or 'en').
 * 2. If absent, checks browser languages (navigator.languages / navigator.language).
 * 3. Defaults to 'vi' for Vietnamese or 'en' for English.
 */
export function resolveInitialLocale(storage: Storage | null = null): Locale {
  try {
    const saved = storage?.getItem(STORAGE_KEY);
    if (saved === "vi" || saved === "en") {
      return saved;
    }
  } catch {
    // Ignore storage errors
  }

  if (typeof navigator !== "undefined") {
    const lang = (navigator.language || "").toLowerCase();
    if (lang.startsWith("vi")) {
      return "vi";
    }
  }

  return "vi";
}

/**
 * Persists user locale choice to localStorage.
 */
export function persistLocale(locale: Locale, storage: Storage | null = null): void {
  try {
    storage?.setItem(STORAGE_KEY, locale);
  } catch {
    // Ignore storage quota/permission errors
  }
}

/**
 * Returns translations for the given locale.
 */
export function getTranslations(locale: Locale): Translations {
  return DICTIONARY[locale] ?? DICTIONARY.vi;
}
