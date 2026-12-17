const fs = require("fs");
const file = process.argv[1];
const lines = fs.readFileSync(file, "utf8").split("\n");
const messages = [];
const calls = [];
const answered = new Set();

for (const line of lines) {
  if (!line.startsWith('{"type":"message"')) continue;
  const head = line.slice(0, 400);
  const isToolResult = head.includes('"role":"toolResult"');
  const isQuestionResult = isToolResult && head.includes('"toolName":"ask_user_question"');
  if (isToolResult && !isQuestionResult) continue;

  let data;
  try {
    data = JSON.parse(line);
  } catch (_) {
    continue;
  }
  const message = data.message || {};
  const role = message.role;

  if (role === "toolResult") {
    if (message.toolName === "ask_user_question" && typeof message.toolCallId === "string") {
      answered.add(message.toolCallId);
    }
    continue;
  }
  if (role !== "user" && role !== "assistant") continue;

  const texts = [];
  const tools = [];
  const content = message.content;
  if (typeof content === "string") {
    if (content.trim()) texts.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        texts.push(part.text);
      } else if (role === "assistant" && part.type === "toolCall") {
        if (typeof part.name === "string" && part.name && !tools.includes(part.name)) {
          tools.push(part.name);
        }
        if (
          part.name === "ask_user_question" &&
          typeof part.id === "string" &&
          part.arguments &&
          Array.isArray(part.arguments.questions)
        ) {
          const questions = part.arguments.questions.map((q) => ({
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
  if (!text) continue;
  messages.push({ role, text, tools });
  if (messages.length > 80) messages.shift();
}

const questionnaires = calls.filter((call) => !answered.has(call.toolCallId));
process.stdout.write(JSON.stringify({ messages, questionnaires }));
