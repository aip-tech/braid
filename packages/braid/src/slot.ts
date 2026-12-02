import { DEFAULT_MAX_RESTART_DELAY_MS } from "./defaults.js";
import { stripAnsi } from "./prefix.js";
import type { ResolvedHook, ResolvedProcess } from "./resolve-config.js";
import type { PluginLifecycleEvent, ProcessActionResult } from "./types.js";
import type {
	AppExit,
	SpawnWorker,
	WorkerConnection,
	WorkerEvent,
} from "./worker-channel.js";

/** One process's lifecycle state - see GLOSSARY.md ("Slot") and the transition table in
 *  architecture/process-slot.md. */
export type SlotState =
	| "notStarted"
	| "starting"
	| "running"
	| "restarting"
	| "backoff"
	| "stopping"
	| "stopped"
	| "exited"
	| "hookFailed"
	| "crashed"
	| "down";

/** What made a restart happen. Decides its stop line and which hooks it runs. */
type Trigger = "manual" | "cascade" | "watch" | "auto";

export type HookKind = "beforeRestart" | "onRestart" | "dependsOn";

export type SlotNotice =
	| { type: "ready"; restart: boolean }
	| { type: "crashed"; code: number | null }
	| { type: "stateChanged"; state: SlotState }
	| { type: "spawned"; workerPid: number }
	| { type: "appStarted"; appPid: number };

export type SlotDeps = {
	spawnWorker: SpawnWorker;
	/** Runs one of the process's restart hooks with retries; aborting `signal` kills it. Resolves
	 *  only once the hook has exited. */
	runHook(
		kind: HookKind,
		hook: ResolvedHook,
		signal: AbortSignal,
	): Promise<boolean>;
	/** Starts watching the process's files; only called for a config that sets `watch`. */
	watch?(
		onChange: () => void,
		onError: (error: Error) => void,
	): { close(): Promise<void> };
	/** A `braid: ...` notice: into the process's own log, `daemon.log`, or both. */
	log(message: string, target?: "process" | "daemon" | "both"): void;
	/** A plugin lifecycle event for this process. */
	emit(event: PluginLifecycleEvent): void;
	/** Slot-level notifications for the manager's stack policy. */
	notify(notice: SlotNotice): void;
	/** Whether some other process `startAfter`s this one - only then does a first start wait on
	 *  `readyPattern`. */
	isStartAfterTarget?: boolean;
};

export type SlotSnapshot = {
	state: SlotState;
	workerPid?: number;
	appPid?: number;
	startedAt?: string;
	restartCount: number;
	everSpawned: boolean;
	/** Whether the current run's app has said it's ready: its `readyPattern` has matched, or it
	 *  has none. Status shows a run that isn't as "starting". */
	ready: boolean;
};

export type Slot = {
	/** Starts the process. `token` (from `startToken()`) makes a deferred start - one still waiting
	 *  on `startAfter` - a no-op if the process has been stopped since. A boot start never
	 *  overrides a user's stop. */
	start(origin: "boot" | "user", token?: number): Promise<ProcessActionResult>;
	stop(): Promise<ProcessActionResult>;
	restart(): Promise<ProcessActionResult>;
	/** A dependency of this process restarted. */
	cascade(): Promise<ProcessActionResult>;
	/** The current start generation; any stop invalidates tokens taken before it. */
	startToken(): number;
	/** Synchronously stops the slot from doing anything new: no spawn, restart, backoff or crash
	 *  report. Called first thing in a daemon shutdown. */
	quiesce(): void;
	/** Stops everything this slot is running and settles every pending request. */
	shutdown(): Promise<void>;
	snapshot(): SlotSnapshot;
	/** Settles on the first readiness of any run, or once the first start's `readyTimeoutMs` has
	 *  passed, whichever comes first. */
	firstReady: Promise<void>;
};

type Run = {
	restart: boolean;
	abort: AbortController;
	/** Set while this run waits on `readyPattern` after a restart. */
	awaitingReady: boolean;
	/** Whether this run's app has matched `readyPattern` (always, with none) - watched for every
	 *  run, whether or not anything waits on it. */
	ready: boolean;
	readyTimer?: NodeJS.Timeout;
	/** This run's onRestart hook while it runs, so a stop or shutdown can wait for it to exit. */
	hook?: Promise<boolean>;
};

type Cycle = {
	abort: AbortController;
	triggers: Set<Trigger>;
	/** Once true, a new trigger can't join this cycle's hooks and becomes the follow-up instead. */
	hooksStarted: boolean;
	followUp: Set<Trigger>;
	done: Promise<void>;
};

const STOP_LINES: Record<Exclude<Trigger, "auto">, string> = {
	manual: "stopping (manual restart)",
	cascade: "stopping (dependency restarted)",
	watch: "stopping (restarting)",
};

export function createSlot(config: ResolvedProcess, deps: SlotDeps): Slot {
	const readyPattern = config.readyPattern
		? new RegExp(config.readyPattern)
		: undefined;
	const { readyTimeoutMs } = config;

	let state: SlotState = "notStarted";
	let conn: WorkerConnection | null = null;
	let run: Run | null = null;
	let cycle: Cycle | null = null;
	let stopping: Promise<void> | null = null;
	let everSpawned = false;
	let restartCount = 0;
	let workerPid: number | undefined;
	let appPid: number | undefined;
	let startedAt: string | undefined;
	let lastSpawnAt = 0;
	let consecutiveCrashes = 0;
	let backoffTimer: NodeJS.Timeout | undefined;
	let generation = 0;
	let quiesced = false;
	let watcher: { close(): Promise<void> } | undefined;
	let waiters: Array<(result: ProcessActionResult) => void> = [];

	let resolveFirstReady!: () => void;
	let firstReadySettled = false;
	let firstReadyTimer: NodeJS.Timeout | undefined;
	const firstReady = new Promise<void>((resolve) => {
		resolveFirstReady = resolve;
	});
	// Only a startAfter target with a readyPattern has anything to wait for on its first start.
	const firstStartWaits = Boolean(readyPattern && deps.isStartAfterTarget);

	function setState(next: SlotState): void {
		state = next;
		deps.notify({ type: "stateChanged", state: next });
	}

	/** Resolves every request waiting on the slot to come to rest. */
	function settle(): void {
		const pending = waiters;
		waiters = [];
		for (const resolve of pending) resolve("ok");
	}

	function untilSettled(): Promise<ProcessActionResult> {
		return new Promise((resolve) => waiters.push(resolve));
	}

	function markFirstReady(): void {
		firstReadySettled = true;
		clearTimeout(firstReadyTimer);
		firstReadyTimer = undefined;
		resolveFirstReady();
	}

	function settleFirstReady(timedOut: boolean): void {
		markFirstReady();
		if (timedOut) {
			deps.log(
				`readyPattern never matched within ${readyTimeoutMs}ms; starting dependents anyway`,
				"both",
			);
		}
		// The first run's own readiness is the first-ready signal.
		if (run && !run.restart && state === "starting") void afterReady(run);
	}

	function cancelRun(): void {
		if (!run) return;
		run.abort.abort();
		clearTimeout(run.readyTimer);
		run = null;
	}

	function clearBackoff(): void {
		clearTimeout(backoffTimer);
		backoffTimer = undefined;
	}

	function openWatcher(): void {
		if (watcher || !deps.watch || !config.watch?.length) return;
		// Logged once: a watcher that's erroring tends to keep erroring.
		let errorLogged = false;
		watcher = deps.watch(
			() => onFilesChanged(),
			(error) => {
				if (errorLogged) return;
				errorLogged = true;
				deps.log(`file watching failed: ${error.message}`, "both");
			},
		);
	}

	// --- Runs ------------------------------------------------------------------------------------

	function spawnRun(restart: boolean): void {
		const thisRun: Run = {
			restart,
			abort: new AbortController(),
			awaitingReady: false,
			ready: !readyPattern,
		};
		run = thisRun;
		setState("starting");
		const connection: WorkerConnection = deps.spawnWorker((event) =>
			onWorkerEvent(connection, thisRun, event),
		);
		conn = connection;
		everSpawned = true;
		workerPid = connection.pid;
		appPid = undefined;
		startedAt = new Date().toISOString();
		lastSpawnAt = Date.now();
		if (typeof connection.pid === "number") {
			deps.emit({
				type: "processStart",
				name: config.name,
				pid: connection.pid,
			});
			deps.notify({ type: "spawned", workerPid: connection.pid });
		}
		openWatcher();

		if (!restart) {
			if (!firstStartWaits) {
				settleFirstReady(false);
				return;
			}
			firstReadyTimer = setTimeout(
				() => settleFirstReady(true),
				readyTimeoutMs,
			);
			return;
		}
		if (!readyPattern) {
			void afterReady(thisRun);
			return;
		}
		thisRun.awaitingReady = true;
		thisRun.readyTimer = setTimeout(() => {
			thisRun.awaitingReady = false;
			deps.log(
				`readyPattern never matched within ${readyTimeoutMs}ms; proceeding anyway`,
				"both",
			);
			void afterReady(thisRun);
		}, readyTimeoutMs);
	}

	/** A run became ready (or stopped waiting to): run `onRestart` after a restart, then report. */
	async function afterReady(thisRun: Run): Promise<void> {
		if (run !== thisRun || state !== "starting" || thisRun.abort.signal.aborted)
			return;
		if (thisRun.restart && config.onRestart) {
			thisRun.hook = deps.runHook(
				"onRestart",
				config.onRestart,
				thisRun.abort.signal,
			);
			const ok = await thisRun.hook;
			if (thisRun.abort.signal.aborted) return;
			if (!ok) {
				deps.log(
					`onRestart hook "${config.onRestart.command}" kept failing; not notifying dependents`,
					"both",
				);
				setState("running");
				settle();
				return;
			}
		}
		setState("running");
		// A target stopped before its first run was ready (see beginStop) is first ready now.
		if (!firstReadySettled) markFirstReady();
		deps.notify({ type: "ready", restart: thisRun.restart });
		settle();
	}

	function onWorkerEvent(
		connection: WorkerConnection,
		thisRun: Run,
		event: WorkerEvent,
	): void {
		// A connection that's no longer the current one has nothing left to say about this slot.
		if (connection !== conn) return;
		switch (event.type) {
			case "appStarted":
				appPid = event.pid;
				deps.notify({ type: "appStarted", appPid: event.pid });
				return;
			case "output":
				// The app's own colors would otherwise sit between the words a pattern looks for.
				if (!readyPattern?.test(stripAnsi(event.text))) return;
				thisRun.ready = true;
				if (!firstReadySettled && firstStartWaits) settleFirstReady(false);
				if (thisRun.awaitingReady && run === thisRun) {
					thisRun.awaitingReady = false;
					clearTimeout(thisRun.readyTimer);
					void afterReady(thisRun);
				}
				return;
			case "appExited":
				deps.emit({
					type: "processExit",
					name: config.name,
					code: event.exit.code,
					signal: event.exit.signal,
				});
				onRunEnded(event.exit, true);
				return;
			case "gone":
				if (event.reported) return;
				deps.emit({
					type: "processExit",
					name: config.name,
					code: null,
					signal: event.signal,
				});
				onRunEnded({ code: event.code, signal: event.signal }, false);
				return;
			case "forkError":
				deps.log(
					`"${config.name}" failed to start: ${event.message}`,
					"daemon",
				);
				onRunEnded(
					{ code: null, signal: null, spawnError: event.message },
					false,
				);
				return;
		}
	}

	/** The current connection's app run is over - classified entirely from this slot's state. */
	function onRunEnded(exit: AppExit, reported: boolean): void {
		// The old app exiting under a restart or stop the slot asked for: expected.
		if (state !== "starting" && state !== "running") return;
		cancelRun();
		conn = null;
		appPid = undefined;

		const signalled = exit.signal === "SIGTERM" || exit.signal === "SIGINT";
		const planned =
			exit.stoppedBySignal === true ||
			(!reported && !exit.spawnError && signalled) ||
			(reported && exit.code === 0 && !exit.spawnError);
		if (planned || quiesced) {
			setState("exited");
			settle();
			return;
		}
		if (!reported && !exit.spawnError) {
			deps.log(
				`"${config.name}" worker exited unexpectedly (${exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`})`,
				"daemon",
			);
		}
		const code = reported ? exit.code : null;
		const { minUptimeMs } = config;
		if (Date.now() - lastSpawnAt >= minUptimeMs) consecutiveCrashes = 0;
		consecutiveCrashes++;
		const { maxRestarts } = config;
		const retryable = !exit.spawnError && config.autoRestart;
		if (retryable && consecutiveCrashes <= maxRestarts) {
			const { restartDelayMs } = config;
			const delayMs = Math.min(
				restartDelayMs * 2 ** (consecutiveCrashes - 1),
				DEFAULT_MAX_RESTART_DELAY_MS,
			);
			deps.log(
				`"${config.name}" crashed (exit code ${code}), restarting in ${delayMs}ms (attempt ${consecutiveCrashes}/${maxRestarts})`,
			);
			setState("backoff");
			backoffTimer = setTimeout(() => {
				backoffTimer = undefined;
				void beginRestart("auto");
			}, delayMs);
			return;
		}
		if (retryable) {
			deps.log(
				`"${config.name}" crashed ${consecutiveCrashes} times within its uptime window, giving up`,
			);
		}
		setState("crashed");
		deps.emit({ type: "processCrash", name: config.name, code });
		deps.notify({ type: "crashed", code });
		settle();
	}

	// --- Restarts --------------------------------------------------------------------------------

	/** Stops whatever is running, runs this restart's hooks, then spawns a fresh run. */
	function beginRestart(trigger: Trigger): Promise<void> {
		cancelRun();
		clearBackoff();
		const thisCycle: Cycle = {
			abort: new AbortController(),
			triggers: new Set([trigger]),
			hooksStarted: false,
			followUp: new Set(),
			done: Promise.resolve(),
		};
		cycle = thisCycle;
		const live = conn;
		deps.emit({ type: "processRestart", name: config.name });
		setState("restarting");
		thisCycle.done = (async () => {
			if (live) {
				// Only a starting or running slot has a live worker, and autoRestart only ever fires
				// from backoff, so the trigger here is never "auto".
				deps.log(STOP_LINES[trigger as Exclude<Trigger, "auto">]);
				await live.stop();
				conn = null;
				appPid = undefined;
			}
			for (;;) {
				if (thisCycle.abort.signal.aborted) return;
				thisCycle.hooksStarted = true;
				const ok = await runCycleHooks(thisCycle);
				if (thisCycle.abort.signal.aborted) return;
				if (!ok) {
					cycle = null;
					setState("hookFailed");
					settle();
					return;
				}
				if (thisCycle.followUp.size === 0) break;
				thisCycle.triggers = thisCycle.followUp;
				thisCycle.followUp = new Set();
				thisCycle.hooksStarted = false;
				deps.log(`restarting again (${[...thisCycle.triggers].join(", ")})`);
			}
			cycle = null;
			restartCount++;
			spawnRun(true);
		})();
		return thisCycle.done;
	}

	async function runCycleHooks(thisCycle: Cycle): Promise<boolean> {
		const signal = thisCycle.abort.signal;
		const dependsOnHook = config.dependsOn?.run;
		if (thisCycle.triggers.has("cascade") && dependsOnHook) {
			const ok = await deps.runHook("dependsOn", dependsOnHook, signal);
			if (signal.aborted) return false;
			if (!ok) {
				deps.log(
					`dependency hook "${dependsOnHook.command}" kept failing; leaving it stopped`,
					"both",
				);
				return false;
			}
		}
		const beforeRestart = config.beforeRestart;
		if (thisCycle.triggers.has("watch") && beforeRestart) {
			const ok = await deps.runHook("beforeRestart", beforeRestart, signal);
			if (signal.aborted) return false;
			if (!ok) {
				deps.log(
					`beforeRestart hook "${beforeRestart.command}" kept failing; leaving it stopped`,
				);
				return false;
			}
		}
		return true;
	}

	/** A restart trigger while one is already in flight joins it, or becomes its one follow-up. */
	function joinCycle(trigger: Trigger): void {
		// istanbul ignore if -- only called while state is "restarting", which always has a cycle.
		if (!cycle) return;
		if (cycle.hooksStarted) cycle.followUp.add(trigger);
		else cycle.triggers.add(trigger);
	}

	/** Whether the current state acts on a restart trigger at all. */
	function acceptsTrigger(): boolean {
		if (quiesced) return false;
		return (
			state === "starting" ||
			state === "running" ||
			state === "exited" ||
			state === "hookFailed" ||
			state === "backoff" ||
			state === "restarting"
		);
	}

	/** Routes a restart trigger by state; a no-op for a state that ignores triggers. */
	function trigger(kind: Trigger): void {
		if (!acceptsTrigger()) return;
		if (state === "restarting") joinCycle(kind);
		else void beginRestart(kind);
	}

	/** A restart request that resolves once the slot next comes to rest, or null if the current
	 *  state ignores it. */
	function requestRestart(kind: Trigger): Promise<ProcessActionResult> | null {
		if (!acceptsTrigger()) return null;
		const done = untilSettled();
		trigger(kind);
		return done;
	}

	function onFilesChanged(): void {
		if (quiesced) return;
		if (state === "backoff") consecutiveCrashes = 0;
		trigger("watch");
	}

	// --- Stops -----------------------------------------------------------------------------------

	/** Stops whatever is in flight - a restart's hooks, a run, a backoff - and the worker, all at
	 *  once, so a hook that's slow to die doesn't add its kill window to the worker's own. */
	async function haltEverything(): Promise<void> {
		clearBackoff();
		const hook = run?.hook;
		cancelRun();
		const activeCycle = cycle;
		activeCycle?.abort.abort();
		cycle = null;
		const live = conn;
		await Promise.all([hook, activeCycle?.done, live?.stop()]);
		if (conn === live) conn = null;
		appPid = undefined;
	}

	function beginStop(): Promise<void> {
		if (stopping) return stopping;
		// A startAfter target stopped before its first run was ready: what waits on it keeps waiting
		// until it's started and ready, rather than starting when the first run's timeout passes.
		if (!firstReadySettled) {
			clearTimeout(firstReadyTimer);
			firstReadyTimer = undefined;
		}
		const live = conn;
		if (live && (state === "running" || state === "starting")) {
			deps.log("stopping (manual stop)");
		}
		setState("stopping");
		stopping = (async () => {
			await haltEverything();
			stopping = null;
			// istanbul ignore else -- a shutdown that overtook this stop sets "down" itself; both
			// wait on the same worker stop, and this continuation was registered first, so in
			// practice it always runs first. Guarded so the order can never leave a shut-down slot
			// claiming "stopped".
			if (state === "stopping") {
				setState("stopped");
				settle();
			}
		})();
		return stopping;
	}

	// --- Interface -------------------------------------------------------------------------------

	function start(
		origin: "boot" | "user",
		token?: number,
	): Promise<ProcessActionResult> {
		if (token !== undefined && token !== generation) {
			return Promise.resolve("ok");
		}
		if (quiesced) return Promise.resolve("busy");
		switch (state) {
			case "notStarted": {
				const done = untilSettled();
				spawnRun(false);
				return done;
			}
			case "stopped":
				if (origin === "boot") return Promise.resolve("ok");
				if (!everSpawned) {
					{
						const done = untilSettled();
						spawnRun(false);
						return done;
					}
				}
				{
					const done = untilSettled();
					void beginRestart("manual");
					return done;
				}
			case "exited":
			case "hookFailed":
			case "backoff": {
				const done = untilSettled();
				void beginRestart("manual");
				return done;
			}
			case "starting":
			case "running":
			case "restarting":
				return Promise.resolve("ok");
			default:
				// stopping, crashed, down
				return Promise.resolve("busy");
		}
	}

	function quiesce(): void {
		if (quiesced) return;
		quiesced = true;
		generation++;
		clearBackoff();
		cycle?.abort.abort();
		// A run still waiting to become ready (or running onRestart) won't report ready any more.
		run?.abort.abort();
		// Nothing will start any more, so nothing should keep waiting on this one.
		if (!firstReadySettled) {
			firstReadySettled = true;
			clearTimeout(firstReadyTimer);
			resolveFirstReady();
		}
	}

	return {
		firstReady,
		start,
		quiesce,

		stop() {
			generation++;
			if (quiesced) return Promise.resolve("busy");
			switch (state) {
				case "notStarted":
					setState("stopped");
					return Promise.resolve("ok");
				case "starting":
				case "running":
				case "restarting":
				case "backoff":
				case "hookFailed":
				case "stopping":
					return beginStop().then(() => "ok" as const);
				case "stopped":
				case "exited":
					return Promise.resolve("unknown");
				default:
					return Promise.resolve("busy");
			}
		},

		restart() {
			if (quiesced) return Promise.resolve("busy");
			if (state === "notStarted" || (state === "stopped" && !everSpawned)) {
				return start("user");
			}
			if (state === "stopped") {
				{
					const done = untilSettled();
					void beginRestart("manual");
					return done;
				}
			}
			return requestRestart("manual") ?? Promise.resolve("busy");
		},

		cascade() {
			return requestRestart("cascade") ?? Promise.resolve("ok");
		},

		startToken() {
			return generation;
		},

		async shutdown() {
			quiesce();
			await haltEverything();
			const watching = watcher;
			watcher = undefined;
			await watching?.close();
			setState("down");
			settle();
		},

		snapshot() {
			return {
				state,
				workerPid,
				appPid,
				startedAt,
				restartCount,
				everSpawned,
				ready: run?.ready ?? false,
			};
		},
	};
}
