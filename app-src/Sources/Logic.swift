import Foundation

struct AgentDTO: Codable, Equatable {
    let terminal: String
    let app: String
    let status: String
}

struct SpaceDTO: Codable, Equatable {
    let id: String
    let name: String
    let machine: String?
    let folder: String?
    let active: Bool
    let agents: [AgentDTO]
    let terminal: String?
    let status: String?
    let iconSvg: String?
}

struct StateDTO: Codable {
    let working: Bool
    let workingCount: Int
    let spaces: [SpaceDTO]
    let machines: [String: String]
    let selectedSpaceId: String?
    let dialogOpen: Bool
    let error: String?
}

struct ToolCallDTO: Codable, Equatable {
    let id: String
    let name: String
    let summary: String
    let state: String
    let detail: String
    let output: String
    let image: String?
    var hasImage: Bool = false
}

struct ChatBlockDTO: Codable, Equatable {
    let type: String
    let text: String?
    let tool: ToolCallDTO?
}

struct ChatMessageDTO: Codable, Equatable {
    let id: String
    let role: String
    let text: String
    let blocks: [ChatBlockDTO]
    let ts: Int
    let kind: String?
}

struct QuestionOptionDTO: Codable, Equatable {
    let label: String
    let description: String
    let preview: String?
}

struct QuestionDTO: Codable, Equatable {
    let header: String
    let question: String
    let multiSelect: Bool
    let options: [QuestionOptionDTO]
}

struct QuestionnaireDTO: Codable, Equatable {
    let toolCallId: String
    let questions: [QuestionDTO]
}

struct ModelOptionDTO: Codable, Equatable {
    let provider: String
    let id: String
    let name: String
    let levels: [String]
    var contextWindow: Int? = nil
}

struct TodoItemDTO: Codable, Equatable {
    let state: String
    let title: String
    let note: String
    let children: [TodoItemDTO]
}

struct TodoDTO: Codable {
    let file: String
    let items: [TodoItemDTO]
    let doneCount: Int
    let error: String?
}

struct PiSessionDTO: Codable {
    let messages: [ChatMessageDTO]
    let questionnaires: [QuestionnaireDTO]
    var model: String? = nil
    var modelProvider: String? = nil
    var thinking: String? = nil
    var hasEarlier: Bool = false
    var contextTokens: Int? = nil
}

struct ChatDTO: Codable {
    let spaceId: String
    let terminal: String?
    let status: String?
    var messages: [ChatMessageDTO]
    let questionnaires: [QuestionnaireDTO]
    let error: String?
    var model: String? = nil
    var modelProvider: String? = nil
    var thinking: String? = nil
    var models: [ModelOptionDTO] = []
    var todo: TodoDTO? = nil
    var hasEarlier: Bool = false
    var contextTokens: Int? = nil
}

struct EarlierDTO: Codable {
    let spaceId: String
    let messages: [ChatMessageDTO]
    let hasEarlier: Bool
}

struct FileCompletionsDTO: Codable {
    let spaceId: String
    let files: [String]
}

struct StartResultDTO: Codable {
    let ok: Bool
    let error: String
}

struct SendResultDTO: Codable {
    let id: Int
    let ok: Bool
    let error: String
}

struct AnswerResultDTO: Codable {
    let id: Int
    let ok: Bool
    let error: String
}

struct TaskTextDTO: Codable {
    let id: Int
    let spaceId: String
    let text: String
}

struct StateSnapshot: Codable {
    let spaces: [SpaceDTO]
    let machines: [String: String]
    let cwds: [String: String]
    let working: Bool
    let workingCount: Int
    let error: String?
}

struct PiEntryLite {
    var id: String = ""
    var parentId: String?
    var type: String = ""
    var ts: Int = 0
    var role: String = ""
    var blocks: [ChatBlockDTO] = []
    var text: String = ""
    var toolCallId: String?
    var toolName: String?
    var isError: Bool = false
    var output: String = ""
    var image: String? = nil
    var summary: String = ""
    var firstKeptEntryId: String?
    var model: String?
    var provider: String?
    var thinkingLevel: String?
    var customText: String = ""
    var display: Bool = true
    var calls: [QuestionnaireDTO] = []
    var contextTokens: Int? = nil
    var stopReason: String? = nil
}

enum Logic {
    static func encodeJSON<T: Encodable>(_ value: T) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        guard let data = try? encoder.encode(value) else { return "null" }
        return String(data: data, encoding: .utf8) ?? "null"
    }

    static func prettyJSON<T: Encodable>(_ value: T) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(value) else { return "null" }
        return String(data: data, encoding: .utf8) ?? "null"
    }

    static func parseHerdrLs(_ data: Data) throws -> (spaces: [SpaceDTO], workingCount: Int) {
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rawSpaces = root["spaces"] as? [[String: Any]] else {
            throw NSError(domain: "HerdrFloat", code: 1, userInfo: [NSLocalizedDescriptionKey: "herdr-app ls 输出格式不对"])
        }
        var spaces: [SpaceDTO] = []
        var workingCount = 0
        for raw in rawSpaces {
            let id = raw["id"] as? String ?? ""
            let name = raw["name"] as? String ?? ""
            let machine = raw["machine"] as? String
            let folder = raw["folder"] as? String
            let active = raw["active"] as? Bool ?? false
            var agents: [AgentDTO] = []
            if let tabs = raw["tabs"] as? [[String: Any]] {
                for tab in tabs {
                    guard let terminals = tab["terminals"] as? [[String: Any]] else { continue }
                    for terminal in terminals {
                        let address = terminal["terminal"] as? String ?? ""
                        func collect(_ item: [String: Any]) {
                            if let status = item["status"] as? String {
                                let app = item["app"] as? String ?? "agent"
                                agents.append(AgentDTO(terminal: address, app: app, status: status))
                                if status == "working" { workingCount += 1 }
                            }
                            if let children = item["sub_agents"] as? [[String: Any]] {
                                for child in children { collect(child) }
                            }
                        }
                        collect(terminal)
                    }
                }
            }
            let preferred = agents.first(where: { $0.status == "working" }) ?? agents.first
            spaces.append(SpaceDTO(id: id, name: name, machine: machine, folder: folder, active: active,
                                   agents: agents, terminal: preferred?.terminal, status: preferred?.status,
                                   iconSvg: nil))
        }
        return (spaces, workingCount)
    }

    static func parseHcLs(_ data: Data) -> (cwds: [String: String], machines: [String: String], workingCount: Int) {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return ([:], [:], 0)
        }
        var cwds: [String: String] = [:]
        var working = 0
        if let terminals = root["terminals"] as? [[String: Any]] {
            for terminal in terminals {
                if let address = terminal["address"] as? String,
                   let cwd = terminal["cwd"] as? String, !cwd.isEmpty {
                    cwds[address] = cwd
                }
                if let status = terminal["status"] as? String, status == "working" {
                    working += 1
                }
            }
        }
        var machines: [String: String] = [:]
        if let list = root["machines"] as? [[String: Any]] {
            for machine in list {
                if let name = machine["name"] as? String, let state = machine["state"] as? String {
                    machines[name] = state
                }
            }
        }
        return (cwds, machines, working)
    }

    static func piSlug(forCwd cwd: String) -> String {
        var trimmed = cwd
        while trimmed.hasPrefix("/") { trimmed.removeFirst() }
        while trimmed.hasSuffix("/") { trimmed.removeLast() }
        return "--" + trimmed.replacingOccurrences(of: "/", with: "-") + "--"
    }

    static func parsePiMessages(_ data: Data, limit: Int = 10) -> [ChatMessageDTO] {
        parsePiSession(data, limit: limit).messages
    }

    // 工具胶囊上的一句话摘要：优先命令、路径、查询词，取任意字符串兜底，压成一行截断。
    static func toolSummary(_ arguments: [String: Any]?) -> String {
        guard let arguments = arguments else { return "" }
        var value: String?
        for key in ["command", "path", "queries", "query", "url", "pattern", "tool", "text"] {
            if let raw = arguments[key] as? String, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                value = raw
                break
            }
            if let list = arguments[key] as? [Any] {
                let joined = list.compactMap { $0 as? String }.joined(separator: " ")
                if !joined.isEmpty { value = joined; break }
            }
        }
        if value == nil {
            for key in arguments.keys.sorted() {
                if let raw = arguments[key] as? String, !raw.isEmpty { value = raw; break }
            }
        }
        guard let raw = value else { return "" }
        let oneLine = raw.split(whereSeparator: { $0.isNewline || $0 == "\t" }).joined(separator: " ")
        return oneLine.count > 64 ? String(oneLine.prefix(64)) + "…" : oneLine
    }

    static func clip(_ text: String, _ limit: Int) -> String {
        text.count > limit ? String(text.prefix(limit)) + "…" : text
    }

    // 流式内容只保留最新的尾部，避免超过上限后画面停在开头看不到最新思考/正文。
    static func clipTail(_ text: String, _ limit: Int) -> String {
        text.count > limit ? "…" + String(text.suffix(limit)) : text
    }

    // 展开工具行时展示的输入：单个字符串参数直接给原值（命令/路径），多参数给排好序的 JSON。
    static func toolDetail(_ arguments: [String: Any]?) -> String {
        guard let arguments = arguments, !arguments.isEmpty else { return "" }
        if arguments.count == 1, let only = arguments.values.first as? String { return clip(only, 1200) }
        if let data = try? JSONSerialization.data(withJSONObject: arguments, options: [.prettyPrinted, .sortedKeys]),
           let text = String(data: data, encoding: .utf8) {
            return clip(text, 1200)
        }
        return ""
    }

    static let thinkingLevelOrder = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

    // abs todo.md：`- [记号] [日期] [标题] [[作者]] 描述 [会话id]`，缩进行是子项。
    static func parseTodo(_ text: String) -> [TodoItemDTO] {
        func stateOf(_ mark: String) -> String {
            switch mark.lowercased() {
            case "x": return "done"
            case "-": return "stuck"
            case "+": return "discuss"
            case "~": return "shelved"
            default: return "doing"
            }
        }
        func split(_ raw: String) -> (title: String, note: String) {
            var rest = raw.trimmingCharacters(in: .whitespaces)
            var title = ""
            while rest.hasPrefix("[") {
                let isAuthor = rest.hasPrefix("[[")
                let close = isAuthor ? "]]" : "]"
                guard let range = rest.range(of: close) else { break }
                let inner = String(rest[rest.index(rest.startIndex, offsetBy: isAuthor ? 2 : 1)..<range.lowerBound])
                rest = String(rest[range.upperBound...]).trimmingCharacters(in: .whitespaces)
                let isDate = inner.range(of: "^\\d{4}-\\d{2}-\\d{2}", options: .regularExpression) != nil
                let isSession = inner.range(of: "^[0-9a-f]{8}-[0-9a-f]{2,}$", options: .regularExpression) != nil
                if isAuthor || isDate || isSession { continue }
                if title.isEmpty { title = inner }
            }
            var note = rest.trimmingCharacters(in: .whitespaces)
            while let first = note.first, "—:：-".contains(first) {
                note.removeFirst()
                note = note.trimmingCharacters(in: .whitespaces)
            }
            if let r = note.range(of: "\\s*\\[[0-9a-f]{8}-[0-9a-f]{2,}\\]\\s*$", options: .regularExpression) {
                note.removeSubrange(r)
            }
            if title.isEmpty {
                title = note
                note = ""
            }
            return (title, note)
        }
        var items: [TodoItemDTO] = []
        var current: TodoItemDTO?
        var children: [TodoItemDTO] = []
        for raw in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = String(raw)
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            let indent = line.prefix(while: { $0 == " " || $0 == "\t" }).count
            guard trimmed.hasPrefix("- ["), trimmed.count > 6 else { continue }
            let mark = String(trimmed[trimmed.index(trimmed.startIndex, offsetBy: 3)])
            let afterBracket = trimmed.dropFirst(5)
            let body = afterBracket.trimmingCharacters(in: .whitespaces)
            let parts = split(body)
            let item = TodoItemDTO(state: stateOf(mark), title: parts.title, note: parts.note, children: [])
            if indent > 0 {
                if let cur = current {
                    children.append(item)
                    current = TodoItemDTO(state: cur.state, title: cur.title, note: cur.note, children: children)
                }
                continue
            }
            if let cur = current {
                items.append(TodoItemDTO(state: cur.state, title: cur.title, note: cur.note, children: children))
            }
            current = item
            children = []
        }
        if let cur = current {
            items.append(TodoItemDTO(state: cur.state, title: cur.title, note: cur.note, children: children))
        }
        return items
    }

    static func parseModelOptions(_ data: Data) -> [ModelOptionDTO] {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let providers = root["providers"] as? [String: Any] else { return [] }
        var out: [ModelOptionDTO] = []
        for provider in providers.keys.sorted() {
            guard let config = providers[provider] as? [String: Any],
                  let models = config["models"] as? [[String: Any]] else { continue }
            for model in models {
                guard let id = model["id"] as? String, !id.isEmpty else { continue }
                let name = (model["name"] as? String) ?? id
                let map = model["thinkingLevelMap"] as? [String: Any] ?? [:]
                let levels = map.keys.sorted {
                    (thinkingLevelOrder.firstIndex(of: $0) ?? 99) < (thinkingLevelOrder.firstIndex(of: $1) ?? 99)
                }
                let window = (model["contextWindow"] as? NSNumber)?.intValue
                out.append(ModelOptionDTO(provider: provider, id: id, name: name,
                                          levels: levels.isEmpty ? thinkingLevelOrder : levels,
                                          contextWindow: window))
            }
        }
        return out
    }

    static func contentText(_ content: Any?) -> String {
        if let text = content as? String { return text }
        guard let parts = content as? [[String: Any]] else { return "" }
        return parts.compactMap { ($0["type"] as? String) == "text" ? ($0["text"] as? String) : nil }
            .joined(separator: "\n")
    }

    private static let isoFull: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let isoPlain = ISO8601DateFormatter()

    static func entryStamp(_ obj: [String: Any]) -> Int {
        let raw = obj["timestamp"] as? String ?? ""
        let date = isoFull.date(from: raw) ?? isoPlain.date(from: raw)
        return Int((date?.timeIntervalSince1970 ?? 0) * 1000)
    }

    // 工具结果里的图片（pi 读图结果带 image 块）：转成 data URL 供浮动窗直接展示。
    static func imageDataURL(_ content: Any?, maxChars: Int = 1_600_000) -> String? {
        guard let parts = content as? [[String: Any]] else { return nil }
        for part in parts where (part["type"] as? String) == "image" {
            guard let data = part["data"] as? String, !data.isEmpty, data.count <= maxChars else { continue }
            let mime = part["mimeType"] as? String ?? "image/png"
            return "data:\(mime);base64,\(data)"
        }
        return nil
    }

    // 把一行会话 JSON 压成轻量条目（大文本当场截断），供增量解析复用。
    static func parsePiEntry(_ obj: [String: Any]) -> PiEntryLite? {
        let type = obj["type"] as? String ?? ""
        if type == "session" { return nil }
        var e = PiEntryLite()
        e.type = type
        e.id = obj["id"] as? String ?? ""
        e.parentId = obj["parentId"] as? String
        e.ts = entryStamp(obj)
        switch type {
        case "model_change":
            e.model = obj["modelId"] as? String
            e.provider = obj["provider"] as? String
        case "thinking_level_change":
            e.thinkingLevel = obj["thinkingLevel"] as? String
        case "compaction", "branch_summary":
            e.summary = clip(obj["summary"] as? String ?? "", 4000)
            e.firstKeptEntryId = obj["firstKeptEntryId"] as? String
        case "custom_message":
            e.customText = clip(contentText(obj["content"]), 2000)
            e.display = (obj["display"] as? Bool) ?? true
        case "message":
            guard let message = obj["message"] as? [String: Any] else { return e }
            let role = message["role"] as? String ?? ""
            e.role = role
            e.stopReason = message["stopReason"] as? String
            if role == "toolResult" {
                e.toolCallId = message["toolCallId"] as? String
                e.toolName = message["toolName"] as? String
                e.isError = (message["isError"] as? Bool) ?? false
                e.output = clip(contentText(message["content"]), 2500)
                e.image = imageDataURL(message["content"])
            } else if role == "user" || role == "assistant" {
                if role == "assistant" {
                    let stop = message["stopReason"] as? String ?? ""
                    if stop != "aborted" && stop != "error", let usage = message["usage"] as? [String: Any] {
                        let total = (usage["totalTokens"] as? NSNumber)?.intValue ?? 0
                        let input = (usage["input"] as? NSNumber)?.intValue ?? 0
                        let output = (usage["output"] as? NSNumber)?.intValue ?? 0
                        let cacheRead = (usage["cacheRead"] as? NSNumber)?.intValue ?? 0
                        let cacheWrite = (usage["cacheWrite"] as? NSNumber)?.intValue ?? 0
                        let sum = total > 0 ? total : (input + output + cacheRead + cacheWrite)
                        if sum > 0 { e.contextTokens = sum }
                    }
                }
                var texts: [String] = []
                var blocks: [ChatBlockDTO] = []
                if let content = message["content"] as? String {
                    if !content.isEmpty {
                        texts.append(content)
                        blocks.append(ChatBlockDTO(type: "text", text: content, tool: nil))
                    }
                } else if let parts = message["content"] as? [[String: Any]] {
                    for part in parts {
                        let partType = part["type"] as? String ?? ""
                        if partType == "text", let text = part["text"] as? String,
                           !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            texts.append(text)
                            blocks.append(ChatBlockDTO(type: "text", text: text, tool: nil))
                        } else if role == "assistant" && partType == "thinking" {
                            let think = ((part["thinking"] as? String) ?? (part["text"] as? String) ?? "")
                                .trimmingCharacters(in: .whitespacesAndNewlines)
                            if !think.isEmpty {
                                blocks.append(ChatBlockDTO(type: "thinking", text: clip(think, 3500), tool: nil))
                            }
                        } else if role == "assistant" && partType == "toolCall",
                                  let name = part["name"] as? String, !name.isEmpty {
                            let toolCallId = part["id"] as? String ?? ""
                            let arguments = part["arguments"] as? [String: Any]
                            let tool = ToolCallDTO(id: toolCallId, name: name,
                                                   summary: toolSummary(arguments),
                                                   state: "pending",
                                                   detail: toolDetail(arguments),
                                                   output: "", image: nil)
                            blocks.append(ChatBlockDTO(type: "tool", text: nil, tool: tool))
                            if name == "ask_user_question",
                               let toolCallId = part["id"] as? String,
                               let arguments = arguments,
                               let rawQuestions = arguments["questions"] as? [[String: Any]] {
                                let questions: [QuestionDTO] = rawQuestions.map { raw in
                                    let options: [QuestionOptionDTO] = (raw["options"] as? [[String: Any]] ?? []).map { option in
                                        QuestionOptionDTO(label: option["label"] as? String ?? "",
                                                          description: option["description"] as? String ?? "",
                                                          preview: option["preview"] as? String)
                                    }
                                    return QuestionDTO(header: raw["header"] as? String ?? "",
                                                       question: raw["question"] as? String ?? "",
                                                       multiSelect: raw["multiSelect"] as? Bool ?? false,
                                                       options: options)
                                }
                                e.calls.append(QuestionnaireDTO(toolCallId: toolCallId, questions: questions))
                            }
                        }
                    }
                }
                e.text = texts.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                e.blocks = blocks
            }
        default:
            break
        }
        return e
    }

    // 推给页面前把图片数据抽出来，按需单独下发：每次刷新都带着几 MB 的图片，网页进程和本进程的内存都会被撑大。
    static func stripImages(_ messages: [ChatMessageDTO]) -> (messages: [ChatMessageDTO], images: [String: String]) {
        var images: [String: String] = [:]
        let stripped = messages.map { message in
            ChatMessageDTO(id: message.id, role: message.role, text: message.text,
                           blocks: message.blocks.map { block in
                guard let tool = block.tool, let image = tool.image, !image.isEmpty else { return block }
                images[tool.id] = image
                return ChatBlockDTO(type: "tool", text: block.text,
                                    tool: ToolCallDTO(id: tool.id, name: tool.name, summary: tool.summary, state: tool.state,
                                                      detail: tool.detail, output: tool.output, image: nil, hasImage: true))
            }, ts: message.ts, kind: message.kind)
        }
        return (stripped, images)
    }

    // 缓存的会话条目只保留尾部：图片数据只留最近几条，条目总数有上限。
    // 返回是否丢掉过开头的条目（丢过就要显示「加载更早」）。
    static func trimEntries(_ entries: inout [PiEntryLite], keepImages: Int = 6, maxEntries: Int = 3000) -> Bool {
        var keptImages = 0
        for index in stride(from: entries.count - 1, through: 0, by: -1) {
            if entries[index].image != nil {
                keptImages += 1
                if keptImages > keepImages { entries[index].image = nil }
            }
        }
        guard entries.count > maxEntries else { return false }
        entries.removeFirst(entries.count - maxEntries)
        return true
    }

    // 会话文件开头的 model_change / thinking_level_change 不在当前分支的父链上，单独扫文件头 64KB（远程解析脚本同样处理）。
    static func parseHeadMeta(_ data: Data) -> (model: String?, provider: String?, thinking: String?) {
        var model: String?, provider: String?, thinking: String?
        var start = data.startIndex
        while start < data.endIndex {
            let nl = data[start...].firstIndex(of: 0x0A) ?? data.endIndex
            let line = data[start..<nl]
            if line.count < 4096 {
                let head = String(decoding: line.prefix(48), as: UTF8.self)
                if head.contains("\"type\":\"model_change\"") || head.contains("\"type\":\"thinking_level_change\""),
                   let obj = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any] {
                    if (obj["type"] as? String) == "model_change" {
                        if let v = obj["modelId"] as? String, !v.isEmpty { model = v }
                        if let v = obj["provider"] as? String, !v.isEmpty { provider = v }
                    } else if let v = obj["thinkingLevel"] as? String, !v.isEmpty {
                        thinking = v
                    }
                }
            }
            start = nl < data.endIndex ? data.index(after: nl) : data.endIndex
        }
        return (model, provider, thinking)
    }

    static func parsePiEntries(_ data: Data) -> [PiEntryLite] {
        var out: [PiEntryLite] = []
        let lines = data.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: true)
        for rawLine in lines {
            guard let obj = try? JSONSerialization.jsonObject(with: Data(rawLine)) as? [String: Any],
                  let entry = parsePiEntry(obj) else { continue }
            out.append(entry)
        }
        return out
    }

    static func parsePiSession(_ data: Data, limit: Int = 10, before: String? = nil) -> PiSessionDTO {
        buildSession(entries: parsePiEntries(data), limit: limit, before: before)
    }

    // 按「用户说话 → LLM 回复」一轮统计：从后往前取 rounds 轮（含该轮用户消息及其后的助手/笔记），
    // 返回窗口起点下标；不足 rounds 轮则从 0 开始。
    static func roundWindowStart(_ messages: [ChatMessageDTO], rounds: Int) -> Int {
        guard rounds > 0, !messages.isEmpty else { return 0 }
        var seen = 0
        var start = 0
        var i = messages.count - 1
        while i >= 0 {
            if messages[i].role == "user" {
                seen += 1
                if seen >= rounds { start = i; break }
            }
            i -= 1
        }
        return start
    }

    static func buildSession(entries: [PiEntryLite], limit: Int = 10, before: String? = nil) -> PiSessionDTO {
        // 与 TUI 一致：从最后一条沿 parentId 走回根，只取当前活动分支（/tree 留下的旧分支不显示）。
        var byId: [String: Int] = [:]
        for (index, entry) in entries.enumerated() where !entry.id.isEmpty { byId[entry.id] = index }
        var path: [PiEntryLite] = entries
        // 尾部窗口：第一条的 parentId 不在本批里，说明前面还有历史（加载更早可用）。
        var truncatedHead = false
        if let first = entries.first, let parentId = first.parentId, !parentId.isEmpty, byId[parentId] == nil {
            truncatedHead = true
        }
        if let last = entries.last, !last.id.isEmpty, let start = byId[last.id] {
            var chain: [PiEntryLite] = []
            var current: Int? = start
            while let idx = current {
                let node = entries[idx]
                chain.append(node)
                if let parentId = node.parentId, let parent = byId[parentId] {
                    current = parent
                } else {
                    current = nil
                }
            }
            if chain.count > 1 || entries.count == 1 { path = chain.reversed() }
        }
        // 压缩：最新的 compaction 取代它之前被摘要的条目，摘要排在最前，与 TUI 渲染一致。
        var visible = path
        var compactionEntry: PiEntryLite?
        for entry in path where entry.type == "compaction" { compactionEntry = entry }
        if let compaction = compactionEntry,
           let idx = path.firstIndex(where: { $0.id == compaction.id }) {
            let firstKept = compaction.firstKeptEntryId
            var kept: [PiEntryLite] = []
            var foundFirst = false
            for i in 0..<idx {
                let entry = path[i]
                if let fk = firstKept, entry.id == fk { foundFirst = true }
                let isSystem = entry.type == "message" && entry.role == "system"
                if foundFirst && !isSystem { kept.append(entry) }
            }
            visible = [compaction] + kept + Array(path[(idx + 1)...])
        }
        var results: [String: (state: String, output: String, image: String?)] = [:]
        var answered = Set<String>()
        for entry in visible where entry.type == "message" && entry.role == "toolResult" {
            if let id = entry.toolCallId {
                results[id] = (entry.isError ? "error" : "done", entry.output, entry.image)
                if entry.toolName == "ask_user_question" { answered.insert(id) }
            }
        }
        var messages: [ChatMessageDTO] = []
        var calls: [QuestionnaireDTO] = []
        var currentModel: String?
        var currentProvider: String?
        var currentThinking: String?
        var contextTokens: Int?
        for entry in visible {
            let ts = entry.ts
            let entryId = entry.id
            if entry.type == "model_change" {
                if let model = entry.model, !model.isEmpty { currentModel = model }
                if let provider = entry.provider, !provider.isEmpty { currentProvider = provider }
                continue
            }
            if entry.type == "thinking_level_change" {
                if let level = entry.thinkingLevel, !level.isEmpty { currentThinking = level }
                continue
            }
            if entry.type == "compaction" || entry.type == "branch_summary" {
                contextTokens = nil
                if !entry.summary.isEmpty {
                    messages.append(ChatMessageDTO(id: entryId, role: "note", text: entry.summary,
                                                   blocks: [], ts: ts, kind: entry.type == "compaction" ? "compaction" : "branch"))
                }
                continue
            }
            if entry.type == "custom_message" {
                if !entry.display { continue }
                if !entry.customText.isEmpty {
                    messages.append(ChatMessageDTO(id: entryId, role: "note", text: entry.customText,
                                                   blocks: [], ts: ts, kind: "custom"))
                }
                continue
            }
            guard entry.type == "message", entry.role == "user" || entry.role == "assistant" else { continue }
            if entry.role == "assistant", let tokens = entry.contextTokens { contextTokens = tokens }
            if entry.role == "user" {
                if entry.text.isEmpty || entry.text.hasPrefix("<hc>") { continue }
                messages.append(ChatMessageDTO(id: entryId, role: "user", text: entry.text, blocks: entry.blocks, ts: ts, kind: nil))
            } else {
                var blocks: [ChatBlockDTO] = []
                for block in entry.blocks {
                    if block.type == "tool", let tool = block.tool {
                        let result = results[tool.id]
                        let resolved = ToolCallDTO(id: tool.id, name: tool.name, summary: tool.summary,
                                                   state: result?.state ?? "pending",
                                                   detail: tool.detail,
                                                   output: result?.output ?? "",
                                                   image: result?.image)
                        blocks.append(ChatBlockDTO(type: "tool", text: nil, tool: resolved))
                    } else {
                        blocks.append(block)
                    }
                }
                if !blocks.isEmpty {
                    messages.append(ChatMessageDTO(id: entryId, role: "assistant", text: entry.text, blocks: blocks, ts: ts, kind: nil))
                }
            }
            calls = entry.calls
        }
        // 按轮取窗口：默认最近 limit 轮（用户+助手为一轮）；before 取该消息之前的 limit 轮。
        var hasEarlier = false
        if let before = before, !before.isEmpty {
            if let idx = messages.firstIndex(where: { $0.id == before }) {
                let prefix = Array(messages[..<idx])
                let start = roundWindowStart(prefix, rounds: limit)
                hasEarlier = start > 0
                messages = Array(prefix[start...])
            } else {
                let start = roundWindowStart(messages, rounds: limit)
                hasEarlier = truncatedHead || start > 0
                messages = Array(messages[start...])
            }
        } else {
            let start = roundWindowStart(messages, rounds: limit)
            hasEarlier = truncatedHead || start > 0
            messages = Array(messages[start...])
        }
        // 只保留最近 2 张工具结果图片，避免 10 轮里多张 base64 把每次刷新撑到数 MB。
        var imageBudget = 2
        var recentCount = 0
        var trimmed: [ChatMessageDTO] = []
        for msg in messages.reversed() {
            recentCount += 1
            if msg.role != "assistant" || msg.blocks.isEmpty { trimmed.append(msg); continue }
            var changed = false
            var blocks: [ChatBlockDTO] = []
            for block in msg.blocks.reversed() {
                if block.type == "tool", let tool = block.tool, tool.image != nil {
                    if imageBudget > 0 && recentCount <= 4 {
                        imageBudget -= 1
                        blocks.append(block)
                    } else {
                        changed = true
                        let stripped = ToolCallDTO(id: tool.id, name: tool.name, summary: tool.summary,
                                                   state: tool.state, detail: tool.detail,
                                                   output: tool.output, image: nil)
                        blocks.append(ChatBlockDTO(type: "tool", text: block.text, tool: stripped))
                    }
                } else { blocks.append(block) }
            }
            if changed {
                trimmed.append(ChatMessageDTO(id: msg.id, role: msg.role, text: msg.text,
                                              blocks: blocks.reversed(), ts: msg.ts, kind: msg.kind))
            } else { trimmed.append(msg) }
        }
        let finalMessages = Array(trimmed.reversed())
        // 只有「最后一条消息是助手消息、而且没被中断」时，它里面的提问才算没回答。
        // 被 Esc 取消的那一轮不会再有结果，不能让浮窗一直等着它。
        let tail = visible.last
        let awaiting = tail?.type == "message" && tail?.role == "assistant"
            && tail?.stopReason != "aborted" && tail?.stopReason != "error"
        let pending = (before == nil && awaiting) ? calls.filter { !answered.contains($0.toolCallId) } : []
        return PiSessionDTO(messages: finalMessages, questionnaires: pending,
                            model: currentModel, modelProvider: currentProvider,
                            thinking: currentThinking, hasEarlier: hasEarlier,
                            contextTokens: contextTokens)
    }

    static func answerSteps(terminal: String, answers: [[String: Any]], questions: [[String: Any]], cancel: Bool) -> (steps: [[String]], error: String?) {
        if cancel { return ([["keys", terminal, "esc"]], nil) }
        if questions.isEmpty { return ([], "问卷数据不对") }
        var steps: [[String]] = []
        for (index, question) in questions.enumerated() {
            let multi = question["multiSelect"] as? Bool ?? false
            let optionCount = (question["optionCount"] as? NSNumber)?.intValue ?? 0
            let answer = answers.first {
                (($0["questionIndex"] as? NSNumber)?.intValue ?? -1) == index
            }
            let indexes = ((answer?["optionIndexes"] as? [NSNumber]) ?? []).map { $0.intValue }
            let text = ((answer?["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if multi {
                for idx in indexes.sorted() where idx >= 0 && idx < optionCount {
                    steps.append(["keys", terminal, String(idx + 1)])
                }
                if !text.isEmpty {
                    steps.append(["keys", terminal, String(optionCount + 1)])
                    steps.append(["send", "--force", terminal, text])
                } else {
                    steps.append(["keys", terminal, "up"])
                    steps.append(["keys", terminal, "enter"])
                }
            } else if !text.isEmpty {
                steps.append(["keys", terminal, String(optionCount + 1)])
                steps.append(["send", "--force", terminal, text])
            } else if let idx = indexes.first, idx >= 0 && idx < optionCount {
                steps.append(["keys", terminal, String(idx + 1)])
            } else {
                return ([], "第 \(index + 1) 题还没回答")
            }
        }
        if questions.count > 1 {
            steps.append(["keys", terminal, "enter"])
        }
        return (steps, nil)
    }

    static func selftest() -> Bool {
        var ok = true
        func check(_ condition: Bool, _ label: String) {
            if !condition {
                fputs("FAIL: \(label)\n", stderr)
                ok = false
            }
        }
        check(piSlug(forCwd: "/Users/fanchao/Code/herdr_app") == "--Users-fanchao-Code-herdr_app--", "slug keeps underscore")
        check(piSlug(forCwd: "/tmp/") == "--tmp--", "slug trims trailing slash")
        check(clipTail("abcdef", 3) == "…def", "clipTail keeps latest tail")
        check(clipTail("abc", 3) == "abc", "clipTail leaves short text")
        do {
            let started = Date()
            let r = runProcess("/bin/sh", ["-c", "head -c 300000 /dev/zero | tr '\\0' x >&2; echo done"], timeout: 12)
            check(r.code == 0 && String(decoding: r.out, as: UTF8.self) == "done\n", "runProcess reads stdout and stderr together")
            check(Date().timeIntervalSince(started) < 5, "runProcess does not stall on a full stderr pipe")
        }

        let herdr = """
        {"spaces":[{"id":"a","name":"local","machine":null,"active":true,"tabs":[{"terminals":[{"terminal":"t1","status":"working","app":"pi","sub_agents":[]}]}]},{"id":"b","name":"remote","machine":"fnos","active":false,"tabs":[{"terminals":[{"terminal":"fnos/t3","status":"idle","app":"pi","sub_agents":[{"status":"working","app":"pi"}]}]}]}]}
        """
        if let parsed = try? parseHerdrLs(Data(herdr.utf8)) {
            check(parsed.workingCount == 2, "counts working terminals and sub_agents")
            check(parsed.spaces.count == 2, "keeps both spaces")
            check(parsed.spaces[1].machine == "fnos", "keeps machine")
            check(parsed.spaces[1].status == "working", "prefers working agent status")
            check(parsed.spaces[1].agents.count == 2, "collects sub_agents as agents")
        } else {
            check(false, "parses herdr-app ls")
        }
        do {
            _ = try parseHerdrLs(Data("{}".utf8))
            check(false, "rejects missing spaces")
        } catch {}

        let pi = """
        {"type":"message","id":"m1","message":{"role":"user","content":[{"type":"text","text":"你好"}]}}
        {"type":"message","id":"m2","message":{"role":"assistant","content":[{"type":"thinking","thinking":"想一下"},{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"ls -la"}},{"type":"text","text":"好的"}]}}
        {"type":"message","id":"m3","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","isError":false,"content":[{"type":"text","text":"大输出"}]}}
        {"type":"message","id":"m4","message":{"role":"assistant","content":[{"type":"toolCall","id":"c2","name":"read","arguments":{"path":"/tmp/a.txt"}}]}}
        {"type":"message","id":"m5","message":{"role":"toolResult","toolCallId":"c2","toolName":"read","isError":true,"content":[{"type":"text","text":"失败"}]}}
        {"type":"message","id":"m6","message":{"role":"assistant","content":[{"type":"toolCall","id":"c3","name":"ctx_execute","arguments":{"language":"shell","code":"ls"}}]}}
        not json
        """
        let messages = parsePiMessages(Data(pi.utf8))
        check(messages.count == 4, "keeps thinking and tool-only messages")
        check(messages[0].id == "m1" && messages[0].role == "user" && messages[0].text == "你好", "user text")
        check(messages[1].text == "好的", "assistant joined text")
        check(messages[1].blocks.map(\.type) == ["thinking", "tool", "text"], "assistant blocks keep content order")
        check(messages[1].blocks.first?.text == "想一下", "thinking block text")
        let toolBlock = messages[1].blocks.compactMap(\.tool).first
        check(toolBlock?.name == "bash" && toolBlock?.summary == "ls -la" && toolBlock?.state == "done" && toolBlock?.detail == "ls -la" && toolBlock?.output == "大输出", "tool call summary, detail, output and done state")
        let tool2 = messages[2].blocks.compactMap(\.tool).first
        check(tool2?.summary == "/tmp/a.txt" && tool2?.state == "error" && tool2?.output == "失败", "tool call error state")
        check(messages[3].blocks.compactMap(\.tool).first?.state == "pending", "tool call pending state")
        check(parsePiMessages(Data("x\n".utf8)).isEmpty, "skips broken lines")

        let questionCall = "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"toolCall\",\"id\":\"call_1\",\"name\":\"ask_user_question\",\"arguments\":{\"questions\":[{\"header\":\"模式\",\"question\":\"选哪个？\",\"multiSelect\":false,\"options\":[{\"label\":\"A\",\"description\":\"甲\"},{\"label\":\"B\",\"description\":\"乙\"}]}]}}]}}"
        let questionResult = "{\"type\":\"message\",\"message\":{\"role\":\"toolResult\",\"toolCallId\":\"call_1\",\"toolName\":\"ask_user_question\",\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}"
        let openSession = parsePiSession(Data((questionCall + "\n").utf8))
        check(openSession.questionnaires.count == 1, "detects open questionnaire")
        check(openSession.questionnaires.first?.toolCallId == "call_1", "questionnaire call id")
        check(openSession.questionnaires.first?.questions.first?.question == "选哪个？", "question text")
        check(openSession.questionnaires.first?.questions.first?.options.count == 2, "question options")
        let closedSession = parsePiSession(Data((questionCall + "\n" + questionResult + "\n").utf8))
        check(closedSession.questionnaires.isEmpty, "answered questionnaire cleared")
        let abortedLine = questionCall.replacingOccurrences(of: "\"role\":\"assistant\"", with: "\"role\":\"assistant\",\"stopReason\":\"aborted\"")
        let abortedSession = parsePiSession(Data((abortedLine + "\n").utf8))
        check(abortedSession.questionnaires.isEmpty, "aborted questionnaire is not pending")

        let meta = """
        {"type":"model_change","provider":"agent2api","modelId":"M1"}
        {"type":"thinking_level_change","thinkingLevel":"high"}
        """
        let metaSession = parsePiSession(Data(meta.utf8))
        check(metaSession.model == "M1" && metaSession.modelProvider == "agent2api" && metaSession.thinking == "high", "model and thinking metadata")

        let todoText = """
        # 📋 Todo Board

        - [ ] [2026-12-29 14:32] [浮窗嵌套折叠工具组] [[fanchao]] （执行命令） — 过程组内连续多个工具调用收成一行 [01a2c05d-d3bf-70]
        - [x] [2026-12-22 16:05] [winc-open-launch] [[fanchao]] 修 herdr exec 超时 [01a29cc8-98fb-71]
          - [x] [2026-11-26 11:09] [子项标题] [[fanchao]] 子项描述 [01a212c7-2698-75]
        - [-] [2026-12-20 11:35] [api-panel-cache] [[fanchao]] 刷新空白
        """
        let todo = parseTodo(todoText)
        check(todo.count == 3, "todo items")
        check(todo[0].state == "doing" && todo[0].title == "浮窗嵌套折叠工具组" && todo[0].note.contains("过程组内连续多个工具调用"), "todo doing item")
        check(todo[1].state == "done" && todo[1].title == "winc-open-launch" && todo[1].children.count == 1 && todo[1].children[0].title == "子项标题", "todo done item with child")
        check(todo[2].state == "stuck" && todo[2].title == "api-panel-cache", "todo stuck item")

        // 活动分支：a1 的两个子分支只显示最后一条（b2），旧分支 b1 不出现。
        let branch = """
        {"type":"message","id":"a1","parentId":null,"timestamp":"2024-12-03T14:00:00.000Z","message":{"role":"user","content":"问"}}
        {"type":"message","id":"b1","parentId":"a1","timestamp":"2024-12-03T14:00:01.000Z","message":{"role":"assistant","content":[{"type":"text","text":"旧分支"}]}}
        {"type":"message","id":"b2","parentId":"a1","timestamp":"2024-12-03T14:00:02.000Z","message":{"role":"assistant","content":[{"type":"text","text":"新分支"}]}}
        """
        let branchMessages = parsePiMessages(Data(branch.utf8))
        check(branchMessages.count == 2, "active branch only")
        check(branchMessages.last?.text == "新分支", "branch picks the last leaf")

        // 压缩：最新 compaction 取代之前被摘要的消息，摘要排在最前。
        let compacted = """
        {"type":"message","id":"c1","parentId":null,"timestamp":"2024-12-03T14:00:00.000Z","message":{"role":"user","content":"早先的话"}}
        {"type":"message","id":"c2","parentId":"c1","timestamp":"2024-12-03T14:00:01.000Z","message":{"role":"assistant","content":[{"type":"text","text":"早先的回答"}]}}
        {"type":"message","id":"c3","parentId":"c2","timestamp":"2024-12-03T14:00:02.000Z","message":{"role":"user","content":"保留的问题"}}
        {"type":"compaction","id":"c4","parentId":"c3","timestamp":"2024-12-03T14:00:03.000Z","summary":"摘要是这样","firstKeptEntryId":"c3"}
        {"type":"message","id":"c5","parentId":"c4","timestamp":"2024-12-03T14:00:04.000Z","message":{"role":"assistant","content":[{"type":"text","text":"新的回答"}]}}
        """
        let compactMessages = parsePiMessages(Data(compacted.utf8))
        check(compactMessages.count == 3, "compaction drops summarized entries")
        check(compactMessages[0].role == "note" && compactMessages[0].kind == "compaction" && compactMessages[0].text == "摘要是这样", "compaction summary first")
        check(compactMessages[1].role == "user" && compactMessages[1].text == "保留的问题", "keeps entries from firstKeptEntryId")
        check(compactMessages[2].role == "assistant" && compactMessages[2].text == "新的回答", "keeps entries after compaction")

        let stepOne = answerSteps(terminal: "t1",
                                  answers: [["questionIndex": 0, "optionIndexes": [1]]],
                                  questions: [["multiSelect": false, "optionCount": 2]], cancel: false)
        check(stepOne.error == nil && stepOne.steps == [["keys", "t1", "2"]], "single option step")
        let stepCustom = answerSteps(terminal: "t1",
                                     answers: [["questionIndex": 0, "text": "自己写"]],
                                     questions: [["multiSelect": false, "optionCount": 2]], cancel: false)
        check(stepCustom.steps == [["keys", "t1", "3"], ["send", "--force", "t1", "自己写"]], "single custom step")
        let stepMultiQuestion = answerSteps(terminal: "t1",
                                            answers: [["questionIndex": 0, "optionIndexes": [0]],
                                                      ["questionIndex": 1, "optionIndexes": [1]]],
                                            questions: [["multiSelect": false, "optionCount": 2],
                                                       ["multiSelect": false, "optionCount": 2]], cancel: false)
        check(stepMultiQuestion.steps == [["keys", "t1", "1"], ["keys", "t1", "2"], ["keys", "t1", "enter"]], "multi question submit step")
        let stepMultiSelect = answerSteps(terminal: "t1",
                                          answers: [["questionIndex": 0, "optionIndexes": [0, 2]]],
                                          questions: [["multiSelect": true, "optionCount": 3]], cancel: false)
        check(stepMultiSelect.steps == [["keys", "t1", "1"], ["keys", "t1", "3"], ["keys", "t1", "up"], ["keys", "t1", "enter"]], "multi select steps")
        let stepMultiCustom = answerSteps(terminal: "t1",
                                          answers: [["questionIndex": 0, "optionIndexes": [0], "text": "补充"]],
                                          questions: [["multiSelect": true, "optionCount": 2]], cancel: false)
        check(stepMultiCustom.steps == [["keys", "t1", "1"], ["keys", "t1", "3"], ["send", "--force", "t1", "补充"]], "multi custom steps")

        print(ok ? "selftest ok" : "selftest failed")
        return ok
    }
}
