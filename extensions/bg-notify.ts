/**
 * bg-notify - Background tasks that notify the agent when they finish.
 *
 * Long-running work (model downloads, cmake builds, training runs) is started
 * with `bash { command, background: true }`, which returns immediately. The
 * extension overrides the built-in bash tool: foreground calls proxy to the
 * original implementation, background calls detach the process. When the
 * process exits, the extension sends a user message ("task X finished, exit
 * code N") so the agent notices completion on its own, checks the log, and
 * continues.
 *
 * Delivery is *steering*: if the agent is mid-run, the completion enters after
 * the current assistant turn finishes its tool calls, i.e. before the next LLM
 * call — not after the whole run settles. Set `PI_BG_NOTIFY_MODE=followUp` to
 * fall back to end-of-run delivery.
 *
 * Load:
 *   pi -e ./extensions/bg-notify.ts
 * or copy into ~/.pi/agent/extensions/ for auto-discovery.
 *
 * Distribution:
 *   Published as a pi package: https://github.com/Haxi52/pi-extensions
 *   Install on other machines: pi install git:github.com/Haxi52/pi-extensions
 *   Updates: pi update --extensions
 *
 * Task metadata and logs persist in `$PI_CODING_AGENT_DIR/tmp/bg` (default
 * ~/.pi/agent/tmp/bg) and survive a restart: ids stay unique, `bg list`/`bg log`
 * still see old tasks, and a process still running from a previous session is
 * watched until it exits (exit code unknown). Files older than 7 days are pruned.
 *
 * Tools:
 *   bash { command, timeout?, background? } - run a command; background=true detaches it
 *   bg list                     - list tasks and statuses
 *   bg log  { id, lines? }      - tail a task's log
 *   bg kill { id }              - kill a running task (no notification)
 *
 * Commands:
 *   /bg                         - human-facing task list
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";

import { Type } from "typebox";
import { createBashToolDefinition, defineTool, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";

type TaskStatus = "running" | "done" | "failed" | "killed" | "unknown";

interface Task {
	id: number;
	name: string;
	command: string;
	pid?: number;
	status: TaskStatus;
	logPath: string;
	startedAt: number;
	endedAt?: number;
	exitCode?: number | null;
	signal?: string | null;
	/** Started by an earlier session; no child handle, so completion is polled. */
	orphan?: boolean;
}

const tasks = new Map<number, Task>();
let nextId = 1;
let loaded = false;
const sessionStamp = `${process.pid.toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const KILL_ESCALATION_MS = 5_000;

// Latest context we've seen, so completion callbacks can notify/steer.
let lastCtx: ExtensionContext | undefined;
// pi reference, captured at startup (tool execute() has no pi in scope).
let piRef: ExtensionAPI | undefined;

function logDir(): string {
	const configured = process.env.PI_CODING_AGENT_DIR?.trim();
	const dir = path.join(configured ? path.resolve(configured) : path.join(os.homedir(), ".pi", "agent"), "tmp", "bg");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function tasksFile(): string {
	return path.join(logDir(), "tasks.json");
}

function readStored(): Task[] {
	try {
		const parsed = JSON.parse(fs.readFileSync(tasksFile(), "utf8"));
		return Array.isArray(parsed) ? (parsed as Task[]).filter((t) => t && typeof t.id === "number" && typeof t.logPath === "string") : [];
	} catch {
		return [];
	}
}

function saveTasks(): void {
	try {
		fs.writeFileSync(tasksFile(), JSON.stringify([...tasks.values()], null, 2));
	} catch {
		/* best effort */
	}
}

function pidAlive(pid?: number): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

function prune(): void {
	const dir = logDir();
	const cutoff = Date.now() - RETENTION_MS;
	const keep = readStored().filter((t) => {
		if (t.status === "running" || (t.endedAt ?? 0) >= cutoff) return true;
		try {
			fs.rmSync(t.logPath, { force: true });
		} catch {
			/* gone already */
		}
		return false;
	});
	try {
		const referenced = new Set(keep.map((t) => t.logPath));
		for (const entry of fs.readdirSync(dir)) {
			const full = path.join(dir, entry);
			if (!entry.startsWith("bg-") || referenced.has(full)) continue;
			if (fs.statSync(full).mtimeMs >= cutoff) continue;
			fs.rmSync(full, { force: true });
		}
		fs.writeFileSync(tasksFile(), JSON.stringify(keep, null, 2));
	} catch {
		/* best effort */
	}
}

function loadTasks(): void {
	if (loaded) return;
	loaded = true;
	prune();
	for (const t of readStored()) {
		if (t.status === "running") {
			if (pidAlive(t.pid)) t.orphan = true;
			else {
				t.status = "unknown";
				t.endedAt = t.endedAt ?? Date.now();
			}
		}
		nextId = Math.max(nextId, t.id + 1);
		tasks.set(t.id, t);
	}
	checkOrphans();
	refreshStatus();
}

function closeLog(fd: number): void {
	try {
		fs.closeSync(fd);
	} catch {}
}

function startBgTask(command: string, ctx: ExtensionToolContext) {
	loadTasks();
	const id = nextId++;
	const name = command.slice(0, 40);
	const logPath = path.join(logDir(), `bg-${sessionStamp}-${id}.log`);
	const logFd = fs.openSync(logPath, "w");
	fs.writeSync(logFd, `$ ${command}\n(cwd ${ctx.cwd})\n\n`);
	const child = spawn(command, { shell: true, cwd: ctx.cwd, detached: true, stdio: ["ignore", logFd, logFd] });
	const task: Task = { id, name, command, pid: child.pid, status: "running", logPath, startedAt: Date.now() };
	tasks.set(id, task);
	refreshStatus();
	saveTasks();
	child.on("exit", (code, signal) => {
		closeLog(logFd);
		if (piRef) onExit(piRef, task, code, signal);
	});
	child.on("error", (err) => {
		task.status = "failed";
		task.endedAt = Date.now();
		fs.write(logFd, `\n[spawn error] ${err.message}\n`, () => closeLog(logFd));
		refreshStatus();
		saveTasks();
		uiNotify(`bg #${id} spawn failed: ${err.message}`, "error");
	});
	return {
		content: [
			{
				type: "text" as const,
				text: `Started bg #${id} "${name}" (pid ${child.pid}). Log: ${logPath}. You will be notified when it exits.`,
			},
		],
		details: { task },
	};
}

function elapsed(task: Task): string {
	const end = task.endedAt ?? Date.now();
	const secs = Math.round((end - task.startedAt) / 1000);
	if (secs < 60) return `${secs}s`;
	if (secs < 3600) return `${Math.floor(secs / 60)}m${secs % 60}s`;
	return `${Math.floor(secs / 3600)}h${Math.floor((secs % 3600) / 60)}m`;
}

function summarize(task: Task): string {
	const bits = [`#${task.id} "${task.name}"`, task.orphan ? `${task.status} (other session)` : task.status];
	if (task.exitCode !== undefined && task.exitCode !== null) bits.push(`exit ${task.exitCode}`);
	if (task.signal) bits.push(`signal ${task.signal}`);
	bits.push(`took ${elapsed(task)}`);
	bits.push(`log: ${task.logPath}`);
	return bits.join(" | ");
}

// Captured ctx goes stale after session replacement/reload; UI calls on it can throw.
function uiNotify(text: string, level: "info" | "warning" | "error" = "info"): void {
	try {
		lastCtx?.ui.notify(text, level);
	} catch {
		/* stale ctx */
	}
}

function uiSetStatus(value: string | undefined): void {
	try {
		lastCtx?.ui.setStatus("bg-status", value);
	} catch {
		/* stale ctx */
	}
}

// Persistent footer indicator: "● #1 download 12m30s  ● #2 build 3m1s"
function refreshStatus(): void {
	if (!lastCtx) return;
	const running = [...tasks.values()].filter((t) => t.status === "running");
	if (!running.length) {
		uiSetStatus(undefined);
		if (statusTimer) {
			clearInterval(statusTimer);
			statusTimer = undefined;
		}
		return;
	}
	try {
		const theme = lastCtx.ui.theme;
		const parts = running.map(
			(t) => `${theme.fg("accent", "●")}${theme.fg("dim", ` #${t.id} ${t.name} ${elapsed(t)}`)}`,
		);
		uiSetStatus(`bg: ${parts.join("  ")}`);
	} catch {
		return;
	}
	if (!statusTimer) statusTimer = setInterval(tick, 5_000);
}

function tick(): void {
	checkOrphans();
	refreshStatus();
}

// Completion of a process started by a previous session: polled, so no exit code.
function checkOrphans(): void {
	let changed = false;
	for (const task of tasks.values()) {
		if (task.status !== "running" || !task.orphan) continue;
		if (pidAlive(task.pid)) continue;
		task.status = "unknown";
		task.orphan = false;
		task.endedAt = Date.now();
		changed = true;
		if (lastCtx) uiNotify(summarize(task), "warning");
		terminalNotify(summarize(task));
		if (piRef) notifyAgent(piRef, `[bg] Background task from an earlier session finished: ${summarize(task)} (exit code unknown).`);
	}
	if (changed) saveTasks();
}
let statusTimer: ReturnType<typeof setInterval> | undefined;

function terminalNotify(text: string): void {
	// OSC 777 desktop notification (Ghostty, iTerm2, WezTerm); harmless elsewhere.
	try {
		const escaped = text.replace(/[\n\r]/g, " ").replace(/\\/g, "\\\\").replace(/;/g, "\\;");
		process.stdout.write(`\x1b]777;notify;pi background task;${escaped}\x07`);
	} catch {
		// ignore
	}
}

/** How a completion message reaches the model while it is already running. */
const deliveryMode: "steer" | "followUp" =
	process.env.PI_BG_NOTIFY_MODE === "followUp" ? "followUp" : "steer";

function notifyAgent(pi: ExtensionAPI, text: string): void {
	try {
		// One call covers both states: when idle, prompt() starts a turn; when streaming,
		// prompt() routes the message through deliveryMode. A steer lands after the
		// in-flight assistant turn's tool calls, before the next LLM call, so the model
		// sees the completion immediately, not at end of run.
		pi.sendUserMessage(text, { deliverAs: deliveryMode });
	} catch {
		// Session may be shutting down; the ui.notify in onExit already fired.
	}
}

function onExit(pi: ExtensionAPI, task: Task, code: number | null, signal: string | null): void {
	if (task.status === "killed") return; // user asked for silence
	task.endedAt = Date.now();
	task.exitCode = code;
	task.signal = signal;
	task.status = code === 0 ? "done" : "failed";
	uiNotify(summarize(task), task.status === "done" ? "info" : "warning");
	refreshStatus();
	terminalNotify(summarize(task));
	notifyAgent(pi, `[bg] Background task finished: ${summarize(task)}.`);
	saveTasks();
}

const BgParams = Type.Object({
	action: Type.String({ enum: ["list", "log", "kill"], description: "list | log | kill" }),
	id: Type.Optional(Type.Number({ description: "Task id (action=log/kill)" })),
	lines: Type.Optional(Type.Number({ description: "Log lines to return (action=log, default 100)" })),
});

const innerBash = createBashToolDefinition(process.cwd());

const bashTool = defineTool({
	name: "bash",
	label: "Bash",
	description:
		innerBash.description +
		" Set background: true for any command that may take more than ~1s (builds, compiles, test " +
		"suites, installs, downloads, scp/rsync, docker, CI jobs, training, deploys): it returns a task " +
		"id immediately and you are notified when the command exits, with the output. Needing the " +
		"result before your next step is NOT a reason to run it in the foreground - end your turn (or " +
		"do unrelated work) instead. Do not poll, sleep, or make filler calls waiting for a background " +
		"task. Reserve foreground bash for sub-second commands (ls, grep, cat).",
	promptSnippet: innerBash.promptSnippet,
	promptGuidelines: innerBash.promptGuidelines,
	parameters: Type.Object({
		command: Type.String({ description: "Shell command to run" }),
		timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (foreground only)" })),
		background: Type.Optional(Type.Boolean({ description: "Run detached in the background; returns a task id immediately" })),
	}),

	async execute(toolCallId, params, signal, onUpdate, ctx) {
		lastCtx = ctx;
		if (params.background) return startBgTask(params.command, ctx);
		return innerBash.execute(toolCallId, { command: params.command, timeout: params.timeout }, signal, onUpdate, ctx);
	},
});

const bgTool = defineTool({
	name: "bg",
	label: "Background task",
	description:
		"Manage background tasks started with bash background=true: list tasks and statuses, tail a " +
		"task's log, or kill a running task. Starting tasks is done with the bash tool, not this one.",
	parameters: BgParams,

	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		lastCtx = ctx;
		const fail = (msg: string) => ({ content: [{ type: "text" as const, text: msg }], details: { error: msg } });

		switch (params.action) {
			case "list": {
				loadTasks();
				const all = [...tasks.values()].sort((a, b) => a.id - b.id);
				const text = all.length
					? all.map(summarize).join("\n")
					: "No background tasks this session.";
				return { content: [{ type: "text" as const, text }], details: { tasks: all } };
			}

			case "log": {
				loadTasks();
				const task = params.id !== undefined ? tasks.get(params.id) : undefined;
				if (!task) return fail(`log requires a valid id (see bg list)`);
				const lines = params.lines ?? 100;
				const raw = fs.existsSync(task.logPath) ? fs.readFileSync(task.logPath, "utf8").split("\n") : ["(log pruned)"];
				const tail = raw.slice(-lines).join("\n");
				return {
					content: [{ type: "text" as const, text: `[${task.status}] ${task.logPath}\n${tail}` }],
					details: { task },
				};
			}

			case "kill": {
				const task = params.id !== undefined ? tasks.get(params.id) : undefined;
				if (!task) return fail(`kill requires a valid id (see bg list)`);
				if (task.status !== "running") return fail(`bg #${task.id} is already ${task.status}`);
				task.status = "killed";
				task.orphan = false;
				task.endedAt = Date.now();
				refreshStatus();
				saveTasks();
				const groupSignal = (sig: NodeJS.Signals) => {
					if (!task.pid) return false;
					try {
						process.kill(-task.pid, sig);
						return true;
					} catch {
						try {
							process.kill(task.pid, sig);
							return true;
						} catch {
							return false;
						}
					}
				};
				if (groupSignal("SIGTERM")) {
					setTimeout(() => {
						if (pidAlive(task.pid)) groupSignal("SIGKILL");
					}, KILL_ESCALATION_MS).unref();
				}
				return {
					content: [{ type: "text" as const, text: `Killed bg #${task.id} "${task.name}" (no notification sent).` }],
					details: { task },
				};
			}

			default:
				return fail(`unknown action: ${params.action}`);
		}
	},
});

export default function (pi: ExtensionAPI) {
	piRef = pi;
	pi.on("session_start", async (_event, ctx) => {
		lastCtx = ctx;
		loadTasks();
	});

	pi.registerTool(bashTool);
	pi.registerTool(bgTool);

	pi.registerCommand("bg", {
		description: "List background tasks started via bash background=true",
		handler: async (_args, ctx) => {
			lastCtx = ctx;
			loadTasks();
			const all = [...tasks.values()].sort((a, b) => a.id - b.id);
			if (!all.length) {
				ctx.ui.notify("No background tasks this session.", "info");
				return;
			}
			ctx.ui.notify(all.map(summarize).join("\n"), "info");
		},
	});

	// Warn about still-running tasks when the session ends.
	pi.on("session_shutdown", async (_event, ctx) => {
		if (statusTimer) clearInterval(statusTimer);
		const running = [...tasks.values()].filter((t) => t.status === "running");
		if (running.length) {
			ctx.ui.notify(`${running.length} background task(s) still running: ${running.map((t) => `#${t.id} ${t.name}`).join(", ")}`, "warning");
		}
	});
}
