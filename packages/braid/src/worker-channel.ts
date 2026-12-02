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
