import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProcessConfig } from "./types.js";
import {
	createWorkerSpawner,
	type WorkerConnection,
	type WorkerEvent,
} from "./worker-channel.js";

// Real forks of worker.ts, each running a small inline node app.

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(check: () => boolean, timeoutMs = 8000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("createWorkerSpawner", () => {
	let dir: string;
	let events: WorkerEvent[];
	let chunks: string[];
	let connections: WorkerConnection[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "braid-channel-"));
		events = [];
		chunks = [];
		connections = [];
	});

	afterEach(async () => {
		await Promise.all(connections.map((connection) => connection.stop()));
		rmSync(dir, { recursive: true, force: true });
	});

	function spawnApp(script: string, extra: Partial<ProcessConfig> = {}) {
		const spawnWorker = createWorkerSpawner({
			config: {
				name: "app",
				command: process.execPath,
				args: ["-e", script],
				...extra,
			},
			baseCwd: dir,
			emitOutput: (_stream, chunk) => chunks.push(chunk.toString()),
		});
		const connection = spawnWorker((event) => events.push(event));
		connections.push(connection);
		return connection;
	}

	const types = () => events.map((event) => event.type);
	const gone = () => events.some((event) => event.type === "gone");
	const appPid = () =>
		(
			events.find((event) => event.type === "appStarted") as
				| { pid: number }
				| undefined
		)?.pid;

	it("delivers every output line before the exit report, and the report before gone", async () => {
		// process.exitCode, not process.exit(): on Linux, an app's stderr is a socket whose buffer
		// holds only about 170 short writes, and process.exit() throws away whatever Node is still
		// holding beyond that whenever the reader falls behind.
		spawnApp(
			"for (let i = 0; i < 200; i++) console.error('line ' + i); process.exitCode = 1",
		);
		await waitFor(gone);
		const lines = events.filter((event) => event.type === "output");
		expect(lines).toHaveLength(200);
		expect(lines.at(-1)).toEqual({
			type: "output",
			stream: "stderr",
			text: "line 199",
		});
		expect(types().slice(-2)).toEqual(["appExited", "gone"]);
		expect(events.at(-2)).toEqual({
			type: "appExited",
			exit: { code: 1, signal: null },
		});
		expect(events.at(-1)).toMatchObject({ type: "gone", reported: true });
		// The logs get the decorated lines; readiness gets the app's own text.
		expect(chunks.join("")).toContain("[app] line 0");
	});

	it("reports the app's pid first, and leaves braid's own notices out of the output lines", async () => {
		spawnApp("console.log('hello'); process.exit(0)");
		await waitFor(gone);
		expect(types()[0]).toBe("appStarted");
		expect(
			events
				.filter((event) => event.type === "output")
				.map((event) => (event as { text: string }).text),
		).toEqual(["hello"]);
	});

	it("reports a stop's exit as stopped by signal, and resolves stop() only once it's all delivered", async () => {
		const connection = spawnApp("setInterval(() => {}, 1000)");
		await waitFor(() => appPid() !== undefined);
		await connection.stop();
		expect(events.at(-2)).toMatchObject({
			type: "appExited",
			exit: { stoppedBySignal: true },
		});
		expect(events.at(-1)).toMatchObject({ type: "gone", reported: true });
		// Safe to call again.
		await connection.stop();
	});

	it("reports a worker killed by SIGTERM before it could report as gone, unreported, with that signal", async () => {
		const connection = spawnApp("setInterval(() => {}, 1000)");
		// Straight away, before the worker has even installed its handlers or spawned the app.
		process.kill(connection.pid as number, "SIGTERM");
		await waitFor(gone);
		const last = events.at(-1);
		if (last?.type === "gone" && last.reported) {
			// The worker got its handlers in first and stopped its app cleanly - also fine.
			expect(types()).toContain("appExited");
			return;
		}
		expect(last).toMatchObject({
			type: "gone",
			reported: false,
			signal: "SIGTERM",
		});
	});

	it("kills the app a SIGKILLed worker left behind", async () => {
		const connection = spawnApp("setInterval(() => {}, 1000)");
		await waitFor(() => appPid() !== undefined);
		const app = appPid() as number;
		process.kill(connection.pid as number, "SIGKILL");
		await waitFor(gone);
		expect(events.at(-1)).toMatchObject({
			type: "gone",
			reported: false,
			signal: "SIGKILL",
		});
		await waitFor(() => !isAlive(app));
	});

	it("reports a command that can't be spawned as a spawn error", async () => {
		const spawnWorker = createWorkerSpawner({
			config: { name: "app", command: "braid-no-such-command" },
			baseCwd: dir,
			emitOutput: () => {},
		});
		connections.push(spawnWorker((event) => events.push(event)));
		await waitFor(gone);
		expect(events.find((event) => event.type === "appExited")).toMatchObject({
			exit: { code: null, spawnError: expect.stringContaining("ENOENT") },
		});
	});
});
