import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDir } from "./run-dir.js";

// The start lock, through the run directory's interface: a held claim shows up as "starting" until
// a pidfile is published.
const claimIn = (dir: string) => runDir(join(dir, "run.json")).claim();
function holderIn(dir: string) {
	const state = runDir(join(dir, "run.json")).inspect();
	return state.kind === "starting" ? state.holder : undefined;
}

describe("run directory start lock", () => {
	let dir: string;
	const lockPath = () => join(dir, "start.lock");

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "braid-lock-"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	const deadPid = () => spawnSync(process.execPath, ["-e", "0"]).pid;

	it("takes the lock, refuses a second taker while it's held, and only its own release removes it", () => {
		const claim = claimIn(dir);
		expect(holderIn(dir)?.pid).toBe(process.pid);
		expect(() => claimIn(dir)).toThrow(
			`braid already running or starting (pid ${process.pid}).`,
		);

		claim.release();
		expect(existsSync(lockPath())).toBe(false);
		expect(holderIn(dir)).toBeUndefined();
		// No temp files left behind, held or not.
		expect(readdirSync(dir)).toEqual([]);
	});

	it("doesn't remove a lock that's since been taken over by someone else", () => {
		const claim = claimIn(dir);
		const other = JSON.stringify({ pid: 1, startedAt: "x" });
		writeFileSync(lockPath(), other);
		claim.release();
		expect(readFileSync(lockPath(), "utf8")).toBe(other);
	});

	it("takes over a stale lock whose holder is dead, or is unreadable", () => {
		writeFileSync(
			lockPath(),
			JSON.stringify({ pid: deadPid(), startedAt: new Date().toISOString() }),
		);
		claimIn(dir).release();

		writeFileSync(lockPath(), "not json");
		claimIn(dir).release();
		writeFileSync(lockPath(), JSON.stringify({ startedAt: "no pid" }));
		claimIn(dir).release();
		expect(readdirSync(dir)).toEqual([]);
	});

	it("takes over a lock whose pid was reused by an unrelated, later-started process", async () => {
		const stray = spawn(process.execPath, [
			"-e",
			"setInterval(() => {}, 1000)",
		]);
		await new Promise<void>((resolve) => stray.once("spawn", () => resolve()));
		try {
			writeFileSync(
				lockPath(),
				JSON.stringify({
					pid: stray.pid,
					startedAt: new Date(Date.now() - 3600_000).toISOString(),
				}),
			);
			expect(holderIn(dir)).toBeUndefined();
			claimIn(dir).release();
		} finally {
			stray.kill();
		}
	});

	it("lets exactly one of several racing starters win", () => {
		const results = [0, 1, 2].map(() => {
			try {
				return claimIn(dir);
			} catch {
				return undefined;
			}
		});
		expect(results.filter(Boolean)).toHaveLength(1);
	});
});
