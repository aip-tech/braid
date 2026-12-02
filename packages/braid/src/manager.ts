import { EventEmitter } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createControlServer } from "./control-server.js";
import { CORE_PLUGINS } from "./core-plugins/index.js";
import { DEFAULT_STOP_TIMEOUT_MS } from "./defaults.js";
import {
	validateAutoStart,
	validateDependsOn,
	validateProcessNames,
	validateReadyPattern,
	validateStartAfter,
	validateUniqueNames,
} from "./dependency-graph.js";
import { createHookRunner } from "./hook-runner.js";
import { loadExternalPlugins } from "./plugin-loader.js";
import {
	createPluginContextFactory,
	registerPlugin,
	safeEmit,
	type WorkerSnapshot,
} from "./plugin-runtime.js";
import { braidTag, renderLine } from "./prefix.js";
import {
	currentStartId,
	liveRecordedPids,
	type ProcessRecord,
} from "./process-identity.js";
import { createTreeSampler, type TreeStats } from "./process-stats.js";
import {
	createSlot,
	type Slot,
	type SlotDeps,
	type SlotNotice,
	type SlotSnapshot,
	type SlotState,
} from "./slot.js";
import { acquireStartLock } from "./start-lock.js";
import { killPid } from "./stop-child.js";
import type {
	BraidConfig,
	Pidfile,
	PidfileWorker,
	PluginConfigEntry,
	ProcessActionResult,
	ProcessConfig,
} from "./types.js";
import { watchProcess } from "./watcher.js";
import { createWorkerSpawner } from "./worker-channel.js";
import { workerStopTimeoutMs } from "./worker-protocol.js";

// How long shutdown() waits for daemonShutdown (and later daemonStopped) listeners before
// proceeding regardless.
const SHUTDOWN_EVENT_TIMEOUT_MS = 2000;

// Matches the dashboard's own existing poll cadence (frontend/src/app.tsx), per the roadmap's
// preference to reuse it rather than add a second one.
const STATS_POLL_INTERVAL_MS = 2000;
// Slot states in which a process has a worker that's alive (or about to be) - what status and the
// dashboard call "alive".
const LIVE_STATES = new Set<SlotState>([
	"starting",
	"running",
	"restarting",
	"backoff",
	"stopping",
]);

export type RunManagerOptions = {
	/** External plugins to load, resolved relative to configPath. */
	plugins?: PluginConfigEntry[];
	/** The config file plugin specifiers are resolved against. Required if `plugins` is non-empty. */
	configPath?: string;
	/** Per-process log file settings, forwarded to the core logger plugin. */
	logs?: BraidConfig["logs"];
	/**
	 * Base directory each config's own relative `cwd` (and restart hooks' `cwd`) is resolved
	 * against. @default process.cwd() - only needs overriding when the caller runs in-process
	 * (e.g. a foreground `start`) rather than as a daemon already forked into the right directory.
	 */
	cwd?: string;
	/** Called once every process has forked and the pidfile is written, before awaiting exit, with
	 *  the same snapshot `GET /api/status` would return at that moment. */
	onReady?: (workers: WorkerSnapshot[]) => void;
	/** How often to sample each app's CPU/memory. See `BraidConfig.statsPollIntervalMs`. @default 2000 */
	statsPollIntervalMs?: number;
	/** Aborting this shuts the manager down with exit code 1, the same orderly way a crash does -
	 *  how a process owner's last-resort error handler (see fatal-handlers.ts) stops everything. */
	signal?: AbortSignal;
};

function readPidfile(pidfilePath: string): Pidfile | undefined {
	if (!existsSync(pidfilePath)) return undefined;
	try {
		return JSON.parse(readFileSync(pidfilePath, "utf8")) as Pidfile;
	} catch {
		return undefined;
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * The longest a clean `shutdown()` can legitimately take for `configs`: the daemonShutdown event
 * window, plus the slowest single stop (they run in parallel - each worker's own outer budget, or
 * the default a hook child gets), plus a margin. Used to size the fatal-error watchdog.
 */
export function shutdownBudgetMs(configs: ProcessConfig[]): number {
	const slowestStop = Math.max(
		DEFAULT_STOP_TIMEOUT_MS,
		...configs.map((config) => workerStopTimeoutMs(config)),
	);
	return SHUTDOWN_EVENT_TIMEOUT_MS + slowestStop + 2000;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Every process a pidfile vouches for - the manager and each worker - as identity records. */
function pidfileRecords(pidfile: Pidfile): ProcessRecord[] {
	return [
		{
			pid: pidfile.managerPid,
			startedAt: pidfile.startedAt,
			startId: pidfile.managerStartId,
		},
		...pidfile.workers,
	];
}

/** Returns the pidfile's contents, but only if at least one process in it is still the very one
 *  recorded - a pid since reused by something unrelated doesn't count (see process-identity.ts). */
export function findRunningPidfile(pidfilePath: string): Pidfile | undefined {
	const pidfile = readPidfile(pidfilePath);
	if (!pidfile) return undefined;
	return liveRecordedPids(pidfileRecords(pidfile)).size > 0
		? pidfile
		: undefined;
}

// How long stopFromPidfile gives a manager to accept POST /api/shutdown before signalling it.
const SHUTDOWN_REQUEST_TIMEOUT_MS = 2000;
// How long stopFromPidfile waits for an orderly stop when the pidfile doesn't say (braid <0.10).
const DEFAULT_STOP_DEADLINE_MS = 15_000;
const STOP_POLL_INTERVAL_MS = 50;

/** Asks a running manager to shut itself down; true if it accepted. */
async function requestShutdown(pidfile: Pidfile): Promise<boolean> {
	try {
		const response = await fetch(
			`http://127.0.0.1:${pidfile.controlPort}/api/shutdown`,
			{
				method: "POST",
				headers: { Authorization: `Bearer ${pidfile.controlToken}` },
				signal: AbortSignal.timeout(SHUTDOWN_REQUEST_TIMEOUT_MS),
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

/** Whether `pidfilePath` still holds the pidfile written by the same run as `pidfile`. */
function isSamePidfile(pidfilePath: string, pidfile: Pidfile): boolean {
	const current = readPidfile(pidfilePath);
	return (
		current?.managerPid === pidfile.managerPid &&
		current.controlToken === pidfile.controlToken
	);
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
export async function stopFromPidfile(pidfilePath: string): Promise<string[]> {
	const pidfile = readPidfile(pidfilePath);
	if (!pidfile) return [];
	const live = liveRecordedPids(pidfileRecords(pidfile));
	const liveWorkers = pidfile.workers.filter((worker) => live.has(worker.pid));
	const inProcess = pidfile.managerPid === process.pid;
	const managerLive = inProcess || live.has(pidfile.managerPid);
	const deadline =
		Date.now() + (pidfile.shutdownTimeoutMs ?? DEFAULT_STOP_DEADLINE_MS);
	const workersGone = () => liveWorkers.every((worker) => !isAlive(worker.pid));

	let stoppedInOrder = false;
	let accepted = false;
	if (managerLive) {
		accepted = await requestShutdown(pidfile);
		if (inProcess) {
			stoppedInOrder =
				accepted &&
				(await waitUntil(
					() => workersGone() && !isSamePidfile(pidfilePath, pidfile),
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
	if (isSamePidfile(pidfilePath, pidfile)) rmSync(pidfilePath, { force: true });
	return liveWorkers.map((worker) => worker.name);
}

export function statusFromPidfile(
	pidfilePath: string,
): Array<PidfileWorker & { alive: boolean }> {
	const pidfile = readPidfile(pidfilePath);
	if (!pidfile) return [];
	const live = liveRecordedPids(pidfile.workers);
	return pidfile.workers.map((worker) => ({
		...worker,
		alive: live.has(worker.pid),
	}));
}

/** Builds a name -> [configs that depend on it] map from every config's `dependsOn.processes`. */
function computeDependents(
	configs: ProcessConfig[],
): Map<string, ProcessConfig[]> {
	const dependents = new Map<string, ProcessConfig[]>();
	for (const config of configs) {
		for (const dependency of config.dependsOn?.processes ?? []) {
			const list = dependents.get(dependency) ?? [];
			list.push(config);
			dependents.set(dependency, list);
		}
	}
	return dependents;
}

/**
 * Forks one worker per config, tracks PIDs in a pidfile, kills every worker if one crashes, and
 * starts the control server core and external plugins register on. Resolves once every worker
 * has exited.
 */
export async function runManager(
	configs: ProcessConfig[],
	pidfilePath: string,
	options: RunManagerOptions = {},
): Promise<number> {
	const running = findRunningPidfile(pidfilePath);
	if (running) {
		throw new Error(
			`braid already running (pid ${running.managerPid}). Run "stop" first, or delete ${pidfilePath} if that's stale.`,
		);
	}
	if (options.plugins && options.plugins.length > 0 && !options.configPath) {
		throw new Error(
			"braid: options.configPath is required to resolve options.plugins",
		);
	}
	validateProcessNames(configs);
	validateUniqueNames(configs);
	validateDependsOn(configs);
	validateStartAfter(configs);
	validateAutoStart(configs);
	validateReadyPattern(configs);
	for (const config of configs) {
		if (config.beforeRestart && !(config.watch && config.watch.length > 0)) {
			throw new Error(
				`braid: process "${config.name}" sets "beforeRestart" but no "watch" paths - nothing would ever trigger it`,
			);
		}
	}
	const baseCwd = options.cwd ?? process.cwd();
	const configsByName = new Map(configs.map((config) => [config.name, config]));

	// mode: 0o700, not just the default - the pidfile written into this directory carries the
	// control-server's bearer token, so another local user on a shared host shouldn't be able to
	// read it merely by having "execute" on this directory. mkdirSync's mode is a no-op against an
	// already-existing directory (e.g. one left over from before this was added), so chmodSync
	// explicitly rather than relying on it having been created with the right mode in the first place.
	mkdirSync(dirname(pidfilePath), { recursive: true, mode: 0o700 });
	chmodSync(dirname(pidfilePath), 0o700);
	// Taken only now - after validation (a bad config never touches it) and once the directory is
	// sure to exist - and released at the end of shutdown(), or straight away if startup fails.
	const releaseStartLock = acquireStartLock(dirname(pidfilePath));
	const logsDir = options.logs?.dir ?? join(dirname(pidfilePath), "logs");

	const pidfileWorkers: PidfileWorker[] = [];
	// Which processes restart when a given one does (its `dependsOn` dependents).
	const dependentsByTrigger = computeDependents(configs);
	// Every process some other process `startAfter`s - only these wait on `readyPattern` for their
	// first start.
	const startAfterTargets = new Set(
		configs.flatMap((config) => config.startAfter?.processes ?? []),
	);
	// Every config that either declares `startAfter` itself or is named as a target of someone
	// else's - started via ensureReady() below instead of the plain immediate loop.
	const startAfterNames = new Set<string>(startAfterTargets);
	for (const config of configs) {
		if (config.startAfter?.processes.length) startAfterNames.add(config.name);
	}
	// autoStart:false configs never start as part of boot.
	const manualNames = new Set(
		configs
			.filter((config) => config.autoStart === false)
			.map((config) => config.name),
	);
	const immediateConfigs = configs.filter(
		(config) =>
			!startAfterNames.has(config.name) && !manualNames.has(config.name),
	);
	const orderedConfigs = configs.filter(
		(config) =>
			startAfterNames.has(config.name) && !manualNames.has(config.name),
	);
	let shuttingDown = false;
	let exitCode = 0;
	// Off until the first pidfile write: a spawn before then is covered by that write itself.
	let pidfileWritten = false;

	let resolveExitPromise!: (code: number) => void;
	const exitPromise = new Promise<number>((resolve) => {
		resolveExitPromise = resolve;
	});

	// Filled in once plugins have registered (below) - before then, every process reads as never
	// started, which it is.
	const slots = new Map<string, Slot>();
	function slotFor(name: string): Slot {
		return slots.get(name) as Slot;
	}
	const NOT_YET_CREATED: SlotSnapshot = {
		state: "notStarted",
		restartCount: 0,
		everSpawned: false,
	};
	function snapshotOf(name: string): SlotSnapshot {
		return slots.get(name)?.snapshot() ?? NOT_YET_CREATED;
	}

	const emitter = new EventEmitter();
	const controlServer = createControlServer();
	// Latest cpu/memory sample per process name - for its app's whole process tree, not braid's
	// wrapper (see process-stats.ts) - refreshed by pollStats() below on its own cadence.
	const statsByName = new Map<string, TreeStats>();
	const sampleTrees = createTreeSampler();
	// Guards against two pollStats() ticks overlapping if a `ps`/`/proc` read is ever slow - the
	// sampler's CPU% is a delta against its own previous sample, which two overlapping ticks would
	// each try to advance.
	let statsPollInFlight = false;
	// Logs a pollStats() failure once (not every tick) until it succeeds again, so a structurally
	// broken setup (missing `ps`, unsupported platform) doesn't stay silent forever.
	let statsFailureLogged = false;
	let statsInterval: NodeJS.Timeout | undefined;
	// Maps every *configured* process, not just ones that have run - an autoStart:false process
	// nobody's started yet has never spawned, and shows up here as pid/startedAt undefined, alive
	// false, so status/the dashboard can list it (and offer to start it) before its first fork.
	const getWorkers = () =>
		configs.map((config) => {
			const snapshot = snapshotOf(config.name);
			const restartCount = snapshot.restartCount;
			if (!snapshot.everSpawned) {
				return {
					name: config.name,
					pid: undefined,
					alive: false,
					restartCount,
					...(config.url ? { url: config.url } : {}),
				};
			}
			const alive = LIVE_STATES.has(snapshot.state);
			const stats = alive ? statsByName.get(config.name) : undefined;
			const appPid = alive ? liveAppPid(config.name) : undefined;
			return {
				name: config.name,
				pid: snapshot.workerPid,
				...(appPid !== undefined ? { appPid } : {}),
				alive,
				startedAt: snapshot.startedAt,
				restartCount,
				...(stats?.cpu !== undefined ? { cpu: stats.cpu } : {}),
				...(stats ? { memory: stats.memory } : {}),
				...(config.url ? { url: config.url } : {}),
			};
		});
	let requestShutdownFromPlugin: (() => void) | undefined;
	const contextFor = createPluginContextFactory({
		controlServer,
		getWorkers,
		emitter,
		stopProcess: (name) => stopProcessByName(name),
		restartProcess: (name) => restartProcessByName(name),
		startProcess: (name) => startProcessByName(name),
		// Late-bound: `shutdown` is only defined further down, after plugins have registered - a
		// call from inside register() (before then) is logged and ignored rather than throwing.
		shutdown: () => {
			if (requestShutdownFromPlugin) requestShutdownFromPlugin();
			else
				process.stderr.write(
					`${braidTag()} ignoring a plugin's shutdown() call during startup\n`,
				);
		},
	});

	// Options per core plugin, by name - not every core plugin needs config.
	const corePluginOptions: Record<string, Record<string, unknown>> = {
		"core:logger": {
			dir: logsDir,
			maxSizeBytes: options.logs?.maxSizeBytes,
			colors: Object.fromEntries(
				configs.map((config) => [config.name, config.color]),
			),
			timestamps: options.logs?.timestamps,
		},
	};
	let controlPort: number;
	try {
		for (const plugin of CORE_PLUGINS) {
			await registerPlugin(
				plugin,
				contextFor(plugin.name),
				corePluginOptions[plugin.name],
			);
		}
		if (options.plugins && options.plugins.length > 0) {
			// options.configPath is guaranteed set here by the guard above.
			await loadExternalPlugins(
				options.plugins,
				options.configPath as string,
				contextFor,
			);
		}
		({ port: controlPort } = await controlServer.listen());
	} catch (error) {
		// Nothing has forked yet: undo just the lock and the server, so a later start (or, in
		// process, the next runManager) isn't blocked by a manager that never got going.
		releaseStartLock();
		await controlServer.close().catch(() => {});
		throw error;
	}
	// Fired once, after every plugin has already had a chance to register an "controlServerReady"
	// listener during its own register() - lets a plugin serving browser content (e.g. a web UI)
	// construct and log a self-referencing URL without needing listen() reordered earlier.
	void safeEmit(emitter, "controlServerReady", {
		type: "controlServerReady",
		port: controlPort,
		token: controlServer.token,
	});
	const managerStartedAt = new Date().toISOString();

	/** The pid of `name`'s app right now - its worker's latest "app" report - if it's running. */
	function liveAppPid(name: string): number | undefined {
		const appPid = snapshotOf(name).appPid;
		return appPid !== undefined && isAlive(appPid) ? appPid : undefined;
	}

	/**
	 * Refreshes `statsByName` with one sample of every running app's process tree. A process with
	 * no running app (stopped, idle after a clean exit while watched, or never started) loses its
	 * stats, which is what makes a stopped process's cpu/memory disappear.
	 */
	async function pollStats(): Promise<void> {
		if (statsPollInFlight) return;
		const nameByAppPid = new Map<number, string>();
		for (const config of configs) {
			const appPid = liveAppPid(config.name);
			if (appPid === undefined) statsByName.delete(config.name);
			else nameByAppPid.set(appPid, config.name);
		}
		if (nameByAppPid.size === 0) return;
		statsPollInFlight = true;
		try {
			const samples = await sampleTrees([...nameByAppPid.keys()]);
			for (const [appPid, name] of nameByAppPid) {
				// The app may have restarted (a new pid) while the sample was being taken - its
				// predecessor's figures mustn't land on the new one's row.
				if (liveAppPid(name) !== appPid) continue;
				const sample = samples.get(appPid);
				if (sample) statsByName.set(name, sample);
				else statsByName.delete(name);
			}
			statsFailureLogged = false;
		} catch (error) {
			if (!statsFailureLogged) {
				statsFailureLogged = true;
				process.stderr.write(
					`${braidTag()} process stats polling failed (will keep retrying): ${
						error instanceof Error ? error.message : String(error)
					}\n`,
				);
			}
		} finally {
			statsPollInFlight = false;
		}
	}
	void pollStats();
	statsInterval = setInterval(
		() => void pollStats(),
		options.statsPollIntervalMs ?? STATS_POLL_INTERVAL_MS,
	);

	function upsertWorkerRecord(name: string, pid: number): void {
		const startId = currentStartId(pid);
		const record: PidfileWorker = {
			name,
			pid,
			startedAt: new Date().toISOString(),
			// Undefined off Linux - and then left out of the JSON entirely.
			startId,
		};
		const index = pidfileWorkers.findIndex((worker) => worker.name === name);
		if (index === -1) pidfileWorkers.push(record);
		else pidfileWorkers[index] = record;
	}

	// Logs a failed pidfile rewrite once (not on every restart) until a write succeeds again.
	let pidfileWriteFailureLogged = false;

	/**
	 * Rewrites the pidfile after a (re)spawn. Unlike the initial write (see writePidfile), a failure
	 * here - `.braid` deleted, a full disk - is logged rather than thrown: it's called from
	 * fire-and-forget restart chains, where a throw becomes an unhandled rejection, and a stale
	 * pidfile is far less harmful than taking every process down over it.
	 */
	function rewritePidfile(): void {
		try {
			writePidfile();
			pidfileWriteFailureLogged = false;
		} catch (error) {
			if (pidfileWriteFailureLogged) return;
			pidfileWriteFailureLogged = true;
			process.stderr.write(
				`${braidTag()} couldn't update the pidfile at ${pidfilePath} (will retry on the next change): ${String(error)}\n`,
			);
		}
	}

	const managerStartId = currentStartId(process.pid);

	function writePidfile(): void {
		const pidfile: Pidfile = {
			managerPid: process.pid,
			startedAt: managerStartedAt,
			workers: pidfileWorkers,
			controlPort,
			controlToken: controlServer.token,
			managerStartId,
			shutdownTimeoutMs: shutdownBudgetMs(configs),
		};
		// Written to a temp file and renamed into place, so a concurrent reader (`braid status`, a
		// second `start`) never sees half a file. The temp file is created 0600 from the start, since
		// it carries the control token; chmod covers a umask that stripped more than that.
		const tmpPath = `${pidfilePath}.${process.pid}.tmp`;
		writeFileSync(tmpPath, JSON.stringify(pidfile, null, 2), { mode: 0o600 });
		chmodSync(tmpPath, 0o600);
		renameSync(tmpPath, pidfilePath);
	}

	/** Removes the pidfile, but only if it's still this run's - a `braid stop && braid start` may
	 *  already have replaced it with a new daemon's by the time this one finishes shutting down. */
	function removePidfileIfOwned(): void {
		const current = readPidfile(pidfilePath);
		if (
			current?.managerPid === process.pid &&
			current.controlToken === controlServer.token
		) {
			rmSync(pidfilePath, { force: true });
		}
	}

	const onSignal = (): void => {
		void shutdown(0);
	};

	/**
	 * `crashedName`, when given, is the process whose own crash triggered this shutdown - excluded
	 * from the "stopping" note below since braid didn't stop it, it crashed on its own.
	 */
	const shutdown = async (
		code: number,
		crashedName?: string,
	): Promise<void> => {
		if (shuttingDown) return;
		shuttingDown = true;
		exitCode = code;
		// First, synchronously: nothing may start, restart, back off or report a crash from here on.
		for (const slot of slots.values()) slot.quiesce();
		// Cleared first, unconditionally: a pollStats() tick firing mid-shutdown (while processes are
		// being stopped) is otherwise a near-certainty. Also required for a clean exit in
		// --foreground/tests, which never call process.exit() and rely on every timer being cleared.
		clearInterval(statsInterval);
		// Deliberately NOT removing the SIGINT/SIGTERM listeners here: a second signal during a
		// graceful shutdown (an impatient repeat Ctrl-C) must land on this same listener and no-op
		// via the guard above, not kill the process outright via the default disposition.

		// Into each process's own log, so the stop shows up there next to whatever the app itself
		// prints on its way out.
		for (const config of configs) {
			const snapshot = snapshotOf(config.name);
			if (config.name !== crashedName && LIVE_STATES.has(snapshot.state)) {
				logToProcess(config, "stopping");
			}
		}

		// The timer backing this race's fallback branch isn't cleared just because the other branch
		// wins - it would hold the event loop (and a --foreground Ctrl-C) open for its full length.
		let shutdownEventTimer: NodeJS.Timeout | undefined;
		await Promise.race([
			safeEmit(emitter, "daemonShutdown", { type: "daemonShutdown" }),
			new Promise((resolve) => {
				shutdownEventTimer = setTimeout(resolve, SHUTDOWN_EVENT_TIMEOUT_MS);
			}),
		]);
		clearTimeout(shutdownEventTimer);

		// Each slot's shutdown stops its worker, waits for its last output to be read, and waits for
		// any restart hook it had in flight to exit.
		await Promise.all([...slots.values()].map((slot) => slot.shutdown()));
		// Only now that every process has stopped, and its last output has gone to the logs and to
		// anyone following them, do the log streams and followers close (see the logger plugin).
		let stoppedEventTimer: NodeJS.Timeout | undefined;
		await Promise.race([
			safeEmit(emitter, "daemonStopped", { type: "daemonStopped" }),
			new Promise((resolve) => {
				stoppedEventTimer = setTimeout(resolve, SHUTDOWN_EVENT_TIMEOUT_MS);
			}),
		]);
		clearTimeout(stoppedEventTimer);
		await controlServer.close();
		removePidfileIfOwned();
		releaseStartLock();
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		resolveExitPromise(exitCode);
	};
	requestShutdownFromPlugin = () => void shutdown(0);

	const colorOf = new Map(configs.map((config) => [config.name, config.color]));

	/**
	 * One line of a process's log - its app's output, a hook's, or braid's own - as `processLine`,
	 * and rendered the way it's always looked as the deprecated `processOutput`.
	 */
	function emitLine(
		name: string,
		stream: "stdout" | "stderr",
		source: "app" | "hook" | "braid",
		text: string,
	): void {
		const at = Date.now();
		void safeEmit(emitter, "processLine", {
			type: "processLine",
			name,
			stream,
			source,
			text,
			at,
		});
		void safeEmit(emitter, "processOutput", {
			type: "processOutput",
			name,
			stream,
			chunk: Buffer.from(
				renderLine(
					{ text, at },
					{
						name,
						color: colorOf.get(name),
						timestamps: options.logs?.timestamps,
					},
				),
			),
		});
	}

	/** Writes `message` into `config`'s own log only, as braid's. */
	function logToProcess(config: ProcessConfig, message: string): void {
		for (const line of `braid: ${message}`.trimEnd().split("\n")) {
			emitLine(config.name, "stderr", "braid", line);
		}
	}

	/** Stops the whole stack over `config`'s crash. A slot can't report one once a shutdown has
	 *  begun - shutdown() quiesces every slot first - so this never runs twice. */
	function handleCrash(config: ProcessConfig): void {
		process.stderr.write(
			`${braidTag()} "${config.name}" crashed, stopping all processes\n`,
		);
		void shutdown(1, config.name);
	}

	/**
	 * Once every process has finished on its own - each one's app exited cleanly, and none of them
	 * watched (a watched process waits for its next file change) - there's nothing left running and
	 * the daemon winds down. A stopped, never-started or hook-failed process keeps it up, since it
	 * can still be started from the CLI or the dashboard.
	 */
	function shutdownIfEveryProcessIsDone(): void {
		if (shuttingDown) return;
		const everyoneDone = configs.every(
			(config) =>
				slotFor(config.name).snapshot().state === "exited" &&
				!config.watch?.length,
		);
		if (everyoneDone) void shutdown(0);
	}

	const hookRunner = createHookRunner({
		emitOutput: (name, stream, text) => emitLine(name, stream, "hook", text),
	});

	for (const config of configs) {
		const processCwd = config.cwd ? join(baseCwd, config.cwd) : baseCwd;
		const deps: SlotDeps = {
			spawnWorker: createWorkerSpawner({
				config,
				baseCwd,
				emitLine: (line) =>
					emitLine(config.name, line.stream, line.source, line.text),
			}),
			runHook: (kind, hook, signal) =>
				hookRunner.run(hook, {
					name: config.name,
					// beforeRestart used to run inside the worker, in the process's own cwd and with
					// its own env; onRestart and dependsOn.run have always run from the base cwd.
					cwd: kind === "beforeRestart" ? processCwd : baseCwd,
					env:
						kind === "beforeRestart"
							? { ...process.env, ...config.env }
							: process.env,
					signal,
				}),
			...(config.watch?.length
				? {
						watch: (onChange: () => void, onError: (error: Error) => void) =>
							watchProcess(config, processCwd, onChange, onError),
					}
				: {}),
			log: (message, target = "process") => {
				if (target !== "daemon") logToProcess(config, message);
				if (target === "both") {
					process.stderr.write(`${braidTag()} "${config.name}": ${message}\n`);
				} else if (target === "daemon") {
					process.stderr.write(`${braidTag()} ${message}\n`);
				}
			},
			emit: (event) => void safeEmit(emitter, event.type, event as never),
			notify: (notice) => onSlotNotice(config, notice),
			isStartAfterTarget: startAfterTargets.has(config.name),
		};
		slots.set(config.name, createSlot(config, deps));
	}

	function onSlotNotice(config: ProcessConfig, notice: SlotNotice): void {
		switch (notice.type) {
			case "ready":
				if (!notice.restart) return;
				for (const dependent of dependentsByTrigger.get(config.name) ?? []) {
					void slotFor(dependent.name).cascade();
				}
				return;
			case "crashed":
				handleCrash(config);
				return;
			case "stateChanged":
				shutdownIfEveryProcessIsDone();
				return;
			case "spawned":
				upsertWorkerRecord(config.name, notice.workerPid);
				// A new run's pid invalidates any cached stats keyed by this name.
				statsByName.delete(config.name);
				if (pidfileWritten) rewritePidfile();
				return;
			case "appStarted":
				// A baseline sample of the new app straight away: CPU % needs two samples, so this is
				// what makes it appear one poll after a (re)start rather than two.
				void pollStats();
				return;
		}
	}

	/**
	 * Starts `name` once every process it `startAfter`s has become ready. Not awaited by callers: a
	 * slow chain must not delay onReady/the pidfile write past the CLI's handshake timeout. The
	 * start token makes it a no-op if `name` is stopped while still waiting. With no startAfter
	 * dependencies it starts synchronously, so a boot-time fork happens before the first pidfile
	 * write.
	 */
	function ensureReady(name: string, origin: "boot" | "user"): Promise<void> {
		const slot = slotFor(name);
		const token = slot.startToken();
		const dependencies = configsByName.get(name)?.startAfter?.processes ?? [];
		if (dependencies.length === 0) {
			void slot.start(origin, token);
			return Promise.resolve();
		}
		return Promise.all(
			dependencies.map((dependency) => slotFor(dependency).firstReady),
		).then(() => {
			void slot.start(origin, token);
		});
	}

	/** A never-spawned process still has to honour its startAfter chain on a user start. */
	function neverSpawned(name: string): boolean {
		return !slotFor(name).snapshot().everSpawned;
	}

	/** Stops one named process. Returns "unknown" if it isn't configured or isn't running. */
	async function stopProcessByName(name: string): Promise<ProcessActionResult> {
		if (!configsByName.has(name)) return "unknown";
		return slotFor(name).stop();
	}

	/** Stops and respawns one named process, then runs it through the same readyPattern/onRestart/
	 *  dependent-cascade sequence a watch-triggered restart gets. A never-spawned process is
	 *  started instead, honouring startAfter. */
	async function restartProcessByName(
		name: string,
	): Promise<ProcessActionResult> {
		if (!configsByName.has(name)) return "unknown";
		// istanbul ignore if -- the control server stays open through shutdown's teardown, so a
		// request can land here once it has begun, but only in a window milliseconds wide; a slot
		// that has spawned answers "busy" by itself then, and this covers one that never has.
		if (shuttingDown) return "busy";
		if (neverSpawned(name)) {
			void ensureReady(name, "user");
			return "ok";
		}
		return slotFor(name).restart();
	}

	/** Starts a configured process that isn't running; a no-op ("ok") if it already is. A first
	 *  start honours startAfter and doesn't cascade; starting one that has run before is a
	 *  restart. */
	async function startProcessByName(
		name: string,
	): Promise<ProcessActionResult> {
		if (!configsByName.has(name)) return "unknown";
		// istanbul ignore if -- the control server stays open through shutdown's teardown, so a
		// request can land here once it has begun, but only in a window milliseconds wide; a slot
		// that has spawned answers "busy" by itself then, and this covers one that never has.
		if (shuttingDown) return "busy";
		if (neverSpawned(name)) {
			void ensureReady(name, "user");
			return "ok";
		}
		return slotFor(name).start("user");
	}

	for (const config of immediateConfigs) {
		void slotFor(config.name).start("boot");
	}
	for (const config of orderedConfigs) {
		void ensureReady(config.name, "boot");
	}

	// Deliberately the throwing variant: if the first write fails, the CLI must hear "failed", not
	// "ready" - a daemon with no pidfile can never be found, stopped, or reached again. Every process
	// has already forked by now, so they're stopped (and the lock released) before rethrowing.
	try {
		writePidfile();
		pidfileWritten = true;
	} catch (error) {
		await shutdown(1);
		throw error;
	}
	options.onReady?.(getWorkers());

	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	if (options.signal) {
		const onAbort = (): void => void shutdown(1);
		if (options.signal.aborted) onAbort();
		else options.signal.addEventListener("abort", onAbort, { once: true });
	}

	return exitPromise;
}
