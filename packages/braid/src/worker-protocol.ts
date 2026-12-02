import { DEFAULT_STOP_TIMEOUT_MS } from "./defaults.js";
import type { ProcessConfig } from "./types.js";

// The wire between the daemon and a worker (see GLOSSARY.md, and ADR 0001): what the daemon hands
// a worker when it forks one, what the worker sends back over IPC, and how long each side gives a
// stop. worker.ts speaks the worker's half, worker-channel.ts the daemon's.

// --- The spawn handshake ---------------------------------------------------------------------------

/** The process a worker runs, as JSON. */
export const WORKER_CONFIG_ENV = "BRAID_CONFIG";
/** "1" when the worker should timestamp each line it forwards. */
export const WORKER_TIMESTAMPS_ENV = "BRAID_LOG_TIMESTAMPS";

/** The env vars a worker fork is started with, on top of the daemon's own environment. */
export function workerEnv(
	config: ProcessConfig,
	timestamps: boolean | undefined,
): Record<string, string> {
	return {
		[WORKER_CONFIG_ENV]: JSON.stringify(config),
		[WORKER_TIMESTAMPS_ENV]: timestamps ? "1" : "",
	};
}

/**
 * Reads what `workerEnv` passed - the config travels in the environment rather than being re-read
 * from disk because a config file can be arbitrary JS/TS, not just data (see `daemon.ts`'s
 * `loadInput` for the same reasoning).
 */
export function readWorkerSettings(env: NodeJS.ProcessEnv): {
	config: ProcessConfig;
	timestamps: boolean;
} {
	const raw = env[WORKER_CONFIG_ENV];
	if (!raw) {
		throw new Error(`braid worker started without ${WORKER_CONFIG_ENV}`);
	}
	return {
		config: JSON.parse(raw) as ProcessConfig,
		timestamps: env[WORKER_TIMESTAMPS_ENV] === "1",
	};
}

// --- Worker -> daemon messages ---------------------------------------------------------------------

/** What a worker reports about its app run, in this order: `app` at most once, then `exit` once. */
export type WorkerStatus =
	| {
			/** The app has spawned. Its pid is also its process group id, since the worker spawns it
			 *  detached - lets the daemon clean up an app whose worker died without getting the
			 *  chance to (e.g. SIGKILLed). */
			type: "app";
			pid: number;
	  }
	| {
			/** The app run is over and its last output has been written - the worker exits straight
			 *  after. A worker that dies without sending this died abruptly. */
			type: "exit";
			code: number | null;
			signal: NodeJS.Signals | null;
			/** Set when the app couldn't be spawned at all. */
			spawnError?: string;
			/** Set when the worker stopped the app because it was itself sent SIGTERM/SIGINT. */
			stoppedBySignal?: boolean;
	  };

/** Marks braid's own messages, so nothing else that reaches the IPC channel is mistaken for one. */
const SOURCE = "braid-worker";

/**
 * Sends `status` to the daemon. `onSent` runs once it has been handed off - process.send() only
 * queues the write, and exiting before then can drop it. Without an IPC channel (run directly),
 * `onSent` runs straight away.
 */
export function sendStatus(status: WorkerStatus, onSent: () => void): void {
	if (process.send) {
		process.send({ source: SOURCE, ...status }, () => onSent());
	} else {
		onSent();
	}
}

/** `message` as a WorkerStatus, or undefined if it isn't one of the worker's own. */
export function parseStatus(message: unknown): WorkerStatus | undefined {
	if (
		typeof message !== "object" ||
		message === null ||
		(message as { source?: unknown }).source !== SOURCE
	) {
		return undefined;
	}
	const { source: _source, ...status } = message as WorkerStatus & {
		source: string;
	};
	return status;
}

// --- Stop timing -----------------------------------------------------------------------------------

/** How long a worker keeps waiting for its app to exit after SIGKILL before giving up on ever
 *  seeing it - a lost exit event must not hang a stop forever. */
export const SIGKILL_EXIT_WAIT_MS = 2000;
/** How long a worker keeps reading its app's output after the app exits, waiting for its pipes to
 *  close - a grandchild (pnpm's own child, say) can hold them open indefinitely. */
export const APP_CLOSE_WAIT_MS = 500;
/** What the daemon allows on top of a worker's slowest stop, for its exit report and last output
 *  to arrive. */
const WORKER_REPORT_GRACE_MS = 1000;

/**
 * How long the daemon waits for a worker it has sent SIGTERM before killing it outright. The worker
 * stops its own app in order - SIGTERM, `stopTimeoutMs`, SIGKILL, `SIGKILL_EXIT_WAIT_MS`, then up to
 * `APP_CLOSE_WAIT_MS` for the app's pipes - and the daemon must outlast all of that, or it kills the
 * worker just as it reports and the run looks like it died abruptly.
 */
export function workerStopTimeoutMs(config: ProcessConfig | undefined): number {
	return (
		(config?.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS) +
		SIGKILL_EXIT_WAIT_MS +
		APP_CLOSE_WAIT_MS +
		WORKER_REPORT_GRACE_MS
	);
}
