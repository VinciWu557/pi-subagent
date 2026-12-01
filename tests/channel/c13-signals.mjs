// What a busy child leaves on disk when it is killed. `tmux kill-session`, `subagent stop` and the
// parent's own shutdown send SIGHUP/SIGTERM, so the graceful path is the common one. SIGKILL is the
// only death the child cannot write anything about, and the state it leaves is the only evidence.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Harness, main, makeAgentDir, ROOT, shortAgentDir, sleep, startFake } from "./lib.mjs";

const REPO = join(ROOT, "..", "..");
const EXT = [join(REPO, "index.ts"), join(ROOT, "ext", "exp.ts")];
let fails = 0;

await main(async () => {
	for (const [surface, port, signal] of [["SIGTERM", 8891, "SIGTERM"], ["SIGKILL", 8892, "SIGKILL"]]) {
		const observed = await killBusyChild(surface, port, signal);
		const graceful = signal === "SIGTERM";
		check(`${surface}: the busy child is mid-turn`, observed.stateWhileBusy === "busy", observed.stateWhileBusy);
		check("the launcher owns the pid (the child writes none)", observed.pidWrittenByChild === undefined, String(observed.pidWrittenByChild));
		if (graceful) {
			check("SIGTERM: the aborted turn writes its line", observed.events.length === 1 && observed.events[0].kind === "aborted", JSON.stringify(observed.events));
			check("SIGTERM: the process leaves \"exited\"", observed.stateAfter === "exited", observed.stateAfter);
		} else {
			check("SIGKILL: nothing is written", observed.events.length === 0);
			check("SIGKILL: the state still says \"busy\"", observed.stateAfter === "busy", observed.stateAfter);
		}
	}
	report("c13 signals");
}).finally(() => process.exit(fails === 0 ? 0 : 1));

/** Start a real child, put it in a slow turn, kill it, and read what it left behind. */
async function killBusyChild(surface, port, signal) {
	const h = new Harness(`c13-${surface.toLowerCase()}`, { extensions: EXT });
	h.agentDir = shortAgentDir(join(h.dir, "agentdir"), port);
	h.fakeLog = join(h.dir, "fake.log");
	const server = await startFake(port, h.fakeLog);
	const handle = `c13${surface.toLowerCase()}`;
	const runDir = join(h.agentDir, "subagents", handle);
	const work = makeAgentDir(join(h.dir, "work"));
	const now = new Date().toISOString();
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "run.json"), JSON.stringify({
		version: 1, handle, tmuxSession: `pi-subagent-${handle}`, runDir,
		sessionFile: join(runDir, "session.jsonl"), cwd: work, provider: "fake", model: "fake-1",
		thinking: "off", createdAt: now,
	}, null, 2));
	writeFileSync(join(runDir, "status.json"), JSON.stringify({ version: 1, state: "starting", hasStarted: false, updatedAt: now }, null, 2));

	h.start(["--session", join(runDir, "session.jsonl")], { PI_SUBAGENT_RUN_DIR: runDir });
	await h.waitFor((e) => e.kind === "session_start", 20000, "child session_start");
	await sleep(800);
	h.prompt("SLOW 20000 say something");
	await h.waitFor((e) => e.kind === "agent_start", 20000, "turn starts");
	await sleep(1500);
	const busy = JSON.parse(readFileSync(join(runDir, "status.json"), "utf8"));
	h.child.kill(signal);
	await h.exited;
	await sleep(1500);
	const status = JSON.parse(readFileSync(join(runDir, "status.json"), "utf8"));
	const eventsPath = join(runDir, "events.jsonl");
	const events = existsSync(eventsPath)
		? readFileSync(eventsPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
		: [];
	server.stop();
	await h.stop();
	return { pidWrittenByChild: busy.pid, stateWhileBusy: busy.state, stateAfter: status.state, events };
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
