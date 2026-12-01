// The parent's own shutdown kills its busy children and then marks them "interrupted" before it
// exits, so nothing was delivered. On the next start the aborted line and the interrupted status
// describe the same ending, and the channel has to say it once.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Harness, main, makeAgentDir, ROOT, shortAgentDir, sleep, startFake } from "./lib.mjs";

const REPO = join(ROOT, "..", "..");
const EXT = [join(REPO, "index.ts"), join(ROOT, "ext", "exp.ts")];
let fails = 0;

await main(async () => {
	const h = new Harness("c14-stopchildren", { extensions: EXT });
	h.agentDir = shortAgentDir(join(h.dir, "agentdir"), 8895);
	h.fakeLog = join(h.dir, "fake.log");
	const server = await startFake(8895, h.fakeLog);
	const parentSession = join(h.dir, "parent-session.jsonl");
	const parentSessionId = "01a22c95-0000-7000-8000-00000000c14a";
	writeFileSync(parentSession, `${JSON.stringify({ type: "session", version: 3, id: parentSessionId, timestamp: new Date().toISOString(), cwd: h.dir })}\n`);
	const runDir = join(h.agentDir, "subagents", "c14child");
	const work = makeAgentDir(join(h.dir, "work"));
	const now = new Date().toISOString();
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "run.json"), JSON.stringify({
		version: 1, handle: "c14child", tmuxSession: "pi-subagent-c14child", runDir,
		parentSessionId, parentSessionFile: parentSession, sessionFile: join(runDir, "session.jsonl"),
		cwd: work, provider: "fake", model: "fake-1", thinking: "off", createdAt: now,
	}, null, 2));
	writeFileSync(join(runDir, "status.json"), JSON.stringify({ version: 1, state: "starting", hasStarted: false, updatedAt: now }, null, 2));

	// A real child, busy in a turn, killed the way `stopChildren` kills it.
	h.start(["--session", join(runDir, "session.jsonl")], { PI_SUBAGENT_RUN_DIR: runDir });
	await h.waitFor((e) => e.kind === "session_start", 20000, "child session_start");
	await sleep(800);
	h.prompt("SLOW 20000 say something");
	await h.waitFor((e) => e.kind === "agent_start", 20000, "turn starts");
	await sleep(1500);
	h.child.kill("SIGTERM");
	await h.exited;
	await sleep(1200);
	const afterKill = JSON.parse(readFileSync(join(runDir, "status.json"), "utf8"));
	const events = readFileSync(join(runDir, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
	check("the signal writes the aborted line", events.length === 1, JSON.stringify(events));

	// What `stopChildren` writes after the kill, before the parent exits with nothing delivered.
	writeFileSync(join(runDir, "status.json"), JSON.stringify({
		...afterKill, state: "interrupted", updatedAt: new Date().toISOString(),
	}, null, 2));

	// The next start, on the same session file.
	const parent = new Harness("c14-parent", { extensions: EXT });
	parent.agentDir = h.agentDir;
	parent.fakeLog = h.fakeLog;
	parent.start(["--session", parentSession]);
	// An aborted ending is appended without waking the parent, so a turn never starts. The driver's
	// RPC stream and the cursor file are the artifacts to read.
	const cursorPath = join(runDir, "delivered.json");
	for (let i = 0; i < 40 && !existsSync(cursorPath); i++) await sleep(250);
	await sleep(3000);
	const rpc = readFileSync(parent.rpcLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	const notices = rpc.filter((e) => e.type === "message_start" && e.message?.customType === "subagent.completion");
	check("one ending is reported once", notices.length === 1, `${notices.length} notices: ${notices.map((n) => n.message.content).join(" | ")}`);
	check("the notice is the line, not a digest", notices[0]?.message.content.startsWith("[subagent c14child] was interrupted"), notices[0]?.message.content);
	check("the cursor records the ending", existsSync(cursorPath) && JSON.parse(readFileSync(cursorPath, "utf8")).seq === 1);
	await parent.stop().catch(() => {});
	server.stop();
	report("c14 stopChildren");
}).finally(() => process.exit(fails === 0 ? 0 : 1));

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
