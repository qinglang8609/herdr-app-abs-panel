/**
 * herdr-float 流式桥接扩展：把 pi 的流式事件写到会话文件旁边的 <session>.live 文件，
 * 供 HerdrFloatDialog 实时显示正在生成的思考/正文/工具调用。
 * 只追加小事件，不参与对话上下文，也不改任何输入输出。
 */
import { appendFileSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function herdrStream(pi: ExtensionAPI) {
	let file: string | null = null;
	let buf: string[] = [];
	let timer: ReturnType<typeof setTimeout> | null = null;

	const flush = () => {
		if (timer) { clearTimeout(timer); timer = null; }
		if (!file || !buf.length) return;
		const chunk = buf.join("");
		buf = [];
		try { appendFileSync(file, chunk); } catch {}
	};

	const queue = (obj: Record<string, unknown>) => {
		if (!file) return;
		buf.push(JSON.stringify({ ts: Date.now(), ...obj }) + "\n");
		if (!timer) timer = setTimeout(flush, 60);
	};

	const ensureFile = (ctx: any) => {
		let sessionFile: string | undefined;
		try { sessionFile = ctx?.sessionManager?.getSessionFile?.(); } catch {}
		if (!sessionFile) { file = null; return; }
		const next = sessionFile + ".live";
		if (next === file) return;
		file = next;
		buf = [];
		try { writeFileSync(file, ""); } catch {}
	};

	pi.on("session_start", async (_event, ctx) => { ensureFile(ctx); });

	pi.on("message_start", async (event: any, ctx: any) => {
		ensureFile(ctx);
		if (event?.message?.role === "assistant") queue({ t: "msg_start" });
	});

	pi.on("message_update", async (event: any, ctx: any) => {
		ensureFile(ctx);
		const a = event?.assistantMessageEvent;
		if (!a) return;
		if (a.type === "text_delta" && typeof a.delta === "string") {
			queue({ t: "delta", k: "text", d: a.delta });
		} else if (a.type === "thinking_delta" && typeof a.delta === "string") {
			queue({ t: "delta", k: "thinking", d: a.delta });
		}
	});

	pi.on("message_end", async (event: any, ctx: any) => {
		ensureFile(ctx);
		if (event?.message?.role === "assistant") {
			queue({ t: "msg_end" });
			flush();
		}
	});

	pi.on("tool_execution_start", async (event: any, ctx: any) => {
		ensureFile(ctx);
		queue({ t: "tool", ph: "start", id: event?.toolCallId, name: event?.toolName, args: event?.args ?? null });
	});

	pi.on("tool_execution_end", async (event: any, ctx: any) => {
		ensureFile(ctx);
		queue({ t: "tool", ph: "end", id: event?.toolCallId, err: !!event?.isError });
	});

	const partialText = (result: any): string => {
		const content = result?.content;
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			return content.map((part: any) => (part && typeof part.text === "string" ? part.text : "")).join("");
		}
		return "";
	};

	pi.on("tool_execution_update", async (event: any, ctx: any) => {
		ensureFile(ctx);
		const id = event?.toolCallId;
		const text = partialText(event?.partialResult);
		if (!id || !text) return;
		queue({ t: "tool_out", id, out: text.length > 2500 ? text.slice(-2500) : text });
	});

	pi.on("agent_start", async (_event, ctx) => {
		ensureFile(ctx);
		// 每轮开始时清空事件文件：只保留当前轮，文件不会无限长大；对话窗按字节偏移读，大小变小会自动重置。
		if (file) { try { writeFileSync(file, ""); } catch {} }
		buf = [];
		queue({ t: "agent", ph: "start" });
	});
	pi.on("agent_settled", async (_event, ctx) => { ensureFile(ctx); queue({ t: "agent", ph: "settled" }); flush(); });
	pi.on("session_shutdown", async () => { flush(); });
	process.on("exit", flush);
}
