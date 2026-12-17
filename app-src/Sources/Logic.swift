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
    let active: Bool
    let agents: [AgentDTO]
    let terminal: String?
    let status: String?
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

struct ChatMessageDTO: Codable, Equatable {
    let role: String
    let text: String
    let tools: [String]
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

struct PiSessionDTO: Codable {
    let messages: [ChatMessageDTO]
    let questionnaires: [QuestionnaireDTO]
}

struct ChatDTO: Codable {
    let spaceId: String
    let terminal: String?
    let status: String?
    let messages: [ChatMessageDTO]
    let questionnaires: [QuestionnaireDTO]
    let error: String?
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

struct StateSnapshot {
    let spaces: [SpaceDTO]
    let machines: [String: String]
    let cwds: [String: String]
    let working: Bool
    let workingCount: Int
    let error: String?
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
            spaces.append(SpaceDTO(id: id, name: name, machine: machine, active: active,
                                   agents: agents, terminal: preferred?.terminal, status: preferred?.status))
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

    static func parsePiMessages(_ data: Data, limit: Int = 40) -> [ChatMessageDTO] {
        parsePiSession(data, limit: limit).messages
    }

    static func parsePiSession(_ data: Data, limit: Int = 40) -> PiSessionDTO {
        var messages: [ChatMessageDTO] = []
        var calls: [QuestionnaireDTO] = []
        var answered = Set<String>()
        let lines = data.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: true)
        for rawLine in lines {
            let head = String(decoding: rawLine.prefix(500), as: UTF8.self)
            let isUserOrAssistant = head.contains("\"role\":\"user\"") || head.contains("\"role\":\"assistant\"")
            let isQuestionResult = head.contains("\"role\":\"toolResult\"") && head.contains("\"toolName\":\"ask_user_question\"")
            if !isUserOrAssistant && !isQuestionResult { continue }
            guard let obj = try? JSONSerialization.jsonObject(with: Data(rawLine)) as? [String: Any] else { continue }
            guard (obj["type"] as? String) == "message",
                  let message = obj["message"] as? [String: Any] else { continue }
            let role = message["role"] as? String ?? ""
            if role == "toolResult" {
                if (message["toolName"] as? String) == "ask_user_question",
                   let toolCallId = message["toolCallId"] as? String {
                    answered.insert(toolCallId)
                }
                continue
            }
            guard role == "user" || role == "assistant" else { continue }
            var texts: [String] = []
            var tools: [String] = []
            if let content = message["content"] as? String {
                if !content.isEmpty { texts.append(content) }
            } else if let parts = message["content"] as? [[String: Any]] {
                for part in parts {
                    let type = part["type"] as? String ?? ""
                    if type == "text", let text = part["text"] as? String,
                       !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        texts.append(text)
                    } else if role == "assistant" && type == "toolCall",
                              let name = part["name"] as? String, !name.isEmpty {
                        if !tools.contains(name) { tools.append(name) }
                        if name == "ask_user_question",
                           let toolCallId = part["id"] as? String,
                           let arguments = part["arguments"] as? [String: Any],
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
                            calls.append(QuestionnaireDTO(toolCallId: toolCallId, questions: questions))
                        }
                    }
                }
            }
            let text = texts.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if text.isEmpty { continue }
            messages.append(ChatMessageDTO(role: role, text: text, tools: tools))
        }
        if messages.count > limit {
            messages = Array(messages.suffix(limit))
        }
        let pending = calls.filter { !answered.contains($0.toolCallId) }
        return PiSessionDTO(messages: messages, questionnaires: pending)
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
        {"type":"message","message":{"role":"user","content":[{"type":"text","text":"你好"}]}}
        {"type":"message","message":{"role":"assistant","content":[{"type":"thinking","thinking":"隐藏"},{"type":"toolCall","name":"bash"},{"type":"text","text":"好的"}]}}
        {"type":"message","message":{"role":"toolResult","content":[{"type":"text","text":"大输出"}]}}
        {"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","name":"read"}]}}
        not json
        """
        let messages = parsePiMessages(Data(pi.utf8))
        check(messages.count == 2, "keeps only messages with text")
        check(messages[0].role == "user" && messages[0].text == "你好", "user text")
        check(messages[1].role == "assistant" && messages[1].text == "好的" && messages[1].tools == ["bash"], "assistant text and tool")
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
