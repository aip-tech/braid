import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { colorize } from "./prefix.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("tree-kill", () => ({ default: vi.fn() }));

import { spawn } from "node:child_process";
import treeKill from "tree-kill";
import { runWorker } from "./worker.js";
import { APP_CLOSE_WAIT_MS, SIGKILL_EXIT_WAIT_MS } from "./worker-protocol.js";

/** Runs the setImmediate a fake timer that has just fired scheduled (a zero-length advance
 *  doesn't reach it). */
const runScheduledImmediate = () => vi.runOnlyPendingTimersAsync();

type FakeChild = EventEmitter & {
	pid: number;
	stdout: EventEmitter;
	stderr: EventEmitter;
};

function makeFakeChild(pid: number): FakeChild {
	return Object.assign(new EventEmitter(), {
		pid,
		stdout: new EventEmitter(),
		stderr: new EventEmitter(),
	});
}

type SpawnCall = {
	command: string;
	args: string[];
	options: Record<string, unknown>;
	child: FakeChild;
};

describe("runWorker", () => {
	let nextPid: number;
	let spawnCalls: SpawnCall[];
	let treeKillCalls: Array<{ pid: number; signal: string }>;
	let stdoutWrites: string[];
	let stderrWrites: string[];
	let sentMessages: unknown[];
	// "app" messages (the app's pid) are recorded separately from the exit report.
	let appMessages: unknown[];
	let exitCalls: Array<number | undefined>;
	let originalSend: typeof process.send;
	let streamErrorListeners: Array<[NodeJS.WriteStream, unknown[]]>;

	/** The app exits, and its pipes close. */
	function finish(
		child: FakeChild,
		code: number | null,
		signal: NodeJS.Signals | null = null,
	): void {
		child.emit("exit", code, signal);
		child.emit("close", code, signal);
	}

	function lastChild(): FakeChild {
		const call = spawnCalls.at(-1);
		if (!call) throw new Error("expected spawn to have been called by now");
		return call.child;
	}

	beforeEach(() => {
		vi.useFakeTimers();
		nextPid = 1000;
		spawnCalls = [];
		treeKillCalls = [];
		stdoutWrites = [];
		stderrWrites = [];
		sentMessages = [];
		appMessages = [];
		exitCalls = [];
		originalSend = process.send;
		streamErrorListeners = [
			[process.stdout, process.stdout.listeners("error")],
			[process.stderr, process.stderr.listeners("error")],
		];
		// mockImplementation() below only sets what a mock *does* - it doesn't reset .mock.calls.
		vi.clearAllMocks();

		vi.mocked(spawn).mockImplementation(((
			command: string,
			args?: readonly string[],
			options?: Record<string, unknown>,
		) => {
			const child = makeFakeChild(nextPid++);
			spawnCalls.push({
				command,
				args: [...(args ?? [])],
				options: options ?? {},
				child,
			});
			return child as unknown as ChildProcess;
		}) as unknown as typeof spawn);

		vi.mocked(treeKill).mockImplementation(((
			pid: number,
			signal: string,
			callback?: () => void,
		) => {
			treeKillCalls.push({ pid, signal });
			callback?.();
		}) as unknown as typeof treeKill);

		// Calls a write's callback like a real stream, so the worker's "wait for output to drain
		// before reporting" step completes.
		const recordInto =
			(writes: string[]) =>
			(chunk: unknown, ...rest: unknown[]): boolean => {
				const text = String(chunk);
				if (text !== "") writes.push(text);
				const callback = rest.find((arg) => typeof arg === "function");
				(callback as (() => void) | undefined)?.();
				return true;
			};
		vi.spyOn(process.stdout, "write").mockImplementation(
			recordInto(stdoutWrites) as typeof process.stdout.write,
		);
		vi.spyOn(process.stderr, "write").mockImplementation(
			recordInto(stderrWrites) as typeof process.stderr.write,
		);
		process.send = ((message: unknown, callback?: () => void) => {
			if ((message as { type?: string }).type === "app")
				appMessages.push(message);
			else sentMessages.push(message);
			callback?.();
			return true;
		}) as unknown as typeof process.send;
		vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			exitCalls.push(code);
			return undefined as never;
		}) as unknown as typeof process.exit);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		process.send = originalSend;
		// Each runWorker() call registers a real "SIGTERM" listener on this shared process object -
		// without this, they'd accumulate across every test in this file (triggering Node's
		// MaxListenersExceededWarning) and a later test's process.emit("SIGTERM") would also fire
		// every earlier test's now-stale listener.
		process.removeAllListeners("SIGTERM");
		process.removeAllListeners("SIGINT");
		process.removeAllListeners("disconnect");
		// Only the listeners runWorker itself added - the test runner may have its own on these.
		for (const [stream, before] of streamErrorListeners) {
			for (const listener of stream.listeners("error")) {
				if (!before.includes(listener)) {
					stream.off("error", listener as (...args: unknown[]) => void);
				}
			}
		}
	});

	describe("one app run", () => {
		it("spawns the configured command detached, with its args and env merged over process.env, and reports its pid", () => {
			runWorker({
				name: "web",
				command: "node",
				args: ["server.js"],
				env: { PORT: "3000" },
			});
			expect(spawnCalls).toHaveLength(1);
			expect(spawnCalls[0].command).toBe("node");
			expect(spawnCalls[0].args).toEqual(["server.js"]);
			expect(spawnCalls[0].options.detached).toBe(true);
			expect(spawnCalls[0].options.env).toMatchObject({
				...process.env,
				PORT: "3000",
			});
			expect(appMessages).toEqual([
				{ source: "braid-worker", type: "app", pid: spawnCalls[0].child.pid },
			]);
		});

		it("doesn't pass braid's own internal variables on to the app", () => {
			process.env.BRAID_CONFIG = '{"name":"web"}';
			process.env.BRAID_LOG_TIMESTAMPS = "";
			try {
				runWorker({ name: "web", command: "node" });
				expect(spawnCalls[0].options.env).not.toHaveProperty("BRAID_CONFIG");
				expect(spawnCalls[0].options.env).not.toHaveProperty(
					"BRAID_LOG_TIMESTAMPS",
				);
			} finally {
				delete process.env.BRAID_CONFIG;
				delete process.env.BRAID_LOG_TIMESTAMPS;
			}
		});

		it("prefixes and forwards the app's stdout/stderr to this process's own streams", () => {
			runWorker({ name: "web", command: "node" });
			const child = lastChild();
			child.stdout.emit("data", Buffer.from("hello\n"));
			child.stderr.emit("data", Buffer.from("oops\n"));
			expect(stdoutWrites.join("")).toBe(
				`${colorize("[web]", undefined)} hello\n`,
			);
			expect(stderrWrites.join("")).toBe(
				`${colorize("[web]", undefined)} oops\n`,
			);
		});

		it("uses the configured color for the line prefix", () => {
			runWorker({ name: "web", command: "node", color: "blue" });
			lastChild().stdout.emit("data", Buffer.from("hi\n"));
			expect(stdoutWrites.join("")).toBe(`${colorize("[web]", "blue")} hi\n`);
		});

		it("prepends a timestamp to every line when asked to", () => {
			runWorker({ name: "web", command: "node" }, true);
			lastChild().stdout.emit("data", Buffer.from("hello\n"));
			expect(stdoutWrites[0]).toMatch(/\d{2}:\d{2}:\d{2}\.\d{3}/);
			expect(stdoutWrites[0]).toContain(
				`${colorize("[web]", undefined)} hello\n`,
			);
		});

		it("reports how the app exited only after its last output, flushing a trailing partial line, then exits 0", async () => {
			runWorker({ name: "web", command: "node" });
			const child = lastChild();
			child.stdout.emit("data", Buffer.from("partial-no-newline"));
			child.emit("exit", 3, null);
			// Output still arriving after 'exit', before the pipes close.
			child.stderr.emit("data", Buffer.from("last words\n"));
			expect(sentMessages).toEqual([]);
			child.emit("close", 3, null);
			await vi.advanceTimersByTimeAsync(0);
			expect(stdoutWrites.join("")).toBe(
				`${colorize("[web]", undefined)} partial-no-newline\n`,
			);
			expect(stderrWrites.join("")).toContain("last words");
			expect(sentMessages).toEqual([
				{ source: "braid-worker", type: "exit", code: 3, signal: null },
			]);
			expect(exitCalls).toEqual([0]);
		});

		it("stops waiting for the app's pipes to close after APP_CLOSE_WAIT_MS", async () => {
			runWorker({ name: "web", command: "node" });
			lastChild().emit("exit", 0, null);
			await vi.advanceTimersByTimeAsync(APP_CLOSE_WAIT_MS - 1);
			expect(sentMessages).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);
			await runScheduledImmediate();
			expect(sentMessages).toEqual([
				{ source: "braid-worker", type: "exit", code: 0, signal: null },
			]);
		});

		it("still forwards output read in the same turn as that wait running out, before reporting", async () => {
			runWorker({ name: "web", command: "node" });
			const child = lastChild();
			child.emit("exit", 0, null);
			// Scheduled after the worker's own wait, for the same moment: output already sitting in
			// the pipe when a stalled event loop wakes up and finds the wait has run out.
			let reportedFirst: boolean | undefined;
			setTimeout(() => {
				reportedFirst = sentMessages.length > 0;
				child.stderr.emit("data", Buffer.from("last words\n"));
			}, APP_CLOSE_WAIT_MS);
			await vi.advanceTimersByTimeAsync(APP_CLOSE_WAIT_MS);
			await runScheduledImmediate();
			expect(reportedFirst).toBe(false);
			expect(stderrWrites.join("")).toContain("last words");
			expect(sentMessages).toEqual([
				{ source: "braid-worker", type: "exit", code: 0, signal: null },
			]);
		});

		it("still exits when process.send is undefined (not IPC-connected, e.g. run directly)", async () => {
			process.send = undefined;
			runWorker({ name: "web", command: "node" });
			finish(lastChild(), 3);
			await vi.advanceTimersByTimeAsync(0);
			expect(exitCalls).toEqual([0]);
		});
	});

	describe("SIGTERM (a stop from the daemon)", () => {
		it("kills the app and reports its exit as stopped by signal", async () => {
			runWorker({ name: "web", command: "node" });
			const app = lastChild();

			process.emit("SIGTERM");
			await vi.advanceTimersByTimeAsync(0);
			expect(treeKillCalls).toEqual([{ pid: app.pid, signal: "SIGTERM" }]);
			expect(exitCalls).toEqual([]);

			finish(app, null, "SIGTERM");
			await vi.advanceTimersByTimeAsync(0);
			expect(sentMessages).toEqual([
				{
					source: "braid-worker",
					type: "exit",
					code: null,
					signal: "SIGTERM",
					stoppedBySignal: true,
				},
			]);
			expect(exitCalls).toEqual([0]);
		});

		it("escalates to SIGKILL if the app doesn't comply within stopTimeoutMs", async () => {
			runWorker({ name: "web", command: "node", stopTimeoutMs: 300 });
			const app = lastChild();

			process.emit("SIGTERM");
			await vi.advanceTimersByTimeAsync(300);
			expect(treeKillCalls).toEqual([
				{ pid: app.pid, signal: "SIGTERM" },
				{ pid: app.pid, signal: "SIGKILL" },
			]);
			expect(stderrWrites.join("")).toContain(
				"did not exit within 300ms of SIGTERM; sending SIGKILL",
			);
			finish(app, null, "SIGKILL");
			await vi.advanceTimersByTimeAsync(0);
			expect(exitCalls).toEqual([0]);
		});

		it("gives up waiting on an app whose exit never arrives even after SIGKILL", async () => {
			runWorker({ name: "web", command: "node", stopTimeoutMs: 300 });
			process.emit("SIGTERM");
			await vi.advanceTimersByTimeAsync(300 + SIGKILL_EXIT_WAIT_MS);
			expect(stderrWrites.join("")).toContain("giving up waiting on it");
			expect(sentMessages).toEqual([
				{
					source: "braid-worker",
					type: "exit",
					code: null,
					signal: "SIGKILL",
					stoppedBySignal: true,
				},
			]);
			expect(exitCalls).toEqual([0]);

			// An exit that finally does arrive isn't reported a second time.
			finish(lastChild(), null, "SIGKILL");
			await vi.advanceTimersByTimeAsync(0);
			expect(sentMessages).toHaveLength(1);
		});

		it("does nothing more when the app has already exited", async () => {
			runWorker({ name: "web", command: "node" });
			finish(lastChild(), 0);
			process.emit("SIGTERM");
			await vi.advanceTimersByTimeAsync(0);
			expect(treeKillCalls).toEqual([]);
			expect(sentMessages).toHaveLength(1);
		});
	});

	describe("SIGINT (a terminal Ctrl-C in the foreground)", () => {
		it("runs the same stop sequence as SIGTERM, and ignores a repeat", async () => {
			runWorker({ name: "web", command: "node" });
			const app = lastChild();

			process.emit("SIGINT");
			process.emit("SIGINT");
			await vi.advanceTimersByTimeAsync(0);
			expect(treeKillCalls).toEqual([{ pid: app.pid, signal: "SIGTERM" }]);

			finish(app, null, "SIGTERM");
			await vi.advanceTimersByTimeAsync(0);
			expect(exitCalls).toEqual([0]);
		});
	});

	describe("spawn failures", () => {
		it("doesn't report an app pid when spawn didn't produce one, and a stop has nothing to kill", async () => {
			vi.mocked(spawn).mockImplementationOnce(((command: string) => {
				const child = Object.assign(makeFakeChild(0), { pid: undefined });
				spawnCalls.push({
					command,
					args: [],
					options: {},
					child: child as never,
				});
				return child as unknown as ChildProcess;
			}) as unknown as typeof spawn);
			runWorker({ name: "web", command: "node" });
			expect(appMessages).toEqual([]);
			process.emit("SIGTERM");
			await vi.advanceTimersByTimeAsync(0);
			expect(treeKillCalls).toEqual([]);
		});

		it("reports a spawn error (e.g. ENOENT), prefixed into the process's own log", async () => {
			runWorker({ name: "web", command: "not-a-binary" });
			lastChild().emit(
				"error",
				Object.assign(new Error("spawn not-a-binary ENOENT"), {
					code: "ENOENT",
				}),
			);
			await vi.advanceTimersByTimeAsync(0);
			expect(stderrWrites.join("")).toContain(
				'braid: failed to start "not-a-binary": spawn not-a-binary ENOENT',
			);
			expect(sentMessages).toEqual([
				{
					source: "braid-worker",
					type: "exit",
					code: null,
					signal: null,
					spawnError: "spawn not-a-binary ENOENT",
				},
			]);
			expect(exitCalls).toEqual([0]);
		});

		it("handles only the first of an 'error' and an 'exit' for the same spawn, in either order", async () => {
			runWorker({ name: "web", command: "not-a-binary" });
			lastChild().emit("error", new Error("spawn EACCES"));
			finish(lastChild(), 1);
			await vi.advanceTimersByTimeAsync(APP_CLOSE_WAIT_MS);
			expect(sentMessages).toHaveLength(1);

			sentMessages.length = 0;
			runWorker({ name: "web", command: "node" });
			finish(lastChild(), 0);
			lastChild().emit("error", new Error("late"));
			await vi.advanceTimersByTimeAsync(0);
			expect(sentMessages).toEqual([
				{ source: "braid-worker", type: "exit", code: 0, signal: null },
			]);
		});
	});

	describe("losing the daemon (IPC disconnect)", () => {
		it("stops writing to the dead daemon's pipes, kills the app, and exits once it's gone", async () => {
			runWorker({ name: "web", command: "node" });
			const app = lastChild();

			process.emit("disconnect");
			await vi.advanceTimersByTimeAsync(0);
			expect(treeKillCalls).toEqual([{ pid: app.pid, signal: "SIGTERM" }]);

			app.stdout.emit("data", Buffer.from("written after the daemon died\n"));
			app.stderr.emit("data", Buffer.from("stderr after the daemon died\n"));
			expect(stdoutWrites.join("")).not.toContain("after the daemon died");
			expect(stderrWrites.join("")).not.toContain("after the daemon died");

			finish(app, null, "SIGTERM");
			await vi.advanceTimersByTimeAsync(0);
			expect(exitCalls).toEqual([0]);
		});

		it("doesn't listen for a disconnect when not forked with IPC", () => {
			process.send = undefined;
			runWorker({ name: "web", command: "node" });
			expect(process.listenerCount("disconnect")).toBe(0);
		});

		it("survives an EPIPE on its own stdout/stderr (the daemon's end of the pipe is gone)", () => {
			runWorker({ name: "web", command: "node" });
			const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
			expect(() => process.stdout.emit("error", epipe)).not.toThrow();
			expect(() => process.stderr.emit("error", epipe)).not.toThrow();
		});
	});

	describe("fatal (an error nothing else in the worker caught)", () => {
		it("SIGKILLs the app's whole process group, logs the error, and exits 1", () => {
			const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
			const worker = runWorker({ name: "web", command: "node" });
			const app = lastChild();

			worker.fatal(new Error("worker bug"));

			expect(killSpy).toHaveBeenCalledWith(-app.pid, "SIGKILL");
			expect(stderrWrites.join("")).toContain(
				"braid: worker internal error: Error: worker bug",
			);
			expect(exitCalls).toEqual([1]);
		});

		it("still exits when the group is already gone, there's no app, or the error isn't an Error", () => {
			vi.spyOn(process, "kill").mockImplementation(() => {
				throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
			});
			const worker = runWorker({ name: "web", command: "node" });
			worker.fatal("a string");
			expect(stderrWrites.join("")).toContain(
				"braid: worker internal error: a string",
			);

			vi.mocked(spawn).mockImplementationOnce(((command: string) => {
				const child = Object.assign(makeFakeChild(0), { pid: undefined });
				spawnCalls.push({
					command,
					args: [],
					options: {},
					child: child as never,
				});
				return child as unknown as ChildProcess;
			}) as unknown as typeof spawn);
			const noApp = runWorker({ name: "idle", command: "node" });
			const noStack = new Error("no stack");
			noStack.stack = undefined;
			noApp.fatal(noStack);
			expect(stderrWrites.join("")).toContain(
				"braid: worker internal error: no stack",
			);
			expect(exitCalls).toEqual([1, 1]);
		});
	});
});
