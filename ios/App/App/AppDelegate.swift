import UIKit
import Capacitor
import AVFoundation
import MediaPlayer
import CallKit
import WebKit

// Unified App Logger for deep tracing (thread-safe: DateFormatter & FileHandle confined to logQueue)
private let logQueue = DispatchQueue(label: "com.edgereader.applog", qos: .utility)
private let logDateFormatter: DateFormatter = {
    let df = DateFormatter()
    df.dateFormat = "HH:mm:ss.SSS"
    return df
}()
private var cachedLogFileHandle: FileHandle?
private var cachedLogFileSize: UInt64 = 0

func writeAppLog(_ tag: String, _ message: String) {
    let now = Date()
    logQueue.async {
        let timeStr = logDateFormatter.string(from: now)
        let line = "[\(timeStr)] [\(tag)] \(message)\n"
        print(line, terminator: "")

        guard let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return }
        let logFile = docs.appendingPathComponent("debug_execution.log")
        guard let data = line.data(using: .utf8) else { return }

        if cachedLogFileSize > 2 * 1024 * 1024 {
            if #available(iOS 13.4, *) {
                try? cachedLogFileHandle?.close()
            } else {
                cachedLogFileHandle?.closeFile()
            }
            cachedLogFileHandle = nil
            cachedLogFileSize = 0
            try? FileManager.default.removeItem(at: logFile)
        }

        if cachedLogFileHandle == nil {
            if !FileManager.default.fileExists(atPath: logFile.path) {
                FileManager.default.createFile(atPath: logFile.path, contents: nil, attributes: nil)
                cachedLogFileSize = 0
            } else if let attrs = try? FileManager.default.attributesOfItem(atPath: logFile.path),
                      let size = attrs[.size] as? UInt64 {
                if size > 2 * 1024 * 1024 {
                    try? FileManager.default.removeItem(at: logFile)
                    FileManager.default.createFile(atPath: logFile.path, contents: nil, attributes: nil)
                    cachedLogFileSize = 0
                } else {
                    cachedLogFileSize = size
                }
            }
            cachedLogFileHandle = try? FileHandle(forWritingTo: logFile)
            if #available(iOS 13.4, *) {
                _ = try? cachedLogFileHandle?.seekToEnd()
            } else {
                cachedLogFileHandle?.seekToEndOfFile()
            }
        }

        if let handle = cachedLogFileHandle {
            if #available(iOS 13.4, *) {
                try? handle.write(contentsOf: data)
            } else {
                handle.write(data)
            }
            cachedLogFileSize += UInt64(data.count)
        }
    }
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Configure audio session category for background TTS playback (.allowAirPlay, .allowBluetoothHFP, .allowBluetoothA2DP)
        do {
            let audioSession = AVAudioSession.sharedInstance()
            try audioSession.setCategory(.playback, mode: .default, options: [.allowAirPlay, .allowBluetoothHFP, .allowBluetoothA2DP])
            // Do NOT activate audio session at launch. Only activate when playback begins,
            // preventing our app from stealing Bluetooth audio or occupying audio routes prematurely.
        } catch {
            print("[NativeTTS] Failed to configure AVAudioSession category at launch: \(error)")
        }

        // Automatic storage maintenance: purge temporary files, capped debug logs, and WebKit disk cache
        self.purgeTemporaryFilesAndCaches()

        return true
    }

    private func purgeTemporaryFilesAndCaches() {
        DispatchQueue.global(qos: .utility).async {
            // 1. Purge stale tmp files older than 2 hours (preserves active and newly downloaded playback files)
            let tmpDir = FileManager.default.temporaryDirectory
            let twoHoursAgo = Date().addingTimeInterval(-7200)
            if let files = try? FileManager.default.contentsOfDirectory(at: tmpDir, includingPropertiesForKeys: [.contentModificationDateKey]) {
                for file in files {
                    if file.lastPathComponent.hasPrefix("tts_") && file.pathExtension == "mp3" {
                        if let attrs = try? file.resourceValues(forKeys: [.contentModificationDateKey]),
                           let modDate = attrs.contentModificationDate,
                           modDate < twoHoursAgo {
                            try? FileManager.default.removeItem(at: file)
                        }
                    }
                }
            }

            // 2. Cap debug log (max 2MB)
            if let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first {
                let logFile = docs.appendingPathComponent("debug_execution.log")
                if let attrs = try? FileManager.default.attributesOfItem(atPath: logFile.path),
                   let size = attrs[.size] as? UInt64, size > 2 * 1024 * 1024 {
                    try? FileManager.default.removeItem(at: logFile)
                }
            }
        }
    }

    func applicationWillResignActive(_ application: UIApplication) {
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
    }

    func applicationWillTerminate(_ application: UIApplication) {
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        #if DEBUG
        if url.scheme == "edgereader", url.host == "eval" {
            if let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
               let queryItem = components.queryItems?.first(where: { $0.name == "cmd" }),
               let cmd = queryItem.value {
                DispatchQueue.main.async {
                    let rootVC = self.window?.rootViewController ?? app.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first?.rootViewController
                    if let bridgeVC = rootVC as? CAPBridgeViewController {
                        bridgeVC.bridge?.webView?.evaluateJavaScript(cmd, completionHandler: nil)
                    }
                }
            }
            return true
        }
        #endif
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }

    // MARK: UISceneSession Lifecycle
    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }

}

class SceneDelegate: UIResponder, UIWindowSceneDelegate {

    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let _ = (scene as? UIWindowScene) else { return }

        if let url = connectionOptions.urlContexts.first?.url {
            handleCustomURL(url)
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        if let url = URLContexts.first?.url {
            handleCustomURL(url)
        }
    }

    private func handleCustomURL(_ url: URL) {
        #if DEBUG
        if url.scheme == "edgereader", url.host == "eval" {
            if let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
               let queryItem = components.queryItems?.first(where: { $0.name == "cmd" }),
               let cmd = queryItem.value {
                DispatchQueue.main.async {
                    let rootVC = self.window?.rootViewController ?? UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first?.rootViewController
                    if let bridgeVC = rootVC as? CAPBridgeViewController {
                        bridgeVC.bridge?.webView?.evaluateJavaScript(cmd, completionHandler: nil)
                    }
                }
            }
        }
        #endif
    }
}

class ViewController: CAPBridgeViewController {
    var currentStatusBarStyle: UIStatusBarStyle = .default
    private var cmdTimer: Timer?

    override var canBecomeFirstResponder: Bool {
        return true
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        becomeFirstResponder()
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return currentStatusBarStyle
    }

    override func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let config = super.webViewConfiguration(for: instanceConfiguration)
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        return config
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(NativeTTS())

        #if DEBUG
        cmdTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            guard let self = self,
                  let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return }
            let cmdFile = docs.appendingPathComponent("cmd.js")
            if FileManager.default.fileExists(atPath: cmdFile.path) {
                if let code = try? String(contentsOf: cmdFile, encoding: .utf8) {
                    try? FileManager.default.removeItem(at: cmdFile)
                    self.webView?.evaluateJavaScript(code) { res, err in
                        let statusFile = docs.appendingPathComponent("cmd_status.json")
                        let success = (err == nil)
                        let status: [String: Any] = [
                            "success": success,
                            "error": err?.localizedDescription ?? "",
                            "result": "\(res ?? "")"
                        ]
                        if let data = try? JSONSerialization.data(withJSONObject: status) {
                            try? data.write(to: statusFile)
                        }
                    }
                }
            }
        }
        #endif
    }

    deinit {
        cmdTimer?.invalidate()
        cmdTimer = nil
    }
}

@objc(NativeTTS)
public class NativeTTS: CAPPlugin, CAPBridgedPlugin, AVAudioPlayerDelegate, CXCallObserverDelegate {
    public let identifier = "NativeTTS"
    public let jsName = "NativeTTS"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "downloadTTS", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelTTS", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelAllTTS", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteTTSFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cleanupTTSFiles", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncClock", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getSafeAreaInsets", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setStatusBarStyle", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startForegroundService", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updatePlaybackState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updateMetadata", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopForegroundService", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "createZipFromDirectory", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveFileToSystem", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "copyFileToDownloads", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getPlaybackSyncState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "simulateRemoteCommand", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "writeLog", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playNativeSentence", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prepareNextSentence", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pauseNative", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resumeNative", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopNative", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setRateNative", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVolumeNative", returnType: CAPPluginReturnPromise)
    ]

    public static weak var shared: NativeTTS?
    public var lastMPRemoteCommandTime: TimeInterval = 0

    private var lastRemoteCommandTime: TimeInterval = 0
    private var lastRemoteCommandType: String = ""
    private var lastRemotePauseTime: TimeInterval = 0
    private func shouldThrottleRemoteCommand(type: String = "") -> Bool {
        let now = Date().timeIntervalSince1970
        if now - lastRemoteCommandTime < 0.35 {
            writeAppLog("NativeTTS", "Throttling duplicated remote command '\(type)' (<\(String(format: "%.3f", now - lastRemoteCommandTime))s since '\(lastRemoteCommandType)')")
            return true
        }
        lastRemoteCommandTime = now
        lastRemoteCommandType = type
        return false
    }

    @objc func writeLog(_ call: CAPPluginCall) {
        let tag = call.getString("tag") ?? "JS"
        let msg = call.getString("message") ?? ""
        writeAppLog(tag, msg)
        call.resolve()
    }

    // MARK: - Route B: Native Audio Engine (Twin-Player AVAudioPlayer)
    private var playerA: AVAudioPlayer?
    private var playerB: AVAudioPlayer?
    private var activePlayerTag: Int = 0 // 0 = playerA, 1 = playerB
    private var preparedPlayerTag: Int = 1
    private var currentPlayingSentenceIndex: Int = -1
    private var preparedSentenceIndex: Int = -1
    private var currentPlaybackRate: Float = 1.0
    private var currentPlaybackVolume: Float = 1.0
    private var isNativeEngineActive: Bool = false
    private var activePlayerFilePath: String = ""
    private var preparedPlayerFilePath: String = ""
    private var currentPlayingChapterIndex: Int = -1
    private var currentChapterTotalDuration: Double = 60.0
    private var currentChapterProgressBase: Double = 0.0
    private var currentChapterTitle: String = ""
    private var currentChapterArtist: String = ""
    private var currentSentenceText: String = ""

    private var activePlayer: AVAudioPlayer? {
        get { return activePlayerTag == 0 ? playerA : playerB }
        set {
            if activePlayerTag == 0 {
                playerA = newValue
            } else {
                playerB = newValue
            }
        }
    }

    private var preparedPlayer: AVAudioPlayer? {
        get { return preparedPlayerTag == 0 ? playerA : playerB }
        set {
            if preparedPlayerTag == 0 {
                playerA = newValue
            } else {
                playerB = newValue
            }
        }
    }

    private var activeTasks = [String: URLSessionWebSocketTask]()
    private var timeoutWorkItems = [String: DispatchWorkItem]()
    private let taskLock = NSLock()
    private var currentArtwork: MPMediaItemArtwork?
    private var lastCoverBase64: String = ""
    private var wasPlayingBeforeInterruption: Bool = false
    private var wasPlayingBeforeCall: Bool = false
    private var hasActiveCall: Bool = false
    private var callObserver: CXCallObserver?
    private var pendingResumeWorkItem: DispatchWorkItem?
    private var callInterruptionBgTaskId: UIBackgroundTaskIdentifier = .invalid
    private var callInterruptionTimer: Timer?
    private var interruptionResumeBgTaskId: UIBackgroundTaskIdentifier = .invalid
    private var interruptionResumeTimer: Timer?
    private var sentenceGapBgTaskId: UIBackgroundTaskIdentifier = .invalid
    private var sentenceGapTimer: Timer?
    private var isAudioSessionInterrupted: Bool = false
    private var isCurrentlyPlaying: Bool = false
    private var authoritativeNowPlayingInfo: [String: Any] = [:]
    private var nowPlayingGuardianTimer: Timer?
    private var sentenceWatchdogTimer: Timer?
    private var isUserNavigatingPrevious: Bool = false
    private lazy var ttsSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 10.0
        config.timeoutIntervalForResource = 15.0
        config.httpMaximumConnectionsPerHost = 10
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

    public override init() {
        super.init()
    }

    func deactivateAudioSession() {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self, !self.isCurrentlyPlaying else { return }
            do {
                try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
                writeAppLog("NativeTTS", "AVAudioSession successfully deactivated with .notifyOthersOnDeactivation")
            } catch {
                writeAppLog("NativeTTS", "Failed to deactivate AVAudioSession: \(error.localizedDescription)")
            }
        }
    }

    // MARK: - Remote Commands State Sync
    // Keep both play and pause commands ALWAYS enabled for maximum Bluetooth headphone compatibility.
    // Some BT headphones (AVRCP 1.3, older/budget models) send only playCommand or only pauseCommand
    // rather than togglePlayPauseCommand. If the command is disabled, iOS silently drops the event.
    // The correct playing/paused button on lock screen is driven by MPNowPlayingInfoCenter.playbackState
    // and MPNowPlayingInfoPropertyPlaybackRate, NOT by command isEnabled state.
    func updateRemoteCommandsState(isPlaying: Bool) {
        DispatchQueue.main.async {
            let commandCenter = MPRemoteCommandCenter.shared()
            commandCenter.playCommand.isEnabled = true
            commandCenter.pauseCommand.isEnabled = true
            commandCenter.togglePlayPauseCommand.isEnabled = true
        }
    }

    // MARK: - Authoritative Unified NowPlaying State Sync
    func syncNowPlaying(isPlaying: Bool) {
        let block = { [weak self] in
            guard let self = self else { return }
            self.isCurrentlyPlaying = isPlaying
            self.updateRemoteCommandsState(isPlaying: isPlaying)

            let targetRate = Double(self.currentPlaybackRate > 0 ? self.currentPlaybackRate : 1.0)
            self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyPlaybackRate] = isPlaying ? targetRate : 0.0
            self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyDefaultPlaybackRate] = targetRate
            if let artwork = self.currentArtwork {
                self.authoritativeNowPlayingInfo[MPMediaItemPropertyArtwork] = artwork
            }

            let info = self.authoritativeNowPlayingInfo
            MPNowPlayingInfoCenter.default().nowPlayingInfo = info
            if #available(iOS 13.0, *) {
                MPNowPlayingInfoCenter.default().playbackState = isPlaying ? .playing : .paused
            }
        }

        if Thread.isMainThread {
            block()
        } else {
            DispatchQueue.main.async(execute: block)
        }
    }

    // MARK: - NowPlaying State Guardian
    // Prevents WebKit's asynchronous audio pause IPC from knocking iOS lock screen/notification center into paused state
    func startNowPlayingGuardian() {
        guard self.isCurrentlyPlaying else { return }
        stopNowPlayingGuardian()
        self.updateRemoteCommandsState(isPlaying: true)
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.isCurrentlyPlaying else { return }
            // Run at 0.5s intervals for lock screen state recovery without spamming CoreAudio metadata
            let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in
                guard let self = self else { return }
                guard self.isCurrentlyPlaying else {
                    self.stopNowPlayingGuardian()
                    return
                }

                // Only assert .playing if audio hardware is actually rendering audio (activePlayer)
                // Asserting .playing when 0 audio players are active can cause iOS mediaserverd watchdog termination
                let isHardwareAudioActive = (self.activePlayer?.isPlaying == true)
                guard isHardwareAudioActive else { return }

                if #available(iOS 13.0, *) {
                    if MPNowPlayingInfoCenter.default().playbackState != .playing {
                        MPNowPlayingInfoCenter.default().playbackState = .playing
                    }
                }
                let targetRate = Double(self.currentPlaybackRate > 0 ? self.currentPlaybackRate : 1.0)
                if var info = MPNowPlayingInfoCenter.default().nowPlayingInfo {
                    let currentRate = info[MPNowPlayingInfoPropertyPlaybackRate] as? Double ?? 0.0
                    if currentRate < 0.1 || abs(currentRate - targetRate) > 0.01 {
                        info[MPNowPlayingInfoPropertyPlaybackRate] = targetRate
                        info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = targetRate
                        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
                    }
                } else if !self.authoritativeNowPlayingInfo.isEmpty {
                    MPNowPlayingInfoCenter.default().nowPlayingInfo = self.authoritativeNowPlayingInfo
                }
            }
            RunLoop.main.add(timer, forMode: .common)
            self.nowPlayingGuardianTimer = timer
        }
    }

    func stopNowPlayingGuardian() {
        if Thread.isMainThread {
            self.nowPlayingGuardianTimer?.invalidate()
            self.nowPlayingGuardianTimer = nil
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.nowPlayingGuardianTimer?.invalidate()
                self?.nowPlayingGuardianTimer = nil
            }
        }
    }

    // MARK: - Emergency Pause & Resume
    func emergencyPause(reason: String) {
        writeAppLog("NativeTTS", "Emergency pause triggered: \(reason)")
        self.pendingResumeWorkItem?.cancel()
        self.pendingResumeWorkItem = nil
        self.lastRemotePauseTime = Date().timeIntervalSince1970
        self.isCurrentlyPlaying = false
        self.stopNowPlayingGuardian()
        self.stopSentenceWatchdog()
        self.endSentenceGapBgTask()

        if self.isNativeEngineActive {
            self.activePlayer?.pause()
            self.preparedPlayer?.pause()
        }

        self.syncNowPlaying(isPlaying: false)
        self.deactivateAudioSession()

        let updateWebViewBlock = { [weak self] in
            guard let self = self else { return }
            // Force emergency pause on WKWebView AudioElements and window.tts, setting _pauseFromNative and _isInterrupted
            self.bridge?.webView?.evaluateJavaScript(
                "if (window.tts) { window.tts._pauseFromNative = true; window.tts._isInterrupted = true; window.tts.pause(); window.tts._pauseFromNative = false; } else { document.querySelectorAll('audio').forEach(function(a) { a.pause(); }); }",
                completionHandler: nil
            )
            // Notify listeners
            self.notifyListeners("mediaAction", data: ["action": "pause"])
        }

        if Thread.isMainThread {
            updateWebViewBlock()
        } else {
            DispatchQueue.main.async {
                updateWebViewBlock()
            }
        }
    }

    @discardableResult
    func activateAudioSession() -> Bool {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [.allowAirPlay, .allowBluetoothHFP, .allowBluetoothA2DP])
            try session.setActive(true)
            return true
        } catch {
            writeAppLog("NativeTTS", "Failed to activate AVAudioSession: \(error.localizedDescription)")
            return false
        }
    }

    // MARK: - Interruption Background Task Management
    private func beginCallInterruptionBgTask() {
        endCallInterruptionBgTask()
        callInterruptionBgTaskId = UIApplication.shared.beginBackgroundTask(withName: "CallInterruptionGracePeriod") { [weak self] in
            writeAppLog("NativeTTS", "CallInterruptionGracePeriod background task expired by iOS")
            self?.endCallInterruptionBgTask()
        }
        writeAppLog("NativeTTS", "beginCallInterruptionBgTask: id=\(callInterruptionBgTaskId.rawValue)")
        DispatchQueue.main.async { [weak self] in
            self?.callInterruptionTimer?.invalidate()
            // iOS allows up to 30s background execution time. Set timer for 28s to cleanly release before hard kill.
            self?.callInterruptionTimer = Timer.scheduledTimer(withTimeInterval: 28.0, repeats: false) { [weak self] _ in
                writeAppLog("NativeTTS", "CallInterruptionGracePeriod background task 28s timer reached")
                self?.endCallInterruptionBgTask()
            }
        }
    }

    private func endCallInterruptionBgTask() {
        callInterruptionTimer?.invalidate()
        callInterruptionTimer = nil
        if callInterruptionBgTaskId != .invalid {
            let id = callInterruptionBgTaskId
            callInterruptionBgTaskId = .invalid
            UIApplication.shared.endBackgroundTask(id)
            writeAppLog("NativeTTS", "endCallInterruptionBgTask: id=\(id.rawValue)")
        }
    }

    private func beginInterruptionResumeBgTask() {
        endInterruptionResumeBgTask()
        interruptionResumeBgTaskId = UIApplication.shared.beginBackgroundTask(withName: "InterruptionResume") { [weak self] in
            writeAppLog("NativeTTS", "InterruptionResume background task expired by iOS")
            self?.endInterruptionResumeBgTask()
        }
        writeAppLog("NativeTTS", "beginInterruptionResumeBgTask: id=\(interruptionResumeBgTaskId.rawValue)")
        DispatchQueue.main.async { [weak self] in
            self?.interruptionResumeTimer?.invalidate()
            self?.interruptionResumeTimer = Timer.scheduledTimer(withTimeInterval: 15.0, repeats: false) { [weak self] _ in
                writeAppLog("NativeTTS", "InterruptionResume background task 15s timeout reached")
                self?.endInterruptionResumeBgTask()
            }
        }
    }

    func endInterruptionResumeBgTask() {
        interruptionResumeTimer?.invalidate()
        interruptionResumeTimer = nil
        if interruptionResumeBgTaskId != .invalid {
            let id = interruptionResumeBgTaskId
            interruptionResumeBgTaskId = .invalid
            UIApplication.shared.endBackgroundTask(id)
            writeAppLog("NativeTTS", "endInterruptionResumeBgTask: id=\(id.rawValue)")
        }
    }

    private func beginSentenceGapBgTask() {
        endSentenceGapBgTask()
        sentenceGapBgTaskId = UIApplication.shared.beginBackgroundTask(withName: "SentenceGapBuffer") { [weak self] in
            writeAppLog("NativeTTS", "SentenceGapBuffer background task expired by iOS")
            self?.endSentenceGapBgTask()
        }
        writeAppLog("NativeTTS", "beginSentenceGapBgTask: id=\(sentenceGapBgTaskId.rawValue)")
        DispatchQueue.main.async { [weak self] in
            self?.sentenceGapTimer?.invalidate()
            self?.sentenceGapTimer = Timer.scheduledTimer(withTimeInterval: 25.0, repeats: false) { [weak self] _ in
                writeAppLog("NativeTTS", "SentenceGapBuffer background task 25s timeout reached")
                self?.endSentenceGapBgTask()
            }
        }
    }

    func endSentenceGapBgTask() {
        sentenceGapTimer?.invalidate()
        sentenceGapTimer = nil
        if sentenceGapBgTaskId != .invalid {
            let id = sentenceGapBgTaskId
            sentenceGapBgTaskId = .invalid
            UIApplication.shared.endBackgroundTask(id)
            writeAppLog("NativeTTS", "endSentenceGapBgTask: id=\(id.rawValue)")
        }
    }

    func triggerResumeAfterInterruption() {
        self.attemptAutoResume(source: "triggerResumeAfterInterruption")
    }

    func resumeAfterInterruption() {
        self.attemptAutoResume(source: "resumeAfterInterruption")
    }

    // MARK: - Unified Auto-Resume Coordinator (Phone Calls, Alarms, Siri, Audio Interruptions)
    private func attemptAutoResume(source: String) {
        writeAppLog("NativeTTS", "attemptAutoResume called from [\(source)]: wasPlayingBeforeInterruption=\(self.wasPlayingBeforeInterruption), wasPlayingBeforeCall=\(self.wasPlayingBeforeCall), isCurrentlyPlaying=\(self.isCurrentlyPlaying), hasActiveCall=\(self.hasActiveCall)")

        guard self.wasPlayingBeforeInterruption || self.wasPlayingBeforeCall else {
            writeAppLog("NativeTTS", "attemptAutoResume [\(source)] skipped: was not playing prior to interruption/call")
            return
        }

        guard !self.isCurrentlyPlaying else {
            writeAppLog("NativeTTS", "attemptAutoResume [\(source)] skipped: already playing")
            self.wasPlayingBeforeInterruption = false
            self.wasPlayingBeforeCall = false
            return
        }

        // Clean up the call-ringing grace task since we are transitioning to resumption
        self.endCallInterruptionBgTask()

        // Keep app awake in background so timer and CoreAudio hardware route can restore
        self.beginInterruptionResumeBgTask()
        self.isAudioSessionInterrupted = false

        // Cancel previous pending resume timer if any to coalesce rapid events
        self.pendingResumeWorkItem?.cancel()

        let workItem = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.pendingResumeWorkItem = nil

            // Check live CallKit state
            let anyCallActive = self.callObserver?.calls.contains(where: { !$0.hasEnded }) ?? false
            if anyCallActive {
                writeAppLog("NativeTTS", "attemptAutoResume workItem: phone call is still active in CallKit, keeping flags and deferring resume")
                return
            }

            guard !self.isCurrentlyPlaying else {
                writeAppLog("NativeTTS", "attemptAutoResume workItem: already playing, resetting flags")
                self.wasPlayingBeforeInterruption = false
                self.wasPlayingBeforeCall = false
                return
            }

            writeAppLog("NativeTTS", "attemptAutoResume workItem executing handleRemotePlay(isDirect: true)")
            self.wasPlayingBeforeInterruption = false
            self.wasPlayingBeforeCall = false
            self.hasActiveCall = false
            self.handleRemotePlay(isDirect: true)
        }

        self.pendingResumeWorkItem = workItem
        // 0.4s delay allows iOS CoreAudio telephony hardware routes to settle before activating session
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: workItem)
    }

    // MARK: - CXCallObserverDelegate (Incoming & Active Call Detection)
    private func setupCallObserver() {
        callObserver = CXCallObserver()
        callObserver?.setDelegate(self, queue: DispatchQueue.main)
    }

    public func callObserver(_ callObserver: CXCallObserver, callChanged call: CXCall) {
        let anyCallActive = callObserver.calls.contains(where: { !$0.hasEnded })
        writeAppLog("NativeTTS", "callObserver callChanged: hasEnded=\(call.hasEnded), hasConnected=\(call.hasConnected), outgoing=\(call.isOutgoing), isOnHold=\(call.isOnHold), anyCallActive=\(anyCallActive)")
        if !call.hasEnded {
            // Incoming ringing call, dialing, or connected call
            self.hasActiveCall = true
            if self.isCurrentlyPlaying {
                writeAppLog("NativeTTS", "Call active while playing -> setting wasPlayingBeforeCall=true, requesting 28s background grace period and triggering emergencyPause")
                self.wasPlayingBeforeCall = true
                self.wasPlayingBeforeInterruption = true
                self.beginCallInterruptionBgTask()
                self.emergencyPause(reason: "Phone Call (Ringing/Active)")
            }
        } else {
            // Call ended
            if !anyCallActive {
                self.hasActiveCall = false
                self.endCallInterruptionBgTask()
                writeAppLog("NativeTTS", "All calls ended in CallKit. Triggering attemptAutoResume")
                self.attemptAutoResume(source: "CallKit.callChanged")
            } else {
                writeAppLog("NativeTTS", "A call ended but another call is still active")
            }
        }
    }

    @objc func setStatusBarStyle(_ call: CAPPluginCall) {
        let style = call.getString("style") ?? "dark"
        DispatchQueue.main.async {
            if let vc = self.bridge?.viewController as? ViewController {
                vc.currentStatusBarStyle = (style == "light") ? .lightContent : .darkContent
                vc.setNeedsStatusBarAppearanceUpdate()
            }
            call.resolve()
        }
    }

    public override func load() {
        super.load()
        NativeTTS.shared = self
        setupRemoteCommands()
        setupAudioSessionObserver()
        setupCallObserver()
    }

    deinit {
        if NativeTTS.shared === self {
            NativeTTS.shared = nil
        }
        NotificationCenter.default.removeObserver(self)
        callObserver?.setDelegate(nil, queue: nil)
        callObserver = nil
        pendingResumeWorkItem?.cancel()
        pendingResumeWorkItem = nil
        endCallInterruptionBgTask()
        endInterruptionResumeBgTask()
        stopNowPlayingGuardian()
        playerA?.stop()
        playerA = nil
        playerB?.stop()
        playerB = nil
        taskLock.lock()
        for (_, workItem) in timeoutWorkItems {
            workItem.cancel()
        }
        timeoutWorkItems.removeAll()
        for (_, task) in activeTasks {
            task.cancel(with: .goingAway, reason: nil)
        }
        activeTasks.removeAll()
        taskLock.unlock()
    }

    @objc func cancelTTS(_ call: CAPPluginCall) {
        if let connectionId = call.getString("connectionId") {
            taskLock.lock()
            if let workItem = timeoutWorkItems.removeValue(forKey: connectionId) {
                workItem.cancel()
            }
            if let task = activeTasks.removeValue(forKey: connectionId) {
                task.cancel(with: .goingAway, reason: nil)
            }
            taskLock.unlock()
        }
        call.resolve()
    }

    @objc func cancelAllTTS(_ call: CAPPluginCall) {
        taskLock.lock()
        for (_, workItem) in timeoutWorkItems {
            workItem.cancel()
        }
        timeoutWorkItems.removeAll()
        for (_, task) in activeTasks {
            task.cancel(with: .goingAway, reason: nil)
        }
        activeTasks.removeAll()
        taskLock.unlock()
        call.resolve()
    }

    @objc func syncClock(_ call: CAPPluginCall) {
        guard let url = URL(string: "https://api.msedgeservices.com/tts/cognitiveservices/voices/list?Ocp-Apim-Subscription-Key=6A5AA1D4EAFF4E9FB37E23D68491D6F4") else {
            call.resolve(["clockSkew": 0])
            return
        }
        var request = URLRequest(url: url)
        request.httpMethod = "HEAD"
        request.timeoutInterval = 4.0
        
        let task = self.ttsSession.dataTask(with: request) { _, response, _ in
            var clockSkew: Double = 0
            if let httpResponse = response as? HTTPURLResponse,
               let dateHeader = (httpResponse.allHeaderFields["Date"] ?? httpResponse.allHeaderFields["date"]) as? String {
                let formatter = DateFormatter()
                formatter.locale = Locale(identifier: "en_US_POSIX")
                formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
                if let serverDate = formatter.date(from: dateHeader) {
                    clockSkew = (serverDate.timeIntervalSince(Date())) * 1000.0 // in ms
                }
            }
            call.resolve(["clockSkew": clockSkew])
        }
        task.resume()
    }

    @objc func downloadTTS(_ call: CAPPluginCall) {
        guard let text = call.getString("text"),
              let voice = call.getString("voice"),
              let connectionId = call.getString("connectionId"),
              let secMsGec = call.getString("secMsGec"),
              let dateStr = call.getString("dateStr") else {
            call.reject("Missing required parameters")
            return
        }

        let rate = call.getString("rate") ?? "+0%"
        let volume = call.getString("volume") ?? "+0%"

        let urlString = "wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1" +
            "?Ocp-Apim-Subscription-Key=6A5AA1D4EAFF4E9FB37E23D68491D6F4" +
            "&ConnectionId=\(connectionId)" +
            "&Sec-MS-GEC=\(secMsGec)" +
            "&Sec-MS-GEC-Version=1-143.0.3650.75"

        guard let url = URL(string: urlString) else {
            call.reject("Invalid URL")
            return
        }

        var request = URLRequest(url: url)
        request.setValue("chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold", forHTTPHeaderField: "Origin")
        request.setValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0", forHTTPHeaderField: "User-Agent")

        let session = self.ttsSession
        let webSocketTask = session.webSocketTask(with: request)

        self.taskLock.lock()
        self.activeTasks[connectionId] = webSocketTask
        self.taskLock.unlock()

        let fileOnly = call.getBool("fileOnly") ?? false
        let reqQueue = DispatchQueue(label: "com.edgereader.tts.req.\(connectionId)", qos: .userInitiated)
        var audioData = Data()
        audioData.reserveCapacity(65536)
        var wordBoundaries: [[String: Any]] = []
        var isCompleted = false

        var timeoutWorkItem: DispatchWorkItem?
        timeoutWorkItem = DispatchWorkItem { [weak self, weak webSocketTask] in
            reqQueue.async {
                guard !isCompleted else { return }
                isCompleted = true
                print("[NativeTTS] Task \(connectionId) timed out after 10s")
                webSocketTask?.cancel(with: .goingAway, reason: nil)
                if let self = self {
                    self.taskLock.lock()
                    self.timeoutWorkItems.removeValue(forKey: connectionId)
                    self.activeTasks.removeValue(forKey: connectionId)
                    self.taskLock.unlock()
                }
                call.reject("Edge TTS request timed out in native (10s)")
            }
        }
        if let workItem = timeoutWorkItem {
            self.taskLock.lock()
            self.timeoutWorkItems[connectionId] = workItem
            self.taskLock.unlock()
            DispatchQueue.global().asyncAfter(deadline: .now() + 10.0, execute: workItem)
        }

        func finishWithSuccess() {
            reqQueue.async {
                guard !isCompleted else { return }
                isCompleted = true
                timeoutWorkItem?.cancel()
                timeoutWorkItem = nil
                self.taskLock.lock()
                self.timeoutWorkItems.removeValue(forKey: connectionId)
                self.activeTasks.removeValue(forKey: connectionId)
                self.taskLock.unlock()
                webSocketTask.cancel(with: .normalClosure, reason: nil)
                if !audioData.isEmpty {
                    let tmpDir = FileManager.default.temporaryDirectory
                    let fileName = "tts_\(connectionId).mp3"
                    let fileURL = tmpDir.appendingPathComponent(fileName)
                    if fileOnly {
                        do {
                            try audioData.write(to: fileURL)
                            call.resolve(["filePath": fileURL.path, "wordBoundaries": wordBoundaries])
                        } catch {
                            let base64 = audioData.base64EncodedString()
                            call.resolve(["audioBase64": base64, "wordBoundaries": wordBoundaries])
                        }
                    } else {
                        let base64 = audioData.base64EncodedString()
                        do {
                            try audioData.write(to: fileURL)
                            call.resolve(["audioBase64": base64, "filePath": fileURL.path, "wordBoundaries": wordBoundaries])
                        } catch {
                            call.resolve(["audioBase64": base64, "wordBoundaries": wordBoundaries])
                        }
                    }
                } else {
                    call.reject("No audio data received from Edge TTS")
                }
            }
        }

        func finishWithError(_ errorMsg: String) {
            reqQueue.async {
                guard !isCompleted else { return }
                isCompleted = true
                timeoutWorkItem?.cancel()
                timeoutWorkItem = nil
                self.taskLock.lock()
                self.timeoutWorkItems.removeValue(forKey: connectionId)
                self.activeTasks.removeValue(forKey: connectionId)
                self.taskLock.unlock()
                webSocketTask.cancel(with: .goingAway, reason: nil)
                call.reject(errorMsg)
            }
        }

        func receiveNext() {
            webSocketTask.receive { [weak webSocketTask] result in
                reqQueue.async {
                    guard !isCompleted else { return }
                    switch result {
                    case .failure(let error):
                        finishWithError("WebSocket failure: \(error.localizedDescription)")
                    case .success(let message):
                        switch message {
                        case .string(let str):
                            if str.contains("Path:audio.metadata"),
                               let sepRange = str.range(of: "\r\n\r\n") {
                                let jsonStr = String(str[sepRange.upperBound...])
                                if let jsonData = jsonStr.data(using: .utf8),
                                   let obj = try? JSONSerialization.jsonObject(with: jsonData) as? [String: Any],
                                   let metas = obj["Metadata"] as? [[String: Any]] {
                                    for item in metas {
                                        guard (item["Type"] as? String) == "WordBoundary",
                                              let dataObj = item["Data"] as? [String: Any] else { continue }
                                        let offset = (dataObj["Offset"] as? NSNumber)?.doubleValue ?? 0.0
                                        let duration = (dataObj["Duration"] as? NSNumber)?.doubleValue ?? 0.0
                                        let textObj = dataObj["text"] as? [String: Any]
                                        let wordText = textObj?["Text"] as? String ?? ""
                                        if !wordText.isEmpty {
                                            wordBoundaries.append([
                                                "o": offset,
                                                "d": duration,
                                                "t": wordText
                                            ])
                                        }
                                    }
                                }
                            }
                            if str.contains("Path:turn.end") {
                                finishWithSuccess()
                                return
                            }
                        case .data(let data):
                            if data.count >= 2 {
                                let headerLength = Int(data[0]) << 8 | Int(data[1])
                                if 2 + headerLength <= data.count {
                                    let headerSlice = data[2..<(2 + headerLength)]
                                    if let headerStr = String(data: headerSlice, encoding: .utf8), headerStr.contains("Path:audio") {
                                        audioData.append(data[(2 + headerLength)...])
                                    }
                                }
                            }
                        @unknown default:
                            break
                        }
                        if webSocketTask != nil {
                            receiveNext()
                        }
                    }
                }
            }
        }

        webSocketTask.resume()

        let configMsg = "X-Timestamp:\(dateStr)\r\n" +
            "Content-Type:application/json; charset=utf-8\r\n" +
            "Path:speech.config\r\n\r\n" +
            "{\"context\":{\"synthesis\":{\"audio\":{\"metadataoptions\":{\"sentenceBoundaryEnabled\":\"false\",\"wordBoundaryEnabled\":\"true\"},\"outputFormat\":\"audio-24khz-48kbitrate-mono-mp3\"}}}}"

        webSocketTask.send(.string(configMsg)) { error in
            if let error = error {
                finishWithError("Failed to send config: \(error.localizedDescription)")
                return
            }

            let escapedText = self.escapeXml(text)
            let ssml = "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>" +
                "<voice name='\(voice)'>" +
                "<prosody pitch='+0Hz' rate='\(rate)' volume='\(volume)'>" +
                escapedText +
                "</prosody>" +
                "</voice>" +
                "</speak>"

            let ssmlMsg = "X-RequestId:\(connectionId)\r\n" +
                "Content-Type:application/ssml+xml\r\n" +
                "X-Timestamp:\(dateStr)Z\r\n" +
                "Path:ssml\r\n\r\n" +
                ssml

            webSocketTask.send(.string(ssmlMsg)) { error in
                if let error = error {
                    finishWithError("Failed to send SSML: \(error.localizedDescription)")
                }
            }
        }

        receiveNext()
    }

    // MARK: - Route B: Native Audio Engine Watchdog & Methods
    private func startSentenceWatchdog(expectedDuration: Double, sentenceIndex: Int) {
        stopSentenceWatchdog()
        let effectiveDuration = expectedDuration / Double(max(0.25, self.currentPlaybackRate))
        let timeout = max(1.5, effectiveDuration + 0.8)
        writeAppLog("NativeTTS", "startSentenceWatchdog: index=\(sentenceIndex), timeout=\(String(format: "%.2f", timeout))s")
        let timer = Timer(timeInterval: timeout, repeats: false) { [weak self] _ in
            guard let self = self else { return }
            self.checkSentenceWatchdog(sentenceIndex: sentenceIndex)
        }
        RunLoop.main.add(timer, forMode: .common)
        self.sentenceWatchdogTimer = timer
    }

    private func stopSentenceWatchdog() {
        self.sentenceWatchdogTimer?.invalidate()
        self.sentenceWatchdogTimer = nil
    }

    private func checkSentenceWatchdog(sentenceIndex: Int) {
        writeAppLog("NativeTTS", "checkSentenceWatchdog: firing for index=\(sentenceIndex), currentPlaying=\(self.currentPlayingSentenceIndex), isCurrentlyPlaying=\(self.isCurrentlyPlaying)")
        guard self.isNativeEngineActive, self.isCurrentlyPlaying else { return }
        guard self.currentPlayingSentenceIndex == sentenceIndex else { return }

        guard let active = self.activePlayer else {
            writeAppLog("NativeTTS", "checkSentenceWatchdog: activePlayer is nil, notifying completion")
            self.handleSentenceCompletion(player: nil, successfully: true)
            return
        }

        let isPlaying = active.isPlaying
        let currentTime = active.currentTime
        let duration = active.duration
        writeAppLog("NativeTTS", "checkSentenceWatchdog: active.isPlaying=\(isPlaying), currentTime=\(currentTime), duration=\(duration)")

        if !isPlaying || (duration > 0 && currentTime >= duration - 0.15) {
            writeAppLog("NativeTTS", "WATCHDOG RECOVERY: Sentence \(sentenceIndex) finished playing but audioPlayerDidFinishPlaying was not triggered! Triggering fallback completion.")
            self.handleSentenceCompletion(player: active, successfully: true)
        } else {
            let remaining = (duration - currentTime) / Double(max(0.25, self.currentPlaybackRate))
            let retryTimeout = max(0.5, remaining + 0.5)
            writeAppLog("NativeTTS", "checkSentenceWatchdog: still playing, re-checking in \(String(format: "%.2f", retryTimeout))s")
            let timer = Timer(timeInterval: retryTimeout, repeats: false) { [weak self] _ in
                guard let self = self else { return }
                self.checkSentenceWatchdog(sentenceIndex: sentenceIndex)
            }
            RunLoop.main.add(timer, forMode: .common)
            self.sentenceWatchdogTimer = timer
        }
    }

    @objc func playNativeSentence(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            guard let index = call.getInt("index") else {
                call.reject("Missing index")
                return
            }

            let filePathOpt = call.getString("filePath")
            let base64Opt = call.getString("audioBase64")
            let text = call.getString("text") ?? ""
            let title = call.getString("title") ?? self.currentChapterTitle
            let artist = call.getString("artist") ?? self.currentChapterArtist
            let coverBase64 = call.getString("cover")
            let chapterIndexOpt = call.getInt("chapterIndex")
            let duration = call.getDouble("duration") ?? self.currentChapterTotalDuration
            let currentTime = call.getDouble("currentTime") ?? 0.0
            let rate = Float(call.getDouble("rate") ?? Double(self.currentPlaybackRate))
            let volume = Float(call.getDouble("volume") ?? Double(self.currentPlaybackVolume))

            self.currentChapterTitle = title
            self.currentChapterArtist = artist
            self.currentSentenceText = text
            self.currentPlaybackRate = (rate > 0) ? rate : 1.0
            self.currentPlaybackVolume = (volume >= 0) ? volume : 1.0

            let isChapterChange = (chapterIndexOpt != nil && chapterIndexOpt! != self.currentPlayingChapterIndex)
            if isChapterChange {
                self.currentPlayingChapterIndex = chapterIndexOpt!
                self.currentChapterProgressBase = currentTime
                self.currentChapterTotalDuration = max(duration, currentTime + 5.0)
            } else if self.currentPlayingSentenceIndex != index {
                self.currentChapterProgressBase = currentTime
                self.currentChapterTotalDuration = max(duration, currentTime + 5.0)
            }

            writeAppLog("NativeTTS", "playNativeSentence: index=\(index), chapter=\(self.currentPlayingChapterIndex), file=\(filePathOpt ?? "base64"), rate=\(self.currentPlaybackRate), baseTime=\(self.currentChapterProgressBase)")

            // Check if this sentence is ALREADY actively playing in activePlayer
            if self.currentPlayingSentenceIndex == index, let active = self.activePlayer, active.isPlaying {
                writeAppLog("NativeTTS", "playNativeSentence: sentence \(index) is already actively playing, skipping duplicate play call")
                self.updateNowPlaying(
                    title: title,
                    artist: artist,
                    text: text,
                    isPlaying: true,
                    coverBase64: coverBase64,
                    duration: duration,
                    currentTime: currentTime,
                    chapterIndex: chapterIndexOpt,
                    isExplicitSeekOrNewSentence: false
                )
                call.resolve([
                    "success": true,
                    "index": index,
                    "duration": active.duration,
                    "currentTime": active.currentTime
                ])
                return
            }

            // Guard against stale backward requests from throttled background JS while actively playing
            let isForeground = (UIApplication.shared.applicationState == .active)
            if self.currentPlayingSentenceIndex > index, let active = self.activePlayer, active.isPlaying, !self.isUserNavigatingPrevious && !isForeground {
                writeAppLog("NativeTTS", "playNativeSentence: ignoring stale backward request for sentence \(index) while sentence \(self.currentPlayingSentenceIndex) is actively playing in background")
                call.resolve([
                    "success": true,
                    "index": self.currentPlayingSentenceIndex,
                    "duration": active.duration,
                    "currentTime": active.currentTime
                ])
                return
            }
            self.isUserNavigatingPrevious = false

            self.activateAudioSession()
            self.isNativeEngineActive = true
            self.isCurrentlyPlaying = true
            self.wasPlayingBeforeInterruption = false
            self.isAudioSessionInterrupted = false
            self.endInterruptionResumeBgTask()
            self.endSentenceGapBgTask()
            self.startNowPlayingGuardian()

            // Check if preparedPlayer is already pre-warmed for this exact sentence
            if self.preparedSentenceIndex == index, let prep = self.preparedPlayer {
                writeAppLog("NativeTTS", "playNativeSentence: using pre-warmed preparedPlayer for index=\(index)")
                let oldActive = self.activePlayer
                oldActive?.delegate = nil
                oldActive?.stop()

                // Swap player roles
                self.activePlayerTag = self.preparedPlayerTag
                self.preparedPlayerTag = 1 - self.activePlayerTag
                self.preparedPlayer = nil
                self.preparedSentenceIndex = -1
                self.currentPlayingSentenceIndex = index
                self.activePlayerFilePath = self.preparedPlayerFilePath
                self.preparedPlayerFilePath = ""

                prep.rate = self.currentPlaybackRate
                prep.volume = self.currentPlaybackVolume
                prep.play()
                self.startSentenceWatchdog(expectedDuration: prep.duration, sentenceIndex: index)
            } else {
                // Need to initialize a new player
                self.activePlayer?.delegate = nil
                self.activePlayer?.stop()
                self.activePlayer = nil

                do {
                    let player: AVAudioPlayer
                    if let filePath = filePathOpt, !filePath.isEmpty, FileManager.default.fileExists(atPath: filePath) {
                        player = try AVAudioPlayer(contentsOf: URL(fileURLWithPath: filePath))
                        self.activePlayerFilePath = filePath
                    } else if let base64 = base64Opt, let data = Data(base64Encoded: base64) {
                        player = try AVAudioPlayer(data: data)
                        self.activePlayerFilePath = ""
                    } else {
                        call.reject("No valid audio file or base64 data for index \(index)")
                        return
                    }

                    player.delegate = self
                    player.enableRate = true
                    player.rate = self.currentPlaybackRate
                    player.volume = self.currentPlaybackVolume
                    player.prepareToPlay()
                    player.play()

                    self.activePlayer = player
                    self.currentPlayingSentenceIndex = index
                    self.startSentenceWatchdog(expectedDuration: player.duration, sentenceIndex: index)
                    writeAppLog("NativeTTS", "playNativeSentence: started activePlayer on main thread for sentence \(index), duration=\(player.duration)")
                } catch {
                    writeAppLog("NativeTTS", "playNativeSentence ERROR initializing AVAudioPlayer: \(error.localizedDescription)")
                    call.reject("Failed to initialize AVAudioPlayer: \(error.localizedDescription)")
                    return
                }
            }

            self.updateNowPlaying(
                title: title,
                artist: artist,
                text: text,
                isPlaying: true,
                coverBase64: coverBase64,
                duration: self.currentChapterTotalDuration,
                currentTime: self.currentChapterProgressBase,
                chapterIndex: chapterIndexOpt,
                isExplicitSeekOrNewSentence: true
            )

            call.resolve([
                "success": true,
                "index": index,
                "duration": self.activePlayer?.duration ?? 0,
                "currentTime": self.activePlayer?.currentTime ?? 0.0
            ])
        }
    }

    @objc func prepareNextSentence(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            guard let index = call.getInt("index") else {
                call.reject("Missing index")
                return
            }

            let filePathOpt = call.getString("filePath")
            let base64Opt = call.getString("audioBase64")
            let rate = Float(call.getDouble("rate") ?? Double(self.currentPlaybackRate))
            let volume = Float(call.getDouble("volume") ?? Double(self.currentPlaybackVolume))

            writeAppLog("NativeTTS", "prepareNextSentence: index=\(index)")

            // Skip redundant preparation if already pre-warmed for this exact index
            if self.preparedSentenceIndex == index && self.preparedPlayer != nil {
                writeAppLog("NativeTTS", "prepareNextSentence: sentence \(index) is already pre-warmed, skipping redundant preparation")
                call.resolve(["success": true, "index": index, "prepared": true])
                return
            }

            // Ignore stale preparation for sentences already passed or currently playing
            if self.currentPlayingSentenceIndex >= 0 && index <= self.currentPlayingSentenceIndex {
                writeAppLog("NativeTTS", "prepareNextSentence: ignoring stale preparation for sentence \(index) (currentPlayingIndex=\(self.currentPlayingSentenceIndex))")
                call.resolve(["success": false, "index": index, "message": "Stale preparation index"])
                return
            }

            do {
                let player: AVAudioPlayer
                if let filePath = filePathOpt, !filePath.isEmpty, FileManager.default.fileExists(atPath: filePath) {
                    player = try AVAudioPlayer(contentsOf: URL(fileURLWithPath: filePath))
                    self.preparedPlayerFilePath = filePath
                } else if let base64 = base64Opt, let data = Data(base64Encoded: base64) {
                    player = try AVAudioPlayer(data: data)
                    self.preparedPlayerFilePath = ""
                } else {
                    call.reject("No valid audio file or base64 data for prepared index \(index)")
                    return
                }

                player.delegate = self
                player.enableRate = true
                player.rate = (rate > 0) ? rate : self.currentPlaybackRate
                player.volume = (volume >= 0) ? volume : self.currentPlaybackVolume
                let prepared = player.prepareToPlay() // Pre-allocates hardware CoreAudio buffers

                self.preparedPlayer?.delegate = nil
                self.preparedPlayer?.stop()
                self.preparedPlayer = player
                self.preparedSentenceIndex = index

                writeAppLog("NativeTTS", "prepareNextSentence: successfully primed hardware buffer on main thread for sentence \(index), duration=\(player.duration)")
                call.resolve(["success": true, "index": index, "prepared": prepared])
            } catch {
                writeAppLog("NativeTTS", "prepareNextSentence ERROR: \(error.localizedDescription)")
                call.reject("Failed to prepare AVAudioPlayer: \(error.localizedDescription)")
            }
        }
    }

    public func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        writeAppLog("NativeTTS", "audioPlayerDidFinishPlaying: successfully=\(flag), currentPlayingIndex=\(self.currentPlayingSentenceIndex), preparedIndex=\(self.preparedSentenceIndex)")

        guard self.isNativeEngineActive else { return }

        // Guard against callbacks from stale or non-active players
        guard player === self.activePlayer else {
            writeAppLog("NativeTTS", "audioPlayerDidFinishPlaying: ignoring completion from non-active/stale player")
            return
        }

        // Guard against unsuccessful/interrupted playback
        guard flag else {
            writeAppLog("NativeTTS", "audioPlayerDidFinishPlaying: flag is false (interrupted/cancelled), ignoring")
            return
        }

        self.handleSentenceCompletion(player: player, successfully: flag)
    }

    private func handleSentenceCompletion(player: AVAudioPlayer?, successfully flag: Bool) {
        let block = { [weak self] in
            guard let self = self else { return }
            self.stopSentenceWatchdog()

            let finishedIndex = self.currentPlayingSentenceIndex
            writeAppLog("NativeTTS", "handleSentenceCompletion: finishedIndex=\(finishedIndex), preparedIndex=\(self.preparedSentenceIndex)")

            // If preparedPlayer is pre-warmed for next sentence, switch instantly (0ms latency)!
            if self.isCurrentlyPlaying,
               let nextPlayer = self.preparedPlayer,
               self.preparedSentenceIndex == finishedIndex + 1 {

                nextPlayer.rate = self.currentPlaybackRate
                nextPlayer.volume = self.currentPlaybackVolume
                let played = nextPlayer.play()

                let newIndex = self.preparedSentenceIndex
                let oldActive = self.activePlayer
                oldActive?.delegate = nil
                oldActive?.stop()

                // Swap player tags: prepared player becomes active, old active slot is cleared
                self.activePlayerTag = self.preparedPlayerTag
                self.preparedPlayerTag = 1 - self.activePlayerTag
                self.preparedPlayer = nil
                self.currentPlayingSentenceIndex = newIndex
                self.preparedSentenceIndex = -1
                self.activePlayerFilePath = self.preparedPlayerFilePath
                self.preparedPlayerFilePath = ""

                // Start watchdog for nextPlayer
                self.startSentenceWatchdog(expectedDuration: nextPlayer.duration, sentenceIndex: newIndex)

                // Keep oldActive alive across this delegate callback stack frame to prevent EXC_BAD_ACCESS in CoreAudio runtime
                DispatchQueue.main.async {
                    _ = oldActive
                }

                writeAppLog("NativeTTS", "Gapless switch: started pre-warmed sentence \(newIndex), play()=\(played), duration=\(nextPlayer.duration)")

                // Advance chapter progress continuously using exact physical duration of the finished audio sentence
                let finishedDuration = oldActive?.duration ?? 0.0
                if finishedDuration > 0 {
                    self.currentChapterProgressBase += finishedDuration
                }
                if self.currentChapterProgressBase >= self.currentChapterTotalDuration - 5.0 {
                    self.currentChapterTotalDuration = self.currentChapterProgressBase + 30.0
                    self.authoritativeNowPlayingInfo[MPMediaItemPropertyPlaybackDuration] = self.currentChapterTotalDuration
                }

                let safeCurrentTime = min(self.currentChapterProgressBase, max(0, self.currentChapterTotalDuration - 0.5))
                self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyElapsedPlaybackTime] = safeCurrentTime
                let targetRate = Double(self.currentPlaybackRate > 0 ? self.currentPlaybackRate : 1.0)
                self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyPlaybackRate] = targetRate
                self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyDefaultPlaybackRate] = targetRate
                if let player = self.activePlayer, player.isPlaying {
                    let remaining = max(0.5, player.duration - player.currentTime)
                    self.startSentenceWatchdog(expectedDuration: remaining, sentenceIndex: self.currentPlayingSentenceIndex)
                }
                self.syncNowPlaying(isPlaying: true)

                self.notifyListeners("sentenceStarted", data: [
                    "index": newIndex,
                    "duration": nextPlayer.duration,
                    "currentTime": nextPlayer.currentTime
                ])
                self.notifyListeners("sentenceEnded", data: [
                    "index": finishedIndex,
                    "gaplessHandled": true
                ])
            } else {
                writeAppLog("NativeTTS", "handleSentenceCompletion: next sentence \(finishedIndex + 1) not prepared yet, notifying JS")
                if let oldDuration = player?.duration, oldDuration > 0 {
                    self.currentChapterProgressBase += oldDuration
                }
                // Retain activePlayer until playNativeSentence prepares the new one to prevent deallocation crash
                self.currentPlayingSentenceIndex = -1
                self.beginSentenceGapBgTask()
                self.notifyListeners("sentenceEnded", data: [
                    "index": finishedIndex,
                    "gaplessHandled": false
                ])
            }
        }

        if Thread.isMainThread {
            block()
        } else {
            DispatchQueue.main.async(execute: block)
        }
    }

    @objc func pauseNative(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            writeAppLog("NativeTTS", "pauseNative called from JS")
            self.pendingResumeWorkItem?.cancel()
            self.pendingResumeWorkItem = nil
            self.isCurrentlyPlaying = false
            self.stopNowPlayingGuardian()
            self.stopSentenceWatchdog()
            self.endSentenceGapBgTask()
            let currentOffset = self.activePlayer?.currentTime ?? 0.0
            let exactElapsed = min(self.currentChapterProgressBase + currentOffset, max(0, self.currentChapterTotalDuration - 0.5))
            self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyElapsedPlaybackTime] = exactElapsed
            self.activePlayer?.pause()
            self.preparedPlayer?.pause()
            self.syncNowPlaying(isPlaying: false)
            self.deactivateAudioSession()
            call.resolve(["currentTime": currentOffset])
        }
    }

    @objc func resumeNative(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            writeAppLog("NativeTTS", "resumeNative called from JS (isNativeEngineActive=\(self.isNativeEngineActive))")
            self.activateAudioSession()
            self.isCurrentlyPlaying = true
            self.wasPlayingBeforeInterruption = false
            self.wasPlayingBeforeCall = false
            self.isAudioSessionInterrupted = false

            // Route B: Direct native resumption with CoreAudio re-creation fallback
            if var player = self.activePlayer {
                player.rate = self.currentPlaybackRate
                player.prepareToPlay()
                var played = player.play()
                if !played && !self.activePlayerFilePath.isEmpty && FileManager.default.fileExists(atPath: self.activePlayerFilePath) {
                    let savedTime = player.currentTime
                    writeAppLog("NativeTTS", "resumeNative: play() returned false, re-creating AVAudioPlayer from \(self.activePlayerFilePath) at time \(savedTime)")
                    do {
                        player.delegate = nil
                        player.stop()
                        let newPlayer = try AVAudioPlayer(contentsOf: URL(fileURLWithPath: self.activePlayerFilePath))
                        newPlayer.delegate = self
                        newPlayer.enableRate = true
                        newPlayer.rate = self.currentPlaybackRate
                        newPlayer.volume = self.currentPlaybackVolume
                        newPlayer.currentTime = max(0, savedTime)
                        newPlayer.prepareToPlay()
                        played = newPlayer.play()
                        self.activePlayer = newPlayer
                        player = newPlayer
                        writeAppLog("NativeTTS", "resumeNative: re-instantiated activePlayer.play() returned \(played)")
                    } catch {
                        writeAppLog("NativeTTS", "resumeNative: failed to re-instantiate activePlayer: \(error.localizedDescription)")
                    }
                }
                if played {
                    self.preparedPlayer?.prepareToPlay()
                    self.startSentenceWatchdog(expectedDuration: max(0.5, player.duration - player.currentTime), sentenceIndex: self.currentPlayingSentenceIndex)
                    let currentOffset = player.currentTime
                    let exactElapsed = min(self.currentChapterProgressBase + currentOffset, max(0, self.currentChapterTotalDuration - 0.5))
                    self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyElapsedPlaybackTime] = exactElapsed
                    let targetRate = Double(self.currentPlaybackRate > 0 ? self.currentPlaybackRate : 1.0)
                    self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyPlaybackRate] = targetRate
                    self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyDefaultPlaybackRate] = targetRate
                    self.startNowPlayingGuardian()
                    self.syncNowPlaying(isPlaying: true)
                    call.resolve(["resumed": true, "index": self.currentPlayingSentenceIndex, "currentTime": currentOffset])
                    return
                }
            }

            if let prep = self.preparedPlayer, self.preparedSentenceIndex >= 0 {
                prep.rate = self.currentPlaybackRate
                prep.prepareToPlay()
                let played = prep.play()
                if played {
                    self.activePlayer?.delegate = nil
                    self.activePlayer?.stop()
                    self.activePlayerTag = self.preparedPlayerTag
                    self.preparedPlayerTag = 1 - self.activePlayerTag
                    self.preparedPlayer = nil
                    self.currentPlayingSentenceIndex = self.preparedSentenceIndex
                    self.preparedSentenceIndex = -1
                    self.activePlayerFilePath = self.preparedPlayerFilePath
                    self.preparedPlayerFilePath = ""
                    self.startSentenceWatchdog(expectedDuration: prep.duration, sentenceIndex: self.currentPlayingSentenceIndex)
                    let exactElapsed = min(self.currentChapterProgressBase, max(0, self.currentChapterTotalDuration - 0.5))
                    self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyElapsedPlaybackTime] = exactElapsed
                    let targetRate = Double(self.currentPlaybackRate > 0 ? self.currentPlaybackRate : 1.0)
                    self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyPlaybackRate] = targetRate
                    self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyDefaultPlaybackRate] = targetRate
                    self.startNowPlayingGuardian()
                    self.syncNowPlaying(isPlaying: true)
                    self.notifyListeners("sentenceStarted", data: [
                        "index": self.currentPlayingSentenceIndex,
                        "duration": prep.duration,
                        "currentTime": prep.currentTime
                    ])
                    call.resolve(["resumed": true, "index": self.currentPlayingSentenceIndex, "currentTime": prep.currentTime])
                    return
                }
            }

            if !self.activePlayerFilePath.isEmpty && FileManager.default.fileExists(atPath: self.activePlayerFilePath) {
                do {
                    let newPlayer = try AVAudioPlayer(contentsOf: URL(fileURLWithPath: self.activePlayerFilePath))
                    newPlayer.delegate = self
                    newPlayer.enableRate = true
                    newPlayer.rate = self.currentPlaybackRate
                    newPlayer.volume = self.currentPlaybackVolume
                    newPlayer.prepareToPlay()
                    let played = newPlayer.play()
                    self.activePlayer = newPlayer
                    if played {
                        self.startSentenceWatchdog(expectedDuration: newPlayer.duration, sentenceIndex: self.currentPlayingSentenceIndex)
                        let exactElapsed = min(self.currentChapterProgressBase, max(0, self.currentChapterTotalDuration - 0.5))
                        self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyElapsedPlaybackTime] = exactElapsed
                        let targetRate = Double(self.currentPlaybackRate > 0 ? self.currentPlaybackRate : 1.0)
                        self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyPlaybackRate] = targetRate
                        self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyDefaultPlaybackRate] = targetRate
                        self.startNowPlayingGuardian()
                        self.syncNowPlaying(isPlaying: true)
                        call.resolve(["resumed": true, "index": self.currentPlayingSentenceIndex, "currentTime": newPlayer.currentTime])
                        return
                    }
                } catch {
                    writeAppLog("NativeTTS", "resumeNative: failed to restore from activePlayerFilePath: \(error.localizedDescription)")
                }
            }

            self.syncNowPlaying(isPlaying: true)
            call.resolve(["resumed": false, "message": "No player ready"])
        }
    }

    @objc func stopNative(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            writeAppLog("NativeTTS", "stopNative called from JS")
            self.pendingResumeWorkItem?.cancel()
            self.pendingResumeWorkItem = nil
            self.isNativeEngineActive = false
            self.isCurrentlyPlaying = false
            self.wasPlayingBeforeInterruption = false
            self.wasPlayingBeforeCall = false
            self.isAudioSessionInterrupted = false
            self.currentPlayingSentenceIndex = -1
            self.preparedSentenceIndex = -1
            self.currentPlayingChapterIndex = -1
            self.currentChapterProgressBase = 0.0
            self.activePlayerFilePath = ""
            self.preparedPlayerFilePath = ""

            self.stopSentenceWatchdog()

            self.playerA?.delegate = nil
            self.playerA?.stop()
            self.playerA = nil
            self.playerB?.delegate = nil
            self.playerB?.stop()
            self.playerB = nil

            self.endCallInterruptionBgTask()
            self.endSentenceGapBgTask()
            self.endInterruptionResumeBgTask()
            self.stopNowPlayingGuardian()
            self.updateRemoteCommandsState(isPlaying: false)
            self.authoritativeNowPlayingInfo = [:]

            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            if #available(iOS 13.0, *) {
                MPNowPlayingInfoCenter.default().playbackState = .stopped
            }
            self.deactivateAudioSession()
            call.resolve()
        }
    }

    @objc func setRateNative(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let rate = Float(call.getDouble("rate") ?? 1.0)
            self.currentPlaybackRate = (rate > 0) ? rate : 1.0
            self.activePlayer?.rate = self.currentPlaybackRate
            self.preparedPlayer?.rate = self.currentPlaybackRate
            if self.isCurrentlyPlaying {
                let currentOffset = (self.activePlayer?.isPlaying == true) ? (self.activePlayer?.currentTime ?? 0.0) : 0.0
                let realAudioCurrentTime = self.currentChapterProgressBase + currentOffset
                let validCurrentTime = min(realAudioCurrentTime, max(0, self.currentChapterTotalDuration - 0.5))
                self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyElapsedPlaybackTime] = validCurrentTime
                let targetRate = Double(self.currentPlaybackRate)
                self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyPlaybackRate] = targetRate
                self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyDefaultPlaybackRate] = targetRate
                if let player = self.activePlayer, player.isPlaying {
                    let remaining = max(0.5, player.duration - player.currentTime)
                    self.startSentenceWatchdog(expectedDuration: remaining, sentenceIndex: self.currentPlayingSentenceIndex)
                }
                self.syncNowPlaying(isPlaying: true)
            }
            call.resolve(["currentTime": self.activePlayer?.currentTime ?? 0.0])
        }
    }

    @objc func setVolumeNative(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let volume = Float(call.getDouble("volume") ?? 1.0)
            self.currentPlaybackVolume = (volume >= 0) ? volume : 1.0
            self.activePlayer?.volume = self.currentPlaybackVolume
            self.preparedPlayer?.volume = self.currentPlaybackVolume
            call.resolve()
        }
    }

    @objc func deleteTTSFile(_ call: CAPPluginCall) {
        let filePath = call.getString("filePath")
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve()
                return
            }
            if let filePath = filePath, !filePath.isEmpty,
               filePath != self.activePlayerFilePath,
               filePath != self.preparedPlayerFilePath {
                DispatchQueue.global(qos: .utility).async {
                    try? FileManager.default.removeItem(at: URL(fileURLWithPath: filePath))
                }
            }
            call.resolve()
        }
    }

    @objc func cleanupTTSFiles(_ call: CAPPluginCall) {
        let tmpDir = FileManager.default.temporaryDirectory
        if let files = try? FileManager.default.contentsOfDirectory(at: tmpDir, includingPropertiesForKeys: nil) {
            for file in files {
                if file.lastPathComponent.hasPrefix("tts_") && file.pathExtension == "mp3" {
                    try? FileManager.default.removeItem(at: file)
                }
            }
        }
        call.resolve()
    }

    @objc func getSafeAreaInsets(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            var top: CGFloat = 0
            var bottom: CGFloat = 0
            var left: CGFloat = 0
            var right: CGFloat = 0
            if let window = UIApplication.shared.windows.first {
                top = window.safeAreaInsets.top
                bottom = window.safeAreaInsets.bottom
                left = window.safeAreaInsets.left
                right = window.safeAreaInsets.right
            }
            call.resolve([
                "top": top,
                "bottom": bottom,
                "left": left,
                "right": right
            ])
        }
    }

    @objc func startForegroundService(_ call: CAPPluginCall) {
        let title = call.getString("title") ?? ""
        let artist = call.getString("artist") ?? ""
        let text = call.getString("text")
        let isPlaying = call.getBool("isPlaying") ?? true
        let coverBase64 = call.getString("cover")
        let duration = call.getDouble("duration")
        let currentTime = call.getDouble("currentTime")
        let chapterIndex = call.getInt("chapterIndex")

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { call.resolve(); return }
            if !self.isCurrentlyPlaying && isPlaying && (Date().timeIntervalSince1970 - self.lastRemotePauseTime < 0.6) {
                writeAppLog("NativeTTS", "startForegroundService: dropped stale isPlaying=true within 600ms of remote pause")
            } else {
                self.isCurrentlyPlaying = isPlaying
                if isPlaying {
                    self.activateAudioSession()
                    self.wasPlayingBeforeInterruption = false
                    self.isAudioSessionInterrupted = false
                    self.endInterruptionResumeBgTask()
                    self.startNowPlayingGuardian()
                } else {
                    if !self.isAudioSessionInterrupted && !self.wasPlayingBeforeInterruption {
                        self.wasPlayingBeforeInterruption = false
                        self.isAudioSessionInterrupted = false
                    }
                    self.stopNowPlayingGuardian()
                    self.deactivateAudioSession()
                }
            }
            self.updateRemoteCommandsState(isPlaying: self.isCurrentlyPlaying)
            self.updateNowPlaying(title: title, artist: artist, text: text, isPlaying: self.isCurrentlyPlaying, coverBase64: coverBase64, duration: duration, currentTime: currentTime, chapterIndex: chapterIndex, isExplicitSeekOrNewSentence: false)
            call.resolve()
        }
    }

    @objc func updatePlaybackState(_ call: CAPPluginCall) {
        let isPlaying = call.getBool("isPlaying") ?? false
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { call.resolve(); return }
            writeAppLog("NativeTTS", "updatePlaybackState called from JS: isPlaying=\(isPlaying)")
            if !self.isCurrentlyPlaying && isPlaying && (Date().timeIntervalSince1970 - self.lastRemotePauseTime < 0.6) {
                writeAppLog("NativeTTS", "updatePlaybackState: dropped stale isPlaying=true within 600ms of remote pause")
            } else {
                self.isCurrentlyPlaying = isPlaying
                if isPlaying {
                    self.activateAudioSession()
                    self.wasPlayingBeforeInterruption = false
                    self.isAudioSessionInterrupted = false
                    self.endInterruptionResumeBgTask()
                    self.startNowPlayingGuardian()
                } else {
                    if !self.isAudioSessionInterrupted && !self.wasPlayingBeforeInterruption {
                        self.wasPlayingBeforeInterruption = false
                        self.isAudioSessionInterrupted = false
                    }
                    self.stopNowPlayingGuardian()
                    self.deactivateAudioSession()
                }
                self.syncNowPlaying(isPlaying: isPlaying)
            }
            call.resolve()
        }
    }

    @objc func updateMetadata(_ call: CAPPluginCall) {
        let title = call.getString("title") ?? ""
        let artist = call.getString("artist") ?? ""
        let text = call.getString("text")
        let coverBase64 = call.getString("cover")
        let duration = call.getDouble("duration")
        let currentTime = call.getDouble("currentTime")
        let chapterIndex = call.getInt("chapterIndex")
        let callIsPlayingOpt = call.getBool("isPlaying")

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { call.resolve(); return }
            if let callIsPlaying = callIsPlayingOpt {
                if !self.isCurrentlyPlaying && callIsPlaying && (Date().timeIntervalSince1970 - self.lastRemotePauseTime < 0.6) {
                    writeAppLog("NativeTTS", "updateMetadata: dropped stale callIsPlaying=true within 600ms of remote pause")
                } else {
                    self.isCurrentlyPlaying = callIsPlaying
                    if callIsPlaying {
                        self.activateAudioSession()
                        self.wasPlayingBeforeInterruption = false
                        self.isAudioSessionInterrupted = false
                        self.endInterruptionResumeBgTask()
                        self.startNowPlayingGuardian()
                    } else {
                        if !self.isAudioSessionInterrupted && !self.wasPlayingBeforeInterruption {
                            self.wasPlayingBeforeInterruption = false
                            self.isAudioSessionInterrupted = false
                        }
                        self.stopNowPlayingGuardian()
                        self.deactivateAudioSession()
                    }
                }
            }
            self.updateNowPlaying(title: title, artist: artist, text: text, isPlaying: self.isCurrentlyPlaying, coverBase64: coverBase64, duration: duration, currentTime: currentTime, chapterIndex: chapterIndex, isExplicitSeekOrNewSentence: false)
            call.resolve()
        }
    }

    @objc func stopForegroundService(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { call.resolve(); return }
            self.wasPlayingBeforeInterruption = false
            self.wasPlayingBeforeCall = false
            self.isCurrentlyPlaying = false
            self.currentPlayingChapterIndex = -1
            self.currentChapterProgressBase = 0.0
            self.currentArtwork = nil
            self.lastCoverBase64 = ""
            self.authoritativeNowPlayingInfo = [:]
            self.endCallInterruptionBgTask()
            self.endInterruptionResumeBgTask()
            self.stopNowPlayingGuardian()
            self.updateRemoteCommandsState(isPlaying: false)
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            if #available(iOS 13.0, *) {
                MPNowPlayingInfoCenter.default().playbackState = .stopped
            }
            self.deactivateAudioSession()
            call.resolve()
        }
    }

    @objc func getPlaybackSyncState(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { call.resolve(); return }
            let rate = MPNowPlayingInfoCenter.default().nowPlayingInfo?[MPNowPlayingInfoPropertyPlaybackRate] as? Double ?? -1.0
            let title = MPNowPlayingInfoCenter.default().nowPlayingInfo?[MPMediaItemPropertyTitle] as? String ?? ""
            var stateStr = "unknown"
            if #available(iOS 13.0, *) {
                switch MPNowPlayingInfoCenter.default().playbackState {
                case .playing: stateStr = "playing"
                case .paused: stateStr = "paused"
                case .stopped: stateStr = "stopped"
                case .interrupted: stateStr = "interrupted"
                default: stateStr = "unknown"
                }
            }
            call.resolve([
                "isCurrentlyPlaying": self.isCurrentlyPlaying,
                "isNativeEngineActive": self.isNativeEngineActive,
                "currentPlayingSentenceIndex": self.currentPlayingSentenceIndex,
                "preparedSentenceIndex": self.preparedSentenceIndex,
                "nativePlayerPlaying": (self.activePlayer?.isPlaying ?? false),
                "currentTime": (self.activePlayer?.currentTime ?? 0.0),
                "silencePlayerRunning": false,
                "playbackState": stateStr,
                "playbackRate": rate,
                "nowPlayingTitle": title
            ])
        }
    }

    @objc func simulateRemoteCommand(_ call: CAPPluginCall) {
        guard let action = call.getString("action")?.lowercased() else {
            call.reject("Missing action")
            return
        }
        print("[NativeTTS] Simulating RemoteCommand: \(action)")
        switch action {
        case "play":
            self.handleRemotePlay()
        case "pause":
            self.handleRemotePause()
        case "toggle":
            self.handleRemoteTogglePlayPause()
        case "next":
            self.handleRemoteNext()
        case "previous":
            self.handleRemotePrevious()
        case "stop":
            self.handleRemoteStop()
        case "call_incoming":
            NotificationCenter.default.post(
                name: AVAudioSession.interruptionNotification,
                object: nil,
                userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue]
            )
        case "call_ended":
            NotificationCenter.default.post(
                name: AVAudioSession.interruptionNotification,
                object: nil,
                userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue]
            )
        default:
            call.reject("Unknown action: \(action)")
            return
        }
        call.resolve()
    }

    @objc func createZipFromDirectory(_ call: CAPPluginCall) {
        guard let sourcePath = call.getString("sourcePath"),
              let outputFilename = call.getString("outputFilename") else {
            call.reject("Missing sourcePath or outputFilename")
            return
        }

        let cacheDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        let sourceURL = cacheDir.appendingPathComponent(sourcePath)
        let outputURL = cacheDir.appendingPathComponent(outputFilename)

        guard FileManager.default.fileExists(atPath: sourceURL.path) else {
            call.reject("Source directory does not exist: \(sourceURL.path)")
            return
        }

        try? FileManager.default.removeItem(at: outputURL)

        var coordError: NSError?
        let coordinator = NSFileCoordinator()
        coordinator.coordinate(readingItemAt: sourceURL, options: .forUploading, error: &coordError) { zipURL in
            do {
                try FileManager.default.copyItem(at: zipURL, to: outputURL)
                call.resolve(["uri": outputURL.absoluteString])
            } catch {
                call.reject("Failed to save zip archive: \(error.localizedDescription)")
            }
        }

        if let error = coordError {
            call.reject("ZIP creation failed: \(error.localizedDescription)")
        }
    }

    @objc func saveFileToSystem(_ call: CAPPluginCall) {
        call.resolve()
    }

    @objc func copyFileToDownloads(_ call: CAPPluginCall) {
        call.resolve()
    }

    private func getCoverData(from base64String: String?) -> Data? {
        guard let base64String = base64String, !base64String.isEmpty else { return nil }
        var cleanBase64 = base64String.trimmingCharacters(in: .whitespacesAndNewlines)
        if let commaIndex = cleanBase64.firstIndex(of: ",") {
            cleanBase64 = String(cleanBase64[cleanBase64.index(after: commaIndex)...])
        }
        cleanBase64 = cleanBase64.trimmingCharacters(in: .whitespacesAndNewlines)
        return Data(base64Encoded: cleanBase64, options: .ignoreUnknownCharacters)
    }

    private func updateNowPlaying(
        title: String,
        artist: String,
        text: String? = nil,
        isPlaying: Bool,
        coverBase64: String? = nil,
        duration: Double? = nil,
        currentTime: Double? = nil,
        chapterIndex: Int? = nil,
        isExplicitSeekOrNewSentence: Bool = false
    ) {
        if let cover = coverBase64, !cover.isEmpty, (self.currentArtwork == nil || cover != self.lastCoverBase64) {
            self.lastCoverBase64 = cover
            if let coverData = getCoverData(from: cover), let image = UIImage(data: coverData), image.size.width > 0 && image.size.height > 0 {
                self.currentArtwork = MPMediaItemArtwork(boundsSize: image.size) { _ in return image }
            }
        }
        if self.currentArtwork == nil {
            if let appIcon = UIImage(named: "AppIcon") ?? UIImage(named: "AppIcon-512@2x") {
                self.currentArtwork = MPMediaItemArtwork(boundsSize: appIcon.size) { _ in return appIcon }
            }
        }
        
        var nowPlayingInfo = self.authoritativeNowPlayingInfo
        let displayTitle = (text != nil && !text!.isEmpty) ? text! : (title.isEmpty ? "TTS Reading" : title)
        nowPlayingInfo[MPMediaItemPropertyTitle] = displayTitle
        if !title.isEmpty && displayTitle != title {
            nowPlayingInfo[MPMediaItemPropertyAlbumTitle] = title
        }
        nowPlayingInfo[MPMediaItemPropertyArtist] = artist.isEmpty ? "E-Book Reader" : artist

        let targetRate = Double(self.currentPlaybackRate > 0 ? self.currentPlaybackRate : 1.0)
        nowPlayingInfo[MPNowPlayingInfoPropertyPlaybackRate] = isPlaying ? targetRate : 0.0
        nowPlayingInfo[MPNowPlayingInfoPropertyDefaultPlaybackRate] = targetRate

        if let ch = chapterIndex, ch >= 0, ch != self.currentPlayingChapterIndex {
            self.currentPlayingChapterIndex = ch
            self.currentChapterProgressBase = currentTime ?? 0.0
            if let d = duration, d > 0 && !d.isNaN && !d.isInfinite {
                self.currentChapterTotalDuration = max(d, self.currentChapterProgressBase + 5.0)
            }
        } else if isExplicitSeekOrNewSentence {
            if let c = currentTime, c >= 0 && !c.isNaN && !c.isInfinite {
                self.currentChapterProgressBase = c
            }
            if let d = duration, d > 0 && !d.isNaN && !d.isInfinite {
                self.currentChapterTotalDuration = max(d, self.currentChapterProgressBase + 5.0)
            }
        } else {
            if let d = duration, d > 0 && !d.isNaN && !d.isInfinite {
                self.currentChapterTotalDuration = max(d, self.currentChapterProgressBase + 5.0)
            }
        }

        let currentAudioOffset = (self.isCurrentlyPlaying && self.activePlayer?.isPlaying == true) ? (self.activePlayer?.currentTime ?? 0.0) : 0.0
        let realAudioCurrentTime = self.currentChapterProgressBase + currentAudioOffset

        let safeDuration = max(self.currentChapterTotalDuration, realAudioCurrentTime + 5.0)
        self.currentChapterTotalDuration = safeDuration

        let validCurrentTime = min(realAudioCurrentTime, max(0, safeDuration - 0.5))

        nowPlayingInfo[MPMediaItemPropertyPlaybackDuration] = safeDuration
        nowPlayingInfo[MPNowPlayingInfoPropertyElapsedPlaybackTime] = validCurrentTime

        if let artwork = self.currentArtwork {
            nowPlayingInfo[MPMediaItemPropertyArtwork] = artwork
        }
        
        self.authoritativeNowPlayingInfo = nowPlayingInfo
        self.syncNowPlaying(isPlaying: isPlaying)
    }

    private func setupAudioSessionObserver() {
        NotificationCenter.default.removeObserver(self, name: AVAudioSession.interruptionNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: AVAudioSession.routeChangeNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: UIApplication.didBecomeActiveNotification, object: nil)

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleAudioSessionInterruption(notification:)),
            name: AVAudioSession.interruptionNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleAudioRouteChange(notification:)),
            name: AVAudioSession.routeChangeNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleApplicationDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleApplicationDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
    }

    @objc private func handleApplicationDidEnterBackground() {
        if !self.isCurrentlyPlaying {
            self.stopNowPlayingGuardian()
            self.syncNowPlaying(isPlaying: false)
        } else {
            self.syncNowPlaying(isPlaying: true)
        }
    }

    @objc private func handleApplicationDidBecomeActive() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            writeAppLog("NativeTTS", "handleApplicationDidBecomeActive: wasPlayingBeforeInterruption=\(self.wasPlayingBeforeInterruption), wasPlayingBeforeCall=\(self.wasPlayingBeforeCall), isCurrentlyPlaying=\(self.isCurrentlyPlaying)")
            if (self.wasPlayingBeforeInterruption || self.wasPlayingBeforeCall) && !self.isCurrentlyPlaying {
                self.attemptAutoResume(source: "ApplicationDidBecomeActive")
            }
        }
    }

    @objc private func handleAudioRouteChange(notification: Notification) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            guard let userInfo = notification.userInfo,
                  let reasonValue = userInfo[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: reasonValue) else {
                return
            }
            writeAppLog("NativeTTS", "Audio route changed: reason=\(reason.rawValue)")

            // 遵循 iOS 官方防扰民规范：拔出耳机或断开蓝牙耳机时，立即执行暂停
            if reason == .oldDeviceUnavailable {
                writeAppLog("NativeTTS", "Audio route changed: old device unavailable (headphone disconnected)")
                self.handleRemotePause(isDirect: true)
            } else if (self.wasPlayingBeforeCall || self.wasPlayingBeforeInterruption) && !self.isCurrentlyPlaying {
                // iOS 16+ multi-source recovery: route switch back from telephony/ringer to media
                writeAppLog("NativeTTS", "Audio route changed while interrupted (reason=\(reason.rawValue)) -> triggering attemptAutoResume")
                self.attemptAutoResume(source: "AudioRouteChange")
            }
        }
    }

    @objc private func handleAudioSessionInterruption(notification: Notification) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            guard let userInfo = notification.userInfo,
                  let typeValue = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: typeValue) else {
                return
            }

            switch type {
            case .began:
                writeAppLog("NativeTTS", "Audio session interruption began. isCurrentlyPlaying=\(self.isCurrentlyPlaying)")
                self.isAudioSessionInterrupted = true
                if self.isCurrentlyPlaying {
                    self.wasPlayingBeforeInterruption = true
                    self.beginCallInterruptionBgTask()
                }
                self.emergencyPause(reason: "AVAudioSession Interruption Began")

            case .ended:
                self.endCallInterruptionBgTask()
                var shouldResumeFlag = false
                if let optionsValue = userInfo[AVAudioSessionInterruptionOptionKey] as? UInt {
                    let options = AVAudioSession.InterruptionOptions(rawValue: optionsValue)
                    shouldResumeFlag = options.contains(.shouldResume)
                }
                writeAppLog("NativeTTS", "Audio session interruption ended. wasPlayingBeforeInterruption=\(self.wasPlayingBeforeInterruption), wasPlayingBeforeCall=\(self.wasPlayingBeforeCall), shouldResumeOption=\(shouldResumeFlag)")
                if shouldResumeFlag || self.wasPlayingBeforeCall {
                    self.attemptAutoResume(source: "AudioSession.interruptionEnded")
                } else {
                    self.wasPlayingBeforeInterruption = false
                    self.isAudioSessionInterrupted = false
                }

            @unknown default:
                break
            }
        }
    }

    // MARK: - Remote Control Handlers (Handles both MPRemoteCommandCenter and Bluetooth UIEvent)
    func handleRemotePlay(isDirect: Bool = false) {
        if !isDirect && shouldThrottleRemoteCommand(type: "play") { return }
        self.pendingResumeWorkItem?.cancel()
        self.pendingResumeWorkItem = nil
        writeAppLog("NativeTTS", "handleRemotePlay BEGIN (isNativeEngineActive=\(self.isNativeEngineActive))")
        let activated = self.activateAudioSession()
        if !activated {
            writeAppLog("NativeTTS", "handleRemotePlay: initial activateAudioSession returned false, scheduling retry in 200ms")
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
                self?.activateAudioSession()
            }
        }
        self.isCurrentlyPlaying = true
        self.wasPlayingBeforeInterruption = false
        self.wasPlayingBeforeCall = false
        self.isAudioSessionInterrupted = false
        self.endCallInterruptionBgTask()
        self.endInterruptionResumeBgTask()

        // Route B: Direct native resumption within 0ms
        if self.isNativeEngineActive, var player = self.activePlayer {
            player.rate = self.currentPlaybackRate
            player.prepareToPlay()
            var played = player.play()
            if !played && !self.activePlayerFilePath.isEmpty && FileManager.default.fileExists(atPath: self.activePlayerFilePath) {
                let savedTime = player.currentTime
                writeAppLog("NativeTTS", "handleRemotePlay: play() failed, re-creating AVAudioPlayer from \(self.activePlayerFilePath) at time \(savedTime)")
                do {
                    player.delegate = nil
                    player.stop()
                    let newPlayer = try AVAudioPlayer(contentsOf: URL(fileURLWithPath: self.activePlayerFilePath))
                    newPlayer.delegate = self
                    newPlayer.enableRate = true
                    newPlayer.rate = self.currentPlaybackRate
                    newPlayer.volume = self.currentPlaybackVolume
                    newPlayer.currentTime = max(0, savedTime)
                    newPlayer.prepareToPlay()
                    played = newPlayer.play()
                    self.activePlayer = newPlayer
                    player = newPlayer
                    writeAppLog("NativeTTS", "handleRemotePlay: re-instantiated activePlayer.play() returned \(played)")
                } catch {
                    writeAppLog("NativeTTS", "handleRemotePlay: failed to re-instantiate activePlayer: \(error.localizedDescription)")
                }
            }
            if !played {
                writeAppLog("NativeTTS", "handleRemotePlay: player.play() returned false, scheduling fallback retry in 250ms")
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                    guard let self = self, self.isCurrentlyPlaying else { return }
                    self.activateAudioSession()
                    if let activeP = self.activePlayer {
                        let retryPlayed = activeP.play()
                        writeAppLog("NativeTTS", "handleRemotePlay: fallback retry player.play() returned \(retryPlayed)")
                        if retryPlayed {
                            self.startSentenceWatchdog(expectedDuration: max(0.5, activeP.duration - activeP.currentTime), sentenceIndex: self.currentPlayingSentenceIndex)
                        }
                    }
                }
            }
            self.preparedPlayer?.prepareToPlay()
            if played {
                self.startSentenceWatchdog(expectedDuration: max(0.5, player.duration - player.currentTime), sentenceIndex: self.currentPlayingSentenceIndex)
            }
            let currentOffset = player.currentTime
            let exactElapsed = min(self.currentChapterProgressBase + currentOffset, max(0, self.currentChapterTotalDuration - 0.5))
            self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyElapsedPlaybackTime] = exactElapsed
            let targetRate = Double(self.currentPlaybackRate > 0 ? self.currentPlaybackRate : 1.0)
            self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyPlaybackRate] = targetRate
            self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyDefaultPlaybackRate] = targetRate
            writeAppLog("NativeTTS", "handleRemotePlay: native activePlayer.play() returned \(played)")
            self.startNowPlayingGuardian()
            self.syncNowPlaying(isPlaying: true)
            self.notifyListeners("mediaAction", data: ["action": "play"])
            DispatchQueue.main.async { [weak self] in
                self?.bridge?.webView?.evaluateJavaScript(
                    "if (window.tts) { window.tts._resumeFromNative = true; window.tts.resume(); window.tts._resumeFromNative = false; }",
                    completionHandler: nil
                )
            }
            return
        } else if self.isNativeEngineActive, let prep = self.preparedPlayer, self.preparedSentenceIndex >= 0 {
            prep.rate = self.currentPlaybackRate
            prep.prepareToPlay()
            let played = prep.play()
            if played {
                self.activePlayer?.delegate = nil
                self.activePlayer?.stop()
                self.activePlayerTag = self.preparedPlayerTag
                self.preparedPlayerTag = 1 - self.activePlayerTag
                self.preparedPlayer = nil
                self.currentPlayingSentenceIndex = self.preparedSentenceIndex
                self.preparedSentenceIndex = -1
                self.activePlayerFilePath = self.preparedPlayerFilePath
                self.preparedPlayerFilePath = ""
                self.startSentenceWatchdog(expectedDuration: prep.duration, sentenceIndex: self.currentPlayingSentenceIndex)
                let exactElapsed = min(self.currentChapterProgressBase, max(0, self.currentChapterTotalDuration - 0.5))
                self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyElapsedPlaybackTime] = exactElapsed
                let targetRate = Double(self.currentPlaybackRate > 0 ? self.currentPlaybackRate : 1.0)
                self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyPlaybackRate] = targetRate
                self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyDefaultPlaybackRate] = targetRate
                self.notifyListeners("sentenceStarted", data: [
                    "index": self.currentPlayingSentenceIndex,
                    "duration": prep.duration
                ])
            }
            writeAppLog("NativeTTS", "handleRemotePlay: native preparedPlayer.play() returned \(played)")
            self.startNowPlayingGuardian()
            self.syncNowPlaying(isPlaying: true)
            self.notifyListeners("mediaAction", data: ["action": "play"])
            DispatchQueue.main.async { [weak self] in
                self?.bridge?.webView?.evaluateJavaScript(
                    "if (window.tts) { window.tts._resumeFromNative = true; window.tts.resume(); window.tts._resumeFromNative = false; }",
                    completionHandler: nil
                )
            }
            return
        } else if self.isNativeEngineActive, !self.activePlayerFilePath.isEmpty, FileManager.default.fileExists(atPath: self.activePlayerFilePath) {
            do {
                let newPlayer = try AVAudioPlayer(contentsOf: URL(fileURLWithPath: self.activePlayerFilePath))
                newPlayer.delegate = self
                newPlayer.enableRate = true
                newPlayer.rate = self.currentPlaybackRate
                newPlayer.volume = self.currentPlaybackVolume
                newPlayer.prepareToPlay()
                let played = newPlayer.play()
                self.activePlayer = newPlayer
                if played {
                    self.startSentenceWatchdog(expectedDuration: newPlayer.duration, sentenceIndex: self.currentPlayingSentenceIndex)
                }
                writeAppLog("NativeTTS", "handleRemotePlay: activePlayer was nil, re-instantiated from activePlayerFilePath. play() returned \(played)")
                self.startNowPlayingGuardian()
                self.syncNowPlaying(isPlaying: true)
                self.notifyListeners("mediaAction", data: ["action": "play"])
                DispatchQueue.main.async { [weak self] in
                    self?.bridge?.webView?.evaluateJavaScript(
                        "if (window.tts) { window.tts._resumeFromNative = true; window.tts.resume(); window.tts._resumeFromNative = false; }",
                        completionHandler: nil
                    )
                }
                return
            } catch {
                writeAppLog("NativeTTS", "handleRemotePlay: failed to restore from activePlayerFilePath: \(error.localizedDescription)")
            }
        }

        // Fallback for HTML5 / WebKit audio path
        self.startNowPlayingGuardian()
        self.syncNowPlaying(isPlaying: true)

        var bgTaskId: UIBackgroundTaskIdentifier = .invalid
        bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "ResumePlayback") {
            if bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(bgTaskId)
                bgTaskId = .invalid
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 10.0) {
            if bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(bgTaskId)
                bgTaskId = .invalid
            }
        }

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                if bgTaskId != .invalid {
                    UIApplication.shared.endBackgroundTask(bgTaskId)
                    bgTaskId = .invalid
                }
                return
            }
            writeAppLog("NativeTTS", "handleRemotePlay: evaluating JS resume in webView...")
            self.bridge?.webView?.evaluateJavaScript(
                "if (window.tts) { window.tts._resumeFromNative = true; window.tts.resume(); window.tts._resumeFromNative = false; 'RESUMED_SUCCESS'; }",
                completionHandler: { res, err in
                    if let err = err {
                        writeAppLog("NativeTTS", "handleRemotePlay evaluateJS ERROR: \(err.localizedDescription)")
                    } else {
                        writeAppLog("NativeTTS", "handleRemotePlay evaluateJS RESULT: \(res ?? "nil")")
                    }
                }
            )
            self.notifyListeners("mediaAction", data: ["action": "play"])
        }
    }

    func handleRemotePause(isDirect: Bool = false) {
        if !isDirect && shouldThrottleRemoteCommand(type: "pause") { return }
        self.pendingResumeWorkItem?.cancel()
        self.pendingResumeWorkItem = nil
        self.endCallInterruptionBgTask()
        self.endInterruptionResumeBgTask()
        self.lastRemotePauseTime = Date().timeIntervalSince1970
        writeAppLog("NativeTTS", "handleRemotePause BEGIN, was isCurrentlyPlaying=\(self.isCurrentlyPlaying), isNativeEngineActive=\(self.isNativeEngineActive)")
        self.isCurrentlyPlaying = false
        self.wasPlayingBeforeInterruption = false
        self.wasPlayingBeforeCall = false
        self.isAudioSessionInterrupted = false
        self.stopNowPlayingGuardian()

        // Route B: Direct native pause within 0ms
        if self.isNativeEngineActive {
            self.stopSentenceWatchdog()
            let currentOffset = self.activePlayer?.currentTime ?? 0.0
            let exactElapsed = min(self.currentChapterProgressBase + currentOffset, max(0, self.currentChapterTotalDuration - 0.5))
            self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyElapsedPlaybackTime] = exactElapsed
            self.authoritativeNowPlayingInfo[MPNowPlayingInfoPropertyPlaybackRate] = 0.0
            self.activePlayer?.pause()
            self.preparedPlayer?.pause()
            self.syncNowPlaying(isPlaying: false)
            self.deactivateAudioSession()
            self.notifyListeners("mediaAction", data: ["action": "pause"])
            DispatchQueue.main.async { [weak self] in
                self?.bridge?.webView?.evaluateJavaScript(
                    "if (window.tts) { window.tts._pauseFromNative = true; window.tts.pause(); window.tts._pauseFromNative = false; }",
                    completionHandler: nil
                )
            }
            return
        }

        // Fallback for HTML5 / WebKit audio path
        self.syncNowPlaying(isPlaying: false)
        self.deactivateAudioSession()

        var bgTaskId: UIBackgroundTaskIdentifier = .invalid
        bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "RemotePausePlayback") {
            if bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(bgTaskId)
                bgTaskId = .invalid
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) {
            if bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(bgTaskId)
                bgTaskId = .invalid
            }
        }

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                if bgTaskId != .invalid {
                    UIApplication.shared.endBackgroundTask(bgTaskId)
                    bgTaskId = .invalid
                }
                return
            }
            writeAppLog("NativeTTS", "handleRemotePause: evaluating JS pause in webView...")
            let jsCode = """
            (function() {
                if (window.tts) {
                    window.tts._pauseFromNative = true;
                    window.tts.pause();
                    window.tts._pauseFromNative = false;
                }
                var audios = document.querySelectorAll('audio');
                audios.forEach(function(a) { try { a.pause(); } catch(e) {} });
                return 'PAUSED_COUNT_' + audios.length;
            })();
            """
            self.bridge?.webView?.evaluateJavaScript(jsCode) { result, error in
                if let error = error {
                    writeAppLog("NativeTTS", "handleRemotePause evaluateJS ERROR: \(error.localizedDescription)")
                } else {
                    writeAppLog("NativeTTS", "handleRemotePause evaluateJS RESULT: \(result ?? "nil")")
                }
                if bgTaskId != .invalid {
                    UIApplication.shared.endBackgroundTask(bgTaskId)
                    bgTaskId = .invalid
                }
            }
            self.notifyListeners("mediaAction", data: ["action": "pause"])
        }
    }

    func handleRemoteTogglePlayPause() {
        if shouldThrottleRemoteCommand(type: "toggle") { return }
        writeAppLog("NativeTTS", "handleRemoteTogglePlayPause BEGIN, isCurrentlyPlaying=\(self.isCurrentlyPlaying)")
        let shouldPlay = !self.isCurrentlyPlaying
        if shouldPlay {
            self.handleRemotePlay(isDirect: true)
        } else {
            self.handleRemotePause(isDirect: true)
        }
    }

    func handleRemoteNext() {
        if shouldThrottleRemoteCommand(type: "next") { return }
        writeAppLog("NativeTTS", "handleRemoteNext BEGIN")
        var bgTaskId: UIBackgroundTaskIdentifier = .invalid
        bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "NextTrack") {
            if bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(bgTaskId)
                bgTaskId = .invalid
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) {
            if bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(bgTaskId)
                bgTaskId = .invalid
            }
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.bridge?.webView?.evaluateJavaScript("if (window.tts) { window.tts.next(); }", completionHandler: nil)
            self.notifyListeners("mediaAction", data: ["action": "next"])
        }
    }

    func handleRemotePrevious() {
        if shouldThrottleRemoteCommand(type: "previous") { return }
        writeAppLog("NativeTTS", "handleRemotePrevious BEGIN")
        var bgTaskId: UIBackgroundTaskIdentifier = .invalid
        bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "PreviousTrack") {
            if bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(bgTaskId)
                bgTaskId = .invalid
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) {
            if bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(bgTaskId)
                bgTaskId = .invalid
            }
        }
        self.isUserNavigatingPrevious = true
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.bridge?.webView?.evaluateJavaScript("if (window.tts) { window.tts.previous(); }", completionHandler: nil)
            self.notifyListeners("mediaAction", data: ["action": "previous"])
        }
    }

    func handleRemoteStop() {
        if shouldThrottleRemoteCommand(type: "stop") { return }
        writeAppLog("NativeTTS", "handleRemoteStop BEGIN")
        self.pendingResumeWorkItem?.cancel()
        self.pendingResumeWorkItem = nil
        self.isNativeEngineActive = false
        self.isCurrentlyPlaying = false
        self.wasPlayingBeforeInterruption = false
        self.wasPlayingBeforeCall = false
        self.isAudioSessionInterrupted = false
        self.currentPlayingSentenceIndex = -1
        self.preparedSentenceIndex = -1
        self.activePlayerFilePath = ""
        self.preparedPlayerFilePath = ""
        self.stopSentenceWatchdog()
        self.playerA?.delegate = nil
        self.playerA?.stop()
        self.playerA = nil
        self.playerB?.delegate = nil
        self.playerB?.stop()
        self.playerB = nil
        self.endCallInterruptionBgTask()
        self.endSentenceGapBgTask()
        self.endInterruptionResumeBgTask()
        self.stopNowPlayingGuardian()
        self.updateRemoteCommandsState(isPlaying: false)
        self.authoritativeNowPlayingInfo = [:]

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            if #available(iOS 13.0, *) {
                MPNowPlayingInfoCenter.default().playbackState = .stopped
            }
            self.bridge?.webView?.evaluateJavaScript("if (window.tts) { window.tts.stop(); } else { document.querySelectorAll('audio').forEach(function(a) { a.pause(); }); }", completionHandler: nil)
            self.notifyListeners("mediaAction", data: ["action": "stop"])
        }
        DispatchQueue.global(qos: .userInitiated).async {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private func setupRemoteCommands() {
        let commandCenter = MPRemoteCommandCenter.shared()
        commandCenter.playCommand.removeTarget(nil)
        commandCenter.pauseCommand.removeTarget(nil)
        commandCenter.stopCommand.removeTarget(nil)
        commandCenter.togglePlayPauseCommand.removeTarget(nil)
        commandCenter.nextTrackCommand.removeTarget(nil)
        commandCenter.previousTrackCommand.removeTarget(nil)

        self.updateRemoteCommandsState(isPlaying: self.isCurrentlyPlaying)
        commandCenter.stopCommand.isEnabled = true
        commandCenter.nextTrackCommand.isEnabled = true
        commandCenter.previousTrackCommand.isEnabled = true

        commandCenter.playCommand.addTarget { [weak self] _ in
            self?.lastMPRemoteCommandTime = Date().timeIntervalSince1970
            writeAppLog("MPRemoteCommandCenter", "playCommand triggered")
            self?.handleRemotePlay()
            return .success
        }

        commandCenter.pauseCommand.addTarget { [weak self] _ in
            self?.lastMPRemoteCommandTime = Date().timeIntervalSince1970
            writeAppLog("MPRemoteCommandCenter", "pauseCommand triggered")
            self?.handleRemotePause()
            return .success
        }

        commandCenter.stopCommand.addTarget { [weak self] _ in
            self?.lastMPRemoteCommandTime = Date().timeIntervalSince1970
            writeAppLog("MPRemoteCommandCenter", "stopCommand triggered")
            self?.handleRemoteStop()
            return .success
        }

        commandCenter.togglePlayPauseCommand.addTarget { [weak self] _ in
            self?.lastMPRemoteCommandTime = Date().timeIntervalSince1970
            writeAppLog("MPRemoteCommandCenter", "togglePlayPauseCommand triggered")
            self?.handleRemoteTogglePlayPause()
            return .success
        }

        commandCenter.nextTrackCommand.addTarget { [weak self] _ in
            self?.lastMPRemoteCommandTime = Date().timeIntervalSince1970
            writeAppLog("MPRemoteCommandCenter", "nextTrackCommand triggered")
            self?.handleRemoteNext()
            return .success
        }

        commandCenter.previousTrackCommand.addTarget { [weak self] _ in
            self?.lastMPRemoteCommandTime = Date().timeIntervalSince1970
            writeAppLog("MPRemoteCommandCenter", "previousTrackCommand triggered")
            self?.handleRemotePrevious()
            return .success
        }
    }

    private func escapeXml(_ unsafe: String) -> String {
        return unsafe.replacingOccurrences(of: "&", with: "&amp;")
                     .replacingOccurrences(of: "<", with: "&lt;")
                     .replacingOccurrences(of: ">", with: "&gt;")
                     .replacingOccurrences(of: "\"", with: "&quot;")
                     .replacingOccurrences(of: "'", with: "&apos;")
    }
}
