import AppKit
import WebKit
import Foundation

func runProcess(_ executable: String, _ arguments: [String], timeout: TimeInterval = 12) -> (code: Int32, out: Data, err: Data) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments
    var environment = ProcessInfo.processInfo.environment
    environment.removeValue(forKey: "HC_TERMINAL_ID")
    environment.removeValue(forKey: "HC_SCOPE")
    process.environment = environment
    let outPipe = Pipe()
    let errPipe = Pipe()
    process.standardOutput = outPipe
    process.standardError = errPipe
    process.standardInput = FileHandle.nullDevice
    do {
        try process.run()
    } catch {
        return (-1, Data(), Data(error.localizedDescription.utf8))
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
        if process.isRunning { process.terminate() }
    }
    let out = outPipe.fileHandleForReading.readDataToEndOfFile()
    let err = errPipe.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    return (process.terminationStatus, out, err)
}

func firstLine(_ text: String, limit: Int = 180) -> String {
    let line = text.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: true).first.map(String.init) ?? ""
    return line.count > limit ? String(line.prefix(limit)) + "…" : line
}

func shellQuote(_ value: String) -> String {
    "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

final class Backend {
    let home = FileManager.default.homeDirectoryForCurrentUser
    var herdrApp: String {
        ProcessInfo.processInfo.environment["HERDR_FLOAT_HERDR_APP"]
            ?? home.appendingPathComponent(".local/bin/herdr-app").path
    }
    var hc: String {
        ProcessInfo.processInfo.environment["HERDR_FLOAT_HC"]
            ?? home.appendingPathComponent(".local/bin/hc").path
    }

    func loadFloatingVisible() -> Bool {
        let appHome: URL
        if let custom = ProcessInfo.processInfo.environment["HERDR_APP_HOME"], !custom.isEmpty {
            appHome = URL(fileURLWithPath: custom)
        } else {
            appHome = home.appendingPathComponent(".config/herdr-app")
        }
        let shared = appHome.appendingPathComponent("shared.json")
        guard let data = try? Data(contentsOf: shared),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let value = object["herdrfloat.visible"] as? Bool else {
            return true
        }
        return value
    }

    private struct RemoteCacheEntry {
        let sig: String
        let session: PiSessionDTO
    }
    private struct LocalCacheEntry {
        let stamp: String
        let session: PiSessionDTO
    }
    private var remoteCache: [String: RemoteCacheEntry] = [:]
    private var localCache: [String: LocalCacheEntry] = [:]

    private func remoteParserScript() -> String {
        if let url = Bundle.main.resourceURL?.appendingPathComponent("parse_session.js"),
           let text = try? String(contentsOf: url, encoding: .utf8) {
            return text
        }
        return ""
    }

    func loadState() -> StateSnapshot {
        let hcResult = runProcess(hc, ["ls", "--json"])
        let hcParsed = Logic.parseHcLs(hcResult.out)

        let herdrResult = runProcess(herdrApp, ["ls"])
        var spaces: [SpaceDTO] = []
        var workingCount = hcParsed.workingCount
        var error: String?

        if herdrResult.code == 0 {
            do {
                let parsed = try Logic.parseHerdrLs(herdrResult.out)
                spaces = parsed.spaces
                workingCount = parsed.workingCount
            } catch let err {
                error = "读不到 Herdr 状态：\(err.localizedDescription)"
            }
        } else {
            let raw = herdrResult.out.isEmpty ? herdrResult.err : herdrResult.out
            let message = firstLine(String(decoding: raw, as: UTF8.self))
            error = message.isEmpty ? "读不到 Herdr 窗口" : "读不到 Herdr 窗口：\(message)"
        }
        if hcResult.code != 0 && error == nil {
            error = "读不到终端目录（hc ls 失败）"
        }
        return StateSnapshot(spaces: spaces, machines: hcParsed.machines, cwds: hcParsed.cwds,
                             working: workingCount > 0, workingCount: workingCount, error: error)
    }

    private func foregroundCwd(terminal: String, fallback: String) -> String {
        let result = runProcess(hc, ["get", terminal, "--json"], timeout: 8)
        guard result.code == 0,
              let object = try? JSONSerialization.jsonObject(with: result.out) as? [String: Any],
              let foreground = object["foreground"] as? [String: Any],
              let cwd = foreground["cwd"] as? String, !cwd.isEmpty else {
            return fallback
        }
        return cwd
    }

    func loadChat(spaceId: String, terminal: String, cwd: String, machine: String?, status: String?) -> ChatDTO {
        let effectiveCwd = foregroundCwd(terminal: terminal, fallback: cwd)
        let slug = Logic.piSlug(forCwd: effectiveCwd)
        if let machine = machine, !machine.isEmpty {
            return loadRemoteChat(spaceId: spaceId, terminal: terminal, slug: slug,
                                  machine: machine, status: status)
        }
        return loadLocalChat(spaceId: spaceId, terminal: terminal, slug: slug, status: status)
    }

    private func loadLocalChat(spaceId: String, terminal: String, slug: String, status: String?) -> ChatDTO {
        let dir = home.appendingPathComponent(".pi/agent/sessions").appendingPathComponent(slug)
        let keys: [URLResourceKey] = [.contentModificationDateKey]
        let files = ((try? FileManager.default.contentsOfDirectory(
            at: dir, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])) ?? [])
            .filter { $0.pathExtension == "jsonl" }
        guard let latest = files.max(by: { lhs, rhs in
            let ld = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let rd = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return ld < rd
        }) else {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [], error: nil)
        }
        do {
            let attrs = try? latest.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
            let stamp = "\(latest.path)|\(attrs?.contentModificationDate?.timeIntervalSince1970 ?? 0)|\(attrs?.fileSize ?? 0)"
            if let cached = localCache[slug], cached.stamp == stamp {
                return ChatDTO(spaceId: spaceId, terminal: terminal, status: status,
                               messages: cached.session.messages, questionnaires: cached.session.questionnaires, error: nil)
            }
            let data = try Data(contentsOf: latest)
            let session = Logic.parsePiSession(data)
            localCache[slug] = LocalCacheEntry(stamp: stamp, session: session)
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status,
                           messages: session.messages, questionnaires: session.questionnaires, error: nil)
        } catch {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [],
                           error: "读会话失败：\(error.localizedDescription)")
        }
    }

    private func loadRemoteChat(spaceId: String, terminal: String, slug: String,
                                machine: String, status: String?) -> ChatDTO {
        let sigCommand = "d=\"$HOME/.pi/agent/sessions/\"\(shellQuote(slug)); "
            + "f=$(ls -t \"$d\"/*.jsonl 2>/dev/null | head -1); "
            + "if [ -z \"$f\" ]; then echo NOSESSION; "
            + "else s=$(stat -c '%Y:%s' \"$f\" 2>/dev/null || stat -f '%m:%z' \"$f\" 2>/dev/null); "
            + "echo \"SIG $s $f\"; fi"
        let sigResult = runProcess(hc, ["exec", "--on", machine, sigCommand], timeout: 8)
        if sigResult.code != 0 {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [],
                           error: "连不上 \(machine)：\(firstLine(String(decoding: sigResult.err, as: UTF8.self)))")
        }
        let output = String(decoding: sigResult.out, as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if output.isEmpty || output == "NOSESSION" {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [], error: nil)
        }
        guard output.hasPrefix("SIG "), let spaceIndex = output.dropFirst(4).firstIndex(of: " ") else {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [],
                           error: "读远程会话失败：返回格式不对")
        }
        let sig = String(output[output.index(output.startIndex, offsetBy: 4)..<spaceIndex])
        let path = String(output[output.index(after: spaceIndex)...])
        let cacheKey = "\(machine)|\(path)"
        if let cached = remoteCache[cacheKey], cached.sig == sig {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status,
                           messages: cached.session.messages,
                           questionnaires: cached.session.questionnaires, error: nil)
        }
        let script = remoteParserScript()
        guard !script.isEmpty else {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [],
                           error: "读远程会话失败：缺少 parse_session.js")
        }
        let nodeCommand = "node -e " + shellQuote(script) + " " + shellQuote(path)
        let nodeResult = runProcess(hc, ["exec", "--on", machine, nodeCommand], timeout: 12)
        if nodeResult.code != 0 {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [],
                           error: "读远程会话失败：\(firstLine(String(decoding: nodeResult.err, as: UTF8.self)))")
        }
        let session = (try? JSONDecoder().decode(PiSessionDTO.self, from: nodeResult.out))
            ?? PiSessionDTO(messages: [], questionnaires: [])
        remoteCache[cacheKey] = RemoteCacheEntry(sig: sig, session: session)
        return ChatDTO(spaceId: spaceId, terminal: terminal, status: status,
                       messages: session.messages, questionnaires: session.questionnaires, error: nil)
    }
}

final class FloatingPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

final class FloatingWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class BubbleView: NSView {
    var text: String = "" {
        didSet { needsDisplay = true }
    }

    override func draw(_ dirtyRect: NSRect) {
        let bubbleRect = NSRect(x: 0.5, y: 6.5, width: bounds.width - 1, height: 26)
        let fill = NSColor(calibratedRed: 47 / 255.0, green: 52 / 255.0, blue: 61 / 255.0, alpha: 1)
        let stroke = NSColor(calibratedRed: 176 / 255.0, green: 183 / 255.0, blue: 195 / 255.0, alpha: 0.28)
        let path = NSBezierPath(roundedRect: bubbleRect, xRadius: 13, yRadius: 13)
        fill.setFill()
        path.fill()
        stroke.setStroke()
        path.lineWidth = 1
        path.stroke()

        let tail = NSBezierPath()
        tail.move(to: NSPoint(x: 24, y: 7))
        tail.line(to: NSPoint(x: 36, y: 7))
        tail.line(to: NSPoint(x: 30, y: 0.5))
        tail.close()
        fill.setFill()
        tail.fill()
        stroke.setStroke()
        tail.lineWidth = 1
        tail.stroke()

        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        paragraph.alignment = .left
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 11.5, weight: .semibold),
            .foregroundColor: NSColor(calibratedRed: 230 / 255.0, green: 235 / 255.0, blue: 245 / 255.0, alpha: 1),
            .paragraphStyle: paragraph,
        ]
        let textRect = NSRect(x: 11, y: 11, width: bounds.width - 22, height: 18)
        (text as NSString).draw(in: textRect, withAttributes: attrs)
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler {
    private let backend = Backend()
    private let workQueue = DispatchQueue(label: "herdr.float.backend", qos: .userInitiated)

    private var panel: FloatingPanel!
    private var web: WKWebView!
    private var popupPanel: NSPanel!
    private var popupView: BubbleView!
    private var popupHideWorkItem: DispatchWorkItem?

    private var lastState: StateSnapshot?
    private var lastChat: ChatDTO?
    private var lastChatJSON: String?
    private var selectedSpaceId: String?
    private var dialogOpen = false
    private var panelExpanded = false
    private var floatingVisible = true
    private var herdrFailureCount = 0
    private var stateBusy = false
    private var chatBusy = false
    private var chatDirty = false
    private var chatGeneration = 0

    private var stateTimer: Timer?
    private var chatTimer: Timer?

    private let petSize = NSSize(width: 128, height: 128)
    private let expandedSize = NSSize(width: 450, height: 410)
    private let minDialogSize = NSSize(width: 340, height: 300)

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard backend.loadFloatingVisible() else {
            NSApp.terminate(nil)
            return
        }
        setupMenu()
        setupPanel()
        observeHerdrQuit()
        pollState()
        startTimers()
    }

    private func observeHerdrQuit() {
        if NSRunningApplication.runningApplications(withBundleIdentifier: "dev.herdr.app").isEmpty {
            NSApp.terminate(nil)
            return
        }
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didTerminateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            if app.bundleIdentifier == "dev.herdr.app" {
                self?.terminateWithHerdr()
            }
        }
    }

    private func terminateWithHerdr() {
        dialogOpen = false
        hideDonePopup()
        panel?.orderOut(nil)
        NSApp.terminate(nil)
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

    private func setupPanel() {
        let origin = restoredOrigin(fallback: defaultPetOrigin())
        panel = FloatingPanel(contentRect: NSRect(origin: origin, size: petSize),
                              styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        configurePanel(panel)
        web = makeWebView(frame: NSRect(origin: .zero, size: petSize))
        panel.contentView = web
        panel.orderFrontRegardless()

        let popupSize = NSSize(width: 200, height: 34)
        popupPanel = NSPanel(contentRect: NSRect(origin: .zero, size: popupSize),
                             styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        popupPanel.level = .floating
        popupPanel.isOpaque = false
        popupPanel.backgroundColor = .clear
        popupPanel.hasShadow = false
        popupPanel.hidesOnDeactivate = false
        popupPanel.ignoresMouseEvents = true
        popupPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        popupView = BubbleView(frame: NSRect(origin: .zero, size: popupSize))
        popupPanel.contentView = popupView
    }

    private func configurePanel(_ panel: NSPanel) {
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
    }

    private func makeWebView(frame: NSRect) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "bridge")
        let web = FloatingWebView(frame: frame, configuration: config)
        web.setValue(false, forKey: "drawsBackground")
        web.autoresizingMask = [.width, .height]
        web.allowsBackForwardNavigationGestures = false
        if let resources = Bundle.main.resourceURL {
            let index = resources.appendingPathComponent("ui.html")
            web.loadFileURL(index, allowingReadAccessTo: resources)
        }
        return web
    }

    private func defaultPetOrigin() -> NSPoint {
        let frame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        return NSPoint(x: frame.maxX - petSize.width - 12, y: frame.maxY - petSize.height - 12)
    }

    private func restoredOrigin(fallback: NSPoint) -> NSPoint {
        guard let saved = UserDefaults.standard.string(forKey: "pillOrigin") else { return fallback }
        let point = NSPointFromString(saved)
        let rect = NSRect(origin: point, size: petSize)
        if let screen = NSScreen.screens.first(where: { $0.visibleFrame.intersects(rect) }) {
            let visible = screen.visibleFrame
            let x = max(visible.minX, min(point.x, visible.maxX - petSize.width))
            let y = max(visible.minY, min(point.y, visible.maxY - petSize.height))
            return NSPoint(x: x, y: y)
        }
        return fallback
    }

    private func startTimers() {
        let stateTimer = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in
            self?.pollState()
        }
        RunLoop.main.add(stateTimer, forMode: .common)
        self.stateTimer = stateTimer

        let chatTimer = Timer(timeInterval: 1.5, repeats: true) { [weak self] _ in
            guard let self = self, self.dialogOpen else { return }
            self.requestChat()
        }
        RunLoop.main.add(chatTimer, forMode: .common)
        self.chatTimer = chatTimer
    }

    private func pollState() {
        if stateBusy { return }
        stateBusy = true
        workQueue.async { [weak self] in
            guard let self = self else { return }
            let snapshot = self.backend.loadState()
            let visible = self.backend.loadFloatingVisible()
            DispatchQueue.main.async {
                self.stateBusy = false
                self.lastState = snapshot
                self.applyFloatingVisibility(visible)
                if snapshot.error?.hasPrefix("读不到 Herdr 窗口") == true {
                    self.herdrFailureCount += 1
                    if self.herdrFailureCount >= 6 { self.terminateWithHerdr() }
                } else {
                    self.herdrFailureCount = 0
                }
                self.ensureSelection()
                self.pushState()
            }
        }
    }

    private func applyFloatingVisibility(_ visible: Bool) {
        guard visible != floatingVisible else { return }
        floatingVisible = visible
        if visible {
            panel.orderFrontRegardless()
            pushState()
            if let dto = lastChat, dto.spaceId == selectedSpaceId { pushChat(dto, force: true) }
            return
        }
        terminateWithHerdr()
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
            if dialogOpen { requestChat() }
        }
    }

    private func pushState() {
        let snapshot = lastState ?? StateSnapshot(spaces: [], machines: [:], cwds: [:],
                                                   working: false, workingCount: 0, error: nil)
        let dto = StateDTO(working: snapshot.working, workingCount: snapshot.workingCount,
                           spaces: snapshot.spaces, machines: snapshot.machines,
                           selectedSpaceId: selectedSpaceId, dialogOpen: dialogOpen,
                           error: snapshot.error)
        let json = Logic.encodeJSON(dto)
        evaluate("if (window.applyState) window.applyState(\(json));")
    }

    private func pushChat(_ dto: ChatDTO, force: Bool = false) {
        let json = Logic.encodeJSON(dto)
        if !force && json == lastChatJSON { return }
        lastChatJSON = json
        evaluate("if (window.applyChat) window.applyChat(\(json));")
    }

    private func selectedSpace() -> SpaceDTO? {
        guard let id = selectedSpaceId else { return nil }
        return lastState?.spaces.first(where: { $0.id == id })
    }

    private func requestChat() {
        guard dialogOpen, let snapshot = lastState, let space = selectedSpace() else { return }
        if chatBusy {
            chatDirty = true
            return
        }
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
                dto = ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [], error: nil)
            }
            DispatchQueue.main.async {
                self.chatBusy = false
                if generation == self.chatGeneration && self.dialogOpen && self.selectedSpaceId == spaceId {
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

    private func evaluate(_ script: String) {
        DispatchQueue.main.async { [weak self] in
            self?.web.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    private func hideDonePopup() {
        popupHideWorkItem?.cancel()
        popupHideWorkItem = nil
        popupPanel?.alphaValue = 1
        popupPanel?.orderOut(nil)
    }

    private func fadeOutPopup() {
        guard popupPanel.isVisible else { return }
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = 0.35
            popupPanel.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
            DispatchQueue.main.async {
                self?.popupPanel.orderOut(nil)
                self?.popupPanel.alphaValue = 1
            }
        })
    }

    private func showDonePopup(text: String) {
        guard !dialogOpen, !panelExpanded, floatingVisible else { return }
        let frame = panel.frame
        let petRect = NSRect(x: frame.minX, y: frame.minY, width: frame.width, height: frame.height)
        let font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
        let textWidth = ceil((text as NSString).size(withAttributes: [.font: font]).width)
        let bubbleWidth = min(max(textWidth + 24, 48), 300)
        let size = NSSize(width: bubbleWidth, height: 34)
        var x = petRect.minX + 30
        var y = petRect.maxY + 1
        if let visible = (panel.screen ?? NSScreen.main)?.visibleFrame {
            x = max(visible.minX + 4, min(x, visible.maxX - size.width - 4))
            if y + size.height > visible.maxY { y = visible.maxY - size.height - 4 }
        }
        popupHideWorkItem?.cancel()
        popupPanel.alphaValue = 1
        popupPanel.setFrame(NSRect(origin: NSPoint(x: x, y: y), size: size), display: true)
        popupView.text = text
        popupView.needsDisplay = true
        popupPanel.orderFrontRegardless()
        let work = DispatchWorkItem { [weak self] in self?.fadeOutPopup() }
        popupHideWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 19.65, execute: work)
    }

    private func openDialog() {
        guard !dialogOpen else { return }
        hideDonePopup()
        let size = restoredDialogSize()
        let anchorRight = panel.frame.maxX
        let anchorBottom = panel.frame.minY
        var target = NSRect(x: anchorRight - size.width,
                            y: anchorBottom,
                            width: size.width,
                            height: size.height)
        if let visible = (panel.screen ?? NSScreen.main)?.visibleFrame {
            target.origin.x = max(visible.minX, min(target.origin.x, visible.maxX - target.width))
            target.origin.y = max(visible.minY, min(target.origin.y, visible.maxY - target.height))
        }
        dialogOpen = true
        panelExpanded = true
        panel.setFrame(target, display: true)
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        pushState()
        if let dto = lastChat, dto.spaceId == selectedSpaceId { pushChat(dto, force: true) }
        evaluate("if (window.setExpanded) window.setExpanded(true);")
        evaluate("if (window.onDialogShown) window.onDialogShown();")
        requestChat()
    }

    private func restoredDialogSize() -> NSSize {
        var size = expandedSize
        if let saved = UserDefaults.standard.string(forKey: "dialogSize") {
            let parsed = NSSizeFromString(saved)
            if parsed.width > 0 && parsed.height > 0 { size = parsed }
        }
        size.width = max(minDialogSize.width, size.width)
        size.height = max(minDialogSize.height, size.height)
        if let visible = (panel.screen ?? NSScreen.main)?.visibleFrame {
            size.width = min(size.width, visible.width)
            size.height = min(size.height, visible.height)
        }
        return size
    }

    private func closeDialog() {
        guard dialogOpen else { return }
        dialogOpen = false
        chatGeneration += 1
        if panelExpanded {
            UserDefaults.standard.set(NSStringFromSize(panel.frame.size), forKey: "dialogSize")
        }
        evaluate("if (window.setExpanded) window.setExpanded(false);")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) { [weak self] in
            guard let self = self, !self.dialogOpen, self.panelExpanded else { return }
            let frame = self.panel.frame
            let collapsed = NSRect(x: frame.maxX - self.petSize.width,
                                   y: frame.minY,
                                   width: self.petSize.width,
                                   height: self.petSize.height)
            self.panel.setFrame(collapsed, display: true)
            self.panelExpanded = false
            self.evaluate("if (window.finishCollapse) window.finishCollapse();")
            self.savePetOrigin()
        }
    }

    private func applyResize(corner: String, dx: CGFloat, dy: CGFloat) {
        guard panelExpanded else { return }
        let frame = panel.frame
        var left = frame.minX
        var right = frame.maxX
        var bottom = frame.minY
        var top = frame.maxY
        switch corner {
        case "tl":
            left += dx
            top -= dy
        case "tr":
            right += dx
            top -= dy
        case "bl":
            left += dx
            bottom -= dy
        case "br":
            right += dx
            bottom -= dy
        default:
            return
        }
        if right - left < minDialogSize.width {
            if corner == "tl" || corner == "bl" { left = right - minDialogSize.width }
            else { right = left + minDialogSize.width }
        }
        if top - bottom < minDialogSize.height {
            if corner == "tl" || corner == "tr" { top = bottom + minDialogSize.height }
            else { bottom = top - minDialogSize.height }
        }
        panel.setFrame(NSRect(x: left, y: bottom, width: right - left, height: top - bottom), display: true)
    }

    private func finishResize() {
        guard panelExpanded else { return }
        if let visible = (panel.screen ?? NSScreen.main)?.visibleFrame {
            var frame = panel.frame
            if frame.width <= visible.width {
                frame.origin.x = max(visible.minX, min(frame.origin.x, visible.maxX - frame.width))
            }
            if frame.height <= visible.height {
                frame.origin.y = max(visible.minY, min(frame.origin.y, visible.maxY - frame.height))
            }
            panel.setFrameOrigin(frame.origin)
        }
        UserDefaults.standard.set(NSStringFromSize(panel.frame.size), forKey: "dialogSize")
        savePetOrigin()
    }

    private func toggleDialog() {
        if dialogOpen { closeDialog() } else { openDialog() }
    }

    private func applyDrag(dx: CGFloat, dy: CGFloat) {
        var frame = panel.frame
        frame.origin.x += dx
        frame.origin.y -= dy
        panel.setFrameOrigin(frame.origin)
    }

    private func savePetOrigin() {
        let frame = panel.frame
        let origin = panelExpanded
            ? NSPoint(x: frame.maxX - petSize.width, y: frame.minY)
            : frame.origin
        UserDefaults.standard.set(NSStringFromPoint(origin), forKey: "pillOrigin")
    }

    private func finishDrag() {
        if let visible = (panel.screen ?? NSScreen.main)?.visibleFrame {
            var frame = panel.frame
            frame.origin.x = max(visible.minX, min(frame.origin.x, visible.maxX - frame.width))
            frame.origin.y = max(visible.minY, min(frame.origin.y, visible.maxY - frame.height))
            panel.setFrameOrigin(frame.origin)
        }
        savePetOrigin()
    }

    private func handleSend(id: Int, terminal: String, text: String) {
        guard !terminal.isEmpty, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        workQueue.async { [weak self] in
            guard let self = self else { return }
            let result = runProcess(self.backend.hc, ["send", terminal, text], timeout: 30)
            let ok = result.code == 0
            var message = ""
            if !ok {
                let raw = result.err.isEmpty ? result.out : result.err
                let detail = firstLine(String(decoding: raw, as: UTF8.self))
                message = detail.isEmpty ? "hc send 失败（退出码 \(result.code)）" : detail
            }
            let dto = SendResultDTO(id: id, ok: ok, error: message)
            let json = Logic.encodeJSON(dto)
            DispatchQueue.main.async {
                self.evaluate("if (window.onSendResult) window.onSendResult(\(json));")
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
        workQueue.async { [weak self] in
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
            }
        }
    }

    private func handleTaskText(id: Int, spaceId: String) {
        guard let snapshot = lastState, let space = snapshot.spaces.first(where: { $0.id == spaceId }) else {
            let dto = TaskTextDTO(id: id, spaceId: spaceId, text: "")
            let json = Logic.encodeJSON(dto)
            evaluate("if (window.onTaskText) window.onTaskText(\(json));")
            return
        }
        let terminal = space.terminal ?? ""
        let cwd = snapshot.cwds[terminal] ?? ""
        let machine = space.machine
        let status = space.status
        workQueue.async { [weak self] in
            guard let self = self else { return }
            var text = ""
            if !terminal.isEmpty, !cwd.isEmpty {
                let chat = self.backend.loadChat(spaceId: spaceId, terminal: terminal, cwd: cwd,
                                                 machine: machine, status: status)
                text = chat.messages.last(where: { $0.role == "assistant" })?.text ?? ""
            }
            let dto = TaskTextDTO(id: id, spaceId: spaceId, text: text)
            let json = Logic.encodeJSON(dto)
            DispatchQueue.main.async {
                self.evaluate("if (window.onTaskText) window.onTaskText(\(json));")
            }
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "ready":
            pushState()
            if let dto = lastChat, dto.spaceId == selectedSpaceId { pushChat(dto, force: true) }
        case "toggleDialog":
            toggleDialog()
        case "closeDialog":
            if dialogOpen { closeDialog() }
        case "selectSpace":
            guard let id = body["id"] as? String else { return }
            if id != selectedSpaceId {
                selectedSpaceId = id
                chatGeneration += 1
                lastChat = nil
                lastChatJSON = nil
            lastChatJSON = nil
                pushState()
                let herdrApp = backend.herdrApp
                workQueue.async {
                    _ = runProcess(herdrApp, ["do", "space.select", "--id", id], timeout: 8)
                }
                if dialogOpen {
                    let loading = ChatDTO(spaceId: id, terminal: selectedSpace()?.terminal,
                                          status: selectedSpace()?.status, messages: [], questionnaires: [], error: nil)
                    pushChat(loading, force: true)
                    requestChat()
                }
            }
        case "drag":
            let dx = (body["dx"] as? NSNumber)?.doubleValue ?? 0
            let dy = (body["dy"] as? NSNumber)?.doubleValue ?? 0
            applyDrag(dx: CGFloat(dx), dy: CGFloat(dy))
        case "dragEnd":
            finishDrag()
        case "resize":
            let corner = body["corner"] as? String ?? ""
            let dx = (body["dx"] as? NSNumber)?.doubleValue ?? 0
            let dy = (body["dy"] as? NSNumber)?.doubleValue ?? 0
            applyResize(corner: corner, dx: CGFloat(dx), dy: CGFloat(dy))
        case "resizeEnd":
            finishResize()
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
        case "taskText":
            let id = (body["id"] as? NSNumber)?.intValue ?? 0
            let spaceId = body["spaceId"] as? String ?? ""
            handleTaskText(id: id, spaceId: spaceId)
        case "showDonePopup":
            let text = body["text"] as? String ?? ""
            showDonePopup(text: text)
        default:
            break
        }
    }
}

// Command-line helpers and app entry.

let arguments = Array(CommandLine.arguments.dropFirst())

if arguments.contains("--selftest") {
    exit(Logic.selftest() ? 0 : 1)
}

if arguments.first == "--dump-state" {
    let backend = Backend()
    let snapshot = backend.loadState()
    let selected = snapshot.spaces.first(where: { $0.active })?.id ?? snapshot.spaces.first?.id
    let dto = StateDTO(working: snapshot.working, workingCount: snapshot.workingCount,
                       spaces: snapshot.spaces, machines: snapshot.machines,
                       selectedSpaceId: selected, dialogOpen: false, error: snapshot.error)
    print(Logic.prettyJSON(dto))
    exit(0)
}

if arguments.first == "--dump-chat" {
    let backend = Backend()
    let snapshot = backend.loadState()
    let target = arguments.count > 1 ? arguments[1] : ""
    let space = snapshot.spaces.first(where: { $0.id == target || $0.name == target })
        ?? snapshot.spaces.first(where: { $0.terminal != nil })
    if let space = space, let terminal = space.terminal {
        let cwd = snapshot.cwds[terminal] ?? ""
        let chat = backend.loadChat(spaceId: space.id, terminal: terminal, cwd: cwd,
                                    machine: space.machine, status: space.status)
        print(Logic.prettyJSON(chat))
    } else {
        print("no space/terminal/cwd")
        exit(1)
    }
    exit(0)
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
