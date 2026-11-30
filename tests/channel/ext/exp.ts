// Experiment extension: drives pi.sendMessage variants from an out-of-band control
// directory and traces every lifecycle event with monotonic timestamps.
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// performance.now() already ran before this module loaded, so anchor the epoch at process start.
const EPOCH = Math.round(Date.now() - performance.now());
const tracePath = process.env.EXP_TRACE ?? "/tmp/exp-trace.jsonl";
const ctlDir = process.env.EXP_CTL ?? "/tmp/exp-ctl";
const tag = process.env.EXP_TAG ?? "pid";
const nonce = Math.random().toString(36).slice(2, 7);
process.on("unhandledRejection", (error) => {
	trace("unhandledRejection", { error: String(error), stack: (error as Error)?.stack });
});

function now(): number {
	return performance.now();
}

function trace(kind: string, extra: Record<string, unknown> = {}): void {
	appendFileSync(
		tracePath,
		`${JSON.stringify({ t: Number(now().toFixed(2)), wall: Date.now(), epoch: EPOCH, tag, kind, ...extra })}\n`,
	);
}

function preview(value: unknown): string {
	if (typeof value === "string") return value.length > 220 ? `${value.slice(0, 220)}…` : value;
	try {
		const text = JSON.stringify(value);
		return text.length > 220 ? `${text.slice(0, 220)}…` : text;
	} catch {
		return "<unserializable>";
	}
}

function messageSummary(message: unknown): Record<string, unknown> {
	const record = (message ?? {}) as Record<string, unknown>;
	const role = record.role;
	const content = record.content;
	const parts = Array.isArray(content)
		? content.map((block) => {
				const b = block as Record<string, unknown>;
				if (b.type === "text") return { type: "text", text: preview(b.text) };
				if (b.type === "toolCall") return { type: "toolCall", name: b.name, id: b.id };
				return { type: b.type };
			})
		: preview(content);
	return {
		role,
		customType: record.customType,
		display: record.display,
		stopReason: record.stopReason,
		content: parts,
		usage: record.usage,
	};
}

export default function experimentExtension(pi: ExtensionAPI) {
	let ctxRef: ExtensionContext | undefined;
	mkdirSync(ctlDir, { recursive: true });
	trace("load", { pid: process.pid, nonce });

	const snapshot = (): Record<string, unknown> => ({
		isIdle: ctxRef?.isIdle(),
		hasPendingMessages: ctxRef?.hasPendingMessages(),
		contextUsage: ctxRef?.getContextUsage(),
		sessionFile: ctxRef?.sessionManager.getSessionFile(),
		sessionId: ctxRef?.sessionManager.getSessionId(),
		mode: ctxRef?.mode,
	});

	const runCommand = async (command: Record<string, unknown>): Promise<void> => {
		const id = command.id;
		const op = command.op;
		trace("ctl", { id, op, command });
		try {
			if (op === "snapshot") {
				trace("ctl.result", { id, snapshot: snapshot() });
			} else if (op === "sendMessage") {
				const options: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" } = {};
				if (command.triggerTurn !== undefined) options.triggerTurn = command.triggerTurn === true;
				if (command.deliverAs !== undefined) {
					options.deliverAs = command.deliverAs as "steer" | "followUp" | "nextTurn";
				}
				const startedAt = now();
				pi.sendMessage(
					{
						customType: (command.customType as string) ?? "exp",
						content: (command.content as string) ?? "EXP-PAYLOAD",
						display: command.display === undefined ? true : command.display === true,
						details: command.details,
					},
					options,
				);
				trace("ctl.result", { id, nonce, sent: true, syncReturnMs: Number((now() - startedAt).toFixed(2)), options, idle: ctxRef?.isIdle() });
			} else if (op === "sendUserMessage") {
				pi.sendUserMessage(String(command.content ?? "EXP-USER-PAYLOAD"), {
					deliverAs: command.deliverAs as "steer" | "followUp" | undefined,
				});
				trace("ctl.result", { id, sentUser: true });
			} else if (op === "appendEntry") {
				pi.appendEntry(String(command.customType ?? "exp-entry"), command.data);
				trace("ctl.result", { id, appended: true });
			} else if (op === "delaySend") {
				const ms = Number(command.ms ?? 100);
				setTimeout(() => {
					try {
						pi.sendMessage(
							{
								customType: (command.customType as string) ?? "exp-late",
								content: (command.content as string) ?? "EXP-LATE",
								display: true,
							},
							{
								triggerTurn: command.triggerTurn !== false,
								deliverAs: command.deliverAs as "steer" | "followUp" | "nextTurn" | undefined,
							},
						);
						trace("ctl.result", { id, lateSent: true, snapshot: snapshot() });
					} catch (error) {
						trace("ctl.error", { id, error: String(error) });
					}
				}, ms);
			} else if (op === "sendOnNextMessageEnd") {
				pendingEventSend = { customType: String(command.customType ?? "exp-event"), content: String(command.content ?? "EXP-FROM-EVENT") };
				trace("ctl.result", { id, armed: true });
			} else if (op === "armBurst") {
				burst = { delays: Array.isArray(command.delays) ? (command.delays as number[]) : [0, 80, 300, 1000], kind: String(command.kind ?? "sendMessage") };
				trace("ctl.result", { id, armed: true, delays: burst.delays, burstKind: burst.kind });
			} else if (op === "settleStress") {
				const count = Number(command.count ?? 12);
				const spreadMs = Number(command.spreadMs ?? 44);
				settleStress = { count, spreadMs, mode: String(command.mode ?? "sendMessage") };
				trace("ctl.result", { id, armed: true, count, spreadMs, mode: settleStress.mode });
			} else if (op === "dumpEntries") {
				const sm = ctxRef?.sessionManager as unknown as { getEntries?: () => unknown[]; getSessionFile?: () => string };
				const entries = sm?.getEntries?.() ?? [];
				trace("ctl.result", {
					id,
					sessionFile: sm?.getSessionFile?.(),
					count: entries.length,
					entries: entries.slice(-14).map((entry) => {
						const e = entry as { type?: string; customType?: string; data?: unknown; content?: unknown; role?: string };
						const content = typeof e.content === "string" ? e.content.slice(0, 60) : e.content;
						return { type: e.type, customType: e.customType, data: e.data, role: e.role, content };
					}),
				});
			} else if (op === "quit") {
				ctxRef?.shutdown();
			} else {
				trace("ctl.error", { id, error: `unknown op ${String(op)}` });
			}
		} catch (error) {
			trace("ctl.error", { id, error: String(error), stack: (error as Error)?.stack });
		}
	};

	let pendingEventSend: { customType: string; content: string } | undefined;
	let burst: { delays: number[]; kind: string } | undefined;
	let settleStress: { count: number; spreadMs: number; mode: string } | undefined;

	const poll = (): void => {
		let names: string[];
		try {
			names = readdirSync(ctlDir).filter((name) => name.endsWith(".json")).sort();
		} catch {
			return;
		}
		for (const name of names) {
			const path = join(ctlDir, name);
			let command: Record<string, unknown>;
			try {
				command = JSON.parse(readFileSync(path, "utf8"));
			} catch {
				continue;
			}
			unlinkSync(path);
			void runCommand(command);
		}
	};
	let pollTimer: ReturnType<typeof setInterval> | undefined;
	pollTimer = setInterval(poll, 50);
	pi.on("session_shutdown", () => {
		if (pollTimer) clearInterval(pollTimer);
	});

	const KEY = Symbol.for("exp.pi.identity");
	const previous = (globalThis as Record<symbol, unknown>)[KEY] as { pi: unknown; nonce: string } | undefined;
	(globalThis as Record<symbol, unknown>)[KEY] = { pi, nonce };
	pi.on("session_start", (event, ctx) => {
		ctxRef = ctx;
		trace("identity", {
			samePiAsBefore: previous ? previous.pi === pi : null,
			previousNonce: previous?.nonce ?? null,
			ctxHasSendMessage: typeof (ctx as unknown as Record<string, unknown>).sendMessage,
		});
		trace("session_start", { reason: (event as { reason?: string }).reason, snapshot: snapshot() });
	});
	pi.on("session_shutdown", (event) => {
		trace("session_shutdown", { reason: (event as { reason?: string }).reason });
	});	pi.on("agent_start", (_event, ctx) => {
		ctxRef = ctx;
		trace("agent_start", { snapshot: snapshot() });
	});
	pi.on("agent_end", (_event, ctx) => {
		ctxRef = ctx;
		trace("agent_end", { snapshot: snapshot() });
	});
	pi.on("agent_before_settle", (_event, ctx) => {
		ctxRef = ctx;
		trace("agent_before_settle", { snapshot: snapshot() });
	});
	pi.on("agent_settled", (_event, ctx) => {
		ctxRef = ctx;
		trace("agent_settled", { snapshot: snapshot() });
		if (settleStress) {
			const plan = settleStress;
			settleStress = undefined;
			for (let index = 0; index < plan.count; index++) {
				const delay = Math.round((plan.spreadMs / Math.max(plan.count - 1, 1)) * index);
				setTimeout(() => {
					const content = `EXP-STRESS-${String(index).padStart(2, "0")}`;
					trace("stress.fire", { index, delay, modo: plan.mode, idle: ctxRef?.isIdle?.() });
					try {
						if (plan.mode === "sendUserMessage") pi.sendUserMessage(content);
						else if (plan.mode === "noTrigger") pi.sendMessage({ customType: "exp-stress", content, display: true }, { triggerTurn: false });
						else pi.sendMessage({ customType: "exp-stress", content, display: true }, { triggerTurn: true });
					} catch (error) {
						trace("stress.error", { index, error: String(error) });
					}
				}, delay);
			}
		}
		if (!burst) return;
		const armed = burst;
		burst = undefined;
		for (const delay of armed.delays) {
			setTimeout(() => {
				const content = `EXP-BURST-${delay}`;
				const before = performance.now();
				trace("burst.fire", { delay, burstKind: armed.kind, idle: ctxRef?.isIdle?.() });
				if (armed.kind === "sendUserMessage") pi.sendUserMessage(content);
				else if (armed.kind === "sendMessageNoTrigger") pi.sendMessage({ customType: "exp-burst", content, display: true }, { triggerTurn: false });
				else pi.sendMessage({ customType: "exp-burst", content, display: true }, { triggerTurn: true });
				trace("burst.done", { delay, burstKind: armed.kind, syncMs: Number((performance.now() - before).toFixed(2)), idleAfter: ctxRef?.isIdle?.() });
			}, delay);
		}
	});
	pi.on("turn_start", (event) => trace("turn_start", { turnIndex: event.turnIndex }));
	pi.on("turn_end", (event) => trace("turn_end", { turnIndex: event.turnIndex }));
	pi.on("message_start", (event) => trace("message_start", { message: messageSummary(event.message) }));
	pi.on("message_end", (event) => {
		trace("message_end", { message: messageSummary(event.message) });
		if (!pendingEventSend) return;
		const armed = pendingEventSend;
		const role = (event.message as { role?: string })?.role;
		if (role === "custom") return;
		pendingEventSend = undefined;
		setTimeout(() => {
			trace("ctl.result", { nonce, eventSend: true, fromRole: role, customType: armed.customType });
			pi.sendMessage({ customType: armed.customType, content: armed.content, display: true }, { triggerTurn: true });
		}, 50);
	});
	pi.on("tool_execution_start", (event) =>
		trace("tool_execution_start", { toolName: event.toolName, toolCallId: event.toolCallId }),
	);
	pi.on("tool_execution_end", (event) =>
		trace("tool_execution_end", { toolName: event.toolName, toolCallId: event.toolCallId, isError: event.isError }),
	);
	pi.on("context", (event) => {
		const messages = (event as { messages?: unknown[] }).messages ?? [];
		trace("context", {
			count: messages.length,
			roles: messages.map((m) => (m as Record<string, unknown>).role),
			customTypes: messages
				.filter((m) => (m as Record<string, unknown>).role === "custom")
				.map((m) => (m as Record<string, unknown>).customType),
		});
	});

	pi.registerCommand("exp-reload", {
		description: "Experiment: reload extensions",
		handler: async (_args, ctx) => {
			trace("exp-reload.begin", { snapshot: { isIdle: ctx.isIdle() } });
			await ctx.reload();
		},
	});

	pi.registerTool({
		name: "exp_probe",
		description: "Experiment probe tool that echoes its argument.",
		parameters: {
			type: "object",
			properties: { note: { type: "string" } },
			required: [],
		} as never,
		execute: async (toolCallId, params) => {
			trace("exp_probe.execute", { toolCallId, params: params as Record<string, unknown> });
			return {
				content: [{ type: "text", text: `probe ok ${JSON.stringify(params)}` }],
				details: {},
			};
		},
	});

	// Snapshot of the session file so the harness can correlate trace and transcript.
	const sessionFile = process.env.PI_SESSION_FILE;
	if (sessionFile && existsSync(sessionFile)) {
		trace("session_file", { sessionFile });
	}
	writeFileSync(join(ctlDir, ".ready"), String(process.pid));
}
