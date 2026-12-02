import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDir } from "./run-dir.js";
import type { Pidfile } from "./types.js";

// Real files in a temp directory. A "live" record is this test process; a dead one is a pid from a
// child that has already exited.

const deadPid = () => spawnSync(process.execPath, ["-e", "0"]).pid as number;

function pidfileFor(managerPid: number, token = "token"): Pidfile {
	return {
		managerPid,
		startedAt: new Date().toISOString(),
		workers: [],
		controlPort: 1234,
		controlToken: token,
	};
}

describe("runDir", () => {
	let root: string;
	let dir: string;
	let pidfilePath: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "braid-run-dir-"));
		dir = join(root, ".braid");
		pidfilePath = join(dir, "run.json");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("names every file braid keeps in the directory", () => {
		expect(runDir(pidfilePath).paths).toEqual({
			dir,
			pidfile: pidfilePath,
			startLock: join(dir, "start.lock"),
			daemonLog: join(dir, "daemon.log"),
			logs: join(dir, "logs"),
		});
	});

	describe("inspect", () => {
		it("finds nothing in an empty or missing directory", () => {
			expect(runDir(pidfilePath).inspect()).toEqual({ kind: "none" });
		});

		it("reports a run whose recorded processes are still live, with which ones", () => {
			const claim = runDir(pidfilePath).claim();
			const pidfile = pidfileFor(process.pid);
			pidfile.workers = [
				{ name: "gone", pid: deadPid(), startedAt: new Date().toISOString() },
			];
			claim.publish(pidfile);
			expect(runDir(pidfilePath).inspect()).toEqual({
				kind: "running",
				pidfile,
				live: new Set([process.pid]),
			});
			claim.release();
		});

		it("reports a manager that holds the start lock but hasn't written its pidfile yet as starting", () => {
			const claim = runDir(pidfilePath).claim();
			expect(runDir(pidfilePath).inspect()).toMatchObject({
				kind: "starting",
				holder: { pid: process.pid },
			});
			claim.release();
		});

		it("reports a pidfile none of whose processes are still the ones recorded as stale", () => {
			runDir(pidfilePath).claim().release();
			const pidfile = pidfileFor(deadPid());
			writeFileSync(pidfilePath, JSON.stringify(pidfile));
			expect(runDir(pidfilePath).inspect()).toEqual({ kind: "stale", pidfile });
		});

		it("treats an unreadable pidfile as no pidfile", () => {
			runDir(pidfilePath).claim().release();
			writeFileSync(pidfilePath, "not json");
			expect(runDir(pidfilePath).inspect()).toEqual({ kind: "none" });
		});
	});

	describe("claim", () => {
		it("creates the directory readable only by its owner, even when it already existed", () => {
			mkdirSync(dir, { mode: 0o755 });
			chmodSync(dir, 0o755);
			const claim = runDir(pidfilePath).claim();
			expect(statSync(dir).mode & 0o777).toBe(0o700);
			claim.release();
		});

		it("refuses a second claim while the first is held, naming the holder", () => {
			const claim = runDir(pidfilePath).claim();
			expect(() => runDir(pidfilePath).claim()).toThrow(
				`braid already running or starting (pid ${process.pid}).`,
			);
			claim.release();
			runDir(pidfilePath).claim().release();
		});

		it("publishes the pidfile atomically, readable only by its owner", () => {
			const claim = runDir(pidfilePath).claim();
			claim.publish(pidfileFor(process.pid));
			expect(JSON.parse(readFileSync(pidfilePath, "utf8")).controlPort).toBe(
				1234,
			);
			expect(statSync(pidfilePath).mode & 0o777).toBe(0o600);
			expect(readdirSync(dir).sort()).toEqual(["run.json", "start.lock"]);
			claim.release();
		});

		it("releases its own pidfile and lock, leaving nothing behind", () => {
			const claim = runDir(pidfilePath).claim();
			claim.publish(pidfileFor(process.pid));
			claim.release();
			expect(readdirSync(dir)).toEqual([]);
			expect(runDir(pidfilePath).inspect()).toEqual({ kind: "none" });
		});

		it("leaves another run's pidfile and lock alone on release", () => {
			const claim = runDir(pidfilePath).claim();
			claim.publish(pidfileFor(process.pid, "mine"));
			const theirs = JSON.stringify(pidfileFor(process.pid, "theirs"));
			const theirLock = JSON.stringify({ pid: 1, startedAt: "x" });
			writeFileSync(pidfilePath, theirs);
			writeFileSync(join(dir, "start.lock"), theirLock);
			claim.release();
			expect(readFileSync(pidfilePath, "utf8")).toBe(theirs);
			expect(readFileSync(join(dir, "start.lock"), "utf8")).toBe(theirLock);
		});
	});

	describe("discard", () => {
		it("removes a pidfile only while it's still the given run's", () => {
			const claim = runDir(pidfilePath).claim();
			const mine = pidfileFor(process.pid, "mine");
			claim.publish(mine);
			const dirHandle = runDir(pidfilePath);
			expect(dirHandle.isCurrent(mine)).toBe(true);
			expect(dirHandle.isCurrent(pidfileFor(process.pid, "other"))).toBe(false);

			dirHandle.discard(pidfileFor(process.pid, "other"));
			expect(existsSync(pidfilePath)).toBe(true);
			dirHandle.discard(mine);
			expect(existsSync(pidfilePath)).toBe(false);
			claim.release();
		});
	});

	describe("rotateDaemonLog", () => {
		it("moves the previous daemon.log aside and returns the fresh one's path, creating the directory", () => {
			const handle = runDir(pidfilePath);
			expect(handle.rotateDaemonLog()).toBe(join(dir, "daemon.log"));
			expect(statSync(dir).mode & 0o777).toBe(0o700);
			writeFileSync(join(dir, "daemon.log"), "old run\n");
			handle.rotateDaemonLog();
			expect(readFileSync(join(dir, "daemon.log.1"), "utf8")).toBe("old run\n");
			expect(existsSync(join(dir, "daemon.log"))).toBe(false);
		});
	});
});
