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
import { liveRecordedPids, type ProcessRecord } from "./process-identity.js";
import { acquireStartLock, findLiveStartLock } from "./start-lock.js";
import type { Pidfile, PidfileWorker } from "./types.js";

/**
 * The run directory (`.braid` by default): the one place that answers "what braid is running
 * here, and is it really the one recorded?", and the only code that writes its files.
 *
 * Readers - `braid status`, `stop`, a second `start` - `inspect()` it. The manager `claim()`s it
 * for its whole life: that takes the start lock, which keeps a second manager out from the moment
 * this one starts booting, then `publish`es the pidfile once its processes are up. Everything
 * here belongs to whichever run wrote it, and is only ever removed by that run (or, once it's
 * stopped, by `discard` on its behalf) - a `braid stop && braid start` can leave a new run's files
 * in place by the time the old one finishes.
 *
 * The directory is kept readable only by its owner: the pidfile carries the control server's
 * bearer token.
 */

export type RunDirPaths = {
	dir: string;
	/** The current run's record: its pids, control port and token. */
	pidfile: string;
	/** Held by a manager from the moment it starts booting - see start-lock.ts. */
	startLock: string;
	/** The daemon's own stdout/stderr, for a start that fails before it can say why. */
	daemonLog: string;
	/** The default home for each process's log. */
	logs: string;
};

export type RunState =
	| { kind: "none" }
	/** A manager is booting: it holds the start lock but hasn't published its pidfile yet. */
	| { kind: "starting"; holder: ProcessRecord }
	/** A run whose recorded processes include some still live - `live` holds their pids. Each is
	 *  checked to still be the very process recorded, not an unrelated one that reused its pid. */
	| { kind: "running"; pidfile: Pidfile; live: Set<number> }
	/** A pidfile none of whose processes are still running. */
	| { kind: "stale"; pidfile: Pidfile };

/** The manager's hold on the run directory. */
export type RunClaim = {
	/** Writes (or rewrites) the pidfile, atomically: a reader never sees half a file. */
	publish(pidfile: Pidfile): void;
	/** Removes this run's pidfile and start lock - unless another run's have since replaced them. */
	release(): void;
};

export type RunDir = {
	paths: RunDirPaths;
	inspect(): RunState;
	/** Takes the start lock for this process, creating the directory; throws if another live
	 *  manager holds it. */
	claim(): RunClaim;
	/** Whether the pidfile on disk is still `pidfile`'s run's. */
	isCurrent(pidfile: Pidfile): boolean;
	/** Removes the pidfile if it's still `pidfile`'s run's - for a run stopped from outside. */
	discard(pidfile: Pidfile): void;
	/** Moves the last daemon's log to `daemon.log.1`, creating the directory if needed, and
	 *  returns the path for the new one. */
	rotateDaemonLog(): string;
};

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

function sameRun(a: Pidfile | undefined, b: Pidfile): boolean {
	return a?.managerPid === b.managerPid && a.controlToken === b.controlToken;
}

export function runDir(pidfilePath: string): RunDir {
	const dir = dirname(pidfilePath);
	const paths: RunDirPaths = {
		dir,
		pidfile: pidfilePath,
		startLock: join(dir, "start.lock"),
		daemonLog: join(dir, "daemon.log"),
		logs: join(dir, "logs"),
	};

	function readPidfile(): Pidfile | undefined {
		if (!existsSync(pidfilePath)) return undefined;
		try {
			return JSON.parse(readFileSync(pidfilePath, "utf8")) as Pidfile;
		} catch {
			return undefined;
		}
	}

	/** Creates the directory, owner-only. mkdirSync's mode does nothing to a directory that
	 *  already exists (one from before this rule, say), hence the chmod. */
	function ensureDir(): void {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
	}

	function isCurrent(pidfile: Pidfile): boolean {
		return sameRun(readPidfile(), pidfile);
	}

	function discard(pidfile: Pidfile): void {
		if (isCurrent(pidfile)) rmSync(pidfilePath, { force: true });
	}

	return {
		paths,
		isCurrent,
		discard,
		inspect() {
			const pidfile = readPidfile();
			if (pidfile) {
				const live = liveRecordedPids(pidfileRecords(pidfile));
				if (live.size > 0) return { kind: "running", pidfile, live };
			}
			const holder = findLiveStartLock(dir);
			if (holder) return { kind: "starting", holder };
			return pidfile ? { kind: "stale", pidfile } : { kind: "none" };
		},
		claim() {
			ensureDir();
			const releaseLock = acquireStartLock(dir);
			let published: Pidfile | undefined;
			return {
				publish(pidfile) {
					// Created 0600 from the start, since it carries the control token; the chmod
					// covers a umask that stripped more than that.
					const tmpPath = `${pidfilePath}.${process.pid}.tmp`;
					writeFileSync(tmpPath, JSON.stringify(pidfile, null, 2), {
						mode: 0o600,
					});
					chmodSync(tmpPath, 0o600);
					renameSync(tmpPath, pidfilePath);
					published = pidfile;
				},
				release() {
					if (published) discard(published);
					releaseLock();
				},
			};
		},
		rotateDaemonLog() {
			ensureDir();
			if (existsSync(paths.daemonLog)) {
				renameSync(paths.daemonLog, `${paths.daemonLog}.1`);
			}
			return paths.daemonLog;
		},
	};
}

/** Returns the pidfile's contents, but only if at least one process in it is still the very one
 *  recorded - a pid since reused by something unrelated doesn't count (see process-identity.ts). */
export function findRunningPidfile(pidfilePath: string): Pidfile | undefined {
	const state = runDir(pidfilePath).inspect();
	return state.kind === "running" ? state.pidfile : undefined;
}

/** Each process the pidfile records, and whether it's still running. Empty with no pidfile. */
export function statusFromPidfile(
	pidfilePath: string,
): Array<PidfileWorker & { alive: boolean }> {
	const state = runDir(pidfilePath).inspect();
	if (state.kind !== "running" && state.kind !== "stale") return [];
	const live = state.kind === "running" ? state.live : new Set<number>();
	return state.pidfile.workers.map((worker) => ({
		...worker,
		alive: live.has(worker.pid),
	}));
}
