import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectDaemon, stopFromPidfile } from "./daemon-client.js";
import { sourceExecArgv } from "./module-path.js";
import { findRunningPidfile, runDir, statusFromPidfile } from "./run-dir.js";
import type { Pidfile, ProcessConfig } from "./types.js";

const FIXTURES = join(__dirname, "__fixtures__");

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** A real pid guaranteed to be dead: a child that has already exited. */
async function deadPid(): Promise<number> {
	const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
	const pid = await new Promise<number>((resolve, reject) => {
		child.once("spawn", () => resolve(child.pid as number));
		child.once("error", reject);
	});
	await new Promise<void>((resolve) => child.once("exit", () => resolve()));
	return pid;
}

async function waitFor(
	predicate: () => boolean,
	{ timeoutMs = 4000, intervalMs = 25 } = {},
): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("waitFor: timed out");
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

describe("connectDaemon, against a stand-in control server", () => {
	let tmpDir: string;
	let pidfilePath: string;
	let server: Server | undefined;
	let requests: Array<{ method?: string; url?: string; auth?: string }>;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "braid-client-"));
		pidfilePath = join(tmpDir, ".braid", "run.json");
		mkdirSync(dirname(pidfilePath), { recursive: true });
		requests = [];
	});

	afterEach(async () => {
		server?.closeAllConnections();
		await new Promise(
			(resolve) => server?.close(resolve) ?? resolve(undefined),
		);
		server = undefined;
		rmSync(tmpDir, { recursive: true, force: true });
	});

	/** Serves `handler` on 127.0.0.1 and writes a pidfile for a live run pointing at it. */
	async function serve(handler: Handler): Promise<void> {
		server = createServer((req, res) => {
			requests.push({
				method: req.method,
				url: req.url,
				auth: req.headers.authorization,
			});
			handler(req, res);
		});
		await new Promise<void>((resolve) =>
			server?.listen(0, "127.0.0.1", () => resolve()),
		);
		const address = server.address() as { port: number };
		writePidfile({ controlPort: address.port });
	}

	function writePidfile(fields: Partial<Pidfile> = {}): void {
		writeFileSync(
			pidfilePath,
			JSON.stringify({
				managerPid: process.pid,
				startedAt: new Date().toISOString(),
				workers: [
					{
						name: "web",
						pid: process.pid,
						startedAt: new Date().toISOString(),
					},
				],
				controlPort: 1,
				controlToken: "secret",
				...fields,
			} satisfies Pidfile),
		);
	}

	const never: Handler = () => {};

	describe("running", () => {
		it("is true only for a run with live processes", async () => {
			expect(connectDaemon(pidfilePath).running).toBe(false);
			writePidfile({ managerPid: await deadPid(), workers: [] });
			expect(connectDaemon(pidfilePath).running).toBe(false);
			writePidfile();
			expect(connectDaemon(pidfilePath).running).toBe(true);
		});
	});

	describe("status", () => {
		it("asks the daemon, with its bearer token", async () => {
			const live = [{ name: "web", pid: 1, alive: true, cpu: 2, memory: 3 }];
			await serve((_req, res) => res.end(JSON.stringify(live)));
			expect(await connectDaemon(pidfilePath).status()).toEqual(live);
			expect(requests).toEqual([
				{ method: "GET", url: "/api/status", auth: "Bearer secret" },
			]);
		});

		it("falls back to the pidfile's own rows when the daemon refuses, can't be reached, or doesn't answer in time", async () => {
			const fallback = [
				expect.objectContaining({ name: "web", pid: process.pid, alive: true }),
			];
			await serve((_req, res) => res.writeHead(401).end());
			expect(await connectDaemon(pidfilePath).status()).toEqual(fallback);

			writePidfile({ controlPort: 1 });
			expect(await connectDaemon(pidfilePath).status()).toEqual(fallback);

			server?.close();
			await serve(never);
			expect(
				await connectDaemon(pidfilePath, { statusTimeoutMs: 100 }).status(),
			).toEqual(fallback);
		});

		it("lists a stale run's processes as stopped, without asking anything", async () => {
			writePidfile({
				managerPid: await deadPid(),
				workers: [
					{
						name: "gone",
						pid: await deadPid(),
						startedAt: new Date().toISOString(),
					},
				],
			});
			expect(await connectDaemon(pidfilePath).status()).toEqual([
				expect.objectContaining({ name: "gone", alive: false }),
			]);
		});

		it("is empty with nothing here", async () => {
			expect(await connectDaemon(pidfilePath).status()).toEqual([]);
		});
	});

	describe("act", () => {
		it("posts the action for the named process and passes on the daemon's answer", async () => {
			await serve((req, res) =>
				req.url?.includes("restart")
					? res.end("ok\n")
					: res.writeHead(409).end(),
			);
			const client = connectDaemon(pidfilePath);
			expect(await client.act("restart", "web")).toEqual({
				ok: true,
				message: "ok",
			});
			expect(await client.act("stop", "web")).toEqual({
				ok: false,
				message: "HTTP 409",
			});
			expect(requests[0]).toEqual({
				method: "POST",
				url: "/api/processes/restart?name=web",
				auth: "Bearer secret",
			});
		});

		it("says so when the daemon can't be reached", async () => {
			writePidfile({ controlPort: 1 });
			expect(await connectDaemon(pidfilePath).act("start", "web")).toEqual({
				ok: false,
				message: expect.stringMatching(
					/^couldn't reach the running daemon's control server \(it may have crashed\) - /,
				),
			});
		});

		it("gives up on a daemon that doesn't answer in time", async () => {
			await serve(never);
			expect(
				await connectDaemon(pidfilePath, { actionTimeoutMs: 100 }).act(
					"restart",
					"web",
				),
			).toEqual({
				ok: false,
				message: "the running daemon didn't answer within 0.1s",
			});
		});
	});

	describe("streamLogs", () => {
		it("passes the query on and hands over each chunk until the daemon ends the stream", async () => {
			await serve((_req, res) => {
				res.write("one\n");
				res.end("two\n");
			});
			const chunks: string[] = [];
			const result = await connectDaemon(pidfilePath).streamLogs(
				{ name: "web", follow: true, lines: 5, json: true },
				{ onChunk: (chunk) => chunks.push(Buffer.from(chunk).toString()) },
			);
			expect(result).toEqual({ ok: true });
			expect(chunks.join("")).toBe("one\ntwo\n");
			expect(requests[0]).toEqual({
				method: "GET",
				url: "/api/logs?name=web&follow=true&lines=5&json=true",
				auth: "Bearer secret",
			});
		});

		it("asks for every process when no name or options are given", async () => {
			await serve((_req, res) => res.end());
			await connectDaemon(pidfilePath).streamLogs({}, { onChunk: () => {} });
			expect(requests[0].url).toBe("/api/logs");
		});

		it("ends quietly when aborted, or when the connection drops mid-stream", async () => {
			await serve((_req, res) => res.write("partial\n"));
			const controller = new AbortController();
			const result = connectDaemon(pidfilePath).streamLogs(
				{ follow: true },
				{
					signal: controller.signal,
					onChunk: () => controller.abort(),
				},
			);
			expect(await result).toEqual({ ok: true });

			const dropped = connectDaemon(pidfilePath).streamLogs(
				{ follow: true },
				{ onChunk: () => server?.closeAllConnections() },
			);
			expect(await dropped).toEqual({ ok: true });
		});

		it("reports a refusal, and an unreachable daemon, as different failures", async () => {
			await serve((_req, res) => res.writeHead(404).end("Unknown process"));
			expect(
				await connectDaemon(pidfilePath).streamLogs(
					{ name: "nope" },
					{ onChunk: () => {} },
				),
			).toEqual({
				ok: false,
				reason: "refused",
				message: "404 Unknown process",
			});

			writePidfile({ controlPort: 1 });
			expect(
				await connectDaemon(pidfilePath).streamLogs({}, { onChunk: () => {} }),
			).toEqual({
				ok: false,
				reason: "unreachable",
				message: expect.stringContaining("couldn't reach"),
			});
		});
	});
});

describe("stopFromPidfile", () => {
	let tmpDir: string;
	let pidfilePath: string;
	const spawned: ReturnType<typeof spawn>[] = [];

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "braid-stop-"));
		pidfilePath = join(tmpDir, ".braid", "run.json");
		mkdirSync(dirname(pidfilePath), { recursive: true });
	});

	afterEach(async () => {
		await stopFromPidfile(pidfilePath);
		for (const child of spawned.splice(0)) {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
			}
		}
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function track(child: ReturnType<typeof spawn>) {
		spawned.push(child);
		return child;
	}

	/** A plain keep-alive process braid didn't start, with its pid once it's running. */
	async function startStray(): Promise<number> {
		const child = track(
			spawn(process.execPath, [join(FIXTURES, "keep-alive.js")]),
		);
		await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
		return child.pid as number;
	}

	function startManagerProcess(configs: ProcessConfig[]) {
		const manager = track(
			spawn(
				process.execPath,
				[
					...sourceExecArgv(import.meta.url),
					join(FIXTURES, "run-manager.mjs"),
					JSON.stringify(configs),
					pidfilePath,
				],
				{ cwd: tmpDir, stdio: "ignore" },
			),
		);
		const exited = new Promise<void>((resolve) =>
			manager.once("exit", () => resolve()),
		);
		return { manager, exited };
	}

	function appPidFromLog(name: string): number | undefined {
		const logPath = join(dirname(pidfilePath), "logs", `${name}.log`);
		if (!existsSync(logPath)) return undefined;
		const match = /started (\d+)/.exec(readFileSync(logPath, "utf8"));
		return match ? Number(match[1]) : undefined;
	}

	const writePidfile = (pidfile: Partial<Pidfile>) =>
		writeFileSync(
			pidfilePath,
			JSON.stringify({
				startedAt: new Date().toISOString(),
				workers: [],
				controlPort: 1,
				controlToken: "t",
				...pidfile,
			}),
		);

	it("returns nothing, and doesn't throw, with nothing here", async () => {
		await expect(
			stopFromPidfile(join(tmpDir, "missing", "run.json")),
		).resolves.toEqual([]);
	});

	it("asks a manager in another process to stop, and returns only once its apps are gone", async () => {
		const { manager, exited } = startManagerProcess([
			{
				name: "solo",
				command: "node",
				args: [join(FIXTURES, "keep-alive.js")],
			},
		]);
		await waitFor(() => appPidFromLog("solo") !== undefined, {
			timeoutMs: 8000,
		});
		const appPid = appPidFromLog("solo") as number;

		expect(await stopFromPidfile(pidfilePath)).toEqual(["solo"]);
		// Already gone - not merely signalled - the moment stopFromPidfile resolves.
		expect(isPidAlive(appPid)).toBe(false);
		expect(isPidAlive(manager.pid as number)).toBe(false);
		await exited;
		expect(existsSync(pidfilePath)).toBe(false);
	}, 20000);

	it("lets an immediate start after a stop keep its own pidfile, even when the old stack was slow to stop", async () => {
		const slow: ProcessConfig = {
			name: "slow",
			command: "node",
			args: [join(FIXTURES, "ignore-sigterm.js")],
			stopTimeoutMs: 1000,
		};
		startManagerProcess([slow]);
		await waitFor(() => appPidFromLog("slow") !== undefined, {
			timeoutMs: 8000,
		});

		await stopFromPidfile(pidfilePath);
		const second = startManagerProcess([
			{
				name: "next",
				command: "node",
				args: [join(FIXTURES, "keep-alive.js")],
			},
		]);
		await waitFor(() => existsSync(pidfilePath), { timeoutMs: 8000 });
		// Well past the old stack's own stop budget: had it still been tearing down, it would have
		// deleted this pidfile by now.
		await new Promise((resolve) => setTimeout(resolve, 2500));
		expect(findRunningPidfile(pidfilePath)?.managerPid).toBe(
			second.manager.pid,
		);
	}, 30000);

	it("SIGKILLs a manager that refuses to shut down and ignores SIGTERM, once the pidfile's deadline passes", async () => {
		const fake = track(
			spawn(
				process.execPath,
				[join(FIXTURES, "fake-manager.mjs"), pidfilePath, "500"],
				{
					stdio: ["ignore", "pipe", "ignore"],
				},
			),
		);
		await new Promise<void>((resolve) =>
			fake.stdout?.once("data", () => resolve()),
		);

		const startedAt = Date.now();
		await stopFromPidfile(pidfilePath);
		expect(Date.now() - startedAt).toBeGreaterThanOrEqual(450);
		await waitFor(() => fake.exitCode !== null || fake.signalCode !== null);
		expect(fake.signalCode).toBe("SIGKILL");
		expect(existsSync(pidfilePath)).toBe(false);
	}, 15000);

	it("stops workers a dead manager left behind, from a pidfile written by an older braid", async () => {
		const orphan = await startStray();
		writePidfile({
			managerPid: await deadPid(),
			workers: [
				{ name: "orphan", pid: orphan, startedAt: new Date().toISOString() },
			],
		});

		expect(await stopFromPidfile(pidfilePath)).toEqual(["orphan"]);
		expect(isPidAlive(orphan)).toBe(false);
		expect(existsSync(pidfilePath)).toBe(false);
	}, 15000);

	it("never signals a pid that now belongs to a process started after the pidfile was written", async () => {
		const unrelated = await startStray();
		const anHourAgo = new Date(Date.now() - 3600_000).toISOString();
		writePidfile({
			managerPid: await deadPid(),
			startedAt: anHourAgo,
			workers: [{ name: "reused", pid: unrelated, startedAt: anHourAgo }],
		});

		expect(findRunningPidfile(pidfilePath)).toBeUndefined();
		expect(statusFromPidfile(pidfilePath)).toEqual([
			expect.objectContaining({ name: "reused", alive: false }),
		]);
		expect(await stopFromPidfile(pidfilePath)).toEqual([]);
		expect(isPidAlive(unrelated)).toBe(true);
		// The stale pidfile itself is still cleaned up.
		expect(existsSync(pidfilePath)).toBe(false);
	}, 15000);

	it("stops workers directly when it can't reach its own in-process manager", async () => {
		const worker = await startStray();
		writePidfile({
			managerPid: process.pid,
			workers: [
				{ name: "w", pid: worker, startedAt: new Date().toISOString() },
			],
		});

		expect(await stopFromPidfile(pidfilePath)).toEqual(["w"]);
		expect(isPidAlive(worker)).toBe(false);
		expect(isPidAlive(process.pid)).toBe(true);
	}, 15000);

	it("SIGKILLs a dead manager's leftover worker that ignores SIGTERM, once the deadline passes", async () => {
		const stubborn = track(
			spawn(process.execPath, [join(FIXTURES, "ignore-sigterm.js")], {
				stdio: ["ignore", "pipe", "ignore"],
			}),
		);
		// Its "started" line means its SIGTERM handler is installed.
		await new Promise<void>((resolve) =>
			stubborn.stdout?.once("data", () => resolve()),
		);
		writePidfile({
			managerPid: await deadPid(),
			shutdownTimeoutMs: 300,
			workers: [
				{
					name: "stubborn",
					pid: stubborn.pid as number,
					startedAt: new Date().toISOString(),
				},
			],
		});

		expect(await stopFromPidfile(pidfilePath)).toEqual(["stubborn"]);
		await waitFor(() => stubborn.signalCode !== null);
		expect(stubborn.signalCode).toBe("SIGKILL");
	}, 15000);

	it("is what a connected client's stop() does", async () => {
		const orphan = await startStray();
		writePidfile({
			managerPid: await deadPid(),
			workers: [
				{ name: "orphan", pid: orphan, startedAt: new Date().toISOString() },
			],
		});
		expect(await connectDaemon(pidfilePath).stop()).toEqual(["orphan"]);
		expect(runDir(pidfilePath).inspect()).toEqual({ kind: "none" });
	}, 15000);
});
