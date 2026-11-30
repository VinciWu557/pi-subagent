// Shared harness helpers: spawn `pi --mode rpc`, drive it over JSONL, read the
// extension trace. Everything is timestamped so latency numbers are real.
import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = dirname(fileURLToPath(import.meta.url));
/** Outputs land in the temp directory so a test run never writes into the checkout. */
export const OUT = join(tmpdir(), "pi-subagent-tests");
/** The CLI under test: `PI_BIN`, or whatever `pi` resolves to on PATH. */
export const PI_CLI = process.env.PI_BIN || "pi";

export function freshDir(path) {
	rmSync(path, { recursive: true, force: true });
	mkdirSync(path, { recursive: true });
	return path;
}

/** A per-experiment PI_CODING_AGENT_DIR: runs, sessions and config stay out of the shared one. */
export function makeAgentDir(target, port = 8791) {
	freshDir(target);
	for (const file of ["models.json", "settings.json"]) {
		const source = join(ROOT, "agentdir", file);
		if (!existsSync(source)) continue;
		const target_ = join(target, file);
		if (file === "models.json") {
			writeFileSync(target_, readFileSync(source, "utf8").replaceAll("127.0.0.1:8791", `127.0.0.1:${port}`));
			continue;
		}
		copyFileSync(source, target_);
	}
	return target;
}

/**
 * A private model server per experiment: the log is then exactly this experiment's requests, which
 * is what the token measurements need. Resolves once the port answers.
 */
export async function startFake(port, logPath) {
	const child = spawn(process.execPath, [join(ROOT, "fake-model-server.mjs")], {
		cwd: ROOT,
		env: { ...process.env, FAKE_PORT: String(port), FAKE_LOG: logPath },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.on("data", (data) => {
		stderr += data.toString();
	});
	for (let attempt = 0; attempt < 100; attempt++) {
		try {
			// Any HTTP answer means something is listening on that port; the server has no index route.
			await fetch(`http://127.0.0.1:${port}/v1/models`);
			return { port, stop: () => child.kill("SIGKILL"), child };
		} catch {
			// not listening yet
		}
		await sleep(50);
	}
	child.kill("SIGKILL");
	throw new Error(`fake server on ${port} did not start: ${stderr.slice(0, 400)}`);
}

/**
 * Unix socket paths cap out around 104 bytes, and out/<name>/agentdir/subagents/<handle> is right at
 * that limit. Keep the real state in /tmp and expose it through a symlink for inspection.
 */
export function shortAgentDir(linkPath, port = 8791) {
	rmSync(linkPath, { recursive: true, force: true });
	const target = mkdtempSync(join(tmpdir(), "pi-sub-exp-"));
	makeAgentDir(target, port);
	symlinkSync(target, linkPath);
	return target;
}

export function readTrace(path) {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

export class Harness {
	constructor(name, options = {}) {
		this.name = name;
		this.dir = join(OUT, name);
		// A restart reuses the same directory: the previous run's sessions and agent dir are the point.
		if (options.wipe === false) mkdirSync(this.dir, { recursive: true });
		else freshDir(this.dir);
		this.sessions = join(this.dir, "sessions");
		mkdirSync(this.sessions, { recursive: true });
		this.tracePath = join(this.dir, "trace.jsonl");
		this.ctlDir = join(this.dir, "ctl");
		mkdirSync(this.ctlDir, { recursive: true });
		this.fakeLog = options.fakeLog ?? join(OUT, "fake.log");
		this.agentDir = options.agentDir ?? join(ROOT, "agentdir");
		this.extensions = options.extensions ?? [join(ROOT, "ext", "exp.ts")];
		this.identity = {};
		this.rpcLog = join(this.dir, "rpc.jsonl");
		this.stderrLog = join(this.dir, "stderr.log");
		if (!options.keepTrace) writeFileSync(this.tracePath, "");
		writeFileSync(this.rpcLog, "");
		this.child = null;
		this.traceCursor = 0;
	}

	env(extra = {}) {
		// The parent agent's own PI_* variables (PI_SESSION_FILE, PI_SESSION_ID, PI_SUBAGENT_RUN_DIR …)
		// must not leak into the experiment process: they would point the child at the parent's session.
		const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PI_")));
		return {
			...inherited,
			PI_CODING_AGENT_DIR: this.agentDir,
			EXP_TRACE: this.tracePath,
			EXP_CTL: this.ctlDir,
			EXP_TAG: this.name,
			FAKE_LOG: this.fakeLog,
			...extra,
		};
	}

	start(extraArgs = [], envExtra = {}) {
		const args = [
			"--mode", "rpc",
			"--provider", "fake",
			"--model", "fake-1",
			"--no-skills",
			"--no-context-files",
			"--session-dir", this.sessions,
			...this.extensions.flatMap((path) => ["--extension", path]),
			...extraArgs,
		];
		const child = spawn(PI_CLI, args, {
			cwd: this.dir,
			env: this.env(envExtra),
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child = child;
		this.buffer = "";
		child.stdout.on("data", (data) => {
			this.buffer += data.toString();
			let index;
			while ((index = this.buffer.indexOf("\n")) >= 0) {
				const line = this.buffer.slice(0, index);
				this.buffer = this.buffer.slice(index + 1);
				if (!line.trim()) continue;
				appendFileSync(this.rpcLog, `${line}\n`);
				try {
					this.onRpcEvent?.(JSON.parse(line));
				} catch {}
			}
		});
		child.stderr.on("data", (data) => appendFileSync(this.stderrLog, data.toString()));
		this.exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
		return this;
	}

	send(command) {
		this.child.stdin.write(`${JSON.stringify({ id: `h${Date.now()}${Math.random().toString(36).slice(2, 6)}`, ...command })}\n`);
	}

	prompt(message) {
		this.send({ type: "prompt", message });
	}

	/**
	 * Wait for a NEW trace event (in the same order the trace grows). The cursor advances on every
	 * match, so a later call cannot resolve against an older agent_settled … which would make every
	 * latency measurement after the first turn meaningless.
	 */
	async waitFor(predicate, timeoutMs = 20000, label = "condition") {
		const startedAt = Date.now();
		while (Date.now() - startedAt < timeoutMs) {
			const trace = readTrace(this.tracePath);
			for (let index = this.traceCursor; index < trace.length; index++) {
				if (!predicate(trace[index])) continue;
				this.traceCursor = index + 1;
				return trace[index];
			}
			await sleep(25);
		}
		throw new Error(`timeout waiting for ${label}`);
	}

	async stop() {
		if (!this.child) return;
		if (this.child.exitCode === null) {
			this.child.kill("SIGTERM");
			await Promise.race([this.exited, sleep(3000)]);
			if (this.child.exitCode === null) this.child.kill("SIGKILL");
		}
	}
}

export function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function main(fn) {
	try {
		await fn();
	} catch (error) {
		console.error(`FAILED: ${error.message}`);
		process.exitCode = 1;
	}
}
