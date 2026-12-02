import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHookRunner } from "./hook-runner.js";
import type { ResolvedHook } from "./resolve-config.js";
import type { RestartHook } from "./types.js";

type Line = { name: string; stream: "stdout" | "stderr"; line: string };

/** A hook as braid runs it, its retry defaults filled in. */
function hook(fields: RestartHook): ResolvedHook {
	return { retries: 5, retryDelayMs: 1000, ...fields };
}

function nodeHook(
	script: string,
	extra: Partial<RestartHook> = {},
): ResolvedHook {
	return hook({ command: process.execPath, args: ["-e", script], ...extra });
}

describe("createHookRunner", () => {
	let dir: string;
	let lines: Line[];
	let runner: ReturnType<typeof createHookRunner>;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "braid-hook-runner-"));
		lines = [];
		runner = createHookRunner({
			emitOutput: (name, stream, line) => lines.push({ name, stream, line }),
			killTimeoutMs: 300,
		});
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("resolves true for a hook that exits 0, handing over each line it printed under the owning process's name", async () => {
		const ok = await runner.run(
			nodeHook("console.log('built'); console.error('warned')"),
			{ name: "api", cwd: dir, env: process.env },
		);
		expect(ok).toBe(true);
		expect(lines).toEqual([
			{ name: "api", stream: "stdout", line: "built" },
			{ name: "api", stream: "stderr", line: "warned" },
		]);
	});

	it("retries a failing hook until it succeeds", async () => {
		const counter = join(dir, "attempts");
		const script = `
			const fs = require("node:fs");
			const n = fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)}, "utf8")) : 0;
			fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
			process.exit(n < 2 ? 1 : 0);
		`;
		const ok = await runner.run(
			nodeHook(script, { retries: 3, retryDelayMs: 10 }),
			{
				name: "api",
				cwd: dir,
				env: process.env,
			},
		);
		expect(ok).toBe(true);
		expect(readFileSync(counter, "utf8")).toBe("3");
	});

	it("resolves false once retries run out", async () => {
		const counter = join(dir, "attempts");
		const script = `
			const fs = require("node:fs");
			const n = fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)}, "utf8")) : 0;
			fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
			process.exit(1);
		`;
		const ok = await runner.run(
			nodeHook(script, { retries: 2, retryDelayMs: 10 }),
			{
				name: "api",
				cwd: dir,
				env: process.env,
			},
		);
		expect(ok).toBe(false);
		expect(readFileSync(counter, "utf8")).toBe("3");
	});

	it("resolves false for a command that can't be spawned", async () => {
		const ok = await runner.run(
			hook({ command: "braid-no-such-command", retries: 0 }),
			{ name: "api", cwd: dir, env: process.env },
		);
		expect(ok).toBe(false);
	});

	it("runs in the hook's cwd joined onto the given cwd, with the given env minus braid's internal variables", async () => {
		mkdirSync(join(dir, "scripts"));
		const out = join(dir, "seen.json");
		const ok = await runner.run(
			nodeHook(
				`require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify({ cwd: process.cwd(), mine: process.env.MINE, internal: process.env.BRAID_CONFIG ?? null }))`,
				{ cwd: "scripts" },
			),
			{
				name: "api",
				cwd: dir,
				env: { ...process.env, MINE: "yes", BRAID_CONFIG: "{}" },
			},
		);
		expect(ok).toBe(true);
		const seen = JSON.parse(readFileSync(out, "utf8"));
		expect(seen.cwd).toBe(join(realDir(dir), "scripts"));
		expect(seen.mine).toBe("yes");
		expect(seen.internal).toBeNull();
	});

	it("resolves false without spawning when the signal is already aborted", async () => {
		const marker = join(dir, "ran");
		const ok = await runner.run(
			nodeHook(
				`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`,
			),
			{ name: "api", cwd: dir, env: process.env, signal: AbortSignal.abort() },
		);
		expect(ok).toBe(false);
		expect(() => readFileSync(marker)).toThrow();
	});

	it("kills a running hook when aborted and skips its remaining retries", async () => {
		const counter = join(dir, "attempts");
		const controller = new AbortController();
		const script = `
			const fs = require("node:fs");
			const n = fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)}, "utf8")) : 0;
			fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
			setInterval(() => {}, 1000);
		`;
		const run = runner.run(nodeHook(script, { retries: 5, retryDelayMs: 10 }), {
			name: "api",
			cwd: dir,
			env: process.env,
			signal: controller.signal,
		});
		await waitFor(() => readFileSyncOrEmpty(counter) === "1");
		controller.abort();
		expect(await run).toBe(false);
		expect(readFileSync(counter, "utf8")).toBe("1");
	});

	it("stops waiting out a retry delay as soon as it's aborted", async () => {
		const controller = new AbortController();
		const started = Date.now();
		const run = runner.run(
			nodeHook("process.exit(1)", { retries: 5, retryDelayMs: 60_000 }),
			{
				name: "api",
				cwd: dir,
				env: process.env,
				signal: controller.signal,
			},
		);
		setTimeout(() => controller.abort(), 300);
		expect(await run).toBe(false);
		expect(Date.now() - started).toBeLessThan(5000);
	});

	it("SIGKILLs an aborted hook that ignores SIGTERM, and resolves only once it has exited", async () => {
		const controller = new AbortController();
		const pidFile = join(dir, "pid");
		const script = `
			process.on("SIGTERM", () => {});
			require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
			setInterval(() => {}, 1000);
		`;
		const run = runner.run(nodeHook(script, { retries: 0 }), {
			name: "api",
			cwd: dir,
			env: process.env,
			signal: controller.signal,
		});
		await waitFor(() => readFileSyncOrEmpty(pidFile) !== "");
		const pid = Number(readFileSync(pidFile, "utf8"));
		controller.abort();
		expect(await run).toBe(false);
		expect(isAlive(pid)).toBe(false);
	});
});

function readFileSyncOrEmpty(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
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

function realDir(path: string): string {
	// macOS tmpdir lives under /var, a symlink to /private/var - process.cwd() reports the latter.
	return realpathSync(path);
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
