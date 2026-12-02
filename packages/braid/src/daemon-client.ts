import { isAlive } from "./process-identity.js";
import { type RunDir, runDir, statusFromPidfile } from "./run-dir.js";
import { killPid } from "./stop-child.js";
import type { Pidfile } from "./types.js";

// Everything the CLI says to a running daemon, over its control server - and the whole-stack stop,
// which falls back to signalling the recorded processes itself when the daemon can't be asked.
//
// One timeout rule: every request has a budget except a log stream, which runs until it's aborted
// or the daemon ends it. A request that doesn't answer within its budget counts as unreachable.

/** For `status` and the shutdown request - both should answer at once. */
export const STATUS_TIMEOUT_MS = 2000;
/** For a per-process start, stop or restart, which waits for hooks and readiness. */
export const ACTION_TIMEOUT_MS = 60_000;

/** One process, as `GET /api/status` (and `PluginContext.getProcesses()`) describes it. */
export type LiveProcessStatus = {
	name: string;
	pid: number | undefined;
	/** The app's own pid (not braid's wrapper) - only a live daemon knows it. */
	appPid?: number;
	alive: boolean;
	/** Whether it has said it's ready (its `readyPattern` has matched, or it has none). Absent when
	 *  falling back to the plain pidfile, and from a daemon older than 0.11.1. */
	ready?: boolean;
	/** Absent for a configured process that has never been started (`autoStart: false`). */
	startedAt?: string;
	cpu?: number;
	memory?: number;
	/** Absent when falling back to the plain pidfile (no live daemon to ask) - only known in-memory. */
	restartCount?: number;
	/** The TCP ports the app's process tree is listening on - only a live daemon knows them. */
	ports?: number[];
	/** This process's own `ProcessConfig.url`, if it set one. Purely informational. */
	url?: string;
};

export type ActionResult = { ok: boolean; message: string };

export type LogQuery = {
	name?: string;
	follow?: boolean;
	lines?: number;
	json?: boolean;
};

export type StreamResult =
	| { ok: true }
	/** The daemon answered, but not with logs (an unknown process, a rejected token). */
	| { ok: false; reason: "refused"; message: string }
	| { ok: false; reason: "unreachable"; message: string };

export type DaemonClient = {
	/** Whether a run with live processes is recorded here - per-process actions and logs need one. */
	running: boolean;
	/** Every process's status: the daemon's own when it answers, the pidfile's otherwise (pids and
	 *  liveness only), and none with nothing here. */
	status(): Promise<LiveProcessStatus[]>;
	/** Starts, stops or restarts one process in the running daemon. */
	act(
		action: "start" | "stop" | "restart",
		name: string,
	): Promise<ActionResult>;
	/** Streams `/api/logs` to `onChunk` until the daemon ends it, it drops, or `signal` aborts. */
	streamLogs(
		query: LogQuery,
		options: { signal?: AbortSignal; onChunk(chunk: Uint8Array): void },
	): Promise<StreamResult>;
	/** Stops the whole run - see stopFromPidfile. Resolves with the names of the processes that
	 *  were running. */
	stop(): Promise<string[]>;
};

export type ClientTimeouts = {
	statusTimeoutMs?: number;
	actionTimeoutMs?: number;
};

function unreachable(error: unknown): string {
	return `couldn't reach the running daemon's control server (it may have crashed) - ${
		error instanceof Error ? error.message : String(error)
	}`;
}

function isTimeout(error: unknown): boolean {
	return error instanceof Error && error.name === "TimeoutError";
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function connectDaemon(
	pidfilePath: string,
	{
		statusTimeoutMs = STATUS_TIMEOUT_MS,
		actionTimeoutMs = ACTION_TIMEOUT_MS,
	}: ClientTimeouts = {},
): DaemonClient {
	const dir = runDir(pidfilePath);
	const state = dir.inspect();
	const pidfile = state.kind === "running" ? state.pidfile : undefined;

	/** fetch() against the control server, with its bearer token attached. */
	function call(
		live: Pidfile,
		path: string,
		params: Record<string, string>,
		init: RequestInit,
	): Promise<Response> {
		const url = new URL(`http://127.0.0.1:${live.controlPort}${path}`);
		for (const [key, value] of Object.entries(params)) {
			url.searchParams.set(key, value);
		}
		return fetch(url, {
			...init,
			headers: { Authorization: `Bearer ${live.controlToken}` },
		});
	}

	return {
		running: pidfile !== undefined,

		async status() {
			if (pidfile) {
				try {
					const response = await call(
						pidfile,
						"/api/status",
						{},
						{
							signal: AbortSignal.timeout(statusTimeoutMs),
						},
					);
					if (response.ok)
						return (await response.json()) as LiveProcessStatus[];
					await response.body?.cancel();
				} catch {
					// Falls back to what the pidfile says, below.
				}
			}
			return statusFromPidfile(pidfilePath);
		},

		async act(action, name) {
			// istanbul ignore if -- every caller checks `running` first, to say "Nothing running."
			if (!pidfile) return { ok: false, message: "nothing running" };
			try {
				const response = await call(
					pidfile,
					`/api/processes/${action}`,
					{ name },
					{ method: "POST", signal: AbortSignal.timeout(actionTimeoutMs) },
				);
				const text = (await response.text()).trim();
				return { ok: response.ok, message: text || `HTTP ${response.status}` };
			} catch (error) {
				return {
					ok: false,
					message: isTimeout(error)
						? `the running daemon didn't answer within ${actionTimeoutMs / 1000}s`
						: unreachable(error),
				};
			}
		},

		async streamLogs(query, { signal, onChunk }) {
			// istanbul ignore if -- every caller checks `running` first, to say "Nothing running."
			if (!pidfile)
				return { ok: false, reason: "unreachable", message: "nothing running" };
			let response: Response;
			try {
				response = await call(
					pidfile,
					"/api/logs",
					{
						...(query.name ? { name: query.name } : {}),
						...(query.follow ? { follow: "true" } : {}),
						...(query.lines !== undefined
							? { lines: String(query.lines) }
							: {}),
						...(query.json ? { json: "true" } : {}),
					},
					{ signal },
				);
			} catch (error) {
				// istanbul ignore if -- aborting before the daemon has even answered: Ctrl-C in the
				// instant between running `braid logs` and its first byte.
				if (signal?.aborted) return { ok: true };
				return {
					ok: false,
					reason: "unreachable",
					message: unreachable(error),
				};
			}
			if (!response.ok) {
				return {
					ok: false,
					reason: "refused",
					message: `${response.status} ${(await response.text()).trim()}`,
				};
			}
			try {
				// istanbul ignore next -- Node's fetch always gives a successful response a body.
				for await (const chunk of response.body ?? []) onChunk(chunk);
			} catch {
				// Aborted, or the control server going away mid-stream on shutdown - either way the
				// stream is simply over.
			}
			return { ok: true };
		},

		stop: () => stopRun(dir, statusTimeoutMs),
	};
}

// How long stopFromPidfile waits for an orderly stop when the pidfile doesn't say (braid <0.10).
const DEFAULT_STOP_DEADLINE_MS = 15_000;
const STOP_POLL_INTERVAL_MS = 50;

/** Asks a running manager to shut itself down; true if it accepted. */
async function requestShutdown(
	pidfile: Pidfile,
	timeoutMs: number,
): Promise<boolean> {
	try {
		const response = await fetch(
			`http://127.0.0.1:${pidfile.controlPort}/api/shutdown`,
			{
				method: "POST",
				headers: { Authorization: `Bearer ${pidfile.controlToken}` },
				signal: AbortSignal.timeout(timeoutMs),
			},
		);
		await response.body?.cancel();
		// A braid <0.10 daemon has no such route (404) - treated like any other refusal.
		return response.ok;
	} catch {
		return false;
	}
}

/** Polls `done` until it holds or `deadline` (epoch ms) passes; resolves whether it held. */
async function waitUntil(
	done: () => boolean,
	deadline: number,
): Promise<boolean> {
	while (!done()) {
		if (Date.now() >= deadline) return false;
		await delay(STOP_POLL_INTERVAL_MS);
	}
	return true;
}

/**
 * Stops everything a pidfile records, and resolves only once it's actually stopped. Returns the
 * names of the processes that were running.
 *
 * A live manager is asked to shut down (POST /api/shutdown, or SIGTERM if that's refused), so it
 * stops its own processes in order, and removes its own pidfile; this then waits for it to finish,
 * for up to the stop budget the pidfile records. Only past that deadline - or if the manager is
 * already gone, leaving workers behind - are processes killed directly, and then only ones still
 * verifiably the processes recorded, never whatever now holds a reused pid. Called from inside
 * the manager's own process (an in-process `runManager`, as in tests), it waits for the workers
 * and the pidfile instead of for its own pid.
 *
 * The pidfile is removed at the end only if it still belongs to the run that was stopped - a new
 * `braid start` may already have written its own.
 */
async function stopRun(
	dir: RunDir,
	shutdownTimeoutMs: number,
): Promise<string[]> {
	const state = dir.inspect();
	if (state.kind !== "running" && state.kind !== "stale") return [];
	const { pidfile } = state;
	const live = state.kind === "running" ? state.live : new Set<number>();
	const liveWorkers = pidfile.workers.filter((worker) => live.has(worker.pid));
	const inProcess = pidfile.managerPid === process.pid;
	const managerLive = inProcess || live.has(pidfile.managerPid);
	const deadline =
		Date.now() + (pidfile.shutdownTimeoutMs ?? DEFAULT_STOP_DEADLINE_MS);
	const workersGone = () => liveWorkers.every((worker) => !isAlive(worker.pid));

	let stoppedInOrder = false;
	let accepted = false;
	if (managerLive) {
		accepted = await requestShutdown(pidfile, shutdownTimeoutMs);
		if (inProcess) {
			stoppedInOrder =
				accepted &&
				(await waitUntil(
					() => workersGone() && !dir.isCurrent(pidfile),
					deadline,
				));
		} else {
			if (!accepted) {
				try {
					process.kill(pidfile.managerPid, "SIGTERM");
				} catch {
					// exited in the meantime
				}
			}
			stoppedInOrder = await waitUntil(
				() => !isAlive(pidfile.managerPid),
				deadline,
			);
		}
	}

	if (!stoppedInOrder) {
		// Nobody left to stop the workers in order (no manager, or an in-process one that couldn't
		// be asked): SIGTERM them directly first, as the manager would have.
		if (!managerLive || (inProcess && !accepted)) {
			await Promise.all(liveWorkers.map((worker) => killPid(worker.pid)));
			await waitUntil(workersGone, deadline);
		}
		// Whatever is still running past the deadline is SIGKILLed.
		await Promise.all(
			liveWorkers
				.filter((worker) => isAlive(worker.pid))
				.map((worker) => killPid(worker.pid, "SIGKILL")),
		);
		if (!inProcess && managerLive && isAlive(pidfile.managerPid)) {
			await killPid(pidfile.managerPid, "SIGKILL");
		}
	}
	dir.discard(pidfile);
	return liveWorkers.map((worker) => worker.name);
}

/**
 * Stops everything a pidfile records - see stopRun. Returns the names of the processes that were
 * running.
 */
export function stopFromPidfile(pidfilePath: string): Promise<string[]> {
	return connectDaemon(pidfilePath).stop();
}
