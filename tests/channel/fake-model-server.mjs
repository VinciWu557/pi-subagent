#!/usr/bin/env node
// Fake OpenAI-compatible endpoint for deterministic experiments.
// Logs every request (message count + bytes) so callers can measure context growth.
import { createServer } from "node:http";
import { appendFileSync, writeFileSync } from "node:fs";

const port = Number(process.env.FAKE_PORT || 8791);
const logPath = process.env.FAKE_LOG;
let requestCount = 0;

function logLine(value) {
	if (!logPath) return;
	appendFileSync(logPath, `${JSON.stringify(value)}\n`);
}

function sse(res, payload) {
	res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function chunk(delta, finish = null) {
	return {
		id: "chatcmpl-fake",
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1000),
		model: "fake-1",
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
}

const server = createServer((req, res) => {
	if (req.method !== "POST") {
		res.writeHead(404).end();
		return;
	}
	let body = "";
	req.on("data", (part) => (body += part));
	req.on("end", async () => {
		let payload;
		try {
			payload = JSON.parse(body);
		} catch {
			res.writeHead(400).end("bad json");
			return;
		}
		const messages = payload.messages ?? [];
		const lastUser = [...messages].reverse().find((m) => m.role === "user");
		const lastText = typeof lastUser?.content === "string"
			? lastUser.content
			: (lastUser?.content ?? []).map((b) => b.text ?? "").join(" ");
		const n = ++requestCount;
		logLine({
			t: Date.now(),
			n,
			bytes: body.length,
			messages: messages.length,
			roles: messages.map((m) => m.role),
			shape: messages.map((m) => {
				const text = typeof m.content === "string" ? m.content : (m.content ?? []).map((b) => b.text ?? `[${b.type}]`).join(" ");
				return `${m.role}:${String(text).slice(0, 80)}`;
			}),
			tools: (payload.tools ?? []).map((t) => t.function?.name),
			lastUserText: lastText.slice(0, 400),
			stream: payload.stream === true,
		});

		// Hold the turn open for a while so steer/followUp can be probed mid-stream.
		const slow = /SLOW (\d+)/.exec(lastText);
		const holdMs = slow ? Number(slow[1]) : 0;
		// Ask for a tool call once per user turn: repeating it after a tool result would loop forever.
		const toolName = messages.at(-1)?.role === "user" ? /TOOLCALL (\w+)/.exec(lastText)?.[1] : undefined;

		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});

		const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
		sse(res, chunk({ role: "assistant", content: "" }));
		if (holdMs > 0) await wait(holdMs);

		if (toolName) {
			sse(res, chunk({
				tool_calls: [{
					index: 0,
					id: `call_${n}`,
					type: "function",
					function: { name: toolName, arguments: "{}" },
				}],
			}));
			sse(res, chunk({}, "tool_calls"));
		} else {
			// Summarization requests echo which of our experiment markers they were handed, so a
			// post-compaction context tells us exactly what the summary absorbed.
			const allText = messages.map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((b) => b.text ?? "").join(" "))).join("\n");
			const markers = [...new Set(allText.match(/EXP-[A-Z]+-MARKER/g) ?? [])];
			const summarizing = allText.includes("summarization assistant");
			const text = summarizing && markers.length > 0
				? `FAKE-SUMMARY-ABSORBED ${markers.join(",")}`
				: `FAKE-REPLY ${n}`;
			for (const word of text.split(" ")) {
				sse(res, chunk({ content: `${word} ` }));
			}
			sse(res, chunk({}, "stop"));
		}
		if (payload.stream_options?.include_usage) {
			sse(res, {
				id: "chatcmpl-fake",
				object: "chat.completion.chunk",
				created: Math.floor(Date.now() / 1000),
				model: "fake-1",
				choices: [],
				usage: { prompt_tokens: Math.ceil(body.length / 4), completion_tokens: 4, total_tokens: Math.ceil(body.length / 4) + 4 },
			});
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});
});

server.listen(port, "127.0.0.1", () => {
	if (logPath) writeFileSync(logPath, "");
	process.stdout.write(`fake-model listening on ${port}\n`);
});
