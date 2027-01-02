import Foundation
import AppKit

func appResourcesURL() -> URL? {
    let exe = URL(fileURLWithPath: CommandLine.arguments[0])
    let candidate = exe.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Resources")
    if FileManager.default.fileExists(atPath: candidate.appendingPathComponent("ui.html").path) {
        return candidate
    }
    return Bundle.main.resourceURL
}

// 对话框开着时，桌宠直接读对话框刚取到的状态，两个进程不用各自每秒去问一遍。
enum StateSharing {
    private struct Entry: Codable { let at: Date; let snapshot: StateSnapshot }
    private static var url: URL { FileManager.default.temporaryDirectory.appendingPathComponent("herdrfloat-state.json") }

    static func write(_ snapshot: StateSnapshot) {
        guard let data = try? JSONEncoder().encode(Entry(at: Date(), snapshot: snapshot)) else { return }
        try? data.write(to: url, options: .atomic)
    }

    // 超过 maxAge 秒的算过期（对话框已经关了），返回 nil 让调用方自己去取。
    static func read(maxAge: TimeInterval) -> StateSnapshot? {
        guard let data = try? Data(contentsOf: url),
              let entry = try? JSONDecoder().decode(Entry.self, from: data),
              Date().timeIntervalSince(entry.at) < maxAge else { return nil }
        return entry.snapshot
    }
}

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
    // 两路输出同时读：先读完一路再读另一路时，对方把另一路写满管道就会互相等到超时。
    var out = Data()
    var err = Data()
    let group = DispatchGroup()
    group.enter()
    DispatchQueue.global().async { out = outPipe.fileHandleForReading.readDataToEndOfFile(); group.leave() }
    group.enter()
    DispatchQueue.global().async { err = errPipe.fileHandleForReading.readDataToEndOfFile(); group.leave() }
    if group.wait(timeout: .now() + timeout) == .timedOut {
        process.terminate()
        if group.wait(timeout: .now() + 2) == .timedOut, process.isRunning {
            kill(process.processIdentifier, SIGKILL)
        }
        _ = group.wait(timeout: .now() + 2)
    }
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

    private var sharedCache: (stamp: String, object: [String: Any])?

    // shared.json 每秒读一次，按 mtime/size 缓存解析结果，文件不变就不重新解析。
    private func sharedJSON() -> [String: Any] {
        let appHome: URL
        if let custom = ProcessInfo.processInfo.environment["HERDR_APP_HOME"], !custom.isEmpty {
            appHome = URL(fileURLWithPath: custom)
        } else {
            appHome = home.appendingPathComponent(".config/herdr-app")
        }
        let shared = appHome.appendingPathComponent("shared.json")
        let attrs = try? shared.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
        let stamp = "\(attrs?.contentModificationDate?.timeIntervalSince1970 ?? 0)|\(attrs?.fileSize ?? 0)"
        if let cached = sharedCache, cached.stamp == stamp { return cached.object }
        guard let data = try? Data(contentsOf: shared),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return sharedCache?.object ?? [:]
        }
        sharedCache = (stamp, object)
        return object
    }

    func loadFloatingVisible() -> Bool {
        (sharedJSON()["herdrfloat.visible"] as? Bool) ?? true
    }

    func loadFloatingResetAt() -> Double {
        guard let value = sharedJSON()["herdrfloat.resetAt"] as? NSNumber else { return 0 }
        return value.doubleValue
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
    private var remoteSigCache: [String: (sig: String, path: String)] = [:]
    private var localCache: [String: LocalCacheEntry] = [:]
    private var modelsCache: [String: [ModelOptionDTO]] = [:]
    private var settingsCache: [String: [String: Any]] = [:]
    private var todoLocalCache: [String: (stamp: String, todo: TodoDTO)] = [:]
    private var todoRemoteCache: [String: (fingerprint: String, todo: TodoDTO, at: Date)] = [:]
    private var hcLsCache: (at: Date, parsed: (cwds: [String: String], machines: [String: String], workingCount: Int))?
    private var cwdCache: [String: (at: Date, cwd: String)] = [:]
    private var parserScriptCache: String?
    private var spaceIconsCache: (at: Date, icons: [String: String])?

    // 与主界面同一套工作区图标：读 ~/.config/herdr-app/shared.json 的 space.icons，
    // material 图标来自 mods/files-mine/icons，其余来自 mods/abs/icons。
    private func loadSpaceIcons() -> [String: String] {
        if let cached = spaceIconsCache, Date().timeIntervalSince(cached.at) < 5 { return cached.icons }
        var icons: [String: String] = [:]
        let appHome = home.appendingPathComponent(".config/herdr-app")
        func svgFor(_ value: String) -> String? {
            let url: URL
            if value.hasPrefix("material/") {
                url = appHome.appendingPathComponent("mods/files-mine/icons/" + String(value.dropFirst("material/".count)))
            } else {
                url = appHome.appendingPathComponent("mods/abs/icons/" + value + ".svg")
            }
            if let svg = try? String(contentsOf: url, encoding: .utf8), !svg.isEmpty { return svg }
            return nil
        }
        var map: [String: String] = [:]
        if let data = try? Data(contentsOf: appHome.appendingPathComponent("shared.json")),
           let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let saved = root["space.icons"] as? [String: String] {
            map = saved
        }
        for (id, value) in map {
            if let svg = svgFor(value) { icons[id] = svg }
        }
        spaceIconsCache = (Date(), icons)
        return icons
    }

    private func autoSpaceIconSvg(_ id: String) -> String? {
        let names = ["folder", "folder-open", "folder-tree", "folder-plus", "square-terminal", "terminal",
                     "code-xml", "file-text", "files", "file-diff", "git-branch", "git-fork", "git-compare",
                     "git-commit-horizontal", "book-open", "board", "archive", "layers", "list-filter", "log",
                     "sessions", "index", "square", "square-pen", "clock", "monitor", "server", "laptop",
                     "circle-check", "pin"]
        var h: UInt32 = 0
        for ch in id.unicodeScalars { h = (h &* 31 &+ ch.value) }
        let name = names[Int(h % UInt32(names.count))]
        let url = home.appendingPathComponent(".config/herdr-app/mods/abs/icons/" + name + ".svg")
        if let svg = try? String(contentsOf: url, encoding: .utf8), !svg.isEmpty { return svg }
        return nil
    }

    private func capCache<T>(_ cache: inout [String: T], max: Int) {
        guard cache.count > max else { return }
        for key in cache.keys.prefix(cache.count - max) { cache.removeValue(forKey: key) }
    }

    private func remoteParserScript() -> String {
        if let cached = parserScriptCache { return cached }
        if let url = appResourcesURL()?.appendingPathComponent("parse_session.js"),
           let text = try? String(contentsOf: url, encoding: .utf8) {
            parserScriptCache = text
            return text
        }
        return ""
    }

    func loadState() -> StateSnapshot {
        // hc ls 结果（终端目录/机器连接）变化慢，3 秒内复用，省掉每秒一次子进程。
        let hcParsed: (cwds: [String: String], machines: [String: String], workingCount: Int)
        var hcFailed = false
        if let cached = hcLsCache, Date().timeIntervalSince(cached.at) < 3 {
            hcParsed = cached.parsed
        } else {
            let hcResult = runProcess(hc, ["ls", "--json"])
            hcFailed = hcResult.code != 0
            hcParsed = Logic.parseHcLs(hcResult.out)
            hcLsCache = (Date(), hcParsed)
        }

        let herdrResult = runProcess(herdrApp, ["ls"])
        var spaces: [SpaceDTO] = []
        var workingCount = hcParsed.workingCount
        var error: String?

        if herdrResult.code == 0 {
            do {
                let parsed = try Logic.parseHerdrLs(herdrResult.out)
                let icons = loadSpaceIcons()
                spaces = parsed.spaces.map { sp in
                    SpaceDTO(id: sp.id, name: sp.name, machine: sp.machine, folder: sp.folder, active: sp.active,
                             agents: sp.agents, terminal: sp.terminal, status: sp.status,
                             iconSvg: icons[sp.id] ?? autoSpaceIconSvg(sp.id))
                }
                workingCount = parsed.workingCount
            } catch let err {
                error = "读不到 Herdr 状态：\(err.localizedDescription)"
            }
        } else {
            let raw = herdrResult.out.isEmpty ? herdrResult.err : herdrResult.out
            let message = firstLine(String(decoding: raw, as: UTF8.self))
            error = message.isEmpty ? "读不到 Herdr 窗口" : "读不到 Herdr 窗口：\(message)"
        }
        if hcFailed && error == nil {
            error = "读不到终端目录（hc ls 失败）"
        }
        return StateSnapshot(spaces: spaces, machines: hcParsed.machines, cwds: hcParsed.cwds,
                             working: workingCount > 0, workingCount: workingCount, error: error)
    }

    private func foregroundCwd(terminal: String, fallback: String) -> String {
        if let cached = cwdCache[terminal], Date().timeIntervalSince(cached.at) < 5 {
            return cached.cwd
        }
        let result = runProcess(hc, ["get", terminal, "--json"], timeout: 8)
        guard result.code == 0,
              let object = try? JSONSerialization.jsonObject(with: result.out) as? [String: Any],
              let foreground = object["foreground"] as? [String: Any],
              let cwd = foreground["cwd"] as? String, !cwd.isEmpty else {
            return fallback
        }
        cwdCache[terminal] = (Date(), cwd)
        return cwd
    }

    private func modelsFor(machine: String?) -> [ModelOptionDTO] {
        let key = (machine?.isEmpty ?? true) ? "local" : (machine ?? "local")
        if let cached = modelsCache[key] { return cached }
        var data: Data?
        if key == "local" {
            data = try? Data(contentsOf: home.appendingPathComponent(".pi/agent/models.json"))
        } else {
            let result = runProcess(hc, ["exec", "--on", key, "cat ~/.pi/agent/models.json"], timeout: 8)
            if result.code == 0 { data = result.out }
        }
        let options = data.map { Logic.parseModelOptions($0) } ?? []
        modelsCache[key] = options
        return options
    }

    // 往上找三层 .brain/todo.md；本地按修改时间缓存，远程随会话指纹刷新。
    private func loadTodo(cwd: String, machine: String?, fingerprint: String) -> TodoDTO {
        let trimmed = cwd.hasSuffix("/") && cwd.count > 1 ? String(cwd.dropLast()) : cwd
        guard !trimmed.isEmpty else { return TodoDTO(file: "", items: [], doneCount: 0, error: nil) }
        if let machine = machine, !machine.isEmpty {
            let key = "\(machine)|\(trimmed)"
            if let cached = todoRemoteCache[key] {
                if cached.fingerprint == fingerprint { return cached.todo }
                // 远程取 todo 走 ssh，8 秒内不重复跑。
                if Date().timeIntervalSince(cached.at) < 8 { return cached.todo }
            }
            let script = "d=\(shellQuote(trimmed)); for i in 1 2 3; do f=\"$d/.brain/todo.md\"; "
                + "if [ -f \"$f\" ]; then echo \"FILE $f\"; cat \"$f\"; exit 0; fi; d=$(dirname \"$d\"); done; echo NOFILE"
            let result = runProcess(hc, ["exec", "--on", machine, script], timeout: 8)
            guard result.code == 0 else { return TodoDTO(file: "", items: [], doneCount: 0, error: nil) }
            let output = String(decoding: result.out, as: UTF8.self)
            guard output.hasPrefix("FILE ") else { return TodoDTO(file: "", items: [], doneCount: 0, error: nil) }
            let lines = output.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
            let path = String(lines[0].dropFirst(5))
            let body = lines.count > 1 ? String(lines[1]) : ""
            let items = Logic.parseTodo(body)
            let todo = TodoDTO(file: path, items: items, doneCount: items.filter { $0.state == "done" }.count, error: nil)
            todoRemoteCache[key] = (fingerprint, todo, Date())
            return todo
        }
        var dir = URL(fileURLWithPath: trimmed)
        for _ in 0..<3 {
            let candidate = dir.appendingPathComponent(".brain/todo.md")
            if FileManager.default.fileExists(atPath: candidate.path) {
                let attrs = try? candidate.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
                let stamp = "\(attrs?.contentModificationDate?.timeIntervalSince1970 ?? 0)|\(attrs?.fileSize ?? 0)"
                if let cached = todoLocalCache[candidate.path], cached.stamp == stamp { return cached.todo }
                let body = (try? String(contentsOf: candidate, encoding: .utf8)) ?? ""
                let items = Logic.parseTodo(body)
                let todo = TodoDTO(file: candidate.path, items: items, doneCount: items.filter { $0.state == "done" }.count, error: nil)
                todoLocalCache[candidate.path] = (stamp, todo)
                return todo
            }
            let parent = dir.deletingLastPathComponent()
            if parent.path == dir.path { break }
            dir = parent
        }
        return TodoDTO(file: "", items: [], doneCount: 0, error: nil)
    }

    // 没有 pi 的工作区：默认展示模型列表和默认选择（piet 设置里的 default*，没有就取第一个模型）。
    func loadStartInfo(machine: String?) -> (models: [ModelOptionDTO], model: String?, provider: String?, thinking: String?) {
        let models = modelsFor(machine: machine)
        var settings: [String: Any] = [:]
        if let machine = machine, !machine.isEmpty {
            let key = "settings|\(machine)"
            if let cached = settingsCache[key] { settings = cached }
            else {
                let result = runProcess(hc, ["exec", "--on", machine, "cat ~/.pi/agent/settings.json"], timeout: 8)
                if result.code == 0,
                   let obj = try? JSONSerialization.jsonObject(with: result.out) as? [String: Any] {
                    settings = obj
                    settingsCache[key] = obj
                }
            }
        } else {
            let key = "settings|local"
            if let cached = settingsCache[key] { settings = cached }
            else if let data = try? Data(contentsOf: home.appendingPathComponent(".pi/agent/settings.json")),
                    let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                settings = obj
                settingsCache[key] = obj
            }
        }
        var provider = settings["defaultProvider"] as? String
        var model = settings["defaultModel"] as? String
        var thinking = settings["defaultThinkingLevel"] as? String
        var matched: ModelOptionDTO?
        if let m = model, !m.isEmpty {
            matched = models.first(where: { $0.id == m && (provider?.isEmpty ?? true || $0.provider == provider) })
                ?? models.first(where: { $0.id == m })
        }
        if matched == nil { matched = models.first }
        if let matched = matched {
            model = matched.id
            provider = matched.provider
            if thinking == nil || !matched.levels.contains(thinking!) {
                thinking = matched.levels.contains("high") ? "high" : matched.levels.first
            }
        }
        return (models, model, provider, thinking)
    }

    // ── 流式：读 pi 扩展写到会话旁边的 <session>.live 事件流 ──
    private struct LiveStreamState {
        var offset: UInt64 = 0
        var startedAt: Int = 0
        var active: Bool = false
        var text: String = ""
        var thinking: String = ""
        var toolOrder: [String] = []
        var tools: [String: ToolCallDTO] = [:]
    }
    private var liveStreamStates: [String: LiveStreamState] = [:]
    private var liveSessionPaths: [String: (at: Date, url: URL)] = [:]

    private func latestLocalSessionFile(slug: String) -> URL? {
        let dir = home.appendingPathComponent(".pi/agent/sessions").appendingPathComponent(slug)
        let keys: [URLResourceKey] = [.contentModificationDateKey]
        let files = ((try? FileManager.default.contentsOfDirectory(
            at: dir, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])) ?? [])
            .filter { $0.pathExtension == "jsonl" }
        return files.max(by: { lhs, rhs in
            let ld = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let rd = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return ld < rd
        })
    }

    private func applyStreamEvent(_ obj: [String: Any], to state: inout LiveStreamState) {
        let t = obj["t"] as? String ?? ""
        let eventTs = (obj["ts"] as? NSNumber)?.intValue ?? 0
        if state.startedAt == 0, eventTs > 0 { state.startedAt = eventTs }
        switch t {
        case "msg_start":
            state.startedAt = eventTs > 0 ? eventTs : Int(Date().timeIntervalSince1970 * 1000)
            state.active = true
            state.text = ""; state.thinking = ""; state.toolOrder = []; state.tools = [:]
        case "delta":
            state.active = true
            let kind = obj["k"] as? String ?? ""
            let delta = obj["d"] as? String ?? ""
            if kind == "thinking" {
                state.thinking += delta
                if state.thinking.count > 12000 { state.thinking = String(state.thinking.suffix(12000)) }
            } else if kind == "text" {
                state.text += delta
                if state.text.count > 40000 { state.text = String(state.text.suffix(40000)) }
            }
        case "tool":
            let phase = obj["ph"] as? String ?? ""
            let id = obj["id"] as? String ?? ""
            if phase == "start" {
                state.active = true
                let name = obj["name"] as? String ?? "tool"
                let args = obj["args"] as? [String: Any]
                let tool = ToolCallDTO(id: id, name: name, summary: Logic.toolSummary(args),
                                       state: "pending", detail: Logic.toolDetail(args), output: "", image: nil)
                if !state.toolOrder.contains(id) { state.toolOrder.append(id) }
                state.tools[id] = tool
            } else if phase == "end", let cur = state.tools[id] {
                let err = (obj["err"] as? Bool) ?? false
                state.tools[id] = ToolCallDTO(id: cur.id, name: cur.name, summary: cur.summary,
                                              state: err ? "error" : "done", detail: cur.detail, output: cur.output, image: cur.image)
                state.active = state.toolOrder.contains { state.tools[$0]?.state == "pending" }
            }
        case "tool_out":
            let id = obj["id"] as? String ?? ""
            if let cur = state.tools[id], let out = obj["out"] as? String {
                state.active = true
                state.tools[id] = ToolCallDTO(id: cur.id, name: cur.name, summary: cur.summary,
                                              state: cur.state, detail: cur.detail, output: Logic.clip(out, 2500), image: cur.image)
            }
        case "agent":
            if (obj["ph"] as? String) == "settled" {
                state.text = ""; state.thinking = ""; state.toolOrder = []; state.tools = [:]
                state.startedAt = 0
                state.active = false
            }
        default:
            break
        }
    }

    // 旧版扩展可能把 .live 一直追加到数 MB；新打开时只从最后一条 msg_start 开始读，避免卡住实时显示。
    private func initialLiveOffset(path: String, size: UInt64) -> UInt64 {
        let tailBytes: UInt64 = 262_144
        guard size > tailBytes,
              let fh = try? FileHandle(forReadingFrom: URL(fileURLWithPath: path)) else { return 0 }
        defer { try? fh.close() }
        let base = size - tailBytes
        try? fh.seek(toOffset: base)
        let data = fh.readDataToEndOfFile()
        let marker = Data("\"t\":\"msg_start\"".utf8)
        if let range = data.range(of: marker, options: .backwards) {
            let before = data.subdata(in: data.startIndex..<range.lowerBound)
            if let nl = before.lastIndex(of: 0x0A) {
                return base + UInt64(before.distance(from: before.startIndex, to: nl) + 1)
            }
            return base
        }
        if let nl = data.firstIndex(of: 0x0A) {
            return base + UInt64(data.distance(from: data.startIndex, to: nl) + 1)
        }
        return base
    }

    private var remoteLiveStates: [String: (path: String, offset: UInt64, state: LiveStreamState)] = [:]

    // 远程工作区实时流：与本地同样读 <session>.live，按字节偏移增量拉取，只拉新事件。
    func loadRemoteLiveStream(cwd: String, machine: String) -> ChatMessageDTO? {
        guard !cwd.isEmpty, !machine.isEmpty else { return nil }
        let key = "\(machine)|\(cwd)"
        let prev = remoteLiveStates[key]
        let offset = prev?.offset ?? 0
        let slug = Logic.piSlug(forCwd: cwd)
        let command = "d=\"$HOME/.pi/agent/sessions/\"\(shellQuote(slug)); "
            + "f=$(ls -t \"$d\"/*.jsonl 2>/dev/null | head -1); [ -z \"$f\" ] && exit 0; "
            + "l=\"$f.live\"; [ -f \"$l\" ] || exit 0; "
            + "s=$(stat -c %s \"$l\" 2>/dev/null || stat -f %z \"$l\" 2>/dev/null); [ -z \"$s\" ] && exit 0; "
            + "off=\(offset); st=$off; "
            + "if [ \"$s\" -lt \"$off\" ]; then st=0; fi; "
            + "if [ \"$off\" -eq 0 ] && [ \"$s\" -gt 262144 ]; then st=$((s-262144)); fi; "
            + "echo \"LIVE $st $s $f\"; tail -c +$((st+1)) \"$l\""
        let result = runProcess(hc, ["exec", "--on", machine, command], timeout: 8)
        if result.code != 0 { return nil }
        let out = result.out
        guard let nl = out.firstIndex(of: 0x0A) else { return nil }
        let header = String(decoding: out[out.startIndex..<nl], as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        guard header.hasPrefix("LIVE ") else { return nil }
        let fields = header.split(separator: " ")
        guard fields.count >= 4, let start = UInt64(fields[1]), let size = UInt64(fields[2]) else { return nil }
        let path = fields[3...].joined(separator: " ")
        let payload = out[out.index(after: nl)...]
        var state = prev?.state ?? LiveStreamState()
        if let prev = prev, (size < prev.offset || prev.path != path) { state = LiveStreamState() }
        var effectiveStart = start
        var data = Data(payload)
        if start > 0 && offset == 0 {
            if let firstNL = data.firstIndex(of: 0x0A) {
                let skip = data.distance(from: data.startIndex, to: firstNL) + 1
                data = data.subdata(in: data.index(after: firstNL)..<data.endIndex)
                effectiveStart = start + UInt64(skip)
            }
        }
        var newOffset = effectiveStart
        if let lastNL = data.lastIndex(of: 0x0A) {
            let complete = data.subdata(in: data.startIndex..<data.index(after: lastNL))
            newOffset = effectiveStart + UInt64(complete.count)
            for line in complete.split(separator: UInt8(ascii: "\n")) where !line.isEmpty {
                guard let obj = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any] else { continue }
                applyStreamEvent(obj, to: &state)
            }
        }
        if state.startedAt == 0, newOffset > 0 { state.startedAt = Int(Date().timeIntervalSince1970 * 1000) }
        state.offset = newOffset
        remoteLiveStates[key] = (path, newOffset, state)
        if remoteLiveStates.count > 8 { remoteLiveStates.removeAll(keepingCapacity: true) }
        guard state.active, !state.text.isEmpty || !state.thinking.isEmpty || !state.toolOrder.isEmpty else { return nil }
        var blocks: [ChatBlockDTO] = []
        let think = Logic.clipTail(state.thinking, 3500)
        if !think.isEmpty { blocks.append(ChatBlockDTO(type: "thinking", text: think, tool: nil)) }
        let text = Logic.clipTail(state.text, 12000)
        if !text.isEmpty { blocks.append(ChatBlockDTO(type: "text", text: text, tool: nil)) }
        for id in state.toolOrder { if let tool = state.tools[id] { blocks.append(ChatBlockDTO(type: "tool", text: nil, tool: tool)) } }
        guard !blocks.isEmpty else { return nil }
        return ChatMessageDTO(id: "live-stream", role: "assistant", text: text, blocks: blocks,
                              ts: state.startedAt > 0 ? state.startedAt : Int(Date().timeIntervalSince1970 * 1000), kind: nil)
    }

    func loadLiveStream(terminal: String, cwd: String) -> ChatMessageDTO? {
        let effectiveCwd = foregroundCwd(terminal: terminal, fallback: cwd)
        let slug = Logic.piSlug(forCwd: effectiveCwd)
        let latest: URL
        if let cached = liveSessionPaths[slug], Date().timeIntervalSince(cached.at) < 2 {
            latest = cached.url
        } else if let found = latestLocalSessionFile(slug: slug) {
            liveSessionPaths[slug] = (Date(), found)
            capCache(&liveSessionPaths, max: 24)
            latest = found
        } else {
            return nil
        }
        let path = latest.path + ".live"
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: path),
              let size = attrs[.size] as? UInt64 else {
            liveStreamStates[path] = nil
            return nil
        }
        var state: LiveStreamState
        var offset: UInt64
        if let existing = liveStreamStates[path], size >= existing.offset {
            state = existing
            offset = existing.offset
        } else if liveStreamStates[path] != nil {
            state = LiveStreamState()
            offset = 0
        } else {
            state = LiveStreamState()
            offset = initialLiveOffset(path: path, size: size)
        }
        if size > offset, let fh = try? FileHandle(forReadingFrom: URL(fileURLWithPath: path)) {
            try? fh.seek(toOffset: offset)
            let data = fh.readDataToEndOfFile()
            try? fh.close()
            if let lastNL = data.lastIndex(of: 0x0A) {
                let complete = data.subdata(in: data.startIndex..<data.index(after: lastNL))
                offset += UInt64(complete.count)
                state.offset = offset
                for line in complete.split(separator: UInt8(ascii: "\n")) where !line.isEmpty {
                    guard let obj = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any] else { continue }
                    applyStreamEvent(obj, to: &state)
                }
            }
        }
        if state.offset == 0 { state.offset = offset }
        liveStreamStates[path] = state
        if liveStreamStates.count > 8 {
            for key in Array(liveStreamStates.keys) where key != path && liveStreamStates.count > 8 {
                liveStreamStates.removeValue(forKey: key)
            }
        }
        guard state.active, !state.text.isEmpty || !state.thinking.isEmpty || !state.toolOrder.isEmpty else { return nil }
        var blocks: [ChatBlockDTO] = []
        let think = Logic.clipTail(state.thinking, 3500)
        if !think.isEmpty { blocks.append(ChatBlockDTO(type: "thinking", text: think, tool: nil)) }
        let text = Logic.clipTail(state.text, 12000)
        if !text.isEmpty { blocks.append(ChatBlockDTO(type: "text", text: text, tool: nil)) }
        for id in state.toolOrder {
            if let tool = state.tools[id] { blocks.append(ChatBlockDTO(type: "tool", text: nil, tool: tool)) }
        }
        guard !blocks.isEmpty else { return nil }
        return ChatMessageDTO(id: "live-stream", role: "assistant", text: text, blocks: blocks,
                              ts: state.startedAt > 0 ? state.startedAt : Int(Date().timeIntervalSince1970 * 1000), kind: nil)
    }

    private var filesCache: [String: (at: Date, files: [String])] = [:]

    // @ 补全用的文件清单：优先 git ls-files（respect .gitignore），没有 git 就浅层枚举。
    func listFiles(cwd: String, machine: String?) -> [String] {
        let trimmed = cwd.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let base = cwd.hasPrefix("/") ? "/" + trimmed : trimmed
        guard !base.isEmpty else { return [] }
        let key = "\(machine ?? "")|\(base)"
        if let cached = filesCache[key], Date().timeIntervalSince(cached.at) < 8 { return cached.files }
        var files: [String] = []
        if let machine = machine, !machine.isEmpty {
            let script = "cd \(shellQuote(base)) 2>/dev/null && git ls-files -co --exclude-standard 2>/dev/null | head -800"
            let r = runProcess(hc, ["exec", "--on", machine, script], timeout: 8)
            if r.code == 0 {
                files = String(decoding: r.out, as: UTF8.self).split(separator: "\n").map(String.init)
            }
        } else {
            let r = runProcess("/usr/bin/git", ["-C", base, "ls-files", "-co", "--exclude-standard"], timeout: 6)
            if r.code == 0 {
                files = String(decoding: r.out, as: UTF8.self).split(separator: "\n").map(String.init)
            }
            if files.isEmpty, let en = FileManager.default.enumerator(
                at: URL(fileURLWithPath: base),
                includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles, .skipsPackageDescendants]) {
                var count = 0
                let baseSlash = base.hasSuffix("/") ? base : base + "/"
                for case let url as URL in en {
                    let path = url.path
                    let rel = path.hasPrefix(baseSlash) ? String(path.dropFirst(baseSlash.count)) : path
                    let parts = rel.split(separator: "/")
                    if parts.contains("node_modules") || parts.contains(".git") || parts.count > 3 {
                        if url.hasDirectoryPath { en.skipDescendants() }
                        continue
                    }
                    files.append(rel)
                    count += 1
                    if count >= 800 { break }
                }
            }
        }
        files = Array(files.prefix(2000))
        filesCache[key] = (Date(), files)
        return files
    }

    private func chatDTO(spaceId: String, terminal: String, status: String?, session: PiSessionDTO, machine: String?) -> ChatDTO {
        ChatDTO(spaceId: spaceId, terminal: terminal, status: status,
                messages: session.messages, questionnaires: session.questionnaires, error: nil,
                model: session.model, modelProvider: session.modelProvider, thinking: session.thinking,
                models: modelsFor(machine: machine), hasEarlier: session.hasEarlier,
                contextTokens: session.contextTokens)
    }

    func loadChat(spaceId: String, terminal: String, cwd: String, machine: String?, status: String?,
                  before: String? = nil) -> ChatDTO {
        let effectiveCwd = foregroundCwd(terminal: terminal, fallback: cwd)
        let slug = Logic.piSlug(forCwd: effectiveCwd)
        var dto: ChatDTO
        if let machine = machine, !machine.isEmpty {
            dto = loadRemoteChat(spaceId: spaceId, terminal: terminal, slug: slug,
                                 machine: machine, status: status, before: before)
        } else {
            dto = loadLocalChat(spaceId: spaceId, terminal: terminal, slug: slug, status: status, before: before)
        }
        let fingerprint = dto.messages.suffix(2).map { "\($0.id)|\($0.ts)" }.joined(separator: ",")
        // 会话文件不存在或为空（pi 已结束/空闲、或从未写过 model/thinking 变更事件）时，
        // 模型/思考强度取不到，用该机器自己的默认模型列表兜底，避免按钮显示空。
        if dto.model == nil || dto.thinking == nil || dto.models.isEmpty {
            let info = loadStartInfo(machine: machine)
            if dto.model == nil { dto.model = info.model; dto.modelProvider = info.provider }
            if dto.thinking == nil { dto.thinking = info.thinking }
            if dto.models.isEmpty { dto.models = info.models }
        }
        dto.todo = loadTodo(cwd: effectiveCwd, machine: machine, fingerprint: fingerprint)
        return dto
    }

    private struct LocalMeta {
        var model: String?
        var provider: String?
        var thinking: String?
    }
    private var localMetaCache: [String: LocalMeta] = [:]

    // model_change / thinking_level_change 通常在会话开头，尾部解析看不到；只扫文件头部 64KB 里的这两类小行并缓存。
    private func scanLocalMeta(slug: String, url: URL) -> LocalMeta {
        if let cached = localMetaCache[url.path] { return cached }
        var meta = LocalMeta()
        guard let fh = try? FileHandle(forReadingFrom: url) else { return meta }
        let data = fh.readData(ofLength: 65536)
        try? fh.close()
        let parsed = Logic.parseHeadMeta(data)
        meta.model = parsed.model
        meta.provider = parsed.provider
        meta.thinking = parsed.thinking
        localMetaCache[url.path] = meta
        return meta
    }

    private func applyLocalMeta(_ session: inout PiSessionDTO, meta: LocalMeta) {
        if session.model == nil { session.model = meta.model }
        if session.modelProvider == nil { session.modelProvider = meta.provider }
        if session.thinking == nil { session.thinking = meta.thinking }
    }

    private struct LocalLite {
        let path: String
        var startOffset: Int
        var endOffset: Int
        var entries: [PiEntryLite]
        var trimmed: Bool = false
    }
    private var localLiteCache: [String: LocalLite] = [:]

    // 读文件尾部若干行（不够就往前扩），返回数据与字节区间。
    private func tailRange(of url: URL, wantLines: Int) -> (data: Data, startOffset: Int, endOffset: Int)? {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? Int, size > 0 else { return nil }
        var bytes = min(size, 1_500_000)
        while true {
            let start = max(0, size - bytes)
            guard let fh = try? FileHandle(forReadingFrom: url) else { return nil }
            defer { try? fh.close() }
            try? fh.seek(toOffset: UInt64(start))
            var data = fh.readDataToEndOfFile()
            let rawCount = data.count
            var dataStart = start
            if start > 0, let nl = data.firstIndex(of: 0x0A) {
                let skip = data.distance(from: data.startIndex, to: nl) + 1
                data = data.subdata(in: data.index(after: nl)..<data.endIndex)
                dataStart = start + skip
            }
            let lines = data.reduce(0) { $0 + ($1 == 0x0A ? 1 : 0) }
            if lines >= wantLines || start == 0 { return (data, dataStart, start + rawCount) }
            bytes *= 2
        }
    }

    private func loadLocalChat(spaceId: String, terminal: String, slug: String, status: String?,
                               before: String? = nil) -> ChatDTO {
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
            let meta = scanLocalMeta(slug: slug, url: latest)
            if let before = before, !before.isEmpty {
                // 加载更早：按需要读更多内容（点击触发，频率低）。
                let data = try Data(contentsOf: latest)
                var session = Logic.parsePiSession(data, before: before)
                applyLocalMeta(&session, meta: meta)
                return chatDTO(spaceId: spaceId, terminal: terminal, status: status, session: session, machine: nil)
            }
            let attrs = try? latest.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
            let stamp = "\(latest.path)|\(attrs?.contentModificationDate?.timeIntervalSince1970 ?? 0)|\(attrs?.fileSize ?? 0)"
            if let cached = localCache[slug], cached.stamp == stamp {
                return chatDTO(spaceId: spaceId, terminal: terminal, status: status, session: cached.session, machine: nil)
            }
            // 增量解析：沿用缓存条目，只解析新追加的完整行；文件被替换或首次则从尾部重读。
            let size = (try? latest.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
            if var lite = localLiteCache[slug], lite.path == latest.path, size >= lite.endOffset {
                if size > lite.endOffset, let fh = try? FileHandle(forReadingFrom: latest) {
                    try? fh.seek(toOffset: UInt64(lite.endOffset))
                    let data = fh.readDataToEndOfFile()
                    try? fh.close()
                    if let nl = data.lastIndex(of: 0x0A) {
                        let complete = data.subdata(in: data.startIndex..<data.index(after: nl))
                        lite.entries.append(contentsOf: Logic.parsePiEntries(complete))
                        lite.endOffset += complete.count
                        // 只留尾部：图片数据越积越多，长期开着内存会涨到几百 MB。
                        if Logic.trimEntries(&lite.entries) { lite.trimmed = true }
                    }
                }
                localLiteCache[slug] = lite
            } else if let range = tailRange(of: latest, wantLines: 1200) {
                var entries = Logic.parsePiEntries(range.data)
                let trimmed = Logic.trimEntries(&entries)
                localLiteCache[slug] = LocalLite(path: latest.path, startOffset: range.startOffset,
                                                 endOffset: range.endOffset, entries: entries, trimmed: trimmed)
            } else {
                localLiteCache[slug] = nil
            }
            var session: PiSessionDTO
            if let lite = localLiteCache[slug] {
                session = Logic.buildSession(entries: lite.entries)
                if lite.startOffset > 0 || lite.trimmed { session.hasEarlier = true }
            } else {
                session = PiSessionDTO(messages: [], questionnaires: [])
            }
            applyLocalMeta(&session, meta: meta)
            localCache[slug] = LocalCacheEntry(stamp: stamp, session: session)
            if localCache.count > 24 || localLiteCache.count > 24 {
                localCache.removeAll(keepingCapacity: true)
                localLiteCache.removeAll(keepingCapacity: true)
            }
            return chatDTO(spaceId: spaceId, terminal: terminal, status: status, session: session, machine: nil)
        } catch {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [],
                           error: "读会话失败：\(error.localizedDescription)")
        }
    }

    private func loadRemoteChat(spaceId: String, terminal: String, slug: String,
                                machine: String, status: String?, before: String? = nil) -> ChatDTO {
        let cacheId = "\(machine)|\(slug)|\(before ?? "")"
        let script = remoteParserScript()
        guard !script.isEmpty else {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [],
                           error: "读远程会话失败：缺少 parse_session.js")
        }
        var nodeArg = " 10"
        if let before = before, !before.isEmpty { nodeArg += " " + shellQuote(before) }
        let prev = remoteSigCache[cacheId]
        let prevKey = prev.map { $0.sig + "|" + $0.path } ?? ""
        // 一次 ssh 完成：算 sig → 和上次相同直接返回 SAME；变了就地 node 解析并输出 JSON。
        let command = "d=\"$HOME/.pi/agent/sessions/\"\(shellQuote(slug)); "
            + "f=$(ls -t \"$d\"/*.jsonl 2>/dev/null | head -1); "
            + "if [ -z \"$f\" ]; then echo NOSESSION; exit 0; fi; "
            + "s=$(stat -c '%Y:%s' \"$f\" 2>/dev/null || stat -f '%m:%z' \"$f\" 2>/dev/null); "
            + "if [ \"$s|$f\" = \(shellQuote(prevKey)) ]; then echo SAME; exit 0; fi; "
            + "echo \"SIG $s $f\"; "
            + "node -e \(shellQuote(script)) \"$f\"\(nodeArg)"
        let result = runProcess(hc, ["exec", "--on", machine, command], timeout: 14)
        if result.code != 0 {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [],
                           error: "连不上 \(machine)：\(firstLine(String(decoding: result.err, as: UTF8.self)))")
        }
        let out = result.out
        let nlIdx = out.firstIndex(of: 0x0A)
        let firstData = nlIdx.map { out[out.startIndex..<$0] } ?? out
        let restData = nlIdx.map { out[out.index(after: $0)...] } ?? Data()
        let firstLine = String(decoding: firstData, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        if firstLine.isEmpty || firstLine == "NOSESSION" {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [], error: nil)
        }
        if firstLine == "SAME", let cached = remoteCache[cacheId] {
            return chatDTO(spaceId: spaceId, terminal: terminal, status: status, session: cached.session, machine: machine)
        }
        guard firstLine.hasPrefix("SIG "), let spaceIndex = firstLine.dropFirst(4).firstIndex(of: " ") else {
            return ChatDTO(spaceId: spaceId, terminal: terminal, status: status, messages: [], questionnaires: [],
                           error: "读远程会话失败：返回格式不对")
        }
        let sig = String(firstLine[firstLine.index(firstLine.startIndex, offsetBy: 4)..<spaceIndex])
        let path = String(firstLine[firstLine.index(after: spaceIndex)...])
        let session = (try? JSONDecoder().decode(PiSessionDTO.self, from: Data(restData)))
            ?? PiSessionDTO(messages: [], questionnaires: [])
        remoteCache[cacheId] = RemoteCacheEntry(sig: sig, session: session)
        remoteSigCache[cacheId] = (sig, path)
        if remoteCache.count > 32 {
            remoteCache.removeAll(keepingCapacity: true)
            remoteSigCache.removeAll(keepingCapacity: true)
        }
        return chatDTO(spaceId: spaceId, terminal: terminal, status: status, session: session, machine: machine)
    }
}

final class BubbleView: NSView {
    var text: String = "" {
        didSet { needsDisplay = true }
    }
    var tailX: CGFloat = 30 {
        didSet { needsDisplay = true }
    }
    var popSide: String = "left" {
        didSet { needsDisplay = true }
    }

    override var isFlipped: Bool { true }

    private func roundedPath(_ rect: NSRect, tl: CGFloat, tr: CGFloat, br: CGFloat, bl: CGFloat) -> NSBezierPath {
        let p = NSBezierPath()
        let k: CGFloat = 0.5522847498
        let (minX, minY, maxX, maxY) = (rect.minX, rect.minY, rect.maxX, rect.maxY)
        p.move(to: NSPoint(x: minX + tl, y: minY))
        p.line(to: NSPoint(x: maxX - tr, y: minY))
        p.curve(to: NSPoint(x: maxX, y: minY + tr),
                controlPoint1: NSPoint(x: maxX - tr + tr * k, y: minY),
                controlPoint2: NSPoint(x: maxX, y: minY + tr - tr * k))
        p.line(to: NSPoint(x: maxX, y: maxY - br))
        p.curve(to: NSPoint(x: maxX - br, y: maxY),
                controlPoint1: NSPoint(x: maxX, y: maxY - br + br * k),
                controlPoint2: NSPoint(x: maxX - br + br * k, y: maxY))
        p.line(to: NSPoint(x: minX + bl, y: maxY))
        p.curve(to: NSPoint(x: minX, y: maxY - bl),
                controlPoint1: NSPoint(x: minX + bl - bl * k, y: maxY),
                controlPoint2: NSPoint(x: minX, y: maxY - bl + bl * k))
        p.line(to: NSPoint(x: minX, y: minY + tl))
        p.curve(to: NSPoint(x: minX + tl, y: minY),
                controlPoint1: NSPoint(x: minX, y: minY + tl - tl * k),
                controlPoint2: NSPoint(x: minX + tl - tl * k, y: minY))
        p.close()
        return p
    }

    override func draw(_ dirtyRect: NSRect) {
        let bubbleRect = NSRect(x: 3, y: 2.5, width: max(1, bounds.width - 6), height: 26)
        // 与桌宠 codux 一致：白底 + 蓝描边 + 深蓝文字。
        let strokeBlue = NSColor(calibratedRed: 31 / 255.0, green: 107 / 255.0, blue: 242 / 255.0, alpha: 1)
        let fillWhite = NSColor(calibratedRed: 1, green: 1, blue: 1, alpha: 1)
        let textColor = NSColor(calibratedRed: 13 / 255.0, green: 27 / 255.0, blue: 51 / 255.0, alpha: 1)
        let small: CGFloat = 4
        let tx = max(12, min(tailX, bounds.width - 12))
        let line: CGFloat = 2.5

        // 先把外轮廓（气泡 + 尾巴各外扩 line）涂蓝，再内缩涂白，得到带描边的整块气泡。
        let outerRect = bubbleRect.insetBy(dx: -line, dy: -line)
        let outerPath = roundedPath(outerRect, tl: small + line, tr: small + line, br: small + line, bl: small + line)
        let outerTail = NSBezierPath()
        outerTail.move(to: NSPoint(x: tx - 6 - line, y: 26))
        outerTail.line(to: NSPoint(x: tx + 6 + line, y: 26))
        outerTail.line(to: NSPoint(x: tx, y: 33.5 + line))
        outerTail.close()
        strokeBlue.setFill()
        outerPath.fill()
        outerTail.fill()

        let path = roundedPath(bubbleRect, tl: small, tr: small, br: small, bl: small)
        fillWhite.setFill()
        path.fill()
        let tail = NSBezierPath()
        tail.move(to: NSPoint(x: tx - 6, y: 26.5))
        tail.line(to: NSPoint(x: tx + 6, y: 26.5))
        tail.line(to: NSPoint(x: tx, y: 33.5))
        tail.close()
        tail.fill()

        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        paragraph.alignment = .center
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 11.5, weight: .semibold),
            .foregroundColor: textColor,
            .paragraphStyle: paragraph,
        ]
        let lineHeight = ceil((text as NSString).size(withAttributes: attrs).height)
        let textRect = NSRect(x: bubbleRect.minX + 11, y: bubbleRect.midY - lineHeight / 2,
                              width: bubbleRect.width - 22, height: lineHeight)
        (text as NSString).draw(with: textRect, options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
                                attributes: attrs, context: nil)
    }
}