import AppKit
import Foundation

final class PetView: NSView {
    var onClick: (() -> Void)?
    var onDragStart: (() -> Void)?
    var onDragMove: ((CGFloat, CGFloat) -> Void)?
    var onDragEnd: (() -> Void)?

    private let imageLayer = CALayer()
    private var frameCache: [String: CGImage] = [:]
    private var dragStart: NSPoint = .zero
    private var lastPoint: NSPoint = .zero
    private var moved = false

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        imageLayer.bounds = CGRect(x: 0, y: 0, width: 120, height: 120)
        imageLayer.position = CGPoint(x: frameRect.width / 2, y: frameRect.height / 2)
        imageLayer.contentsGravity = .resizeAspect
        imageLayer.contentsScale = NSScreen.main?.backingScaleFactor ?? 2
        layer?.addSublayer(imageLayer)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    func setFrameImage(_ name: String) {
        if let cached = frameCache[name] {
            imageLayer.contents = cached
            return
        }
        guard let url = appResourcesURL()?.appendingPathComponent("pet/\(name).png"),
              let image = NSImage(contentsOf: url),
              let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return }
        frameCache[name] = cg
        imageLayer.contents = cg
    }

    func playAnimation(_ animation: CAAnimation?) {
        imageLayer.removeAnimation(forKey: "petAnim")
        if let animation = animation {
            imageLayer.add(animation, forKey: "petAnim")
        }
    }

    override func mouseDown(with event: NSEvent) {
        dragStart = NSEvent.mouseLocation
        lastPoint = dragStart
        moved = false
    }

    override func mouseDragged(with event: NSEvent) {
        let point = NSEvent.mouseLocation
        if !moved && hypot(point.x - dragStart.x, point.y - dragStart.y) > 3 {
            moved = true
            onDragStart?()
        }
        if moved {
            let dx = point.x - lastPoint.x
            let dy = point.y - lastPoint.y
            lastPoint = point
            if dx != 0 || dy != 0 { onDragMove?(dx, dy) }
        }
    }

    override func mouseUp(with event: NSEvent) {
        if moved {
            moved = false
            onDragEnd?()
        } else {
            onClick?()
        }
    }
}

final class PetPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

final class PetAppDelegate: NSObject, NSApplicationDelegate {
    private let backend = Backend()
    private let workQueue = DispatchQueue(label: "herdr.pet.backend", qos: .userInitiated)
    private let defaults = UserDefaults(suiteName: "dev.fanchao.herdrfloat.prefs")

    private var panel: PetPanel!
    private var petView: PetView!
    private var popupPanel: NSPanel!
    private var popupView: BubbleView!
    private var popupHideWorkItem: DispatchWorkItem?

    private var petState = ""
    private var petWorking = false
    private var petBlocked = false
    private var petDragging = false
    private var petFrameTimer: Timer?
    private var petBlinkWorkItem: DispatchWorkItem?
    private var petCelebrateWorkItem: DispatchWorkItem?
    private var previousStatuses: [String: String] = [:]
    private let pointFrames = ["point_N", "point_NE", "point_E", "point_SE", "point_S", "point_SW", "point_W", "point_NW"]

    private var lastState: StateSnapshot?
    private var floatingVisible = true
    private var herdrFailureCount = 0
    private var stateBusy = false
    private var stateTimer: Timer?
    private var dialogProcess: Process?
    private var dialogOpen = false

    private let petSize = NSSize(width: 128, height: 128)
    private var handledResetAt: Double = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard backend.loadFloatingVisible() else {
            NSApp.terminate(nil)
            return
        }
        handledResetAt = max(UserDefaults.standard.double(forKey: "herdrfloatResetAt"),
                             defaults?.double(forKey: "herdrfloatResetAt") ?? 0)
        setupMenu()
        setupPanel()
        observeHerdrQuit()
        pollState()
        startTimers()
    }

    func applicationWillTerminate(_ notification: Notification) {
        savePetOrigin()
        if let child = dialogProcess, child.isRunning { child.terminate() }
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
        if let child = dialogProcess, child.isRunning { child.terminate() }
        dialogProcess = nil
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
        NSApp.mainMenu = mainMenu
    }

    private func setupPanel() {
        let resetAt = backend.loadFloatingResetAt()
        let shouldReset = resetAt > 0 && resetAt > handledResetAt
        let origin = shouldReset
            ? bottomRightPetOrigin(on: currentScreen())
            : restoredOrigin(fallback: defaultPetOrigin())
        panel = PetPanel(contentRect: NSRect(origin: origin, size: petSize),
                         styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        petView = PetView(frame: NSRect(origin: .zero, size: petSize))
        petView.onClick = { [weak self] in self?.spawnDialog() }
        petView.onDragStart = { [weak self] in
            guard let self = self else { return }
            self.petDragging = true
            self.stopPetTimers()
            self.petCelebrateWorkItem?.cancel()
            self.petCelebrateWorkItem = nil
            self.petView.setFrameImage("drag")
            self.petView.playAnimation(nil)
        }
        petView.onDragMove = { [weak self] dx, dy in
            guard let self = self else { return }
            var frame = self.panel.frame
            frame.origin.x += dx
            frame.origin.y += dy
            self.panel.setFrameOrigin(frame.origin)
            self.repositionDonePopup()
        }
        petView.onDragEnd = { [weak self] in
            guard let self = self else { return }
            self.clampPanelToScreen()
            self.repositionDonePopup()
            self.savePetOrigin()
            self.petDragging = false
            self.applyPetState(working: self.petWorking, blocked: self.petBlocked, force: true)
        }
        panel.contentView = petView
        if shouldReset {
            markResetHandled(resetAt)
            savePetOrigin()
        }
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
        popupPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        popupView = BubbleView(frame: NSRect(origin: .zero, size: popupSize))
        popupPanel.contentView = popupView
    }

    private func currentScreen() -> NSScreen? {
        let point = NSEvent.mouseLocation
        return NSScreen.screens.first(where: { NSMouseInRect(point, $0.frame, false) })
            ?? NSScreen.main
            ?? NSScreen.screens.first
    }

    private func bottomRightPetOrigin(on screen: NSScreen?) -> NSPoint {
        let frame = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        return NSPoint(x: frame.maxX - petSize.width - 12, y: frame.minY + 12)
    }

    private func defaultPetOrigin() -> NSPoint {
        bottomRightPetOrigin(on: currentScreen())
    }

    private func markResetHandled(_ value: Double) {
        handledResetAt = value
        UserDefaults.standard.set(value, forKey: "herdrfloatResetAt")
        UserDefaults.standard.synchronize()
        defaults?.set(value, forKey: "herdrfloatResetAt")
        defaults?.synchronize()
    }

    private func applyPendingReset() {
        let token = backend.loadFloatingResetAt()
        guard token > 0, token > handledResetAt, let panel = panel else { return }
        panel.setFrameOrigin(bottomRightPetOrigin(on: currentScreen()))
        markResetHandled(token)
        savePetOrigin()
        repositionDonePopup()
        if floatingVisible && !dialogOpen { panel.orderFrontRegardless() }
    }

    private func restoredOrigin(fallback: NSPoint) -> NSPoint {
        guard let saved = UserDefaults.standard.string(forKey: "pillOrigin") ?? defaults?.string(forKey: "pillOrigin") else { return fallback }
        let point = NSPointFromString(saved)
        let rect = NSRect(origin: point, size: petSize)
        if NSScreen.screens.contains(where: { $0.frame.intersects(rect) }) {
            return point
        }
        return fallback
    }

    private func clampPanelToScreen() {
        let frame = panel.frame
        let visible = NSScreen.screens.contains(where: { $0.frame.intersects(frame) })
        if visible { return }
        let target = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let x = max(target.minX, min(frame.origin.x, target.maxX - frame.width))
        let y = max(target.minY, min(frame.origin.y, target.maxY - frame.height))
        panel.setFrameOrigin(NSPoint(x: x, y: y))
    }

    private func savePetOrigin() {
        let value = NSStringFromPoint(panel.frame.origin)
        UserDefaults.standard.set(value, forKey: "pillOrigin")
        UserDefaults.standard.synchronize()
        defaults?.set(value, forKey: "pillOrigin")
        defaults?.synchronize()
    }

    private func startTimers() {
        let timer = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in
            self?.pollState()
        }
        RunLoop.main.add(timer, forMode: .common)
        stateTimer = timer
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
                self.applyPendingReset()
                self.applyFloatingVisibility(visible)
                if snapshot.error?.hasPrefix("读不到 Herdr 窗口") == true {
                    self.herdrFailureCount += 1
                    if self.herdrFailureCount >= 6 { self.terminateWithHerdr() }
                } else {
                    self.herdrFailureCount = 0
                }
                self.updatePetAndCompletion(snapshot)
            }
        }
    }

    private func applyFloatingVisibility(_ visible: Bool) {
        guard visible != floatingVisible else { return }
        floatingVisible = visible
        if visible {
            if !dialogOpen { panel.orderFrontRegardless() }
        } else {
            terminateWithHerdr()
        }
    }

    private func updatePetAndCompletion(_ snapshot: StateSnapshot) {
        var nextStatuses: [String: String] = [:]
        var finished: [(String, String)] = []
        for space in snapshot.spaces {
            let status = space.status ?? ""
            nextStatuses[space.id] = status
            if previousStatuses[space.id] == "working" && (status == "done" || status == "idle" || status == "") {
                finished.append((space.id, space.name))
            }
        }
        previousStatuses = nextStatuses
        let hasBlocked = snapshot.spaces.contains(where: { $0.status == "blocked" })
        applyPetState(working: snapshot.working, blocked: hasBlocked)
        if !finished.isEmpty && !dialogOpen && floatingVisible {
            petCelebrate()
            for item in finished {
                fetchTaskTextAndPopup(spaceId: item.0, name: item.1)
            }
        }
    }

    private func spawnDialog() {
        guard !dialogOpen else { return }
        hideDonePopup()
        let exe = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent().appendingPathComponent("HerdrFloatDialog")
        guard FileManager.default.isExecutableFile(atPath: exe.path) else { return }
        let process = Process()
        process.executableURL = exe
        process.arguments = [
            "--anchor-x", "\(panel.frame.maxX)",
            "--anchor-y", "\(panel.frame.minY)",
            "--parent-pid", "\(ProcessInfo.processInfo.processIdentifier)",
        ]
        var environment = ProcessInfo.processInfo.environment
        environment.removeValue(forKey: "HC_TERMINAL_ID")
        environment.removeValue(forKey: "HC_SCOPE")
        process.environment = environment
        process.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.dialogProcess = nil
                self.dialogOpen = false
                if self.floatingVisible {
                    self.panel.orderFrontRegardless()
                    self.applyPetState(working: self.petWorking, blocked: self.petBlocked, force: true)
                }
            }
        }
        do {
            try process.run()
            dialogProcess = process
            dialogOpen = true
            panel.orderOut(nil)
        } catch {
            panel.orderFrontRegardless()
        }
    }

    private func petKeyframe(_ keyPath: String, values: [CGFloat], duration: CFTimeInterval, repeatCount: Float = .infinity) -> CAKeyframeAnimation {
        let animation = CAKeyframeAnimation(keyPath: keyPath)
        animation.values = values
        animation.duration = duration
        animation.repeatCount = repeatCount
        animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        return animation
    }

    private func petGroup(_ animations: [CAAnimation], duration: CFTimeInterval, repeatCount: Float = .infinity) -> CAAnimationGroup {
        let group = CAAnimationGroup()
        group.animations = animations
        group.duration = duration
        group.repeatCount = repeatCount
        return group
    }

    private func stopPetTimers() {
        petFrameTimer?.invalidate()
        petFrameTimer = nil
        petBlinkWorkItem?.cancel()
        petBlinkWorkItem = nil
    }

    private func bobAnimation() -> CAAnimation {
        petGroup([petKeyframe("transform.translation.y", values: [0, -3, 0], duration: 1.7)], duration: 1.7)
    }

    private func schedulePetBlink() {
        petBlinkWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            guard self.petState == "idle", !self.petDragging else {
                self.schedulePetBlink()
                return
            }
            self.petView.setFrameImage("blink")
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                guard let self = self else { return }
                if self.petState == "idle" && !self.petDragging {
                    self.petView.setFrameImage("idle")
                    self.petView.playAnimation(self.bobAnimation())
                }
            }
            self.schedulePetBlink()
        }
        petBlinkWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Double.random(in: 2.6...5.2), execute: work)
    }

    private func applyPetState(working: Bool, blocked: Bool, force: Bool = false) {
        petWorking = working
        petBlocked = blocked
        if petDragging && !force { return }
        let next = working ? "working" : blocked ? "blocked" : "idle"
        if !force && next == petState { return }
        petState = next
        stopPetTimers()
        petCelebrateWorkItem?.cancel()
        petCelebrateWorkItem = nil
        switch next {
        case "working":
            var index = 0
            petView.setFrameImage(pointFrames[0])
            petView.playAnimation(petGroup([
                petKeyframe("transform.translation.y", values: [0, -4, 0], duration: 0.95),
                petKeyframe("transform.rotation.z", values: [-0.026, 0.026, -0.026], duration: 0.95),
            ], duration: 0.95))
            let timer = Timer(timeInterval: 0.6, repeats: true) { [weak self] _ in
                guard let self = self, !self.petDragging else { return }
                index = (index + 1) % self.pointFrames.count
                self.petView.setFrameImage(self.pointFrames[index])
            }
            RunLoop.main.add(timer, forMode: .common)
            petFrameTimer = timer
        case "blocked":
            petView.setFrameImage("react")
            petView.playAnimation(petGroup([
                petKeyframe("transform.rotation.z", values: [-0.087, 0.087, -0.087], duration: 0.8),
            ], duration: 0.8))
        default:
            petView.setFrameImage("idle")
            petView.playAnimation(bobAnimation())
            schedulePetBlink()
        }
    }

    private func petCelebrate() {
        guard !dialogOpen, !petDragging else { return }
        stopPetTimers()
        petCelebrateWorkItem?.cancel()
        petState = "celebrate"
        petView.setFrameImage("react")
        petView.playAnimation(petGroup([
            petKeyframe("transform.translation.y", values: [0, -12, 0], duration: 0.45, repeatCount: 2),
        ], duration: 0.45, repeatCount: 2))
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            if self.petState == "celebrate" {
                self.applyPetState(working: self.petWorking, blocked: self.petBlocked, force: true)
            }
        }
        petCelebrateWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.95, execute: work)
    }

    private static func stripMarkdown(_ text: String) -> String {
        var value = text
        value = value.replacingOccurrences(of: "```[\\s\\S]*?```", with: " ", options: .regularExpression)
        value = value.replacingOccurrences(of: "`([^`]*)`", with: "$1", options: .regularExpression)
        value = value.replacingOccurrences(of: "\\[([^\\]]+)\\]\\([^)]+\\)", with: "$1", options: .regularExpression)
        value = value.replacingOccurrences(of: "[*_#>~]", with: "", options: .regularExpression)
        value = value.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        return value.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func trimChars(_ text: String, _ max: Int) -> String {
        let chars = Array(text)
        if chars.count <= max { return text }
        return String(chars.prefix(max - 1)) + "…"
    }

    private func fetchTaskTextAndPopup(spaceId: String, name: String) {
        guard let snapshot = lastState, let space = snapshot.spaces.first(where: { $0.id == spaceId }) else {
            showDonePopup(text: "\(Self.trimChars(name, 14)) 完成")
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
            DispatchQueue.main.async {
                let nameTrim = Self.trimChars(name, 14)
                let taskTrim = Self.trimChars(Self.stripMarkdown(text), 10)
                let display = taskTrim.isEmpty ? "\(nameTrim) 完成" : "\(nameTrim) · \(taskTrim)"
                self.showDonePopup(text: display)
            }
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

    private func donePopupLayout(text: String) -> (frame: NSRect, tailX: CGFloat, popSide: String) {
        let font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
        let textWidth = ceil((text as NSString).size(withAttributes: [.font: font]).width)
        let width = min(max(textWidth + 24, 48), 300)
        let size = NSSize(width: width, height: 34)
        let pet = panel.frame
        let screen = NSScreen.screens.first(where: { $0.frame.intersects(pet) })
            ?? panel.screen
            ?? NSScreen.main
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        // 以桌宠中心为起点检测左右可用空间，气泡向空间更大的一侧展开。
        let roomLeft = pet.midX - (visible.minX + 4)
        let roomRight = (visible.maxX - 4) - pet.midX
        let fitsLeft = roomLeft >= size.width
        let fitsRight = roomRight >= size.width
        let preferLeft = fitsLeft && (!fitsRight || roomLeft > roomRight)
        // 尾巴中心夹在距边 12px 处，气泡多伸出 12px 让尾巴正对桌宠中心。
        let tailInset: CGFloat = 12
        var x = preferLeft ? pet.midX - size.width + tailInset : pet.midX - tailInset
        x = max(visible.minX + 4, min(x, visible.maxX - size.width - 4))
        // 桌宠图像在 128 窗口内居中差 4px、图内透明边约 1.4px，气泡下移让三角尖端贴住头顶。
        var y = pet.maxY - 6
        y = min(y, visible.maxY - size.height - 4)
        let tailX = pet.midX - x
        return (NSRect(x: x, y: y, width: size.width, height: size.height), tailX, preferLeft ? "left" : "right")
    }

    private func repositionDonePopup() {
        guard let popupPanel = popupPanel, popupPanel.isVisible,
              let popupView = popupView else { return }
        let layout = donePopupLayout(text: popupView.text)
        popupView.tailX = layout.tailX
        popupView.popSide = layout.popSide
        popupPanel.setFrame(layout.frame, display: true)
    }

    private func showDonePopup(text: String) {
        guard !dialogOpen, floatingVisible else { return }
        let layout = donePopupLayout(text: text)
        popupHideWorkItem?.cancel()
        popupPanel.alphaValue = 1
        popupView.text = text
        popupView.tailX = layout.tailX
        popupView.popSide = layout.popSide
        popupPanel.setFrame(layout.frame, display: true)
        popupView.needsDisplay = true
        popupPanel.orderFrontRegardless()
        let work = DispatchWorkItem { [weak self] in self?.fadeOutPopup() }
        popupHideWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 19.65, execute: work)
    }
}

@main
struct PetMain {
    static func main() {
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
        let app = NSApplication.shared
        let delegate = PetAppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        app.run()
    }
}
