import { fork } from "node:child_process";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { childEnv } from "./child-env.js";
import { siblingModulePath, sourceExecArgv } from "./module-path.js";
import { appLineText } from "./prefix.js";
import { killPid, stopChild, workerStopTimeoutMs } from "./stop-child.js";
import type { ProcessConfig, WorkerStatusMessage } from "./types.js";

/** How one app run ended, as its worker reported it. */
export type AppExit = {
	code: number | null;
	signal: NodeJS.Signals | null;
	/** Set when the app couldn't be spawned at all (ENOENT, EACCES) - never worth retrying. */
	spawnError?: string;
	/** Set when the worker stopped its app because the worker itself was sent SIGTERM/SIGINT. */
	stoppedBySignal?: boolean;
};

/**
 * What a worker connection reports, in order. Every `output` line precedes the run's `appExited`,
 * and `appExited` (if the worker reported one) precedes `gone`.
 */
export type WorkerEvent =
	| { type: "appStarted"; pid: number }
	/** One whole line of the app's own text - no `[name]` prefix, colour or timestamp. */
	| { type: "output"; stream: "stdout" | "stderr"; text: string }
	| { type: "appExited"; exit: AppExit }
	/** The worker process has closed. `reported: false` means it died without reporting how its
	 *  app exited; `code`/`signal` are then the worker's own. */
	| {
			type: "gone";
			reported: boolean;
			code: number | null;
			signal: NodeJS.Signals | null;
	  }
	/** The worker couldn't be forked at all. */
	| { type: "forkError"; message: string };

/** The daemon's side of one worker: one app run. */
export type WorkerConnection = {
	/** The worker's own pid, if the fork succeeded. */
	pid: number | undefined;
	/**
	 * Asks the worker to stop its app and exit, escalating if it won't. Resolves once the worker has
	 * gone and its last output and exit report have been delivered. Safe to call more than once.
	 */
	stop(): Promise<void>;
};

/** Forks a worker for one app run, delivering its events to `onEvent`. */
export type SpawnWorker = (
	onEvent: (event: WorkerEvent) => void,
) => WorkerConnection;

// --- The real adapter: a forked worker.ts ---------------------------------------------------------

/** Bounds the partial line carried between output chunks, so one enormous line can't grow it
 *  without bound. */
const LINE_BUFFER_BYTES = 8192;
/** How long a stop waits, once the worker has exited, for its last output and exit report to be
 *  read off its pipes and IPC channel. */
export const OUTPUT_DRAIN_TIMEOUT_MS = 1000;

const WORKER_PATH = siblingModulePath(import.meta.url, "worker");

/** Guards against any stray IPC message that isn't braid's own worker->daemon protocol. */
function isWorkerStatusMessage(
	message: unknown,
): message is WorkerStatusMessage {
	return (
		typeof message === "object" &&
		message !== null &&
		(message as { source?: unknown }).source === "braid-worker"
	);
}

/** Splits a stream's chunks into whole lines of app text (see appLineText). */
function appTextLines(
	name: string,
	onLine: (text: string) => void,
): (chunk: Buffer) => void {
	const decoder = new StringDecoder("utf8");
	let pending = "";
	return (chunk) => {
		const lines = (pending + decoder.write(chunk)).split("\n");
		pending = (lines.pop() as string).slice(-LINE_BUFFER_BYTES);
		for (const line of lines) {
			const text = appLineText(line, name);
			if (text !== undefined) onLine(text);
		}
	};
}

export type WorkerSpawnerOptions = {
	config: ProcessConfig;
	/** The directory the process's own `cwd` is resolved against. */
	baseCwd: string;
	timestamps?: boolean;
	/** Every chunk of the worker's (already decorated) output, for the logs. */
	emitOutput(stream: "stdout" | "stderr", chunk: Buffer): void;
};

/** A SpawnWorker that forks worker.ts for each app run of `config`. */
export function createWorkerSpawner({
	config,
	baseCwd,
	timestamps,
	emitOutput,
}: WorkerSpawnerOptions): SpawnWorker {
	return (onEvent) => {
		const child = fork(WORKER_PATH, [], {
			cwd: config.cwd ? join(baseCwd, config.cwd) : baseCwd,
			env: {
				...childEnv(process.env, config.env),
				BRAID_CONFIG: JSON.stringify(config),
				BRAID_LOG_TIMESTAMPS: timestamps ? "1" : "",
			},
			execArgv: sourceExecArgv(import.meta.url),
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		});
		let appPid: number | undefined;
		let report: AppExit | undefined;
		let resolveClosed!: () => void;
		const closed = new Promise<void>((resolve) => {
			resolveClosed = resolve;
		});

		const stdoutLines = appTextLines(config.name, (text) =>
			onEvent({ type: "output", stream: "stdout", text }),
		);
		const stderrLines = appTextLines(config.name, (text) =>
			onEvent({ type: "output", stream: "stderr", text }),
		);
		child.stdout?.on("data", (chunk: Buffer) => {
			emitOutput("stdout", chunk);
			stdoutLines(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			emitOutput("stderr", chunk);
			stderrLines(chunk);
		});
		child.on("message", (message: unknown) => {
			// istanbul ignore if -- worker.ts, the only sender on this channel, sends nothing else.
			if (!isWorkerStatusMessage(message)) return;
			if (message.type === "app") {
				appPid = message.pid;
				onEvent({ type: "appStarted", pid: message.pid });
				return;
			}
			report = {
				code: message.code,
				signal: message.signal,
				...(message.spawnError ? { spawnError: message.spawnError } : {}),
				...(message.stoppedBySignal ? { stoppedBySignal: true } : {}),
			};
		});
		// istanbul ignore next -- forking this same already-running Node executable essentially
		// never fails (unlike spawning an arbitrary user command); not constructible in a test
		// without mocking fork() itself.
		child.on("error", (error) => {
			onEvent({ type: "forkError", message: error.message });
		});
		// 'close' only fires once the pipes and the IPC channel have both drained, so by then every
		// output line and the exit report (if one was sent) have been seen.
		child.once("close", (code, signal) => {
			if (report) {
				onEvent({ type: "appExited", exit: report });
			} else if (appPid !== undefined) {
				// The worker died without stopping its app - kill the app's whole group (it was
				// spawned detached) so it isn't left running unsupervised.
				killOrphanedApp(appPid);
			}
			onEvent({ type: "gone", reported: report !== undefined, code, signal });
			resolveClosed();
		});

		let stopping: Promise<void> | undefined;
		return {
			pid: child.pid,
			stop() {
				stopping ??= (async () => {
					await stopChild(child, {
						timeoutMs: workerStopTimeoutMs(config),
						label: config.name,
						tree: false,
					});
					let timer: NodeJS.Timeout | undefined;
					await Promise.race([
						closed,
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, OUTPUT_DRAIN_TIMEOUT_MS);
						}),
					]);
					clearTimeout(timer);
				})();
				return stopping;
			},
		};
	};
}

/** SIGKILLs the app process group of a worker that died without stopping it. */
function killOrphanedApp(appPid: number): void {
	try {
		process.kill(-appPid, "SIGKILL");
	} catch {
		// The group is already gone - the worker did get to stop it after all.
	}
	// Anything that moved itself out of the group (setsid) is still in the pid tree.
	void killPid(appPid, "SIGKILL");
}
