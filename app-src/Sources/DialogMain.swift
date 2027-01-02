import AppKit
import WebKit
import Foundation
import Darwin

final class DialogPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

final class DialogWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class DialogAppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, NSWindowDelegate, WKNavigationDelegate {
    private let backend = Backend()
    private let workQueue = DispatchQueue(label: "herdr.dialog.backend", qos: .userInitiated)
    private let stopQueue = DispatchQueue(label: "herdr.dialog.stop", qos: .userInitiated)
    // 发送、回答、切换模型这类「动作」单独排队：排在慢的远程读取后面会让人等，占住读取队列又会把界面卡住。
    private let actionQueue = DispatchQueue(label: "herdr.dialog.action", qos: .userInitiated)
    private let defaults = UserDefaults(suiteName: "dev.fanchao.herdrfloat.prefs")

    private var panel: DialogPanel!
    private var web: DialogWebView!
    private var lastState: StateSnapshot?
    private var lastChat: ChatDTO?
    private var lastChatJSON: String?
    private var lastStateJSON: String?
    private var lastChatFetchAt = Date.distantPast
    private var lastChatStatus: String?
    private var selectedSpaceId: String?
    private var stateBusy = false
    private var chatBusy = false
    private var chatDirty = false
    private var chatGeneration = 0
    private var stateTimer: Timer?
    private var chatTimer: Timer?
    private var liveTimer: Timer?
    private var liveBusy = false
    private var lastRemoteLivePoll = Date.distantPast
    private var lastLiveJSON: String?
    private var lastAckJSON: String?
    private var liveShown = false
    private var parentTimer: Timer?
    private var closing = false
    private var pinned = false
    private var usesGlass = false
    private var ackedDone: [String: String] = [:]
    private var petRelaunched = false
    private var quittingWithHerdr = false

    private var anchorX: CGFloat = 0
    private var anchorY: CGFloat = 0
    private var parentPID: pid_t = 0

    private let expandedSize = NSSize(width: 450, height: 410)
    private let minDialogSize = NSSize(width: 340, height: 300)

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenu()
        parseArguments()
        setupPanel()
        observeParent()
        observeHerdrQuit()
        pollState()
        startTimers()
    }

    func windowDidEndLiveResize(_ notification: Notification) {
        saveDialogFrame()
    }

    func applicationWillTerminate(_ notification: Notification) {
        saveDialogFrame()
        defaults?.synchronize()
        if !quittingWithHerdr {
            relaunchPet()
        }
    }

    private func observeHerdrQuit() {
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didTerminateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            if app.bundleIdentifier == "dev.herdr.app" {
                self?.quittingWithHerdr = true
                NSApp.terminate(nil)
            }
        }
    }

    private func relaunchPet() {
        guard !petRelaunched else { return }
        petRelaunched = true
        let exe = URL(fileURLWithPath: CommandLine.arguments[0])
        let petExe = exe.deletingLastPathComponent().appendingPathComponent("HerdrFloat")
        if FileManager.default.isExecutableFile(atPath: petExe.path) {
            let process = Process()
            process.executableURL = petExe
            var environment = ProcessInfo.processInfo.environment
            environment.removeValue(forKey: "HC_TERMINAL_ID")
            environment.removeValue(forKey: "HC_SCOPE")
            process.environment = environment
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            do {
                try process.run()
                return
            } catch {}
        }
        // 兜底：直接可执行文件启动失败时走 LaunchServices。
        let app = exe.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        guard app.pathExtension == "app", FileManager.default.fileExists(atPath: app.path) else { return }
        let open = Process()
        open.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        open.arguments = ["-g", app.path]
        open.standardInput = FileHandle.nullDevice
        open.standardOutput = FileHandle.nullDevice
        open.standardError = FileHandle.nullDevice
        try? open.run()
    }

    private func setupMenu() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "退出 Herdr 浮窗", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        NSApp.mainMenu = mainMenu
    }

    private func parseArguments() {
        let args = Array(CommandLine.arguments.dropFirst())
        var index = 0
        while index < args.count {
            switch args[index] {
            case "--anchor-x":
                if index + 1 < args.count { anchorX = CGFloat(Double(args[index + 1]) ?? 0) }
                index += 2
            case "--anchor-y":
                if index + 1 < args.count { anchorY = CGFloat(Double(args[index + 1]) ?? 0) }
                index += 2
            case "--parent-pid":
                if index + 1 < args.count { parentPID = pid_t(args[index + 1]) ?? 0 }
                index += 2
            default:
                index += 1
            }
        }
    }

    private func observeParent() {
        guard parentPID > 1 else { return }
        let timer = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in
            guard let self = self else { return }
            if kill(self.parentPID, 0) != 0 {
                NSApp.terminate(nil)
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        parentTimer = timer
    }

    private func clampFrame(_ rect: NSRect, to visible: NSRect) -> NSRect {
        var frame = rect
        frame.size.width = min(frame.size.width, visible.width)
        frame.size.height = min(frame.size.height, visible.height)
        frame.origin.x = max(visible.minX, min(frame.origin.x, visible.maxX - frame.size.width))
        frame.origin.y = max(visible.minY, min(frame.origin.y, visible.maxY - frame.size.height))
        return frame
    }

    private func savedDialogOrigin() -> NSPoint? {
        guard let saved = defaults?.string(forKey: "dialogOrigin") ?? UserDefaults.standard.string(forKey: "dialogOrigin") else { return nil }
        let point = NSPointFromString(saved)
        return point.x.isFinite && point.y.isFinite ? point : nil
    }

    private func saveDialogFrame() {
        guard let panel = panel else { return }
        let origin = NSStringFromPoint(panel.frame.origin)
        let size = NSStringFromSize(panel.frame.size)
        UserDefaults.standard.set(origin, forKey: "dialogOrigin")
        UserDefaults.standard.set(size, forKey: "dialogSize")
        UserDefaults.standard.synchronize()
        defaults?.set(origin, forKey: "dialogOrigin")
        defaults?.set(size, forKey: "dialogSize")
        defaults?.synchronize()
    }

    private var ackFileURL: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".config/herdr-app/herdrfloat-ack.json")
    }

    private func readAckFile() -> [String: String] {
        guard let data = try? Data(contentsOf: ackFileURL),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: String] else { return [:] }
        return obj
    }

    private func writeAckFile(_ map: [String: String]) {
        if let data = try? JSONSerialization.data(withJSONObject: map, options: [.sortedKeys]) {
            try? data.write(to: ackFileURL, options: .atomic)
        }
    }

    private func pushAckFileIfChanged() {
        let map = readAckFile()
        let json = Logic.encodeJSON(map)
        if json == lastAckJSON { return }
        lastAckJSON = json
        ackedDone = map
        evaluate("if (window.onAckedDone) window.onAckedDone(\(json));")
    }

    private func setupPanel() {
        let size = restoredDialogSize()
        let anchorPoint = NSPoint(x: anchorX, y: anchorY)
        let anchorScreen = NSScreen.screens.first(where: { $0.frame.contains(anchorPoint) })
            ?? NSScreen.screens.first(where: { $0.frame.intersects(NSRect(x: anchorX - 1, y: anchorY - 1, width: 2, height: 2)) })
            ?? NSScreen.main
        var target = NSRect(x: anchorX - size.width, y: anchorY, width: size.width, height: size.height)
        if let visible = anchorScreen?.visibleFrame {
            target = clampFrame(target, to: visible)
        }
        // 拖动/缩放过的窗口位置优先于气泡锚点，下次打开始终保持上次的 frame。
        if let origin = savedDialogOrigin() {
            let candidate = NSRect(origin: origin, size: size)
            let savedScreen = NSScreen.screens.first(where: { $0.frame.contains(origin) })
                ?? NSScreen.screens.first(where: { $0.frame.intersects(candidate) })
            if let visible = savedScreen?.visibleFrame {
                target = clampFrame(candidate, to: visible)
            }
        }
        panel = DialogPanel(contentRect: target, styleMask: [.borderless, .resizable, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        pinned = defaults?.bool(forKey: "dialogPinned") ?? UserDefaults.standard.bool(forKey: "dialogPinned")
        ackedDone = readAckFile()
        panel.level = pinned ? .floating : .normal
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = false
        panel.minSize = minDialogSize
        panel.delegate = self
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        web = makeWebView(frame: NSRect(origin: .zero, size: target.size))
        if #available(macOS 26.0, *) {
            // 液态玻璃：玻璃垫在窗口里，网页放进它的内容区（苹果只保证内容区叠在玻璃之上）。
            // 圆角要和页面里卡片的 --radius-card 一致；卡片底色由页面在 body.glass 下改成半透明。
            let glass = NSGlassEffectView(frame: NSRect(origin: .zero, size: target.size))
            glass.cornerRadius = 14
            glass.contentView = web
            glass.autoresizingMask = [.width, .height]
            panel.contentView = glass
            usesGlass = true
        } else {
            panel.contentView = web
        }
        if usesGlass {
            // 玻璃和页面一起淡入，只出现一次。
            panel.alphaValue = 0
        }
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        if usesGlass {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.16
                panel.animator().alphaValue = 1
            }
        }
    }

    private func makeWebView(frame: NSRect) -> DialogWebView {
        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "bridge")
        if #available(macOS 26.0, *) {
            // 窗口里垫了玻璃时告诉页面：卡片底色改半透明，让玻璃透出来。
            config.userContentController.addUserScript(WKUserScript(
                source: "document.addEventListener('DOMContentLoaded', function () { document.body.classList.add('glass'); });",
                injectionTime: .atDocumentEnd,
                forMainFrameOnly: true
            ))
        }
        config.userContentController.addUserScript(WKUserScript(
            source: "window.__DIALOG_ONLY__ = true;",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        let web = DialogWebView(frame: frame, configuration: config)
        web.setValue(false, forKey: "drawsBackground")
        web.autoresizingMask = [.width, .height]
        web.allowsBackForwardNavigationGestures = false
        web.navigationDelegate = self
        if let resources = appResourcesURL() {
            web.loadFileURL(resources.appendingPathComponent("ui.html"), allowingReadAccessTo: resources)
        }
        return web
    }

    // 只允许加载界面自己这一个文件：页面有发消息、开链接的权限，不能让别的网页进来用它。
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        let url = navigationAction.request.url
        let own = appResourcesURL()?.appendingPathComponent("ui.html")
        let allowed = isMainFrame && url?.scheme == "file"
            && url?.standardizedFileURL.path == own?.standardizedFileURL.path
        decisionHandler(allowed ? .allow : .cancel)
    }

    // 网页内容进程被系统回收后页面会变空白，重新加载一次。
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard let resources = appResourcesURL() else { return }
        webView.loadFileURL(resources.appendingPathComponent("ui.html"), allowingReadAccessTo: resources)
    }

    private func restoredDialogSize() -> NSSize {
        var size = expandedSize
        if let saved = defaults?.string(forKey: "dialogSize") ?? UserDefaults.standard.string(forKey: "dialogSize") {
            let parsed = NSSizeFromString(saved)
            if parsed.width > 0 && parsed.height > 0 { size = parsed }
        }
        size.width = max(minDialogSize.width, size.width)
        size.height = max(minDialogSize.height, size.height)
        return size
    }

    private func startTimers() {
        let state = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in
            self?.pollState()
        }
        RunLoop.main.add(state, forMode: .common)
        stateTimer = state

        let chat = Timer(timeInterval: 1.5, repeats: true) { [weak self] _ in
            self?.chatTick()
        }
        RunLoop.main.add(chat, forMode: .common)
        chatTimer = chat

        let live = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in
            self?.pollLiveStream()
        }
        RunLoop.main.add(live, forMode: .common)
        liveTimer = live
    }

    // 运行中的本机工作区：每 80ms 读一次 <session>.live 事件流（pi 扩展写入），推给页面做帧合并 + 平滑渲染。
    private func pollLiveStream() {
        guard let space = selectedSpace() else { return }
        let local = (space.machine ?? "").isEmpty
        let working = space.status == "working"
        guard working, let terminal = space.terminal, !terminal.isEmpty else {
            pushLive(nil)
            return
        }
        if !local {
            if chatBusy || Date().timeIntervalSince(lastRemoteLivePoll) < 0.8 { return }
            lastRemoteLivePoll = Date()
        }
        if liveBusy { return }
        liveBusy = true
        let spaceId = space.id
        let machine = space.machine ?? ""
        let cwd = lastState?.cwds[terminal] ?? (space.folder ?? "")
        workQueue.async { [weak self] in
            guard let self = self else { return }
            let message: ChatMessageDTO?
            if local {
                message = cwd.isEmpty ? nil : self.backend.loadLiveStream(terminal: terminal, cwd: cwd)
            } else {
                message = self.backend.loadRemoteLiveStream(cwd: cwd, machine: machine)
            }
            DispatchQueue.main.async {
                self.liveBusy = false
                guard self.selectedSpaceId == spaceId else { return }
                self.pushLive(message.map { (spaceId, $0) })
            }
        }
    }

    private func pushLive(_ live: (String, ChatMessageDTO)?) {
        struct LivePayload: Codable {
            let spaceId: String?
            let message: ChatMessageDTO?
        }
        let payload = LivePayload(spaceId: live?.0, message: live?.1)
        let json = Logic.encodeJSON(payload)
        if json == lastLiveJSON { return }
        lastLiveJSON = json
        let nowShown = live != nil
        call("onLiveStream", jsonObject(payload))
        if liveShown && !nowShown { requestChat() }
        liveShown = nowShown
    }

    // 运行中/等待确认每 1.5 秒刷对话；空闲和已完成 6 秒一次（远程每次刷新要 ssh），状态变化当拍立即刷。
    private func chatTick() {
        guard let space = selectedSpace() else { return }
        let active = space.status == "working" || space.status == "blocked"
        let changed = space.status != lastChatStatus
        lastChatStatus = space.status
        let idleWait = !active ? 6.0 : 1.5
        // 远程工作区有实时内容时，对话每 3 秒刷一次就够了：实时流已经在更新，少跑一半远程命令。
        let remoteLive = !(space.machine ?? "").isEmpty && liveShown
        if !changed && Date().timeIntervalSince(lastChatFetchAt) < (remoteLive ? 3.0 : idleWait) { return }
        requestChat()
    }

    private func pollState() {
        if stateBusy { return }
        stateBusy = true
        workQueue.async { [weak self] in
            guard let self = self else { return }
            let snapshot = self.backend.loadState()
            DispatchQueue.main.async {
                self.stateBusy = false
                // 这次读取失败（比如 herdr-app 忙不过来超时）：沿用上一次的工作区列表，只更新错误提示，
                // 否则选中项会被清掉，跳回主窗口当前的工作区。
                var next = snapshot
                if snapshot.error != nil, let previous = self.lastState, !previous.spaces.isEmpty {
                    next = StateSnapshot(spaces: previous.spaces,
                                         machines: snapshot.machines.isEmpty ? previous.machines : snapshot.machines,
                                         cwds: snapshot.cwds.isEmpty ? previous.cwds : snapshot.cwds,
                                         working: previous.working, workingCount: previous.workingCount,
                                         error: snapshot.error)
                }
                self.lastState = next
                StateSharing.write(next)
                self.ensureSelection()
                self.pushState()
                self.pushAckFileIfChanged()
            }
        }
    }

    private func ensureSelection() {
        let spaces = lastState?.spaces ?? []
        if let current = selectedSpaceId, spaces.contains(where: { $0.id == current }) { return }
        let chosen = spaces.first(where: { $0.active })
            ?? spaces.first(where: { $0.status == "working" })
            ?? spaces.first
        let next = chosen?.id
        if next != selectedSpaceId {
            selectedSpaceId = next
            chatGeneration += 1
            lastChat = nil
            lastChatJSON = nil
            requestChat()
        }
    }

    private func pushState() {
        let snapshot = lastState ?? StateSnapshot(spaces: [], machines: [:], cwds: [:],
                                                   working: false, workingCount: 0, error: nil)
        let dto = StateDTO(working: snapshot.working, workingCount: snapshot.workingCount,
                           spaces: snapshot.spaces, machines: snapshot.machines,
                           selectedSpaceId: selectedSpaceId, dialogOpen: true,
                           error: snapshot.error)
        let json = Logic.encodeJSON(dto)
        if json == lastStateJSON { return }
        lastStateJSON = json
        call("applyState", jsonObject(dto))
    }

    // 当前对话里的图片：不随每次刷新下发，页面展开某个工具行时再按编号来取。
    private var toolImages: [String: String] = [:]

    private func pushChat(_ dto: ChatDTO, force: Bool = false) {
        let (messages, images) = Logic.stripImages(dto.messages)
        rememberToolImages(images)
        var chat = dto
        chat.messages = messages
        let json = Logic.encodeJSON(chat)
        if !force && json == lastChatJSON { return }
        lastChatJSON = json
        call("applyChat", jsonObject(chat))
    }

    private func rememberToolImages(_ images: [String: String]) {
        toolImages.merge(images) { _, new in new }
        while toolImages.count > 8, let oldest = toolImages.keys.first { toolImages.removeValue(forKey: oldest) }
    }

    private func selectedSpace() -> SpaceDTO? {
        guard let id = selectedSpaceId else { return nil }
        return lastState?.spaces.first(where: { $0.id == id })
    }

    private func requestChat() {
        guard let snapshot = lastState, let space = selectedSpace() else { return }
        if chatBusy {
            chatDirty = true
            return
        }
        lastChatFetchAt = Date()
        chatBusy = true
        chatGeneration += 1
        let generation = chatGeneration
        let spaceId = space.id
        let terminal = space.terminal
        let cwd = terminal.flatMap { snapshot.cwds[$0] } ?? ""
        let machine = space.machine
        let status = space.status
        workQueue.async { [weak self] in
            guard let self = self else { return }
            let dto: ChatDTO
            if let terminal = terminal, !terminal.isEmpty, !cwd.isEmpty {
                dto = self.backend.loadChat(spaceId: spaceId, terminal: terminal, cwd: cwd,
                                            machine: machine, status: status)
            } else {
                // 没有运行 pi 的工作区：给出模型列表和默认模型/思考强度，供开始页选择。
                let info = self.backend.loadStartInfo(machine: machine)
                dto = ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [],
                              error: nil, model: info.model, modelProvider: info.provider, thinking: info.thinking,
                              models: info.models)
            }
            DispatchQueue.main.async {
                self.chatBusy = false
                if generation == self.chatGeneration && self.selectedSpaceId == spaceId {
                    self.lastChat = dto
                    self.pushChat(dto)
                }
                if self.chatDirty {
                    self.chatDirty = false
                    self.requestChat()
                }
            }
        }
    }

    // 把数据按值传给页面（不拼进脚本文本）：每秒几次把几 KB 甚至几 MB 的 JSON 拼成脚本源码去执行，内存会被撑大。
    private func call(_ functionName: String, _ value: Any) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, !self.closing, let web = self.web else { return }
            web.callAsyncJavaScript("window.\(functionName)?.(value)", arguments: ["value": value], in: nil, in: .page) { _ in }
        }
    }

    private func jsonObject<T: Encodable>(_ value: T) -> Any {
        guard let data = try? JSONEncoder().encode(value),
              let object = try? JSONSerialization.jsonObject(with: data) else { return [:] }
        return object
    }

    private func evaluate(_ script: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, !self.closing, let web = self.web else { return }
            web.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    private func closeAndQuit() {
        guard !closing else { return }
        closing = true
        saveDialogFrame()
        web?.evaluateJavaScript("if (window.setExpanded) window.setExpanded(false);", completionHandler: nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) {
            NSApp.terminate(nil)
        }
    }

    private func handleSlashCommand(terminal: String, command: String, id: Int = 0, kind: String = "") {
        guard !terminal.isEmpty, !command.isEmpty else { return }
        actionQueue.async { [weak self] in
            guard let self = self else { return }
            let result = runProcess(self.backend.hc, ["send", terminal, command], timeout: 15)
            DispatchQueue.main.async {
                // 把结果告诉页面：失败时页面还原成原来的显示并提示，不能让界面显示成已经切换成功。
                if id != 0, let data = try? JSONSerialization.data(withJSONObject: ["id": id, "kind": kind, "ok": result.code == 0]),
                   let json = String(data: data, encoding: .utf8) {
                    self.evaluate("if (window.onCommandResult) window.onCommandResult(\(json));")
                }
                self.requestChat()
            }
        }
    }

    private func handleStop(terminal: String) {
        guard !terminal.isEmpty else { return }
        stopQueue.async { [weak self] in
            guard let self = self else { return }
            _ = runProcess(self.backend.hc, ["interrupt", terminal], timeout: 8)
            DispatchQueue.main.async {
                self.pollState()
                self.requestChat()
            }
        }
    }

    private func handleSend(id: Int, terminal: String, text: String) {
        guard !terminal.isEmpty, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        actionQueue.async { [weak self] in
            guard let self = self else { return }
            // hc send 会等终端里未完成的草稿最多 60 秒；这里给 70 秒，避免比它先超时误报失败。
            let result = runProcess(self.backend.hc, ["send", terminal, text], timeout: 70)
            let ok = result.code == 0
            var message = ""
            if !ok {
                let raw = result.err.isEmpty ? result.out : result.err
                var detail = firstLine(String(decoding: raw, as: UTF8.self))
                if let data = detail.data(using: .utf8),
                   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let err = obj["error"] as? [String: Any],
                   let msg = err["message"] as? String, !msg.isEmpty {
                    detail = msg
                }
                message = detail.isEmpty ? "hc send 失败（退出码 \(result.code)）" : detail
            }
            let dto = SendResultDTO(id: id, ok: ok, error: message)
            let json = Logic.encodeJSON(dto)
            DispatchQueue.main.async {
                self.evaluate("if (window.onSendResult) window.onSendResult(\(json));")
                self.requestChat()
            }
        }
    }

    private func handleAnswer(id: Int, terminal: String, answers: [[String: Any]],
                              questions: [[String: Any]], cancel: Bool) {
        guard !terminal.isEmpty else {
            let dto = AnswerResultDTO(id: id, ok: false, error: "没有可发送的终端")
            let json = Logic.encodeJSON(dto)
            evaluate("if (window.onAnswerResult) window.onAnswerResult(\(json));")
            return
        }
        actionQueue.async { [weak self] in
            guard let self = self else { return }
            let built = Logic.answerSteps(terminal: terminal, answers: answers, questions: questions, cancel: cancel)
            var ok = built.error == nil
            var message = built.error ?? ""
            if ok {
                for step in built.steps {
                    let result = runProcess(self.backend.hc, step, timeout: 15)
                    if result.code != 0 {
                        let raw = result.err.isEmpty ? result.out : result.err
                        let detail = firstLine(String(decoding: raw, as: UTF8.self))
                        ok = false
                        message = detail.isEmpty ? "hc 命令失败（退出码 \(result.code)）" : detail
                        break
                    }
                    usleep(140_000)
                }
            }
            let dto = AnswerResultDTO(id: id, ok: ok, error: message)
            let json = Logic.encodeJSON(dto)
            DispatchQueue.main.async {
                self.evaluate("if (window.onAnswerResult) window.onAnswerResult(\(json));")
                self.requestChat()
            }
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "ready":
            pushState()
            if let dto = lastChat, dto.spaceId == selectedSpaceId { pushChat(dto, force: true) }
            evaluate("if (window.onPinned) window.onPinned(\(pinned ? "true" : "false"));")
            pushAckFileIfChanged()
            evaluate("if (window.onDialogShown) window.onDialogShown();")
        case "newSpace":
            let machine = body["machine"] as? String ?? ""
            let herdrApp = backend.herdrApp
            actionQueue.async {
                var args = ["do", "space.new"]
                if !machine.isEmpty { args += ["--machine", machine] }
                _ = runProcess(herdrApp, args, timeout: 8)
                DispatchQueue.main.async { self.pollState() }
            }
        case "toolImage":
            let toolCallId = body["toolCallId"] as? String ?? ""
            if let image = toolImages[toolCallId] {
                call("onToolImage", ["toolCallId": toolCallId, "image": image])
            }
        case "ackDone":
            guard let id = body["id"] as? String, let sig = body["sig"] as? String else { return }
            var map = readAckFile()
            map[id] = sig
            ackedDone = map
            writeAckFile(map)
            lastAckJSON = Logic.encodeJSON(map)
        case "unackDone":
            guard let id = body["id"] as? String else { return }
            var map = readAckFile()
            map.removeValue(forKey: id)
            ackedDone = map
            writeAckFile(map)
            lastAckJSON = Logic.encodeJSON(map)
        case "setPinned":
            let on = (body["pinned"] as? Bool) ?? false
            pinned = on
            defaults?.set(on, forKey: "dialogPinned")
            UserDefaults.standard.set(on, forKey: "dialogPinned")
            defaults?.synchronize()
            panel?.level = on ? .floating : .normal
            if on { panel?.orderFrontRegardless() }
        case "closeDialog":
            closeAndQuit()
        case "selectSpace":
            guard let id = body["id"] as? String else { return }
            if id != selectedSpaceId {
                selectedSpaceId = id
                lastChatStatus = nil
                chatGeneration += 1
                lastChat = nil
                lastChatJSON = nil
                pushState()
                let herdrApp = backend.herdrApp
                actionQueue.async {
                    _ = runProcess(herdrApp, ["do", "space.select", "--id", id], timeout: 8)
                }
                requestChat()
            }
        case "dragStart":
            guard let window = panel else { return }
            // 用页面内按下的坐标换算窗口坐标（左下原点），比等消息到达再读鼠标位置更准，拖动不跳。
            let clientX = (body["x"] as? NSNumber)?.doubleValue ?? -1
            let clientY = (body["y"] as? NSNumber)?.doubleValue ?? -1
            let loc: NSPoint
            if clientX >= 0, clientY >= 0 {
                loc = NSPoint(x: clientX, y: window.frame.height - clientY)
            } else {
                loc = window.convertPoint(fromScreen: NSEvent.mouseLocation)
            }
            guard let event = NSEvent.mouseEvent(with: .leftMouseDown,
                                                 location: loc,
                                                 modifierFlags: [],
                                                 timestamp: ProcessInfo.processInfo.systemUptime,
                                                 windowNumber: window.windowNumber,
                                                 context: nil,
                                                 eventNumber: 0,
                                                 clickCount: 1,
                                                 pressure: 1) else { return }
            window.performDrag(with: event)
            saveDialogFrame()
        case "startAgent":
            guard let space = selectedSpace() else { return }
            let text = (body["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return }
            let model = body["model"] as? String ?? ""
            let provider = body["provider"] as? String ?? ""
            let thinking = body["thinking"] as? String ?? ""
            let spaceId = space.id
            let folder = space.folder ?? ""
            let herdrApp = backend.herdrApp
            actionQueue.async { [weak self] in
                guard let self = self else { return }
                var argv: [String] = ["pi"]
                if !model.isEmpty {
                    argv.append("--model")
                    argv.append(provider.isEmpty ? model : "\(provider)/\(model)")
                }
                if !thinking.isEmpty {
                    argv.append("--thinking")
                    argv.append(thinking)
                }
                let argvJSON = Logic.encodeJSON(argv)
                var args = ["do", "tab.new", "--space", spaceId, "--name", "pi",
                            "--argv", argvJSON, "--task", text]
                if !folder.isEmpty { args.append(contentsOf: ["--folder", folder]) }
                let result = runProcess(herdrApp, args, timeout: 20)
                let ok = result.code == 0
                var message = ""
                if !ok {
                    let raw = result.err.isEmpty ? result.out : result.err
                    let detail = firstLine(String(decoding: raw, as: UTF8.self))
                    message = detail.isEmpty ? "启动 pi 失败（退出码 \(result.code)）" : detail
                }
                let json = Logic.encodeJSON(StartResultDTO(ok: ok, error: message))
                DispatchQueue.main.async {
                    self.evaluate("if (window.onStartResult) window.onStartResult(\(json));")
                    if ok { self.pollState() }
                }
            }
        case "loadDrafts":
            let drafts = (defaults?.dictionary(forKey: "inputDrafts") as? [String: String]) ?? [:]
            let json = Logic.encodeJSON(drafts)
            evaluate("if (window.onDrafts) window.onDrafts(\(json));")
        case "saveDraft":
            let spaceId = body["spaceId"] as? String ?? ""
            let text = body["text"] as? String ?? ""
            guard !spaceId.isEmpty else { return }
            var drafts = (defaults?.dictionary(forKey: "inputDrafts") as? [String: String]) ?? [:]
            if text.isEmpty { drafts.removeValue(forKey: spaceId) } else { drafts[spaceId] = text }
            defaults?.set(drafts, forKey: "inputDrafts")
        case "pasteImage":
            let pb = NSPasteboard.general
            var png = pb.data(forType: .png)
            if png == nil, let tiff = pb.data(forType: .tiff),
               let rep = NSBitmapImageRep(data: tiff) {
                png = rep.representation(using: .png, properties: [:])
            }
            guard let data = png, !data.isEmpty else { return }
            let url = FileManager.default.temporaryDirectory
                .appendingPathComponent("pi-clipboard-\(UUID().uuidString.lowercased()).png")
            if (try? data.write(to: url)) != nil {
                let json = Logic.encodeJSON(url.path)
                evaluate("if (window.onPasteImage) window.onPasteImage(\(json));")
            }
        case "completeFiles":
            let spaceId = body["spaceId"] as? String ?? ""
            guard let space = selectedSpace(), space.id == spaceId else { return }
            let cwd = space.terminal.flatMap { lastState?.cwds[$0] } ?? (space.folder ?? "")
            guard !cwd.isEmpty else {
                if let data = try? JSONSerialization.data(withJSONObject: ["spaceId": spaceId, "files": [] as [String]]),
                   let json = String(data: data, encoding: .utf8) {
                    evaluate("if (window.onFileCompletions) window.onFileCompletions(\(json));")
                }
                return
            }
            let machine = space.machine
            workQueue.async { [weak self] in
                guard let self = self else { return }
                let files = self.backend.listFiles(cwd: cwd, machine: machine)
                let payload = FileCompletionsDTO(spaceId: spaceId, files: files)
                let json = Logic.encodeJSON(payload)
                DispatchQueue.main.async {
                    self.evaluate("if (window.onFileCompletions) window.onFileCompletions(\(json));")
                }
            }
        case "openURL":
            let urlString = body["url"] as? String ?? ""
            if let url = URL(string: urlString),
               let scheme = url.scheme?.lowercased(),
               scheme == "http" || scheme == "https" || scheme == "mailto" {
                NSWorkspace.shared.open(url)
            }
        case "answerQuestion":
            let id = (body["id"] as? NSNumber)?.intValue ?? 0
            let terminal = body["terminal"] as? String ?? ""
            let answers = body["answers"] as? [[String: Any]] ?? []
            let questions = body["questions"] as? [[String: Any]] ?? []
            let cancel = body["cancel"] as? Bool ?? false
            handleAnswer(id: id, terminal: terminal, answers: answers, questions: questions, cancel: cancel)
        case "send":
            let id = (body["id"] as? NSNumber)?.intValue ?? 0
            let terminal = body["terminal"] as? String ?? ""
            let text = body["text"] as? String ?? ""
            handleSend(id: id, terminal: terminal, text: text)
        case "stop":
            let terminal = body["terminal"] as? String ?? ""
            handleStop(terminal: terminal)
        case "loadEarlier":
            let before = body["beforeId"] as? String ?? ""
            guard let space = selectedSpace(), !before.isEmpty,
                  let terminal = space.terminal, !terminal.isEmpty,
                  let cwd = lastState?.cwds[terminal], !cwd.isEmpty else {
                // 条件不满足也要回一声，否则页面上的按钮会一直停在「加载中…」。
                let payload = EarlierDTO(spaceId: selectedSpace()?.id ?? "", messages: [], hasEarlier: true)
                evaluate("if (window.onEarlier) window.onEarlier(\(Logic.encodeJSON(payload)));")
                return
            }
            let spaceId = space.id
            let machine = space.machine
            let status = space.status
            workQueue.async { [weak self] in
                guard let self = self else { return }
                let dto = self.backend.loadChat(spaceId: spaceId, terminal: terminal, cwd: cwd,
                                                machine: machine, status: status, before: before)
                let (messages, images) = Logic.stripImages(dto.messages)
                DispatchQueue.main.async { self.rememberToolImages(images) }
                let payload = EarlierDTO(spaceId: spaceId, messages: messages, hasEarlier: dto.hasEarlier)
                let json = Logic.encodeJSON(payload)
                DispatchQueue.main.async {
                    self.evaluate("if (window.onEarlier) window.onEarlier(\(json));")
                }
            }
        case "setModel":
            let terminal = body["terminal"] as? String ?? ""
            let provider = body["provider"] as? String ?? ""
            let id = body["id"] as? String ?? ""
            guard !terminal.isEmpty, !id.isEmpty else { return }
            handleSlashCommand(terminal: terminal, command: provider.isEmpty ? "/model \(id)" : "/model \(provider)/\(id)",
                               id: (body["id"] as? NSNumber)?.intValue ?? 0, kind: "model")
        case "setThinking":
            let terminal = body["terminal"] as? String ?? ""
            let level = body["level"] as? String ?? ""
            guard !terminal.isEmpty, !level.isEmpty else { return }
            handleSlashCommand(terminal: terminal, command: "/thinking \(level)",
                               id: (body["id"] as? NSNumber)?.intValue ?? 0, kind: "thinking")
        default:
            break
        }
    }
}

@main
struct DialogMain {
    static func main() {
        let app = NSApplication.shared
        let delegate = DialogAppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        app.run()
    }
}
