import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_READY_TIMEOUT_MS,
	DEFAULT_RESTART_DELAY_MS,
} from "./defaults.js";
import { resolveConfig } from "./resolve-config.js";
import {
	createSlot,
	type HookKind,
	type Slot,
	type SlotDeps,
	type SlotNotice,
} from "./slot.js";
import type {
	PluginLifecycleEvent,
	ProcessConfig,
	RestartHook,
} from "./types.js";
import type { AppExit, WorkerEvent } from "./worker-channel.js";

// --- Fakes --------------------------------------------------------------------------------------

type FakeWorker = {
	pid: number;
	stopCalls: number;
	/** Delivers an event as this worker's connection. */
	send(event: WorkerEvent): void;
	/** The app exits: an exit report, then the worker closes. */
	exit(exit: Partial<AppExit>): void;
	/** Makes the next stop() wait until release() is called. */
	holdStop(): void;
	releaseStop(): void;
};

type HookCall = {
	kind: HookKind;
	hook: RestartHook;
	signal: AbortSignal;
	resolve(ok: boolean): void;
};

function harness(
	config: Partial<ProcessConfig> = {},
	extra: Partial<SlotDeps> = {},
) {
	const workers: FakeWorker[] = [];
	const hookCalls: HookCall[] = [];
	const logs: Array<{ message: string; target: string }> = [];
	const events: PluginLifecycleEvent[] = [];
	const notices: SlotNotice[] = [];
	const order: string[] = [];
	let autoHooks: boolean | undefined = true;
	let onChange: (() => void) | undefined;
	let onWatchError: ((error: Error) => void) | undefined;
	let watcherClosed = false;
	let nextPid = 1000;

	const deps: SlotDeps = {
		spawnWorker(onEvent) {
			const pid = nextPid++;
			let held = false;
			let release: (() => void) | undefined;
			let gone = false;
			const worker: FakeWorker = {
				pid,
				stopCalls: 0,
				send: (event) => onEvent(event),
				exit(exit) {
					onEvent({
						type: "appExited",
						exit: { code: 0, signal: null, ...exit },
					});
					gone = true;
					onEvent({ type: "gone", reported: true, code: 0, signal: null });
				},
				holdStop() {
					held = true;
				},
				releaseStop() {
					release?.();
				},
			};
			workers.push(worker);
			let stopping: Promise<void> | undefined;
			return {
				pid,
				stop() {
					worker.stopCalls++;
					if (stopping) return stopping;
					stopping = (async () => {
						if (held) await new Promise<void>((resolve) => (release = resolve));
						if (!gone) {
							worker.exit({
								code: null,
								signal: "SIGTERM",
								stoppedBySignal: true,
							});
						}
					})();
					return stopping;
				},
			};
		},
		runHook(kind, hook, signal) {
			order.push(`hook:${kind}`);
			return new Promise((resolve) => {
				const call: HookCall = { kind, hook, signal, resolve };
				hookCalls.push(call);
				signal.addEventListener("abort", () => resolve(false), { once: true });
				if (autoHooks !== undefined) resolve(autoHooks);
			});
		},
		watch(change, error) {
			onChange = change;
			onWatchError = error;
			return {
				async close() {
					watcherClosed = true;
				},
			};
		},
		log(message, target = "process") {
			logs.push({ message, target });
		},
		emit(event) {
			events.push(event);
			order.push(event.type);
		},
		notify(notice) {
			notices.push(notice);
		},
		...extra,
	};
	const api = { name: "api", command: "node", ...config };
	// The processes api names, so its config resolves; the slot itself only ever sees api.
	const others = [
		...(api.dependsOn?.processes ?? []),
		...(api.startAfter?.processes ?? []),
	].map((name) => ({ name, command: "node" }));
	const slot = createSlot(
		resolveConfig([api, ...others], "test").processes[0],
		deps,
	);
	return {
		slot,
		workers,
		hookCalls,
		logs,
		events,
		notices,
		order,
		current: () => workers[workers.length - 1] as FakeWorker,
		/** Hooks resolve with this result automatically, or stay pending (undefined). */
		hooksReturn(result: boolean | undefined) {
			autoHooks = result;
		},
		change: () => onChange?.(),
		watchError: (error: Error) => onWatchError?.(error),
		watcherClosed: () => watcherClosed,
		state: () => slot.snapshot().state,
		messages: () => logs.map((entry) => entry.message),
		readies: () => notices.filter((notice) => notice.type === "ready"),
	};
}

async function flush(): Promise<void> {
	await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

// --- notStarted ---------------------------------------------------------------------------------

describe("a slot that has never started", () => {
	it("forks synchronously on a boot start and reports a first start, not a restart", async () => {
		const h = harness();
		const result = h.slot.start("boot");
		expect(h.workers).toHaveLength(1);
		expect(h.slot.snapshot()).toMatchObject({
			workerPid: 1000,
			everSpawned: true,
			restartCount: 0,
		});
		expect(h.events).toEqual([
			{ type: "processStart", name: "api", pid: 1000 },
		]);
		expect(h.notices).toContainEqual({ type: "spawned", workerPid: 1000 });
		await flush();
		expect(h.state()).toBe("running");
		expect(h.readies()).toEqual([{ type: "ready", restart: false }]);
		expect(await result).toBe("ok");
		await expect(h.slot.firstReady).resolves.toBeUndefined();
	});

	it("goes straight to stopped on a stop, and a later boot start leaves it stopped", async () => {
		const h = harness();
		expect(await h.slot.stop()).toBe("ok");
		expect(h.state()).toBe("stopped");
		expect(await h.slot.start("boot")).toBe("ok");
		expect(h.workers).toHaveLength(0);
	});

	it("treats a user start after such a stop as a first start", async () => {
		const h = harness();
		await h.slot.stop();
		const result = h.slot.start("user");
		await flush();
		expect(await result).toBe("ok");
		expect(h.state()).toBe("running");
		expect(h.slot.snapshot().restartCount).toBe(0);
		expect(h.events.map((event) => event.type)).toEqual(["processStart"]);
		expect(h.readies()).toEqual([{ type: "ready", restart: false }]);
	});

	it("treats a restart as a first start", async () => {
		const h = harness();
		h.slot.restart();
		await flush();
		expect(h.state()).toBe("running");
		expect(h.slot.snapshot().restartCount).toBe(0);
	});

	it("ignores a cascade", async () => {
		const h = harness();
		expect(await h.slot.cascade()).toBe("ok");
		expect(h.workers).toHaveLength(0);
	});

	it("ignores a deferred start whose token predates a stop", async () => {
		const h = harness();
		const token = h.slot.startToken();
		await h.slot.stop();
		await h.slot.start("user");
		await flush();
		await h.slot.stop();
		await flush();
		expect(await h.slot.start("boot", token)).toBe("ok");
		expect(h.workers).toHaveLength(1);
		expect(h.state()).toBe("stopped");
	});
});

// --- firstReady -----------------------------------------------------------------------------------

describe("firstReady", () => {
	it("waits for readyPattern on a startAfter target's first start", async () => {
		const h = harness(
			{ readyPattern: "^listening" },
			{ isStartAfterTarget: true },
		);
		let ready = false;
		void h.slot.firstReady.then(() => (ready = true));
		h.slot.start("boot");
		await flush();
		expect(h.state()).toBe("starting");
		h.current().send({ type: "output", stream: "stdout", text: "booting" });
		await flush();
		expect(ready).toBe(false);
		h.current().send({
			type: "output",
			stream: "stdout",
			text: "listening on 3000",
		});
		await flush();
		expect(ready).toBe(true);
		expect(h.state()).toBe("running");
	});

	it("matches readyPattern against the app's text with its colors stripped", async () => {
		const h = harness(
			{ readyPattern: "ready in" },
			{ isStartAfterTarget: true },
		);
		let ready = false;
		void h.slot.firstReady.then(() => (ready = true));
		h.slot.start("boot");
		await flush();
		h.current().send({
			type: "output",
			stream: "stdout",
			text: "\x1b[32mready\x1b[39m in 300 ms",
		});
		await flush();
		expect(ready).toBe(true);
	});

	it("doesn't wait on readyPattern for a first start nothing waits on", async () => {
		const h = harness({ readyPattern: "^listening" });
		h.slot.start("boot");
		await flush();
		expect(h.state()).toBe("running");
	});

	it("gives up waiting after readyTimeoutMs and says so", async () => {
		const h = harness(
			{ readyPattern: "^listening", readyTimeoutMs: 500 },
			{ isStartAfterTarget: true },
		);
		h.slot.start("boot");
		await vi.advanceTimersByTimeAsync(500);
		await expect(h.slot.firstReady).resolves.toBeUndefined();
		expect(h.state()).toBe("running");
		expect(h.logs).toContainEqual({
			message:
				"readyPattern never matched within 500ms; starting dependents anyway",
			target: "both",
		});
	});

	it("still settles on the timeout when the first run exits before matching", async () => {
		const h = harness(
			{ readyPattern: "^listening" },
			{ isStartAfterTarget: true },
		);
		let ready = false;
		void h.slot.firstReady.then(() => (ready = true));
		h.slot.start("boot");
		h.current().exit({ code: 0 });
		await flush();
		expect(h.state()).toBe("exited");
		expect(ready).toBe(false);
		await vi.advanceTimersByTimeAsync(DEFAULT_READY_TIMEOUT_MS);
		expect(ready).toBe(true);
	});

	it("keeps waiting when the target is stopped before it was ready, until it's started and ready", async () => {
		const h = harness(
			{ readyPattern: "^listening" },
			{ isStartAfterTarget: true },
		);
		let ready = false;
		void h.slot.firstReady.then(() => (ready = true));
		h.slot.start("boot");
		await h.slot.stop();
		await vi.advanceTimersByTimeAsync(DEFAULT_READY_TIMEOUT_MS * 2);
		expect(ready).toBe(false);
		h.slot.start("user");
		await flush();
		h.current().send({ type: "output", stream: "stdout", text: "listening" });
		await flush();
		expect(ready).toBe(true);
	});

	it("settles once a restarted target gives up waiting on readyPattern", async () => {
		const h = harness(
			{ readyPattern: "^listening", readyTimeoutMs: 500 },
			{ isStartAfterTarget: true },
		);
		let ready = false;
		void h.slot.firstReady.then(() => (ready = true));
		h.slot.start("boot");
		await h.slot.stop();
		h.slot.start("user");
		await vi.advanceTimersByTimeAsync(500);
		expect(ready).toBe(true);
		expect(h.state()).toBe("running");
	});

	it("settles on a later run's match", async () => {
		const h = harness(
			{ readyPattern: "^listening", autoRestart: true, restartDelayMs: 10 },
			{ isStartAfterTarget: true },
		);
		let ready = false;
		void h.slot.firstReady.then(() => (ready = true));
		h.slot.start("boot");
		h.current().exit({ code: 1 });
		await vi.advanceTimersByTimeAsync(10);
		expect(h.workers).toHaveLength(2);
		h.current().send({ type: "output", stream: "stdout", text: "listening" });
		await flush();
		expect(ready).toBe(true);
	});
});

// --- running ------------------------------------------------------------------------------------

describe("a running slot", () => {
	async function running(
		config: Partial<ProcessConfig> = {},
		extra: Partial<SlotDeps> = {},
	) {
		const h = harness(config, extra);
		h.slot.start("boot");
		await flush();
		h.events.length = 0;
		h.order.length = 0;
		h.notices.length = 0;
		return h;
	}

	it("restarts on a manual restart: stop line, events in order, a fresh worker, a restart's ready", async () => {
		const h = await running();
		const result = h.slot.restart();
		await flush();
		expect(await result).toBe("ok");
		expect(h.messages()).toContain("stopping (manual restart)");
		expect(h.order).toEqual(["processRestart", "processExit", "processStart"]);
		expect(h.workers).toHaveLength(2);
		expect(h.workers[0]?.stopCalls).toBe(1);
		expect(h.slot.snapshot()).toMatchObject({
			restartCount: 1,
			workerPid: 1001,
		});
		expect(h.readies()).toEqual([{ type: "ready", restart: true }]);
	});

	it("runs dependsOn.run on a cascade, beforeRestart on a file change, and neither on a manual restart", async () => {
		const config = {
			watch: ["src"],
			dependsOn: { processes: ["db"], run: { command: "migrate" } },
			beforeRestart: { command: "build" },
		};
		const h = await running(config);
		await h.slot.cascade();
		h.change();
		await flush();
		await h.slot.restart();
		expect(h.hookCalls.map((call) => call.kind)).toEqual([
			"dependsOn",
			"beforeRestart",
		]);
		expect(h.messages()).toEqual(
			expect.arrayContaining([
				"stopping (dependency restarted)",
				"stopping (restarting)",
				"stopping (manual restart)",
			]),
		);
	});

	it("waits for readyPattern after a restart, then runs onRestart, then reports ready", async () => {
		const h = await running({
			readyPattern: "^listening",
			onRestart: { command: "notify" },
		});
		let done = false;
		void h.slot.restart().then(() => (done = true));
		await flush();
		expect(h.state()).toBe("starting");
		expect(h.hookCalls).toHaveLength(0);
		h.current().send({ type: "output", stream: "stdout", text: "listening" });
		await flush();
		expect(h.hookCalls.map((call) => call.kind)).toEqual(["onRestart"]);
		expect(h.readies()).toEqual([{ type: "ready", restart: true }]);
		expect(done).toBe(true);
	});

	it("proceeds after readyTimeoutMs when the pattern never matches", async () => {
		const h = await running({
			readyPattern: "^listening",
			readyTimeoutMs: 300,
		});
		h.slot.restart();
		await vi.advanceTimersByTimeAsync(300);
		expect(h.state()).toBe("running");
		expect(h.logs).toContainEqual({
			message: "readyPattern never matched within 300ms; proceeding anyway",
			target: "both",
		});
	});

	it("stays running without a restart's ready when onRestart keeps failing", async () => {
		const h = await running({ onRestart: { command: "notify" } });
		h.hooksReturn(false);
		await h.slot.restart();
		expect(h.state()).toBe("running");
		expect(h.readies()).toEqual([]);
		expect(h.logs).toContainEqual({
			message: 'onRestart hook "notify" kept failing; not notifying dependents',
			target: "both",
		});
	});

	it("goes to exited when the app exits 0", async () => {
		const h = await running();
		h.current().exit({ code: 0 });
		await flush();
		expect(h.state()).toBe("exited");
		expect(h.events).toEqual([
			{ type: "processExit", name: "api", code: 0, signal: null },
		]);
	});

	it("crashes on a non-zero exit without autoRestart", async () => {
		const h = await running();
		h.current().exit({ code: 2 });
		await flush();
		expect(h.state()).toBe("crashed");
		expect(h.events).toContainEqual({
			type: "processCrash",
			name: "api",
			code: 2,
		});
		expect(h.notices).toContainEqual({ type: "crashed", code: 2 });
	});

	it("treats an app stopped because its worker got SIGTERM/SIGINT as exited, not crashed", async () => {
		const h = await running();
		h.current().exit({ code: null, signal: "SIGINT", stoppedBySignal: true });
		await flush();
		expect(h.state()).toBe("exited");
	});

	it("treats a worker killed by SIGTERM before it could report as exited", async () => {
		const h = await running();
		h.current().send({
			type: "gone",
			reported: false,
			code: null,
			signal: "SIGTERM",
		});
		await flush();
		expect(h.state()).toBe("exited");
		expect(h.events).toEqual([
			{ type: "processExit", name: "api", code: null, signal: "SIGTERM" },
		]);
	});

	it("treats a worker that died any other way without reporting as a crash, logged to daemon.log", async () => {
		const h = await running();
		h.current().send({
			type: "gone",
			reported: false,
			code: null,
			signal: "SIGKILL",
		});
		await flush();
		expect(h.state()).toBe("crashed");
		expect(h.events).toContainEqual({
			type: "processCrash",
			name: "api",
			code: null,
		});
		expect(h.logs).toContainEqual({
			message: '"api" worker exited unexpectedly (signal SIGKILL)',
			target: "daemon",
		});
	});

	it("autoRestarts a worker that died without reporting", async () => {
		const h = await running({ autoRestart: true, restartDelayMs: 50 });
		h.current().send({ type: "gone", reported: false, code: 1, signal: null });
		await flush();
		expect(h.state()).toBe("backoff");
		expect(h.messages()).toContain(
			'"api" crashed (exit code null), restarting in 50ms (attempt 1/10)',
		);
	});

	it("never retries a spawn failure or a fork error, even with autoRestart", async () => {
		const h = await running({ autoRestart: true });
		h.current().exit({ code: null, spawnError: "ENOENT" });
		await flush();
		expect(h.state()).toBe("crashed");

		const forked = await running({ autoRestart: true });
		forked.current().send({ type: "forkError", message: "EAGAIN" });
		await flush();
		expect(forked.state()).toBe("crashed");
		expect(forked.logs).toContainEqual({
			message: '"api" failed to start: EAGAIN',
			target: "daemon",
		});
	});

	it("stops on a stop, logging it, and reports unknown for a second stop", async () => {
		const h = await running();
		expect(await h.slot.stop()).toBe("ok");
		expect(h.state()).toBe("stopped");
		expect(h.messages()).toContain("stopping (manual stop)");
		expect(await h.slot.stop()).toBe("unknown");
		expect(h.slot.snapshot()).toMatchObject({
			workerPid: 1000,
			everSpawned: true,
		});
	});

	it("answers ok to a start without doing anything", async () => {
		const h = await running();
		expect(await h.slot.start("user")).toBe("ok");
		expect(h.workers).toHaveLength(1);
	});

	it("records the app pid when the worker reports it", async () => {
		const h = await running();
		h.current().send({ type: "appStarted", pid: 4242 });
		expect(h.slot.snapshot().appPid).toBe(4242);
		expect(h.notices).toContainEqual({ type: "appStarted", appPid: 4242 });
	});
});

// --- autoRestart backoff --------------------------------------------------------------------------

describe("autoRestart", () => {
	it("backs off exponentially, gives up after maxRestarts, then crashes", async () => {
		const h = harness({
			autoRestart: true,
			maxRestarts: 2,
			restartDelayMs: 100,
		});
		h.slot.start("boot");
		await flush();
		h.current().exit({ code: 1 });
		await flush();
		expect(h.state()).toBe("backoff");
		await vi.advanceTimersByTimeAsync(100);
		expect(h.workers).toHaveLength(2);
		h.current().exit({ code: 1 });
		await vi.advanceTimersByTimeAsync(199);
		expect(h.workers).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(h.workers).toHaveLength(3);
		h.current().exit({ code: 1 });
		await flush();
		expect(h.state()).toBe("crashed");
		expect(h.messages()).toEqual([
			'"api" crashed (exit code 1), restarting in 100ms (attempt 1/2)',
			'"api" crashed (exit code 1), restarting in 200ms (attempt 2/2)',
			'"api" crashed 3 times within its uptime window, giving up',
		]);
		expect(h.slot.snapshot().restartCount).toBe(2);
	});

	it("emits processRestart when the respawn begins, after the default backoff", async () => {
		const h = harness({ autoRestart: true });
		h.slot.start("boot");
		await flush();
		h.current().exit({ code: 1 });
		await flush();
		expect(h.events.map((event) => event.type)).not.toContain("processRestart");
		await vi.advanceTimersByTimeAsync(DEFAULT_RESTART_DELAY_MS);
		expect(h.events.map((event) => event.type)).toContain("processRestart");
	});

	it("caps the delay and forgets earlier crashes once a run stays up for minUptimeMs", async () => {
		const h = harness({
			autoRestart: true,
			restartDelayMs: 8000,
			minUptimeMs: 1000,
		});
		h.slot.start("boot");
		await flush();
		h.current().exit({ code: 1 });
		await vi.advanceTimersByTimeAsync(8000);
		h.current().exit({ code: 1 });
		await flush();
		expect(h.messages()[1]).toContain("restarting in 10000ms (attempt 2/10)");
		await vi.advanceTimersByTimeAsync(10_000);
		await vi.advanceTimersByTimeAsync(1000);
		h.current().exit({ code: 1 });
		await flush();
		expect(h.messages()[2]).toContain("(attempt 1/10)");
	});
});

// --- backoff ------------------------------------------------------------------------------------

describe("a slot in autoRestart backoff", () => {
	async function inBackoff(config: Partial<ProcessConfig> = {}) {
		const h = harness({
			autoRestart: true,
			restartDelayMs: 60_000,
			watch: ["src"],
			...config,
		});
		h.slot.start("boot");
		await flush();
		h.current().exit({ code: 1 });
		await flush();
		expect(h.state()).toBe("backoff");
		return h;
	}

	it("restarts at once on a file change, and starts counting crashes afresh", async () => {
		const h = await inBackoff();
		h.change();
		await flush();
		expect(h.workers).toHaveLength(2);
		h.current().exit({ code: 1 });
		await flush();
		expect(h.messages().at(-1)).toContain("(attempt 1/10)");
	});

	it("restarts at once on a manual restart, a start, or a cascade", async () => {
		for (const act of ["restart", "start", "cascade"] as const) {
			const h = await inBackoff();
			if (act === "start") void h.slot.start("user");
			else void h.slot[act]();
			await flush();
			expect(h.workers).toHaveLength(2);
			expect(h.state()).toBe("running");
		}
	});

	it("cancels the backoff on a stop", async () => {
		const h = await inBackoff();
		expect(await h.slot.stop()).toBe("ok");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(h.workers).toHaveLength(1);
		expect(h.state()).toBe("stopped");
	});
});

// --- restarting ---------------------------------------------------------------------------------

describe("a slot that is restarting", () => {
	it("folds a trigger that arrives before its hooks start into the same restart, dependsOn.run first", async () => {
		const h = harness({
			watch: ["src"],
			dependsOn: { processes: ["db"], run: { command: "migrate" } },
			beforeRestart: { command: "build" },
		});
		h.slot.start("boot");
		await flush();
		h.current().holdStop();
		h.change();
		await flush();
		expect(h.state()).toBe("restarting");
		void h.slot.cascade();
		h.workers[0]?.releaseStop();
		await flush();
		expect(h.hookCalls.map((call) => call.kind)).toEqual([
			"dependsOn",
			"beforeRestart",
		]);
		expect(h.workers).toHaveLength(2);
		expect(h.slot.snapshot().restartCount).toBe(1);
	});

	it("runs one follow-up for triggers that arrive once its hooks have started, then reports ready once", async () => {
		const h = harness({ watch: ["src"], beforeRestart: { command: "build" } });
		h.slot.start("boot");
		await flush();
		h.hooksReturn(undefined);
		h.change();
		await flush();
		expect(h.hookCalls).toHaveLength(1);
		h.change();
		void h.slot.restart();
		h.hookCalls[0]?.resolve(true);
		await flush();
		expect(h.messages()).toContain("restarting again (watch, manual)");
		expect(h.hookCalls).toHaveLength(2);
		h.hookCalls[1]?.resolve(true);
		await flush();
		expect(h.workers).toHaveLength(2);
		expect(h.readies()).toEqual([
			{ type: "ready", restart: false },
			{ type: "ready", restart: true },
		]);
	});

	it("stops when told to, cancelling its hook and spawning nothing", async () => {
		const h = harness({ watch: ["src"], beforeRestart: { command: "build" } });
		h.slot.start("boot");
		await flush();
		h.hooksReturn(undefined);
		h.change();
		await flush();
		const call = h.hookCalls[0] as HookCall;
		let restarted = false;
		const restart = h.slot.restart().then((result) => {
			restarted = true;
			return result;
		});
		expect(await h.slot.stop()).toBe("ok");
		expect(call.signal.aborted).toBe(true);
		expect(h.state()).toBe("stopped");
		expect(h.workers).toHaveLength(1);
		expect(await restart).toBe("ok");
		expect(restarted).toBe(true);
	});

	it("answers ok to a start without doing anything", async () => {
		const h = harness();
		h.slot.start("boot");
		await flush();
		h.current().holdStop();
		void h.slot.restart();
		expect(await h.slot.start("user")).toBe("ok");
		h.workers[0]?.releaseStop();
		await flush();
		expect(h.workers).toHaveLength(2);
	});

	it("goes to hookFailed when a restart hook keeps failing, dropping any follow-up", async () => {
		const h = harness({ watch: ["src"], beforeRestart: { command: "build" } });
		h.slot.start("boot");
		await flush();
		h.hooksReturn(undefined);
		h.change();
		await flush();
		h.change();
		h.hookCalls[0]?.resolve(false);
		await flush();
		expect(h.state()).toBe("hookFailed");
		expect(h.hookCalls).toHaveLength(1);
		expect(h.messages()).toContain(
			'beforeRestart hook "build" kept failing; leaving it stopped',
		);
	});

	it("logs a failing dependsOn.run to both logs", async () => {
		const h = harness({
			dependsOn: { processes: ["db"], run: { command: "migrate" } },
		});
		h.slot.start("boot");
		await flush();
		h.hooksReturn(false);
		await h.slot.cascade();
		expect(h.state()).toBe("hookFailed");
		expect(h.logs).toContainEqual({
			message: 'dependency hook "migrate" kept failing; leaving it stopped',
			target: "both",
		});
	});

	it("ignores events from the old worker once a new one has started", async () => {
		const h = harness({ readyPattern: "^listening" });
		h.slot.start("boot");
		await flush();
		const old = h.workers[0] as FakeWorker;
		h.slot.restart();
		await flush();
		expect(h.state()).toBe("starting");
		old.send({ type: "output", stream: "stdout", text: "listening" });
		old.send({ type: "appExited", exit: { code: 1, signal: null } });
		old.send({ type: "gone", reported: false, code: 1, signal: null });
		await flush();
		expect(h.state()).toBe("starting");
	});
});

// --- starting -----------------------------------------------------------------------------------

describe("a slot starting up after a restart", () => {
	async function starting() {
		const h = harness({
			readyPattern: "^listening",
			watch: ["src"],
			onRestart: { command: "notify" },
		});
		h.slot.start("boot");
		await flush();
		h.slot.restart();
		await flush();
		expect(h.state()).toBe("starting");
		h.notices.length = 0;
		return h;
	}

	it("restarts at once on any trigger, abandoning that run's readiness", async () => {
		const h = await starting();
		h.change();
		await flush();
		expect(h.workers).toHaveLength(3);
		h.workers[1]?.send({ type: "output", stream: "stdout", text: "listening" });
		await flush();
		expect(h.readies()).toEqual([]);
		h.current().send({ type: "output", stream: "stdout", text: "listening" });
		await flush();
		expect(h.readies()).toEqual([{ type: "ready", restart: true }]);
	});

	it("treats the new app exiting before it was ready as a real exit", async () => {
		const h = await starting();
		h.current().exit({ code: 3 });
		await flush();
		expect(h.state()).toBe("crashed");
	});

	it("aborts onRestart when the app exits while it runs", async () => {
		const h = await starting();
		h.hooksReturn(undefined);
		h.current().send({ type: "output", stream: "stdout", text: "listening" });
		await flush();
		const call = h.hookCalls.at(-1) as HookCall;
		expect(call.kind).toBe("onRestart");
		h.current().exit({ code: 0 });
		await flush();
		expect(call.signal.aborted).toBe(true);
		expect(h.state()).toBe("exited");
		expect(h.readies()).toEqual([]);
	});

	it("stops on a stop", async () => {
		const h = await starting();
		expect(await h.slot.stop()).toBe("ok");
		expect(h.state()).toBe("stopped");
	});
});

// --- stopping, stopped, exited, hookFailed, crashed --------------------------------------------

describe("a slot that is stopping", () => {
	it("answers busy to a start or restart, ignores a cascade, and shares the stop", async () => {
		const h = harness();
		h.slot.start("boot");
		await flush();
		h.current().holdStop();
		const stop = h.slot.stop();
		expect(await h.slot.start("user")).toBe("busy");
		expect(await h.slot.restart()).toBe("busy");
		expect(await h.slot.cascade()).toBe("ok");
		const second = h.slot.stop();
		h.current().releaseStop();
		expect(await stop).toBe("ok");
		expect(await second).toBe("ok");
		expect(h.workers).toHaveLength(1);
	});
});

describe("a slot the user stopped", () => {
	async function stopped() {
		const h = harness({ watch: ["src"] });
		h.slot.start("boot");
		await flush();
		await h.slot.stop();
		return h;
	}

	it("ignores file changes and cascades", async () => {
		const h = await stopped();
		h.change();
		await h.slot.cascade();
		await flush();
		expect(h.workers).toHaveLength(1);
		expect(h.state()).toBe("stopped");
	});

	it("comes back as a restart on a start or a restart", async () => {
		for (const act of ["start", "restart"] as const) {
			const h = await stopped();
			const result = act === "start" ? h.slot.start("user") : h.slot.restart();
			await flush();
			expect(await result).toBe("ok");
			expect(h.state()).toBe("running");
			expect(h.slot.snapshot().restartCount).toBe(1);
		}
	});
});

describe("a slot whose app exited cleanly", () => {
	async function exited() {
		const h = harness({ watch: ["src"] });
		h.slot.start("boot");
		await flush();
		h.current().exit({ code: 0 });
		await flush();
		return h;
	}

	it("restarts on a file change, a cascade, a start or a restart", async () => {
		for (const act of ["change", "cascade", "start", "restart"] as const) {
			const h = await exited();
			if (act === "change") h.change();
			else if (act === "start") void h.slot.start("user");
			else void h.slot[act]();
			await flush();
			expect(h.workers).toHaveLength(2);
		}
	});

	it("answers unknown to a stop", async () => {
		const h = await exited();
		expect(await h.slot.stop()).toBe("unknown");
	});
});

describe("a slot left stopped by a failing hook", () => {
	async function hookFailed() {
		const h = harness({ watch: ["src"], beforeRestart: { command: "build" } });
		h.slot.start("boot");
		await flush();
		h.hooksReturn(false);
		h.change();
		await flush();
		expect(h.state()).toBe("hookFailed");
		h.hooksReturn(true);
		return h;
	}

	it("restarts on a file change, a cascade, a start or a restart", async () => {
		for (const act of ["change", "cascade", "start", "restart"] as const) {
			const h = await hookFailed();
			if (act === "change") h.change();
			else if (act === "start") void h.slot.start("user");
			else void h.slot[act]();
			await flush();
			expect(h.workers).toHaveLength(2);
		}
	});

	it("moves to stopped on a stop, after which a file change no longer revives it", async () => {
		const h = await hookFailed();
		expect(await h.slot.stop()).toBe("ok");
		h.change();
		await flush();
		expect(h.state()).toBe("stopped");
		expect(h.workers).toHaveLength(1);
	});
});

describe("a crashed slot", () => {
	it("answers busy to everything and ignores triggers", async () => {
		const h = harness({ watch: ["src"] });
		h.slot.start("boot");
		await flush();
		h.current().exit({ code: 1 });
		await flush();
		expect(await h.slot.start("user")).toBe("busy");
		expect(await h.slot.stop()).toBe("busy");
		expect(await h.slot.restart()).toBe("busy");
		expect(await h.slot.cascade()).toBe("ok");
		h.change();
		await flush();
		expect(h.workers).toHaveLength(1);
	});
});

// --- quiesce and shutdown ---------------------------------------------------------------------------

describe("quiesce", () => {
	it("cancels a pending backoff and refuses new work", async () => {
		const h = harness({
			autoRestart: true,
			restartDelayMs: 100,
			watch: ["src"],
		});
		h.slot.start("boot");
		await flush();
		h.current().exit({ code: 1 });
		await flush();
		h.slot.quiesce();
		await vi.advanceTimersByTimeAsync(1000);
		h.change();
		await flush();
		expect(h.workers).toHaveLength(1);
		expect(await h.slot.start("user")).toBe("busy");
		expect(await h.slot.restart()).toBe("busy");
		expect(await h.slot.stop()).toBe("busy");
	});

	it("treats an exit after it as a quiet exit: no backoff, no crash report", async () => {
		const h = harness({ autoRestart: true });
		h.slot.start("boot");
		await flush();
		h.slot.quiesce();
		h.current().exit({ code: 1 });
		await flush();
		expect(h.state()).toBe("exited");
		expect(h.events.map((event) => event.type)).not.toContain("processCrash");
	});

	it("aborts a restart hook in flight and spawns nothing afterwards", async () => {
		const h = harness({ watch: ["src"], beforeRestart: { command: "build" } });
		h.slot.start("boot");
		await flush();
		h.hooksReturn(undefined);
		h.change();
		await flush();
		h.slot.quiesce();
		await flush();
		expect(h.hookCalls[0]?.signal.aborted).toBe(true);
		expect(h.workers).toHaveLength(1);
	});

	it("settles firstReady so nothing waits on it forever", async () => {
		const h = harness({ readyPattern: "x" }, { isStartAfterTarget: true });
		h.slot.quiesce();
		await expect(h.slot.firstReady).resolves.toBeUndefined();
	});

	it("keeps a run that was waiting to become ready from reporting ready", async () => {
		const h = harness({ readyPattern: "^listening" });
		h.slot.start("boot");
		await flush();
		h.slot.restart();
		await flush();
		h.notices.length = 0;
		h.slot.quiesce();
		h.current().send({ type: "output", stream: "stdout", text: "listening" });
		await flush();
		expect(h.readies()).toEqual([]);
	});
});

describe("shutdown", () => {
	it("stops the worker, closes the watcher, ends down, and settles pending requests", async () => {
		const h = harness({ watch: ["src"], beforeRestart: { command: "build" } });
		h.slot.start("boot");
		await flush();
		h.hooksReturn(undefined);
		h.change();
		await flush();
		const pending = h.slot.restart();
		await h.slot.shutdown();
		expect(h.state()).toBe("down");
		expect(h.watcherClosed()).toBe(true);
		expect(await pending).toBe("ok");
		expect(await h.slot.start("user")).toBe("busy");
	});

	it("stops a running worker", async () => {
		const h = harness();
		h.slot.start("boot");
		await flush();
		await h.slot.shutdown();
		expect(h.workers[0]?.stopCalls).toBe(1);
		expect(h.state()).toBe("down");
	});

	it("works on a slot that never started", async () => {
		const h = harness();
		await h.slot.shutdown();
		expect(h.state()).toBe("down");
		expect(h.workers).toHaveLength(0);
	});
});

describe("edge cases", () => {
	it("logs a file-watching error once, to both logs, and keeps running", async () => {
		const h = harness({ watch: ["src"] });
		h.slot.start("boot");
		await flush();
		h.watchError(new Error("EMFILE: too many open files"));
		h.watchError(new Error("EMFILE: too many open files"));
		expect(
			h.logs.filter((entry) =>
				entry.message.startsWith("file watching failed"),
			),
		).toEqual([
			{
				message: "file watching failed: EMFILE: too many open files",
				target: "both",
			},
		]);
		expect(h.state()).toBe("running");
	});

	it("copes with a worker that couldn't be forked at all", async () => {
		const h = harness(
			{},
			{
				spawnWorker(onEvent) {
					queueMicrotask(() =>
						onEvent({ type: "forkError", message: "EAGAIN" }),
					);
					return { pid: undefined, stop: async () => {} };
				},
			},
		);
		h.slot.start("boot");
		expect(h.events).toEqual([]);
		await flush();
		expect(h.state()).toBe("crashed");
	});

	it("stops cleanly when a stop lands while the old app is still being stopped for a restart", async () => {
		const h = harness();
		h.slot.start("boot");
		await flush();
		h.current().holdStop();
		void h.slot.restart();
		const stop = h.slot.stop();
		h.workers[0]?.releaseStop();
		expect(await stop).toBe("ok");
		expect(h.state()).toBe("stopped");
		expect(h.workers).toHaveLength(1);
	});

	it("cancels a dependsOn.run hook when a stop lands", async () => {
		const h = harness({
			dependsOn: { processes: ["db"], run: { command: "migrate" } },
		});
		h.slot.start("boot");
		await flush();
		h.hooksReturn(undefined);
		void h.slot.cascade();
		await flush();
		expect(await h.slot.stop()).toBe("ok");
		expect(h.hookCalls[0]?.signal.aborted).toBe(true);
		expect(h.state()).toBe("stopped");
	});

	it("ends down when a shutdown overtakes a stop in progress", async () => {
		const h = harness();
		h.slot.start("boot");
		await flush();
		h.current().holdStop();
		const stop = h.slot.stop();
		const shutdown = h.slot.shutdown();
		await flush();
		h.current().releaseStop();
		await stop;
		await shutdown;
		expect(h.state()).toBe("down");
	});

	it("answers ok to a start while starting up, and ignores a cascade once quiesced", async () => {
		const h = harness({ readyPattern: "^listening" });
		h.slot.start("boot");
		await flush();
		h.slot.restart();
		await flush();
		expect(await h.slot.start("user")).toBe("ok");
		h.slot.quiesce();
		expect(await h.slot.cascade()).toBe("ok");
		await h.slot.shutdown();
		expect(h.workers).toHaveLength(2);
	});
});

// Keeps the Slot type import honest for the reader: these tests drive only the public interface.
export type { Slot };

describe("each run's readiness", () => {
	async function started(config: Partial<ProcessConfig> = {}) {
		const h = harness(config);
		h.slot.start("boot");
		await flush();
		return h;
	}
	const say = (h: ReturnType<typeof harness>, text: string) =>
		h.current().send({ type: "output", stream: "stdout", text });

	it("is ready as soon as it starts when there's no readyPattern", async () => {
		const h = await started();
		expect(h.slot.snapshot().ready).toBe(true);
	});

	it("isn't ready until readyPattern matches, even on a first start nothing waits on", async () => {
		const h = await started({ readyPattern: "^listening" });
		expect(h.state()).toBe("running");
		expect(h.slot.snapshot().ready).toBe(false);
		say(h, "booting");
		await flush();
		expect(h.slot.snapshot().ready).toBe(false);
		say(h, "listening on 3000");
		await flush();
		expect(h.slot.snapshot().ready).toBe(true);
	});

	it("starts again from not ready on each restart", async () => {
		const h = await started({ readyPattern: "^listening" });
		say(h, "listening on 3000");
		await flush();
		h.slot.restart();
		await flush();
		expect(h.slot.snapshot().ready).toBe(false);
		say(h, "listening on 3000");
		await flush();
		expect(h.slot.snapshot().ready).toBe(true);
	});

	it("stays not ready when the pattern never matches, even once braid proceeds anyway", async () => {
		const h = await started({
			readyPattern: "^listening",
			readyTimeoutMs: 300,
		});
		h.slot.restart();
		await vi.advanceTimersByTimeAsync(300);
		expect(h.state()).toBe("running");
		expect(h.slot.snapshot().ready).toBe(false);
	});
});
