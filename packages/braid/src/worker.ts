import { spawn } from "node:child_process";
import treeKill from "tree-kill";
import { childEnv } from "./child-env.js";
import { DEFAULT_STOP_TIMEOUT_MS, SIGKILL_EXIT_WAIT_MS } from "./defaults.js";
import { linePrefixer } from "./prefix.js";
import type { ProcessConfig, WorkerStatusMessage } from "./types.js";

// A worker carries out exactly one run of its app (see GLOSSARY.md, and ADR 0001 for why): spawn
// it, forward its output, report its pid and how it exited, stop it on request. Restarts, watching
// and hooks all live in the daemon's slot for this process.

export { SIGKILL_EXIT_WAIT_MS };

/** How long to keep reading the app's output after it exits, waiting for its pipes to close - a
 *  grandchild (pnpm's own child, say) can hold them open indefinitely. */
export const APP_CLOSE_WAIT_MS = 500;

/** Reads and parses this fork's `BRAID_CONFIG` env var - the one process this worker runs, passed
 *  by the daemon rather than re-read from disk (see `daemon.ts`'s `loadInput` for the same
 *  reasoning: a config file can be arbitrary JS/TS, not just data). */
export function loadConfig(): ProcessConfig {
	const raw = process.env.BRAID_CONFIG;
	if (!raw) {
		throw new Error("braid worker started without BRAID_CONFIG");
	}
	return JSON.parse(raw) as ProcessConfig;
}

// process.send() only queues the write; calling process.exit() right after can drop the message
// before it flushes to the parent, so exiting is deferred to this callback.
function send(message: WorkerStatusMessage, onSent: () => void): void {
	if (process.send) {
		process.send(message, () => onSent());
	} else {
		onSent();
	}
}

/** Resolves once everything already written to `stream` has been handed to the OS - on macOS a
 *  pipe write is asynchronous, and process.exit() would drop whatever is still queued. */
function drained(stream: NodeJS.WriteStream, open: boolean): Promise<void> {
	if (!open) return Promise.resolve();
	return new Promise((resolve) => stream.write("", () => resolve()));
}

type ExitReport = Omit<
	Extract<WorkerStatusMessage, { type: "exit" }>,
	"source" | "type"
>;

export type WorkerHandle = {
	/**
	 * Last-resort cleanup for an error nothing else caught inside this worker: SIGKILLs the app's
	 * whole process group, reports the error, and exits 1. Without it, an uncaught exception here
	 * would exit the worker and leave its app reparented to init, out of everyone's reach. Wired to
	 * `uncaughtException`/`unhandledRejection` by the entrypoint at the bottom of this file, not by
	 * runWorker itself, so an in-process caller (tests) isn't saddled with process-wide handlers.
	 */
	fatal(error: unknown): void;
};

export function runWorker(config: ProcessConfig): WorkerHandle {
	// A separate env var rather than a field on ProcessConfig itself - it's a global logs setting,
	// not something an individual process's own config carries.
	const timestamps = process.env.BRAID_LOG_TIMESTAMPS === "1";
	// Cleared once the daemon is gone (see the "disconnect" handler below): stdout/stderr are
	// pipes to it, so every write after that point could only fail.
	let outputOpen = true;
	const stdoutPrefixer = linePrefixer(
		(line) => {
			if (outputOpen) process.stdout.write(line);
		},
		config.name,
		config.color,
		timestamps,
	);
	const stderrPrefixer = linePrefixer(
		(line) => {
			if (outputOpen) process.stderr.write(line);
		},
		config.name,
		config.color,
		timestamps,
	);
	// stdout/stderr are pipes to the daemon. If it dies, the next write fails with EPIPE - which,
	// unhandled, kills this worker before it can stop its app, orphaning it. Never fatal here.
	const ignoreStreamError = (): void => {};
	process.stdout.on("error", ignoreStreamError);
	process.stderr.on("error", ignoreStreamError);

	let appPid: number | undefined;
	let appExited = false;
	let reported = false;
	// Set once this worker has been told to stop (SIGTERM/SIGINT, or the daemon going away): the
	// app's exit is then this stop's doing, not something the app did on its own.
	let stopping = false;
	let resolveAppExit!: () => void;
	const appExit = new Promise<void>((resolve) => {
		resolveAppExit = resolve;
	});

	/** Reports how the app run ended, once its last output is out, then exits. */
	async function report(message: ExitReport): Promise<void> {
		if (reported) return;
		reported = true;
		stdoutPrefixer.flush();
		stderrPrefixer.flush();
		await Promise.all([
			drained(process.stdout, outputOpen),
			drained(process.stderr, outputOpen),
		]);
		send({ source: "braid-worker", type: "exit", ...message }, () =>
			process.exit(0),
		);
	}

	function exitsWithin(ms: number): Promise<boolean> {
		let timer: NodeJS.Timeout | undefined;
		return Promise.race([
			appExit.then(() => true),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), ms);
			}),
		]).finally(() => clearTimeout(timer));
	}

	async function stop(): Promise<void> {
		if (stopping) return; // a second signal while already stopping - in progress
		stopping = true;
		if (appExited || appPid === undefined) return;
		const pid = appPid;
		treeKill(pid, "SIGTERM");
		const timeoutMs = config.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
		if (await exitsWithin(timeoutMs)) return;
		stderrPrefixer.write(
			`braid: "${config.name}" did not exit within ${timeoutMs}ms of SIGTERM; sending SIGKILL\n`,
		);
		treeKill(pid, "SIGKILL");
		if (await exitsWithin(SIGKILL_EXIT_WAIT_MS)) return;
		stderrPrefixer.write(
			`braid: "${config.name}" still hadn't exited ${SIGKILL_EXIT_WAIT_MS}ms after SIGKILL; giving up waiting on it\n`,
		);
		void report({ code: null, signal: "SIGKILL", stoppedBySignal: true });
	}

	// Installed before the app is spawned, so a stop landing at any moment goes through stop().
	process.on("SIGTERM", () => void stop());
	// In the foreground, a terminal Ctrl-C reaches this worker too - without a handler, the default
	// disposition kills it on the spot and orphans an app that ignores SIGINT.
	process.on("SIGINT", () => void stop());
	if (process.send) {
		// The IPC channel only closes under us if the daemon itself is gone - stop the app rather
		// than leave it running unsupervised, and stop writing to the now-dead daemon's pipes.
		process.on("disconnect", () => {
			outputOpen = false;
			void stop();
		});
	}

	const app = spawn(config.command, config.args ?? [], {
		env: childEnv(process.env, config.env),
		// Its own process group: a terminal Ctrl-C (sent to the whole foreground group) then reaches
		// only braid's processes, which stop the app in order, rather than racing them to it. It
		// also gives the app a group id (its own pid) that can be killed in one call, with no
		// process-tree walk, when this worker has to give up abruptly (see `fatal`).
		detached: true,
	});
	if (typeof app.pid === "number") {
		appPid = app.pid;
		send({ source: "braid-worker", type: "app", pid: app.pid }, () => {});
	}
	app.stdout?.on("data", (chunk: Buffer) => stdoutPrefixer.write(chunk));
	app.stderr?.on("data", (chunk: Buffer) => stderrPrefixer.write(chunk));

	// Node can emit 'error' (a spawn failure: ENOENT, EACCES) and may or may not follow it with
	// 'exit' - settled makes whichever arrives first the only one that counts.
	let settled = false;
	app.on("error", (error) => {
		if (settled) return;
		settled = true;
		appExited = true;
		resolveAppExit();
		stderrPrefixer.write(
			`braid: failed to start "${config.command}": ${error.message}\n`,
		);
		void report({ code: null, signal: null, spawnError: error.message });
	});
	app.on("exit", (code, signal) => {
		if (settled) return;
		settled = true;
		appExited = true;
		resolveAppExit();
		// 'exit' can come before the app's last output has been read off its pipes - wait for
		// 'close' (bounded) so that output is forwarded before the exit is reported.
		let closeTimer: NodeJS.Timeout | undefined;
		void Promise.race([
			new Promise<void>((resolve) => app.once("close", () => resolve())),
			new Promise<void>((resolve) => {
				closeTimer = setTimeout(resolve, APP_CLOSE_WAIT_MS);
			}),
		]).then(() => {
			clearTimeout(closeTimer);
			void report({
				code,
				signal,
				...(stopping ? { stoppedBySignal: true } : {}),
			});
		});
	});

	return {
		fatal(error) {
			if (appPid !== undefined) {
				try {
					// Negative pid: the app's whole process group (it was spawned detached), in one
					// synchronous call - no async process-tree walk that this dying worker might not
					// live to finish.
					process.kill(-appPid, "SIGKILL");
				} catch {
					// already gone
				}
			}
			const message =
				error instanceof Error ? (error.stack ?? error.message) : String(error);
			stderrPrefixer.write(`braid: worker internal error: ${message}\n`);
			stderrPrefixer.flush();
			process.exit(1);
		},
	};
}

// Exercised through a real forked process (worker-channel.spec.ts, manager.spec.ts), not
// unit-tested directly.
/* istanbul ignore next */
if (process.env.BRAID_CONFIG) {
	const worker = runWorker(loadConfig());
	process.on("uncaughtException", worker.fatal);
	process.on("unhandledRejection", worker.fatal);
}
