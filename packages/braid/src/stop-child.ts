import type { ChildProcess } from "node:child_process";
import treeKill from "tree-kill";
import { DEFAULT_STOP_TIMEOUT_MS } from "./defaults.js";
import { braidTag } from "./prefix.js";
import type { ProcessConfig } from "./types.js";

// A worker fork now escalates a stubborn inner app to SIGKILL internally, within its own
// stopTimeoutMs-bounded SIGTERM handler (worker.ts) - stopChild's own outer timeout for a worker
// fork (as opposed to a single-process hook child, which has no such inner delay to accommodate)
// needs real margin above that inner budget, or it fires and does the real work first on every
// call, defeating the point of the inner handler existing at all. See workerStopTimeoutMs.
export const WORKER_STOP_GRACE_MS = 2000;

export function killPid(
	pid: number,
	signal: "SIGTERM" | "SIGKILL" = "SIGTERM",
): Promise<void> {
	return new Promise((resolve) => {
		treeKill(pid, signal, () => resolve());
	});
}

/** Resolves once `child` - not yet exited - actually exits (not just once a kill signal was sent). */
function waitForExit(child: ChildProcess): Promise<void> {
	return new Promise((resolve) => child.once("exit", () => resolve()));
}

/**
 * Sends SIGTERM to `child` (its whole process tree, unless `tree: false`) and waits for it to
 * actually exit, escalating to a tree-wide SIGKILL after `timeoutMs` if it hasn't - without this, a
 * process that traps/ignores SIGTERM (or a wrapper script that doesn't forward it to its own
 * children) would hang stop/restart/shutdown forever, since `waitForExit` alone has no way to give
 * up.
 *
 * `tree: false` is for worker forks: the SIGTERM goes to the worker alone, which stops its own app
 * in order. Signalling the app at the same moment would let it die before the worker knows it's
 * being stopped, so the worker would report that exit as a crash.
 *
 * A child that has already exited is never signalled - its pid may already belong to something
 * else.
 *
 * Exported so `manager-stop-child.spec.ts` can drive the SIGKILL-escalation branch directly, with
 * `tree-kill` mocked and a fake `child` that deliberately never emits `exit`.
 */
export async function stopChild(
	child: ChildProcess,
	{
		timeoutMs = DEFAULT_STOP_TIMEOUT_MS,
		label,
		tree = true,
	}: { timeoutMs?: number; label?: string; tree?: boolean } = {},
): Promise<void> {
	if (typeof child.pid !== "number") return;
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = waitForExit(child);
	if (tree) {
		await killPid(child.pid, "SIGTERM");
	} else {
		child.kill("SIGTERM");
	}
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => resolve(true), timeoutMs);
	});
	const didTimeOut = await Promise.race([exited.then(() => false), timedOut]);
	clearTimeout(timer);
	if (didTimeOut) {
		process.stderr.write(
			`${braidTag()} "${label ?? child.pid}" did not exit within ${timeoutMs}ms of SIGTERM; sending SIGKILL\n`,
		);
		await killPid(child.pid, "SIGKILL");
		await exited;
	}
}

/** `stopChild`'s own outer timeout when `child` is a worker fork (as opposed to a single-process
 *  hook child) - see WORKER_STOP_GRACE_MS for why this needs a margin over the plain
 *  `stopTimeoutMs` a worker's own internal SIGTERM handler uses for the same config. */
export function workerStopTimeoutMs(config: ProcessConfig | undefined): number {
	return (
		(config?.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS) + WORKER_STOP_GRACE_MS
	);
}
