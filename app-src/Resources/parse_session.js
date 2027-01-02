const fs = require("fs");
const file = process.argv[1];
const limit = parseInt(process.argv[2] || "10", 10) || 10;
const before = process.argv[3] || "";
let lines;
if (before) {
  lines = fs.readFileSync(file, "utf8").split("\n");
} else {
  // 只读文件尾部（按 1200 行足够覆盖 10 轮），避免远程每次解析几十 MB 的整份会话。
  let text = "";
  try {
    const fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    let want = Math.min(size, 1500000);
    for (;;) {
      const start = Math.max(0, size - want);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString("utf8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        if (nl >= 0) text = text.slice(nl + 1);
      }
      if (start === 0 || text.split("\n").length >= 1200) break;
      want *= 2;
      if (want > 64 * 1024 * 1024) break;
    }
    fs.closeSync(fd);
  } catch (_) { text = ""; }
  lines = text.split("\n");
}

function clip(text, limit) {
  return text.length > limit ? text.slice(0, limit) + "…" : text;
}

function toolSummary(args) {
  if (!args || typeof args !== "object") return "";
  let value;
  for (const key of ["command", "path", "queries", "query", "url", "pattern", "tool", "text"]) {
    const raw = args[key];
    if (typeof raw === "string" && raw.trim()) {
      value = raw;
      break;
    }
    if (Array.isArray(raw)) {
      const joined = raw.filter((v) => typeof v === "string").join(" ");
      if (joined) {
        value = joined;
        break;
      }
    }
  }
  if (value === undefined) {
    for (const key of Object.keys(args).sort()) {
      if (typeof args[key] === "string" && args[key]) {
        value = args[key];
        break;
      }
    }
  }
  if (!value) return "";
  const oneLine = value.split(/[\n\t]/).join(" ");
  return oneLine.length > 64 ? oneLine.slice(0, 64) + "…" : oneLine;
}

function toolDetail(args) {
  if (!args || typeof args !== "object") return "";
  const keys = Object.keys(args);
  if (!keys.length) return "";
  if (keys.length === 1 && typeof args[keys[0]] === "string") return clip(args[keys[0]], 1200);
  try {
    return clip(JSON.stringify(args, null, 2), 1200);
  } catch (_) {
    return "";
  }
}

function contentImage(content) {
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (part && part.type === "image" && typeof part.data === "string" && part.data.length <= 1600000) {
      const mime = typeof part.mimeType === "string" ? part.mimeType : "image/png";
      return `data:${mime};base64,${part.data}`;
    }
  }
  return null;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

const entries = [];
for (const line of lines) {
  if (!line.trim()) continue;
  let data;
  try {
    data = JSON.parse(line);
  } catch (_) {
    continue;
  }
  if (!data || data.type === "session") continue;
  entries.push(data);
}

// 与 TUI 一致：从最后一条沿 parentId 走回根，只取当前活动分支（/tree 留下的旧分支不显示）。
const byId = new Map();
for (const entry of entries) {
  if (typeof entry.id === "string") byId.set(entry.id, entry);
}
let last = entries[entries.length - 1];
let lastHasParent = Boolean(last && typeof last.parentId === "string" && byId.has(last.parentId));
let truncatedHead = Boolean(entries[0] && typeof entries[0].parentId === "string" && entries[0].parentId && !byId.has(entries[0].parentId));
let path = entries;
if (last && typeof last.id === "string" && byId.has(last.id) && (lastHasParent || entries.length === 1)) {
  const chain = [];
  let current = byId.get(last.id);
  while (current) {
    chain.push(current);
    current = current.parentId ? byId.get(current.parentId) : null;
  }
  chain.reverse();
  path = chain;
}

// 压缩：最新的 compaction 取代它之前被摘要的条目，摘要排在最前，与 TUI 渲染一致。
let visible = path;
let compaction = null;
for (const entry of path) {
  if (entry.type === "compaction") compaction = entry;
}
if (compaction) {
  const idx = path.indexOf(compaction);
  const kept = [];
  let foundFirst = false;
  for (let i = 0; i < idx; i++) {
    const entry = path[i];
    if (entry.id === compaction.firstKeptEntryId) foundFirst = true;
    if (foundFirst && !(entry.type === "message" && entry.message && entry.message.role === "system")) {
      kept.push(entry);
    }
  }
  visible = [compaction, ...kept, ...path.slice(idx + 1)];
}

const results = new Map();
const answered = new Set();
const calls = [];

for (const entry of visible) {
  if (entry.type !== "message") continue;
  const message = entry.message || {};
  if (message.role !== "toolResult") continue;
  if (typeof message.toolCallId === "string") {
    results.set(message.toolCallId, {
      state: message.isError ? "error" : "done",
      output: clip(contentText(message.content), 2500),
      image: contentImage(message.content),
    });
    if (message.toolName === "ask_user_question") answered.add(message.toolCallId);
  }
}

const messages = [];
let contextTokens = null;
let currentModel = null;
let currentProvider = null;
let currentThinking = null;

// 文件开头的 model_change / thinking_level_change 不在当前分支的父链上，单独扫一遍文件头 64KB，和本地解析一致。
{
  let head = "";
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(65536);
    head = buf.subarray(0, fs.readSync(fd, buf, 0, 65536, 0)).toString("utf8");
    fs.closeSync(fd);
  } catch (_) {
    head = "";
  }
  for (const line of head.split("\n")) {
    if (!line.includes("\"model_change\"") && !line.includes("\"thinking_level_change\"")) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (obj.type === "model_change") {
      if (typeof obj.modelId === "string" && obj.modelId) currentModel = obj.modelId;
      if (typeof obj.provider === "string" && obj.provider) currentProvider = obj.provider;
    } else if (obj.type === "thinking_level_change" && typeof obj.thinkingLevel === "string" && obj.thinkingLevel) {
      currentThinking = obj.thinkingLevel;
    }
  }
}

for (const entry of visible) {
  const ts = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) || 0 : 0;
  if (entry.type === "model_change") {
    if (typeof entry.modelId === "string" && entry.modelId) currentModel = entry.modelId;
    if (typeof entry.provider === "string" && entry.provider) currentProvider = entry.provider;
    continue;
  }
  if (entry.type === "thinking_level_change") {
    if (typeof entry.thinkingLevel === "string" && entry.thinkingLevel) currentThinking = entry.thinkingLevel;
    continue;
  }
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    contextTokens = null;
    const summary = typeof entry.summary === "string" ? entry.summary.trim() : "";
    if (summary) {
      messages.push({
        id: typeof entry.id === "string" ? entry.id : "",
        role: "note",
        kind: entry.type === "compaction" ? "compaction" : "branch",
        text: clip(summary, 4000),
        blocks: [],
        ts,
      });
    }
    continue;
  }
  if (entry.type === "custom_message") {
    if (entry.display === false) continue;
    const text = contentText(entry.content).trim();
    if (text) {
      messages.push({
        id: typeof entry.id === "string" ? entry.id : "",
        role: "note",
        kind: "custom",
        text: clip(text, 2000),
        blocks: [],
        ts,
      });
    }
    continue;
  }
  if (entry.type !== "message") continue;
  const message = entry.message || {};
  const role = message.role;
  if (role !== "user" && role !== "assistant") continue;
  if (role === "assistant" && message.usage && message.stopReason !== "aborted" && message.stopReason !== "error") {
    const u = message.usage;
    const total = Number(u.totalTokens) || (Number(u.input || 0) + Number(u.output || 0) + Number(u.cacheRead || 0) + Number(u.cacheWrite || 0));
    if (total > 0) contextTokens = total;
  }

  if (role === "assistant") calls.length = 0; // 只留最后一条助手消息里的提问
  const texts = [];
  const blocks = [];
  const content = message.content;
  if (typeof content === "string") {
    if (content.trim()) {
      texts.push(content);
      blocks.push({ type: "text", text: content, tool: null });
    }
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        texts.push(part.text);
        blocks.push({ type: "text", text: part.text, tool: null });
      } else if (role === "assistant" && part.type === "thinking") {
        const think = (typeof part.thinking === "string" ? part.thinking : typeof part.text === "string" ? part.text : "").trim();
        if (think) blocks.push({ type: "thinking", text: clip(think, 3500), tool: null });
      } else if (role === "assistant" && part.type === "toolCall" && typeof part.name === "string" && part.name) {
        const id = typeof part.id === "string" ? part.id : "";
        const args = part.arguments && typeof part.arguments === "object" ? part.arguments : null;
        const result = results.get(id);
        blocks.push({
          type: "tool",
          text: null,
          tool: {
            id,
            name: part.name,
            summary: toolSummary(args),
            state: result ? result.state : "pending",
            detail: toolDetail(args),
            output: result ? result.output : "",
            image: result ? (result.image || null) : null,
          },
        });
        if (
          part.name === "ask_user_question" &&
          typeof part.id === "string" &&
          args &&
          Array.isArray(args.questions)
        ) {
          const questions = args.questions.map((q) => ({
            header: typeof q.header === "string" ? q.header : "",
            question: typeof q.question === "string" ? q.question : "",
            multiSelect: !!q.multiSelect,
            options: (Array.isArray(q.options) ? q.options : []).map((o) => {
              const out = {
                label: typeof o.label === "string" ? o.label : "",
                description: typeof o.description === "string" ? o.description : "",
              };
              if (typeof o.preview === "string") out.preview = o.preview;
              return out;
            }),
          }));
          calls.push({ toolCallId: part.id, questions });
        }
      }
    }
  }
  const text = texts.join("\n").trim();
  if (role === "user" && text.startsWith("<hc>")) continue;
  if (role === "user") {
    if (!text) continue;
    messages.push({ id: typeof entry.id === "string" ? entry.id : "", role: "user", text, blocks, ts });
  } else if (blocks.length) {
    messages.push({
      id: typeof entry.id === "string" ? entry.id : "",
      role: "assistant",
      text,
      blocks,
      ts,
    });
  }
}

function roundWindowStart(list, rounds) {
  if (!(rounds > 0) || !list.length) return 0;
  let seen = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].role === "user") {
      seen += 1;
      if (seen >= rounds) return i;
    }
  }
  return 0;
}
// 与本地一致：只保留最近 2 张工具结果图片，避免远程 JSON 过大拖慢刷新。
let imageBudget = 2;
let recentCount = 0;
for (const msg of [...messages].reverse()) {
  recentCount += 1;
  if (msg.role !== "assistant" || !Array.isArray(msg.blocks)) continue;
  for (const block of [...msg.blocks].reverse()) {
    if (block && block.type === "tool" && block.tool && block.tool.image) {
      if (imageBudget > 0 && recentCount <= 4) imageBudget -= 1;
      else block.tool.image = null;
    }
  }
}

let hasEarlier = false;
let windowMessages = messages;
if (before) {
  const idx = messages.findIndex((m) => m.id === before);
  const prefix = idx >= 0 ? messages.slice(0, idx) : messages;
  const start = roundWindowStart(prefix, limit);
  hasEarlier = start > 0;
  windowMessages = prefix.slice(start);
} else {
  const start = roundWindowStart(messages, limit);
  hasEarlier = truncatedHead || start > 0;
  windowMessages = messages.slice(start);
}
// 只有最后一条消息是助手消息、而且没被中断时，它里面的提问才算没回答（被 Esc 取消的那轮不会再有结果）。
const tailEntry = visible[visible.length - 1];
const tailMessage = tailEntry && tailEntry.type === "message" ? tailEntry.message || {} : {};
const awaiting = !before && tailMessage.role === "assistant" && tailMessage.stopReason !== "aborted" && tailMessage.stopReason !== "error";
const questionnaires = awaiting ? calls.filter((call) => !answered.has(call.toolCallId)) : [];
process.stdout.write(JSON.stringify({
  messages: windowMessages,
  questionnaires,
  hasEarlier,
  model: currentModel,
  modelProvider: currentProvider,
  thinking: currentThinking,
  contextTokens,
}));
