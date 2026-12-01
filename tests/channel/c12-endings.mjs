// The three endings the push channel used to get wrong. d1 waits behind a live `subagent wait`
// marker, d2 is a second ending in the same run, and d3 is a record from before the channel existed
// (no pid), which must stay quiet instead of reading as a crash.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Harness, main, makeAgentDir, readTrace, ROOT, sleep, startFake } from "./lib.mjs";

const REPO = join(ROOT, "..", "..");
const EXT = [join(REPO, "index.ts"), join(ROOT, "ext", "exp.ts")];
let fails = 0;

await main(async () => {
	const h = new Harness("c12-endings", { extensions: EXT });
	h.fakeLog = join(h.dir, "fake.log");
	h.server = await startFake(8885, h.fakeLog);
	h.agentDir = makeAgentDir(join(h.dir, "agentdir"), 8885);
	// A chosen session id, so a fixture can name the parent before the parent exists.
	const sessionFile = join(h.dir, "session.jsonl");
	const sessionId = "01a22c95-0000-7000-8000-00000000c12a";
	writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: h.dir })}\n`);
	const common = { parentSessionId: sessionId, parentSessionFile: sessionFile, pid: await exitedProcess() };

	// d1: settled while a `wait` is printing the result, so the push channel has to stay quiet.
	const reading = makeRun(h, "d1", { ...common, status: { state: "exited", hasStarted: true } });
	appendFileSync(join(reading, "events.jsonl"), `${JSON.stringify({ version: 1, seq: 1, kind: "settled", at: new Date().toISOString(), text: "RESULT read-by-wait" })}\n`);
	writeFileSync(join(reading, "reading.json"), JSON.stringify({ version: 1, at: new Date().toISOString() }));

	// d2: finished one turn, then died in the next; only the death after line 1 is news.
	const second = makeRun(h, "d2", { ...common, status: { state: "busy", hasStarted: true } });
	appendFileSync(join(second, "events.jsonl"), `${JSON.stringify({ version: 1, seq: 1, kind: "settled", at: new Date().toISOString(), text: "RESULT first-turn" })}\n`);
	writeFileSync(join(second, "delivered.json"), JSON.stringify({ version: 1, seq: 1, at: new Date().toISOString() }));
	writeFileSync(join(second, "crashed.json"), JSON.stringify({ version: 1, kind: "crashed", afterSeq: 0, at: new Date().toISOString() }));

	// d3: a record from before this channel, with no pid to observe and no event line.
	makeRun(h, "d3", { parentSessionId: sessionId, status: { state: "exited", hasStarted: true } });

	// d4: busy, with the pid of a process that is certainly alive. Nothing to report.
	makeRun(h, "d4", { parentSessionId: sessionId, pid: process.pid, status: { state: "busy", hasStarted: true } });

	h.start(["--session", sessionFile]);
	await h.waitFor((e) => e.kind === "agent_settled", 20000, "parent settle");
	await sleep(3000);
	const atBoot = completions(h);

	// The reader is gone now, so the run owes the parent its result.
	rmSync(join(reading, "reading.json"), { force: true });
	await h.waitFor(
		(e) => e.kind === "message_start" && e.message?.customType === "subagent.completion" && JSON.stringify(e.message).includes("d1"),
		20000,
		"delivery once the read ended",
	);
	await sleep(2000);

	const all = completions(h);
	const text = (list) => list.map((m) => m.message.content).join("\n---\n");
	const boot = text(atBoot);
	check("a second ending in one run is reported", boot.includes("d2"), boot);
	check("nothing is delivered while a wait is reading", !boot.includes("d1"), boot);
	check("a record with no pid stays quiet", !text(all).includes("d3"));
	check("a live pid is never reported dead", !text(all).includes("d4"));
	check("one wakeup at boot", atBoot.length === 1, `${atBoot.length} messages`);
	check("the held result arrives once the read ends", text(all.slice(atBoot.length)).includes("RESULT read-by-wait"));
	check("a finished run is never also reported as dead", !text(all).includes("[subagent d1] crashed"));
	check("exactly one message per ending", all.length === 2, `${all.length} messages`);
	await h.stop();
	h.server.stop();
	report("c12 endings");
}).finally(() => process.exit(fails === 0 ? 0 : 1));

function completions(h) {
	return readTrace(h.tracePath).filter((e) => e.kind === "message_start" && e.message?.customType === "subagent.completion");
}

/** A pid that is certainly gone, so a run dir can say "this process ended". */
async function exitedProcess() {
	const child = spawn("sleep", ["0"], { stdio: "ignore" });
	await new Promise((resolve) => child.once("exit", resolve));
	return child.pid;
}

function makeRun(h, handle, { status = {}, ...descriptor } = {}) {
	const runDir = join(h.agentDir, "subagents", handle);
	mkdirSync(runDir, { recursive: true });
	const now = new Date().toISOString();
	writeFileSync(join(runDir, "run.json"), JSON.stringify({
		version: 1, handle, tmuxSession: `pi-subagent-${handle}`, runDir,
		sessionFile: join(runDir, "session.jsonl"), cwd: runDir, provider: "fake", model: "fake-1",
		thinking: "off", createdAt: now, ...descriptor,
	}, null, 2));
	writeFileSync(join(runDir, "status.json"), JSON.stringify({
		version: 1, state: "starting", hasStarted: false, updatedAt: now, ...status,
	}, null, 2));
	return runDir;
}

function check(name, pass, detail = "") {
	if (pass) {
		console.log(`ok   ${name}`);
		return;
	}
	console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
	fails++;
}

function report(name) {
	console.log(fails === 0 ? `PASS ${name}` : `FAIL ${name}`);
}
