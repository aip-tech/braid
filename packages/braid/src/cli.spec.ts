import { fork, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	applyNoWatch,
	configLoadHint,
	DEFAULT_PIDFILE_PATH,
	defaultConfigPath,
	formatUptime,
	isMainModule,
	loadConfig,
	parseArgs,
	runCli,
} from "./cli.js";
import { type DaemonClient, stopFromPidfile } from "./daemon-client.js";
import { siblingModulePath, sourceExecArgv } from "./module-path.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(__dirname, "__fixtures__");

describe("isMainModule", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "braid-is-main-"));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("returns false when argv1 is undefined", () => {
		expect(isMainModule(undefined, "file:///anything")).toBe(false);
	});

	it("returns false when argv1 doesn't resolve to a real file", () => {
		expect(isMainModule(join(tmpDir, "missing.js"), "file:///anything")).toBe(
			false,
		);
	});

	// realpathSync matches what Node reports for import.meta.url on a real loaded module.
	it("matches when argv1 is the same real file as moduleUrl", () => {
		const realFile = join(tmpDir, "cli.js");
		writeFileSync(realFile, "");
		const moduleUrl = pathToFileURL(realpathSync(realFile)).href;
		expect(isMainModule(realFile, moduleUrl)).toBe(true);
	});

	it("matches when argv1 is a symlink to moduleUrl's real file (the installed-bin case)", () => {
		const realFile = join(tmpDir, "real-cli.js");
		const symlinkPath = join(tmpDir, "braid");
		writeFileSync(realFile, "");
		symlinkSync(realFile, symlinkPath);

		const moduleUrl = pathToFileURL(realpathSync(realFile)).href;
		expect(isMainModule(symlinkPath, moduleUrl)).toBe(true);
	});

	it("returns false when argv1 resolves to a different file than moduleUrl", () => {
		const realFile = join(tmpDir, "cli.js");
		const otherFile = join(tmpDir, "other.js");
		writeFileSync(realFile, "");
		writeFileSync(otherFile, "");
		expect(isMainModule(otherFile, pathToFileURL(realFile).href)).toBe(false);
	});
});

async function waitFor(
	predicate: () => boolean,
	{ timeoutMs = 4000, intervalMs = 25 } = {},
): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) {
			throw new Error("waitFor: timed out");
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}

describe("formatUptime", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("formats seconds, minutes, hours, and days at each threshold", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
		const startedAt = (offsetMs: number) =>
			new Date(Date.now() - offsetMs).toISOString();

		expect(formatUptime(startedAt(5_000))).toBe("5s");
		expect(formatUptime(startedAt(65_000))).toBe("1m 5s");
		expect(formatUptime(startedAt(2 * 3600_000 + 5 * 60_000))).toBe("2h 5m");
		expect(formatUptime(startedAt(3 * 86_400_000 + 4 * 3600_000))).toBe(
			"3d 4h",
		);
	});

	it("never reports a negative uptime for a startedAt that's (implausibly) in the future", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
		expect(formatUptime(new Date(Date.now() + 5000).toISOString())).toBe("0s");
	});
});

describe("parseArgs", () => {
	it("defaults to braid.config.ts resolved against cwd", () => {
		const { command, configPath } = parseArgs(["start"], "/repo");
		expect(command).toBe("start");
		expect(configPath).toBe(join("/repo", "braid.config.ts"));
	});

	it("honors an explicit --config path", () => {
		const { configPath } = parseArgs(
			["start", "--config", "custom.config.ts"],
			"/repo",
		);
		expect(configPath).toBe(join("/repo", "custom.config.ts"));
	});

	it("throws when --config is missing its value", () => {
		expect(() => parseArgs(["start", "--config"], "/repo")).toThrow(
			/requires a path/,
		);
	});

	it("parses a positional process name and --follow/--lines for logs", () => {
		const parsed = parseArgs(
			["logs", "web", "--follow", "--lines", "50"],
			"/repo",
		);
		expect(parsed.processName).toBe("web");
		expect(parsed.follow).toBe(true);
		expect(parsed.lines).toBe(50);
	});

	it("defaults follow to false and lines to undefined with no name given", () => {
		const parsed = parseArgs(["logs"], "/repo");
		expect(parsed.processName).toBeUndefined();
		expect(parsed.follow).toBe(false);
		expect(parsed.lines).toBeUndefined();
	});

	it("throws when --lines isn't a positive number", () => {
		expect(() => parseArgs(["logs", "--lines", "nope"], "/repo")).toThrow(
			/positive number/,
		);
	});

	it("throws when --lines is the very last arg, with no value following it at all", () => {
		expect(() => parseArgs(["logs", "--lines"], "/repo")).toThrow(
			/positive number/,
		);
	});

	it("keeps only the first positional arg as processName, silently ignoring a second one", () => {
		const parsed = parseArgs(["logs", "web", "extra"], "/repo");
		expect(parsed.processName).toBe("web");
	});

	it("silently ignores an unrecognized flag instead of treating it as a process name", () => {
		const parsed = parseArgs(["logs", "--bogus-flag"], "/repo");
		expect(parsed.processName).toBeUndefined();
	});

	it("defaults foreground to undefined, deferring to config", () => {
		expect(parseArgs(["start"], "/repo").foreground).toBeUndefined();
	});

	it("parses --foreground and --daemon as explicit true/false overrides", () => {
		expect(parseArgs(["start", "--foreground"], "/repo").foreground).toBe(true);
		expect(parseArgs(["start", "--daemon"], "/repo").foreground).toBe(false);
	});

	it("throws when --foreground and --daemon are both given", () => {
		expect(() =>
			parseArgs(["start", "--foreground", "--daemon"], "/repo"),
		).toThrow(/mutually exclusive/);
	});

	it("defaults noWatch to false and parses --no-watch", () => {
		expect(parseArgs(["start"], "/repo").noWatch).toBe(false);
		expect(parseArgs(["start", "--no-watch"], "/repo").noWatch).toBe(true);
	});

	it("defaults json to false and parses --json", () => {
		expect(parseArgs(["status"], "/repo").json).toBe(false);
		expect(parseArgs(["status", "--json"], "/repo").json).toBe(true);
	});
});

describe("loadConfig", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "braid-cli-test-"));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("throws when the config file does not exist", async () => {
		await expect(loadConfig(join(tmpDir, "missing.config.ts"))).rejects.toThrow(
			/not found/,
		);
	});

	it("throws when the config does not default-export a non-empty array", async () => {
		const configPath = join(tmpDir, "empty.config.ts");
		writeFileSync(configPath, "export default [];\n");
		await expect(loadConfig(configPath)).rejects.toThrow(/non-empty array/);
	});

	it("loads a valid TypeScript config's default export (bare array form)", async () => {
		const configPath = join(tmpDir, "valid.config.ts");
		writeFileSync(
			configPath,
			`const config = [{ name: "one", command: "node", args: ["${join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\")}"] }];\nexport default config;\n`,
		);
		const config = await loadConfig(configPath);
		expect(config.processes).toHaveLength(1);
		expect(config.processes[0].name).toBe("one");
		expect(config.plugins).toBeUndefined();
	});

	it("loads the { processes, plugins } object form", async () => {
		const configPath = join(tmpDir, "valid.config.ts");
		writeFileSync(
			configPath,
			`const config = { processes: [{ name: "one", command: "node", args: ["${join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\")}"] }], plugins: ["some-plugin"] };\nexport default config;\n`,
		);
		const config = await loadConfig(configPath);
		expect(config.processes).toHaveLength(1);
		expect(config.plugins).toEqual(["some-plugin"]);
	});

	it("passes through the object form's logs and foreground options", async () => {
		const configPath = join(tmpDir, "valid.config.ts");
		writeFileSync(
			configPath,
			`const config = { processes: [{ name: "one", command: "node", args: ["${join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\")}"] }], logs: { dir: "custom-logs" }, foreground: true };\nexport default config;\n`,
		);
		const config = await loadConfig(configPath);
		expect(config.logs).toEqual({
			dir: "custom-logs",
			maxSizeBytes: 5 * 1024 * 1024,
			timestamps: false,
		});
		expect(config.foreground).toBe(true);
	});

	it("strips watching before checking, with noWatch, for the array form too", async () => {
		const configPath = join(tmpDir, "no-watch.config.ts");
		writeFileSync(
			configPath,
			'export default [{ name: "codegen", command: "node", beforeRestart: { command: "x" } }];\n',
		);
		vi.spyOn(console, "log").mockImplementation(() => undefined);
		await expect(loadConfig(configPath)).rejects.toThrow(
			/sets "beforeRestart" but no "watch" paths/,
		);
		const config = await loadConfig(configPath, { noWatch: true });
		expect(config.processes[0].beforeRestart).toBeUndefined();
		vi.restoreAllMocks();
	});

	it("still rejects something that isn't a config at all, with noWatch", async () => {
		const configPath = join(tmpDir, "not-a-config.config.ts");
		writeFileSync(configPath, "export default 3;\n");
		await expect(loadConfig(configPath, { noWatch: true })).rejects.toThrow(
			/non-empty array or a \{ processes \} object/,
		);
		// A new file: a config is imported, and an import of the same path is cached.
		const arrayPath = join(tmpDir, "not-processes.config.ts");
		writeFileSync(arrayPath, "export default [3];\n");
		await expect(loadConfig(arrayPath, { noWatch: true })).rejects.toThrow(
			/processes\[0\] must be an object/,
		);
	});

	it("throws when the object form's processes is missing or empty", async () => {
		const configPath = join(tmpDir, "no-processes.config.ts");
		writeFileSync(configPath, "export default { processes: [] };\n");
		await expect(loadConfig(configPath)).rejects.toThrow(/non-empty array/);
	});

	it("throws when the object form's plugins isn't an array", async () => {
		const configPath = join(tmpDir, "bad-plugins.config.ts");
		writeFileSync(
			configPath,
			'export default { processes: [{ name: "one", command: "node" }], plugins: "nope" };\n',
		);
		await expect(loadConfig(configPath)).rejects.toThrow(
			/"plugins" must be an array/,
		);
	});

	it("throws a clear, per-entry error when a process is missing its name", async () => {
		const configPath = join(tmpDir, "no-name.config.ts");
		writeFileSync(configPath, 'export default [{ command: "node" }];\n');
		await expect(loadConfig(configPath)).rejects.toThrow(
			/processes\[0\] is missing a "name" string/,
		);
	});

	it("throws a clear, per-entry error when a process is missing its command", async () => {
		const configPath = join(tmpDir, "no-command.config.ts");
		writeFileSync(
			configPath,
			'export default [{ name: "one", command: "node" }, { name: "two" }];\n',
		);
		await expect(loadConfig(configPath)).rejects.toThrow(
			/process "two" is missing a "command" string/,
		);
	});

	it("throws the same field-shape error for the { processes } object form too", async () => {
		const configPath = join(tmpDir, "object-no-command.config.ts");
		writeFileSync(
			configPath,
			'export default { processes: [{ name: "one" }] };\n',
		);
		await expect(loadConfig(configPath)).rejects.toThrow(
			/process "one" is missing a "command" string/,
		);
	});

	it("wraps a config file that throws at import time in a clear error, instead of the raw thrown value", async () => {
		const configPath = join(tmpDir, "throws.config.ts");
		writeFileSync(
			configPath,
			'throw new Error("boom from the config file");\n',
		);
		await expect(loadConfig(configPath)).rejects.toThrow(
			/failed to load config.*boom from the config file/,
		);
	});

	it("wraps a config file that throws a non-Error value at import time too", async () => {
		const configPath = join(tmpDir, "throws-string.config.ts");
		writeFileSync(configPath, 'throw "boom, just a string";\n');
		await expect(loadConfig(configPath)).rejects.toThrow(
			/failed to load config.*boom, just a string/,
		);
	});

	it("throws a clear per-index error when a processes array entry isn't an object", async () => {
		const configPath = join(tmpDir, "non-object-entry.config.ts");
		writeFileSync(
			configPath,
			'export default [{ name: "one", command: "node" }, "nope"];\n',
		);
		await expect(loadConfig(configPath)).rejects.toThrow(
			/processes\[1\] must be an object/,
		);
	});

	it("throws the config-shape error for a default export that's neither an array nor an object", async () => {
		const configPath = join(tmpDir, "scalar.config.ts");
		writeFileSync(configPath, 'export default "not a valid config";\n');
		await expect(loadConfig(configPath)).rejects.toThrow(
			/must default-export a non-empty array or a \{ processes \} object/,
		);
	});
});

describe("configLoadHint", () => {
	it("points a .ts config on too old a Node at the version it needs", () => {
		const error = Object.assign(new Error('Unknown file extension ".ts"'), {
			code: "ERR_UNKNOWN_FILE_EXTENSION",
		});
		expect(configLoadHint(error, "/p/braid.config.ts", "v22.12.0")).toBe(
			" (a TypeScript config needs Node 22.18 or later, which runs it natively - this is v22.12.0. Upgrade Node, or use a braid.config.js/.mjs)",
		);
		expect(configLoadHint(error)).toContain(process.version);
	});

	it("explains a .ts config that Node loaded as CommonJS, and how to fix it", () => {
		const error = new SyntaxError(
			"Cannot use import statement outside a module",
		);
		expect(configLoadHint(error, "/p/braid.config.ts")).toContain(
			"Rename it to braid.config.mts",
		);
		// Only for a .ts config - an .mts or .js one has a different cause.
		expect(configLoadHint(error, "/p/braid.config.mts")).toBe("");
		expect(configLoadHint(error)).toBe("");
	});

	it("adds nothing for any other failure", () => {
		expect(configLoadHint(new Error("syntax error"))).toBe("");
		expect(
			configLoadHint(new SyntaxError("Unexpected token"), "/p/braid.config.ts"),
		).toBe("");
		expect(configLoadHint("not even an error")).toBe("");
		expect(configLoadHint(null)).toBe("");
	});
});

describe("defaultConfigPath", () => {
	it("prefers braid.config.ts, falls back to braid.config.mts, and names .ts when neither exists", () => {
		const has =
			(...names: string[]) =>
			(path: string) =>
				names.some((name) => path.endsWith(`/${name}`));
		expect(
			defaultConfigPath("/p", has("braid.config.ts", "braid.config.mts")),
		).toBe("/p/braid.config.ts");
		expect(defaultConfigPath("/p", has("braid.config.mts"))).toBe(
			"/p/braid.config.mts",
		);
		expect(defaultConfigPath("/p", has())).toBe("/p/braid.config.ts");
	});

	it("checks the real filesystem by default", () => {
		const dir = mkdtempSync(join(tmpdir(), "braid-default-config-"));
		try {
			writeFileSync(join(dir, "braid.config.mts"), "export default [];\n");
			expect(defaultConfigPath(dir)).toBe(join(dir, "braid.config.mts"));
			expect(parseArgs(["start"], dir).configPath).toBe(
				join(dir, "braid.config.mts"),
			);
			// An explicit --config is always used as given.
			expect(parseArgs(["start", "--config", "other.ts"], dir).configPath).toBe(
				join(dir, "other.ts"),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("applyNoWatch", () => {
	it("strips watch and beforeRestart from an affected process, leaving an unaffected one untouched", () => {
		const untouched = { name: "worker", command: "node" };
		const config = {
			processes: [
				{
					name: "api",
					command: "node",
					watch: ["src"],
					beforeRestart: { command: "echo" },
				},
				untouched,
			],
		};

		const result = applyNoWatch(config);

		expect(result.processes[0]).toEqual({ name: "api", command: "node" });
		expect(result.processes[1]).toBe(untouched);
	});

	it("strips a beforeRestart set without watch too (the case that would otherwise fail startup validation)", () => {
		const config = {
			processes: [
				{
					name: "codegen",
					command: "node",
					beforeRestart: { command: "echo" },
				},
			],
		};

		expect(applyNoWatch(config).processes[0]).toEqual({
			name: "codegen",
			command: "node",
		});
	});

	it("logs which process names were affected", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		applyNoWatch({
			processes: [{ name: "api", command: "node", watch: ["src"] }],
		});
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes(
					"--no-watch set; ignoring watch/beforeRestart for: api",
				),
			),
		).toBe(true);
		logSpy.mockRestore();
	});

	it("doesn't log anything when no process has watch or beforeRestart", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		applyNoWatch({ processes: [{ name: "solo", command: "node" }] });
		expect(logSpy).not.toHaveBeenCalled();
		logSpy.mockRestore();
	});
});

describe("runCli", () => {
	let tmpDir: string;
	let configPath: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "braid-cli-run-"));
		configPath = join(tmpDir, "braid.config.ts");
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		writeFileSync(
			configPath,
			`export default [{ name: "solo", command: "node", args: ["${fixture}"] }];\n`,
		);
	});

	afterEach(async () => {
		// Catches any daemon a failed test left running.
		await stopFromPidfile(join(tmpDir, DEFAULT_PIDFILE_PATH)).catch(() => {});
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("prints usage and returns 1 for an unknown command", async () => {
		const errorSpy = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const code = await runCli([], tmpDir);
		expect(code).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Usage"));
		errorSpy.mockRestore();
	});

	it("status and stop report nothing running when no pidfile exists", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(await runCli(["status"], tmpDir)).toBe(0);
		expect(await runCli(["stop"], tmpDir)).toBe(0);
		expect(logSpy).toHaveBeenCalledWith("Nothing running.");
		logSpy.mockRestore();
	});

	it("runs start, then status, then stop against the same pidfile end to end", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

		const startPromise = runCli(["start"], tmpDir);
		await waitFor(() => existsSync(pidfilePath));

		expect(await runCli(["status"], tmpDir)).toBe(0);
		expect(
			logSpy.mock.calls.some(
				(call) =>
					String(call[0]).includes("solo") &&
					String(call[0]).includes("running"),
			),
		).toBe(true);

		expect(await runCli(["stop"], tmpDir)).toBe(0);
		expect(await startPromise).toBe(0);
		expect(existsSync(pidfilePath)).toBe(false);

		logSpy.mockRestore();
	}, 10000);

	it("stops a daemon that doesn't confirm startup within startupTimeoutMs, instead of leaving it running", async () => {
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		const pluginFixture = join(
			FIXTURES,
			"plugins",
			"slow-register-plugin.js",
		).replace(/\\/g, "\\\\");
		writeFileSync(
			configPath,
			`export default { startupTimeoutMs: 1000, processes: [{ name: "solo", command: "node", args: ["${fixture}"] }], plugins: ["${pluginFixture}"] };\n`,
		);
		const errorSpy = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

		expect(await runCli(["start"], tmpDir)).toBe(1);
		const message = errorSpy.mock.calls
			.map((call) => String(call[0]))
			.find((line) => line.includes("did not confirm startup within 1000ms"));
		expect(message).toContain("stopped it");
		const daemonPid = Number(/pid (\d+)/.exec(message ?? "")?.[1]);
		const isAlive = (pid: number) => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		expect(isAlive(daemonPid)).toBe(false);
		// Past the point the slow register() would have finished: had the daemon been left running,
		// it would now fork the process and write a pidfile.
		await new Promise((resolve) => setTimeout(resolve, 2500));
		expect(existsSync(pidfilePath)).toBe(false);
		errorSpy.mockRestore();
	}, 10000);

	it("stops every process (rather than orphaning them) when the daemon hits an unhandled rejection", async () => {
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		const pluginFixture = join(
			FIXTURES,
			"plugins",
			"rejecting-plugin.js",
		).replace(/\\/g, "\\\\");
		writeFileSync(
			configPath,
			`export default { processes: [{ name: "solo", command: "node", args: ["${fixture}"] }], plugins: ["${pluginFixture}"] };\n`,
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
		const braidDir = dirname(pidfilePath);

		expect(await runCli(["start"], tmpDir)).toBe(0);
		const appLog = join(braidDir, "logs", "solo.log");
		await waitFor(
			() =>
				existsSync(appLog) && /started \d+/.test(readFileSync(appLog, "utf8")),
		);
		const appPid = Number(
			/started (\d+)/.exec(readFileSync(appLog, "utf8"))?.[1],
		);

		await waitFor(() => !existsSync(pidfilePath), { timeoutMs: 8000 });
		const isAlive = (pid: number) => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		await waitFor(() => !isAlive(appPid));
		expect(readFileSync(join(braidDir, "daemon.log"), "utf8")).toContain(
			"internal error, stopping all processes: Error: boom from a plugin",
		);
		logSpy.mockRestore();
	}, 15000);

	it("keeps the config out of every supervised process's environment, so no process can read another's env", async () => {
		const fixture = join(FIXTURES, "report-env.js").replace(/\\/g, "\\\\");
		writeFileSync(
			configPath,
			`export default [
				{ name: "a", command: "node", args: ["${fixture}", "B_SECRET"], env: { A_SECRET: "a-secret", BRAID_USER_SETTING: "kept" } },
				{ name: "b", command: "node", args: ["${fixture}", "A_SECRET"], env: { B_SECRET: "b-secret" } },
			];\n`,
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(await runCli(["start"], tmpDir)).toBe(0);
		const report = (name: string) => {
			const logPath = join(tmpDir, ".braid", "logs", `${name}.log`);
			if (!existsSync(logPath)) return undefined;
			const match = /env-report (.+)/.exec(readFileSync(logPath, "utf8"));
			return match ? JSON.parse(match[1] as string) : undefined;
		};
		await waitFor(() => report("a") !== undefined && report("b") !== undefined);

		// braid's own variables are gone; a user's own BRAID_* variable is passed through.
		expect(report("a")).toEqual({
			braid: ["BRAID_USER_SETTING"],
			sawOther: null,
		});
		expect(report("b")).toEqual({ braid: [], sawOther: null });
		expect(await runCli(["stop"], tmpDir)).toBe(0);
		logSpy.mockRestore();
	}, 15000);

	it("status --json prints one JSON array of the same objects the daemon reports, not the human-readable text", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

		// A daemonized `start` resolves only after its own startup summary has printed (it fetches
		// live status first) - awaited fully here (rather than just waiting for the pidfile to
		// exist) so that printing doesn't race with this test's own logSpy.mockClear() below.
		expect(await runCli(["start"], tmpDir)).toBe(0);

		logSpy.mockClear();
		expect(await runCli(["status", "--json"], tmpDir)).toBe(0);
		expect(logSpy).toHaveBeenCalledTimes(1);
		const printed = JSON.parse(logSpy.mock.calls[0][0] as string);
		expect(printed).toEqual([
			expect.objectContaining({
				name: "solo",
				alive: true,
				restartCount: 0,
			}),
		]);

		expect(await runCli(["stop"], tmpDir)).toBe(0);
		logSpy.mockRestore();
	}, 10000);

	it("status shows live cpu/mem once the daemon has sampled it", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

		const startPromise = runCli(["start"], tmpDir);
		await waitFor(() => existsSync(pidfilePath));

		// The first stats sample after a fresh start can lag a poll tick behind - retry status
		// until it shows up rather than asserting on the very first call. `waitFor` itself only
		// supports a sync predicate, so this polls by hand instead of misusing it with an async one.
		const deadline = Date.now() + 4000;
		let sawStats = false;
		while (Date.now() < deadline) {
			logSpy.mockClear();
			await runCli(["status"], tmpDir);
			sawStats = logSpy.mock.calls.some(
				(call) =>
					String(call[0]).includes("solo") &&
					String(call[0]).includes("cpu") &&
					String(call[0]).includes("mem"),
			);
			if (sawStats) break;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		expect(sawStats).toBe(true);

		await runCli(["stop"], tmpDir);
		await startPromise;
		logSpy.mockRestore();
	}, 10000);

	it("status shows a never-started (autoStart: false) process as 'not started', not 'stopped'", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		writeFileSync(
			configPath,
			`export default [
				{ name: "solo", command: "node", args: ["${fixture}"] },
				{ name: "extra", command: "node", args: ["${fixture}"], autoStart: false },
			];\n`,
		);

		const startPromise = runCli(["start"], tmpDir);
		await waitFor(() => existsSync(pidfilePath));

		expect(await runCli(["status"], tmpDir)).toBe(0);
		expect(
			logSpy.mock.calls.some(
				(call) =>
					String(call[0]).includes("extra") &&
					String(call[0]).includes("not started"),
			),
		).toBe(true);

		await runCli(["stop"], tmpDir);
		await startPromise;
		logSpy.mockRestore();
	}, 10000);

	it("status falls back to plain pidfile output (no cpu/mem) when the daemon can't be reached", async () => {
		// Same unreachable-daemon fixture as the stop/restart test below: a synthetic pidfile
		// pointing at a real (but otherwise unrelated) alive process, so findRunningPidfile
		// considers it "running", and a control port nothing listens on.
		const dummy = spawn(process.execPath, [
			"-e",
			"setInterval(() => {}, 1000)",
		]);
		await new Promise<void>((resolve) => dummy.once("spawn", () => resolve()));
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
		mkdirSync(dirname(pidfilePath), { recursive: true });
		writeFileSync(
			pidfilePath,
			JSON.stringify({
				managerPid: dummy.pid,
				startedAt: new Date().toISOString(),
				workers: [
					{ name: "solo", pid: dummy.pid, startedAt: new Date().toISOString() },
				],
				controlPort: 1,
				controlToken: "wrong",
			}),
		);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(await runCli(["status"], tmpDir)).toBe(0);
		expect(
			logSpy.mock.calls.some(
				(call) =>
					String(call[0]).includes("solo") &&
					String(call[0]).includes("running") &&
					!String(call[0]).includes("cpu"),
			),
		).toBe(true);
		logSpy.mockRestore();

		dummy.kill();
	}, 10000);

	it("ignores a stale pidfile whose pids now belong to unrelated processes, rather than stopping them", async () => {
		// The pids were reused (a reboot, a container restart): the live process holding them
		// started well after this pidfile was written, so it can't be what braid recorded.
		const unrelated = spawn(process.execPath, [
			"-e",
			"setInterval(() => {}, 1000)",
		]);
		await new Promise<void>((resolve) =>
			unrelated.once("spawn", () => resolve()),
		);
		const anHourAgo = new Date(Date.now() - 3600_000).toISOString();
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
		mkdirSync(dirname(pidfilePath), { recursive: true });
		writeFileSync(
			pidfilePath,
			JSON.stringify({
				managerPid: unrelated.pid,
				startedAt: anHourAgo,
				workers: [{ name: "solo", pid: unrelated.pid, startedAt: anHourAgo }],
				controlPort: 1,
				controlToken: "wrong",
			}),
		);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(await runCli(["stop", "solo"], tmpDir)).toBe(0);
		expect(logSpy).toHaveBeenCalledWith("Nothing running.");
		expect(await runCli(["stop"], tmpDir)).toBe(0);
		expect(unrelated.exitCode).toBeNull();
		expect(unrelated.signalCode).toBeNull();
		logSpy.mockRestore();
		unrelated.kill();
	}, 10000);

	it("refuses to start while another start is still booting (holding the start lock), without touching daemon.log", async () => {
		const braidDir = join(tmpDir, ".braid");
		mkdirSync(braidDir, { recursive: true });
		writeFileSync(join(braidDir, "daemon.log"), "the booting daemon's log\n");
		// A live holder: this very process, recorded as of now.
		writeFileSync(
			join(braidDir, "start.lock"),
			JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
		);
		const errorSpy = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);

		expect(await runCli(["start"], tmpDir)).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith(
			expect.stringContaining(`braid is already starting (pid ${process.pid})`),
		);
		expect(readFileSync(join(braidDir, "daemon.log"), "utf8")).toBe(
			"the booting daemon's log\n",
		);
		errorSpy.mockRestore();
	});

	it("refuses a second start while one is already running", async () => {
		const errorSpy = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

		const startPromise = runCli(["start"], tmpDir);
		await waitFor(() => existsSync(pidfilePath));

		expect(await runCli(["start"], tmpDir)).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith(
			expect.stringContaining("already running"),
		);

		await runCli(["stop"], tmpDir);
		await startPromise;
		errorSpy.mockRestore();
	}, 10000);

	it("stop <name> stops just that process, leaving the daemon and the other process running", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		writeFileSync(
			configPath,
			`export default [
				{ name: "one", command: "node", args: ["${fixture}"] },
				{ name: "two", command: "node", args: ["${fixture}"] },
			];\n`,
		);

		const startPromise = runCli(["start"], tmpDir);
		await waitFor(() => existsSync(pidfilePath));
		await waitFor(() => {
			const pidfile = JSON.parse(readFileSync(pidfilePath, "utf8"));
			return pidfile.workers.length === 2;
		});

		expect(await runCli(["stop", "one"], tmpDir)).toBe(0);
		expect(logSpy).toHaveBeenCalledWith("Stopped: one");

		expect(await runCli(["status"], tmpDir)).toBe(0);
		expect(
			logSpy.mock.calls.some(
				(call) =>
					String(call[0]).includes("one") &&
					String(call[0]).includes("stopped"),
			),
		).toBe(true);
		expect(
			logSpy.mock.calls.some(
				(call) =>
					String(call[0]).includes("two") &&
					String(call[0]).includes("running"),
			),
		).toBe(true);

		expect(await runCli(["stop"], tmpDir)).toBe(0);
		expect(await startPromise).toBe(0);
		logSpy.mockRestore();
	}, 10000);

	it("restart <name> gives a non-watched process a fresh pid", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

		const startPromise = runCli(["start"], tmpDir);
		await waitFor(() => existsSync(pidfilePath));
		const before = JSON.parse(readFileSync(pidfilePath, "utf8")).workers[0].pid;

		expect(await runCli(["restart", "solo"], tmpDir)).toBe(0);
		expect(logSpy).toHaveBeenCalledWith("Restarted: solo");
		const after = JSON.parse(readFileSync(pidfilePath, "utf8")).workers[0].pid;
		expect(after).not.toBe(before);

		expect(await runCli(["stop"], tmpDir)).toBe(0);
		expect(await startPromise).toBe(0);
		logSpy.mockRestore();
	}, 10000);

	it("start <name> starts one configured (autoStart: false) process inside an already-running daemon", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		writeFileSync(
			configPath,
			`export default [
				{ name: "solo", command: "node", args: ["${fixture}"] },
				{ name: "extra", command: "node", args: ["${fixture}"], autoStart: false },
			];\n`,
		);

		const startPromise = runCli(["start"], tmpDir);
		await waitFor(() => existsSync(pidfilePath));

		expect(await runCli(["start", "extra"], tmpDir)).toBe(0);
		expect(logSpy).toHaveBeenCalledWith("Started: extra");
		await waitFor(() => {
			const pidfile = JSON.parse(readFileSync(pidfilePath, "utf8"));
			return pidfile.workers.some(
				(worker: { name: string }) => worker.name === "extra",
			);
		});

		expect(await runCli(["stop"], tmpDir)).toBe(0);
		expect(await startPromise).toBe(0);
		logSpy.mockRestore();
	}, 10000);

	it("start <name> reports nothing running when no daemon is up at all", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(await runCli(["start", "solo"], tmpDir)).toBe(0);
		expect(logSpy).toHaveBeenCalledWith("Nothing running.");
		logSpy.mockRestore();
	});

	it("start <name> reports a clear error when the daemon can't be reached", async () => {
		const dummy = spawn(process.execPath, [
			"-e",
			"setInterval(() => {}, 1000)",
		]);
		await new Promise<void>((resolve) => dummy.once("spawn", () => resolve()));
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
		mkdirSync(dirname(pidfilePath), { recursive: true });
		writeFileSync(
			pidfilePath,
			JSON.stringify({
				managerPid: dummy.pid,
				startedAt: new Date().toISOString(),
				workers: [
					{ name: "solo", pid: dummy.pid, startedAt: new Date().toISOString() },
				],
				controlPort: 1,
				controlToken: "wrong",
			}),
		);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(await runCli(["start", "solo"], tmpDir)).toBe(1);
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("couldn't reach"),
			),
		).toBe(true);
		logSpy.mockRestore();

		dummy.kill();
	}, 10000);

	it("requires a name for restart and reports nothing running for stop/restart with no daemon up", async () => {
		const errorSpy = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		expect(await runCli(["restart"], tmpDir)).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Usage"));
		errorSpy.mockRestore();

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(await runCli(["stop", "solo"], tmpDir)).toBe(0);
		expect(await runCli(["restart", "solo"], tmpDir)).toBe(0);
		expect(logSpy).toHaveBeenCalledWith("Nothing running.");
		logSpy.mockRestore();
	});

	it("reports a clear error for stop <name>/restart <name> when the daemon can't be reached", async () => {
		// A synthetic pidfile pointing at a real (but otherwise unrelated) alive process, so
		// findRunningPidfile considers it "running", and a control port nothing listens on - this
		// simulates a daemon that crashed without cleaning up after itself.
		const dummy = spawn(process.execPath, [
			"-e",
			"setInterval(() => {}, 1000)",
		]);
		await new Promise<void>((resolve) => dummy.once("spawn", () => resolve()));
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
		mkdirSync(dirname(pidfilePath), { recursive: true });
		writeFileSync(
			pidfilePath,
			JSON.stringify({
				managerPid: dummy.pid,
				startedAt: new Date().toISOString(),
				workers: [
					{ name: "solo", pid: dummy.pid, startedAt: new Date().toISOString() },
				],
				controlPort: 1,
				controlToken: "wrong",
			}),
		);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(await runCli(["stop", "solo"], tmpDir)).toBe(1);
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("couldn't reach"),
			),
		).toBe(true);
		expect(await runCli(["restart", "solo"], tmpDir)).toBe(1);
		logSpy.mockRestore();

		dummy.kill();
	}, 10000);

	it("status falls back to plain pidfile output when the daemon responds, but with a non-ok status", async () => {
		// Distinct from the unreachable-daemon case above: here the daemon answers, just not with
		// 200 - fetchLiveStatus must treat that the same way (fall back), not throw.
		const dummy = spawn(process.execPath, [
			"-e",
			"setInterval(() => {}, 1000)",
		]);
		await new Promise<void>((resolve) => dummy.once("spawn", () => resolve()));
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
		mkdirSync(dirname(pidfilePath), { recursive: true });
		writeFileSync(
			pidfilePath,
			JSON.stringify({
				managerPid: dummy.pid,
				startedAt: new Date().toISOString(),
				workers: [
					{ name: "solo", pid: dummy.pid, startedAt: new Date().toISOString() },
				],
				controlPort: 12345,
				controlToken: "wrong",
			}),
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: false, status: 500, text: async () => "" })),
		);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(await runCli(["status"], tmpDir)).toBe(0);
		expect(
			logSpy.mock.calls.some(
				(call) =>
					String(call[0]).includes("solo") &&
					String(call[0]).includes("running") &&
					!String(call[0]).includes("cpu"),
			),
		).toBe(true);
		logSpy.mockRestore();
		vi.unstubAllGlobals();

		dummy.kill();
	});

	it("stop <name> reports a bare HTTP status when the daemon responds non-ok with an empty body", async () => {
		const dummy = spawn(process.execPath, [
			"-e",
			"setInterval(() => {}, 1000)",
		]);
		await new Promise<void>((resolve) => dummy.once("spawn", () => resolve()));
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
		mkdirSync(dirname(pidfilePath), { recursive: true });
		writeFileSync(
			pidfilePath,
			JSON.stringify({
				managerPid: dummy.pid,
				startedAt: new Date().toISOString(),
				workers: [
					{ name: "solo", pid: dummy.pid, startedAt: new Date().toISOString() },
				],
				controlPort: 12345,
				controlToken: "wrong",
			}),
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: false, status: 503, text: async () => "" })),
		);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(await runCli(["stop", "solo"], tmpDir)).toBe(1);
		expect(
			logSpy.mock.calls.some((call) => String(call[0]).includes("HTTP 503")),
		).toBe(true);
		logSpy.mockRestore();
		vi.unstubAllGlobals();

		dummy.kill();
	});

	it("stop <name> stringifies a non-Error value thrown by fetch itself", async () => {
		const dummy = spawn(process.execPath, [
			"-e",
			"setInterval(() => {}, 1000)",
		]);
		await new Promise<void>((resolve) => dummy.once("spawn", () => resolve()));
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
		mkdirSync(dirname(pidfilePath), { recursive: true });
		writeFileSync(
			pidfilePath,
			JSON.stringify({
				managerPid: dummy.pid,
				startedAt: new Date().toISOString(),
				workers: [
					{ name: "solo", pid: dummy.pid, startedAt: new Date().toISOString() },
				],
				controlPort: 12345,
				controlToken: "wrong",
			}),
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw "network exploded";
			}),
		);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(await runCli(["stop", "solo"], tmpDir)).toBe(1);
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("network exploded"),
			),
		).toBe(true);
		logSpy.mockRestore();
		vi.unstubAllGlobals();

		dummy.kill();
	});

	it("prints the daemon's pid and a per-process summary on a successful start, and leaves a daemon.log behind", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

		const code = await runCli(["start"], tmpDir);
		expect(code).toBe(0);
		expect(
			logSpy.mock.calls.some((call) => {
				const text = String(call[0]);
				return (
					text.includes("[braid]") &&
					/\d+ process(es)? running \(pid \d+\)/.test(text)
				);
			}),
		).toBe(true);
		expect(
			logSpy.mock.calls.some((call) => String(call[0]).includes("solo")),
		).toBe(true);
		expect(existsSync(join(tmpDir, ".braid", "daemon.log"))).toBe(true);

		await stopFromPidfile(pidfilePath);
		logSpy.mockRestore();
	}, 10000);

	it("includes a configured process's own url in the daemonized startup summary", async () => {
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		writeFileSync(
			configPath,
			`export default [{ name: "solo", command: "node", args: ["${fixture}"], url: "http://localhost:4000" }];\n`,
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

		expect(await runCli(["start"], tmpDir)).toBe(0);
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("http://localhost:4000"),
			),
		).toBe(true);

		await stopFromPidfile(pidfilePath);
		logSpy.mockRestore();
	}, 10000);

	it("includes a configured process's own url in the foreground startup summary", async () => {
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		writeFileSync(
			configPath,
			`export default [{ name: "solo", command: "node", args: ["${fixture}"], url: "http://localhost:4000" }];\n`,
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

		const startPromise = runCli(["start", "--foreground"], tmpDir);
		await waitFor(() =>
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("http://localhost:4000"),
			),
		);

		expect(await runCli(["stop"], tmpDir)).toBe(0);
		expect(await startPromise).toBe(0);
		logSpy.mockRestore();
	}, 10000);

	it("relays a plugin's early ctx.log() line to this terminal when daemonized, after the summary table", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		const pluginFixture = join(FIXTURES, "plugins", "ok-plugin.js").replace(
			/\\/g,
			"\\\\",
		);
		writeFileSync(
			configPath,
			`export default { processes: [{ name: "solo", command: "node", args: ["${fixture}"] }], plugins: ["${pluginFixture}"] };\n`,
		);

		const code = await runCli(["start"], tmpDir);
		expect(code).toBe(0);

		// ok-plugin.js calls ctx.log("registered") synchronously in register(), well before the
		// "ready" handshake - this proves it reaches the CLI's own terminal, not just daemon.log,
		// and that it arrives before (not instead of) the normal "started" confirmation.
		const relayedIndex = logSpy.mock.calls.findIndex((call) => {
			const text = String(call[0]);
			return text.includes("[plugin:ok]") && text.includes("registered");
		});
		const summaryIndex = logSpy.mock.calls.findIndex((call) =>
			/\d+ process(es)? running \(pid \d+\)/.test(String(call[0])),
		);
		expect(relayedIndex).toBeGreaterThanOrEqual(0);
		expect(summaryIndex).toBeGreaterThanOrEqual(0);
		// The relay arrives over IPC well before "ready" (see DaemonHandshakeMessage's own doc
		// comment) - buffered and flushed only after the summary table, not printed as it arrives,
		// so it doesn't appear before there's a table to put it after.
		expect(relayedIndex).toBeGreaterThan(summaryIndex);

		await stopFromPidfile(pidfilePath);
		logSpy.mockRestore();
	}, 10000);

	it("runs start --foreground attached to this process, streaming logs, and exits cleanly on stop", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const stdoutSpy = vi
			.spyOn(process.stdout, "write")
			.mockImplementation(() => true);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

		const startPromise = runCli(["start", "--foreground"], tmpDir);
		await waitFor(() => existsSync(pidfilePath));

		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("running in foreground"),
			),
		).toBe(true);
		await waitFor(() =>
			stdoutSpy.mock.calls.some((call) =>
				Buffer.from(call[0]).toString().includes("started"),
			),
		);

		expect(await runCli(["stop"], tmpDir)).toBe(0);
		expect(await startPromise).toBe(0);
		expect(existsSync(pidfilePath)).toBe(false);

		stdoutSpy.mockRestore();
		logSpy.mockRestore();
	}, 10000);

	it("honors a config-level foreground:true default without needing the flag", async () => {
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		writeFileSync(
			configPath,
			`export default { processes: [{ name: "solo", command: "node", args: ["${fixture}"] }], foreground: true };\n`,
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

		const startPromise = runCli(["start"], tmpDir);
		await waitFor(() => existsSync(pidfilePath));
		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes("running in foreground"),
			),
		).toBe(true);

		expect(await runCli(["stop"], tmpDir)).toBe(0);
		expect(await startPromise).toBe(0);
		logSpy.mockRestore();
	}, 10000);

	it("--daemon overrides a config-level foreground:true default", async () => {
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		writeFileSync(
			configPath,
			`export default { processes: [{ name: "solo", command: "node", args: ["${fixture}"] }], foreground: true };\n`,
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

		const code = await runCli(["start", "--daemon"], tmpDir);
		expect(code).toBe(0);
		expect(
			logSpy.mock.calls.some((call) => {
				const text = String(call[0]);
				return (
					text.includes("[braid]") &&
					/\d+ process(es)? running \(pid \d+\)/.test(text)
				);
			}),
		).toBe(true);

		await stopFromPidfile(pidfilePath);
		logSpy.mockRestore();
	}, 10000);

	it("--no-watch lets a watch+beforeRestart config start (rather than tripping the 'beforeRestart needs watch' check once watch is stripped)", async () => {
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		const watchFile = join(tmpDir, "watch.trigger");
		writeFileSync(watchFile, "0");
		writeFileSync(
			configPath,
			`export default [{ name: "solo", command: "node", args: ["${fixture}"], watch: ["${watchFile.replace(/\\/g, "\\\\")}"], ext: "trigger", beforeRestart: { command: "node", args: ["-e", "process.exit(0)"] } }];\n`,
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

		const startPromise = runCli(
			["start", "--foreground", "--no-watch"],
			tmpDir,
		);
		await waitFor(() => existsSync(pidfilePath));

		expect(
			logSpy.mock.calls.some((call) =>
				String(call[0]).includes(
					"--no-watch set; ignoring watch/beforeRestart for: solo",
				),
			),
		).toBe(true);

		expect(await runCli(["stop"], tmpDir)).toBe(0);
		expect(await startPromise).toBe(0);
		logSpy.mockRestore();
	}, 10000);

	it("--no-watch prevents a watch-triggered restart that would otherwise happen", async () => {
		const fixture = join(FIXTURES, "keep-alive.js").replace(/\\/g, "\\\\");
		const watchFile = join(tmpDir, "watch.trigger");
		writeFileSync(watchFile, "0");
		writeFileSync(
			configPath,
			`export default [{ name: "solo", command: "node", args: ["${fixture}"], watch: ["${watchFile.replace(/\\/g, "\\\\")}"], ext: "trigger" }];\n`,
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

		const startPromise = runCli(
			["start", "--foreground", "--no-watch"],
			tmpDir,
		);
		await waitFor(() => existsSync(pidfilePath));
		const pidBefore = JSON.parse(readFileSync(pidfilePath, "utf8")).workers[0]
			.pid;

		// A real watcher takes a moment to attach after start; give one a fair chance to prove it
		// isn't there, the same 800ms settle window manager.spec.ts's own triggerWatchedRestart uses.
		await new Promise((resolve) => setTimeout(resolve, 800));
		writeFileSync(watchFile, String(Date.now()));
		await new Promise((resolve) => setTimeout(resolve, 500));

		const pidAfter = JSON.parse(readFileSync(pidfilePath, "utf8")).workers[0]
			.pid;
		expect(pidAfter).toBe(pidBefore);

		expect(await runCli(["stop"], tmpDir)).toBe(0);
		expect(await startPromise).toBe(0);
		logSpy.mockRestore();
	}, 10000);

	it("exits a real --foreground process promptly on SIGINT, not after SHUTDOWN_EVENT_TIMEOUT_MS", async () => {
		// runCli("start", "--foreground") in-process (as the other foreground tests do) can't catch
		// this: the bug was a dangling setTimeout that only blocks a *standalone* process's own
		// natural exit, invisible when runManager just runs alongside a busy test-runner event
		// loop. This forks cli.ts as a real separate process, the same way `start` forks daemon.ts.
		const child = fork(
			siblingModulePath(import.meta.url, "cli"),
			["start", "--foreground"],
			{
				cwd: tmpDir,
				execArgv: sourceExecArgv(import.meta.url),
				stdio: ["ignore", "pipe", "pipe", "ipc"],
			},
		);
		try {
			const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
			await waitFor(() => existsSync(pidfilePath));
			// runManager writes the pidfile, then calls onReady, then registers its own SIGINT
			// handler - all synchronous, but "pidfile exists" is observable from this separate
			// process a hair before "handler registered" is guaranteed to be true. Same class of
			// gap triggerWatchedRestart settles for elsewhere in this suite.
			await new Promise((resolve) => setTimeout(resolve, 100));

			const triggeredAt = Date.now();
			child.kill("SIGINT");
			const [code, signal] = await new Promise<
				[number | null, NodeJS.Signals | null]
			>((resolve) => child.once("exit", (c, s) => resolve([c, s])));
			const elapsedMs = Date.now() - triggeredAt;

			expect(signal).toBeNull();
			expect(code).toBe(0);
			// The bug this guards made this take ~SHUTDOWN_EVENT_TIMEOUT_MS (2000ms); a real exit
			// lands in well under 100ms. Generous margin for slow CI without masking a regression.
			expect(elapsedMs).toBeLessThan(1000);
		} finally {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
		}
	}, 10000);

	it("surfaces a useful error, including the daemon.log tail, when the daemon fails to start", async () => {
		const errorSpy = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		// A directory at the pidfile's path makes writeFileSync throw inside the daemon.
		mkdirSync(join(tmpDir, ".braid", "run.json"), { recursive: true });

		const code = await runCli(["start"], tmpDir);
		expect(code).toBe(1);
		expect(
			errorSpy.mock.calls.some((call) => String(call[0]).includes("[braid]")),
		).toBe(true);
		const daemonLog = readFileSync(
			join(tmpDir, ".braid", "daemon.log"),
			"utf8",
		);
		expect(daemonLog).toContain("daemon failed to start");

		errorSpy.mockRestore();
	}, 10000);

	describe("logs", () => {
		it("reports nothing running when no daemon is running", async () => {
			const logSpy = vi
				.spyOn(console, "log")
				.mockImplementation(() => undefined);
			expect(await runCli(["logs"], tmpDir)).toBe(0);
			expect(logSpy).toHaveBeenCalledWith("Nothing running.");
			logSpy.mockRestore();
		});

		it("streams a running process's log, honors --lines and a name filter", async () => {
			const writeSpy = vi
				.spyOn(process.stdout, "write")
				.mockImplementation(() => true);
			const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

			expect(await runCli(["start"], tmpDir)).toBe(0);
			const logPath = join(tmpDir, ".braid", "logs", "solo.log");
			await waitFor(
				() => existsSync(logPath) && readFileSync(logPath, "utf8").length > 0,
			);

			expect(await runCli(["logs", "solo"], tmpDir)).toBe(0);
			expect(
				writeSpy.mock.calls.some((call) =>
					Buffer.from(call[0]).toString().includes("[solo]"),
				),
			).toBe(true);

			expect(await runCli(["logs", "solo", "--lines", "1"], tmpDir)).toBe(0);

			// A bare `braid logs`, no name at all: interleaves every process's own log.
			writeSpy.mockClear();
			expect(await runCli(["logs"], tmpDir)).toBe(0);
			expect(
				writeSpy.mock.calls.some((call) =>
					Buffer.from(call[0]).toString().includes("[solo]"),
				),
			).toBe(true);

			// An unconfigured name 404s cleanly rather than streaming anything.
			writeSpy.mockClear();
			expect(await runCli(["logs", "nonexistent"], tmpDir)).toBe(1);

			await stopFromPidfile(pidfilePath);
			writeSpy.mockRestore();
		}, 10000);

		it("logs --json streams ndjson lines instead of the raw prefixed text", async () => {
			const writeSpy = vi
				.spyOn(process.stdout, "write")
				.mockImplementation(() => true);
			const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

			expect(await runCli(["start"], tmpDir)).toBe(0);
			const logPath = join(tmpDir, ".braid", "logs", "solo.log");
			await waitFor(
				() => existsSync(logPath) && readFileSync(logPath, "utf8").length > 0,
			);

			expect(await runCli(["logs", "solo", "--json"], tmpDir)).toBe(0);
			const written = writeSpy.mock.calls
				.map((call) => Buffer.from(call[0]).toString())
				.join("");
			const parsed = written
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(parsed.length).toBeGreaterThan(0);
			for (const line of parsed) {
				expect(line).toEqual({
					name: "solo",
					text: expect.any(String),
					seq: expect.any(Number),
				});
				// The whole point: no ANSI escape bytes left in a JSON field a script would parse -
				// already covered directly in logger.spec.ts, checked here too since this is the actual
				// CLI flag a user/script would run. Built from a code
				// point, not a literal \x1b, since biome's noControlCharactersInRegex rule (correctly)
				// disallows a raw control character inside a regex literal.
				expect(line.text.includes(String.fromCharCode(0x1b))).toBe(false);
			}

			await stopFromPidfile(pidfilePath);
			writeSpy.mockRestore();
		}, 10000);

		it("returns quietly when the control server's response has no body to stream", async () => {
			const dummy = spawn(process.execPath, [
				"-e",
				"setInterval(() => {}, 1000)",
			]);
			await new Promise<void>((resolve) =>
				dummy.once("spawn", () => resolve()),
			);
			const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
			mkdirSync(dirname(pidfilePath), { recursive: true });
			writeFileSync(
				pidfilePath,
				JSON.stringify({
					managerPid: dummy.pid,
					startedAt: new Date().toISOString(),
					workers: [
						{
							name: "solo",
							pid: dummy.pid,
							startedAt: new Date().toISOString(),
						},
					],
					controlPort: 12345,
					controlToken: "wrong",
				}),
			);
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => ({ ok: true, status: 200, body: null })),
			);

			expect(await runCli(["logs", "solo"], tmpDir)).toBe(0);

			vi.unstubAllGlobals();
			dummy.kill();
		});

		it("reports a daemon it can't reach and exits 1, instead of silently reporting success", async () => {
			const dummy = spawn(process.execPath, [
				"-e",
				"setInterval(() => {}, 1000)",
			]);
			await new Promise<void>((resolve) =>
				dummy.once("spawn", () => resolve()),
			);
			const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);
			mkdirSync(dirname(pidfilePath), { recursive: true });
			writeFileSync(
				pidfilePath,
				JSON.stringify({
					managerPid: dummy.pid,
					startedAt: new Date().toISOString(),
					workers: [
						{
							name: "solo",
							pid: dummy.pid,
							startedAt: new Date().toISOString(),
						},
					],
					controlPort: 12345,
					controlToken: "wrong",
				}),
			);
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => {
					throw new TypeError("fetch failed");
				}),
			);

			const errorSpy = vi
				.spyOn(console, "error")
				.mockImplementation(() => undefined);
			try {
				expect(await runCli(["logs", "solo"], tmpDir)).toBe(1);
				expect(errorSpy).toHaveBeenCalledWith(
					expect.stringContaining(
						"couldn't reach the running daemon's control server (it may have crashed) - fetch failed",
					),
				);
			} finally {
				errorSpy.mockRestore();
				vi.unstubAllGlobals();
				dummy.kill();
			}
		});

		it.each([
			"SIGINT",
			"SIGTERM",
		] as const)("exits cleanly on %s during --follow, instead of dying from the raw signal", async (signal) => {
			const writeSpy = vi
				.spyOn(process.stdout, "write")
				.mockImplementation(() => true);
			const pidfilePath = join(tmpDir, DEFAULT_PIDFILE_PATH);

			expect(await runCli(["start"], tmpDir)).toBe(0);
			const logsPromise = runCli(["logs", "solo", "--follow"], tmpDir);
			await new Promise((resolve) => setTimeout(resolve, 200));
			// process.emit, not process.kill: triggers the listener without signaling the whole test runner.
			process.emit(signal);

			expect(await logsPromise).toBe(0);

			await stopFromPidfile(pidfilePath);
			writeSpy.mockRestore();
		}, 10000);
	});
});

// The commands' own output, with a stand-in for the daemon client - what the daemon says is
// daemon-client.spec.ts's business.
describe("runCli, with a stand-in daemon client", () => {
	let tmpDir: string;
	let logged: string[];
	let errors: string[];

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "braid-cli-fake-"));
		logged = [];
		errors = [];
		vi.spyOn(console, "log").mockImplementation((line) => {
			logged.push(String(line));
		});
		vi.spyOn(console, "error").mockImplementation((line) => {
			errors.push(String(line));
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function client(overrides: Partial<DaemonClient> = {}) {
		const calls: unknown[][] = [];
		const fake: DaemonClient = {
			running: true,
			status: async () => [],
			act: async (...args) => {
				calls.push(["act", ...args]);
				return { ok: true, message: "ok" };
			},
			streamLogs: async (...args) => {
				calls.push(["streamLogs", args[0]]);
				return { ok: true };
			},
			stop: async () => [],
			...overrides,
		};
		return { connect: () => fake, calls };
	}

	it("prints one line per process for status: running, starting, stopped and never started", async () => {
		const { connect } = client({
			status: async () => [
				{
					name: "api",
					pid: 10,
					appPid: 11,
					alive: true,
					startedAt: new Date().toISOString(),
					cpu: 2.5,
					memory: 3 * 1024 * 1024,
					restartCount: 1,
					ports: [3000, 9229],
					ready: true,
				},
				{
					name: "web",
					pid: 30,
					alive: true,
					ready: false,
					startedAt: new Date().toISOString(),
				},
				{ name: "worker", pid: 20, alive: false },
				{ name: "cron", pid: undefined, alive: false },
			],
		});
		expect(await runCli(["status"], tmpDir, { connect })).toBe(0);
		expect(logged).toEqual([
			"● api  pid 11  running  cpu 2.5%  mem 3.0 MB  restarts 1  up 0s  ports 3000, 9229",
			"◐ web  pid 30  starting  up 0s",
			"○ worker  pid 20  stopped",
			"○ cron  not started",
		]);
	});

	it("prints status as JSON with --json, and says when nothing is running", async () => {
		const rows = [{ name: "api", pid: 10, alive: true }];
		expect(
			await runCli(["status", "--json"], tmpDir, {
				connect: client({ status: async () => rows }).connect,
			}),
		).toBe(0);
		expect(JSON.parse(logged[0])).toEqual(rows);

		await runCli(["status"], tmpDir, { connect: client().connect });
		expect(logged.at(-1)).toBe("Nothing running.");
	});

	it.each([
		["start", "Started: api"],
		["stop", "Stopped: api"],
		["restart", "Restarted: api"],
	])("reports %s <name> going through", async (action, line) => {
		const { connect, calls } = client();
		expect(await runCli([action, "api"], tmpDir, { connect })).toBe(0);
		expect(calls).toEqual([["act", action, "api"]]);
		expect(logged).toEqual([line]);
	});

	it("passes on the daemon's own reason, and exits 1, when an action fails", async () => {
		const { connect } = client({
			act: async () => ({ ok: false, message: "unknown process" }),
		});
		expect(await runCli(["restart", "nope"], tmpDir, { connect })).toBe(1);
		expect(logged).toEqual([expect.stringContaining("unknown process")]);
	});

	it("says nothing is running for a per-process action, or logs, with no run", async () => {
		const { connect, calls } = client({ running: false });
		for (const argv of [
			["start", "api"],
			["stop", "api"],
			["restart", "api"],
			["logs"],
		]) {
			expect(await runCli(argv, tmpDir, { connect })).toBe(0);
		}
		expect(logged).toEqual(Array(4).fill("Nothing running."));
		expect(calls).toEqual([]);
	});

	it("says it's stopping, then which processes it stopped", async () => {
		const { connect } = client({ stop: async () => ["api", "web"] });
		expect(await runCli(["stop"], tmpDir, { connect })).toBe(0);
		expect(logged).toEqual(["Stopping...", "Stopped: api, web"]);
	});

	it("asks for the logs requested, and reports a refusal with exit 1", async () => {
		const { connect, calls } = client();
		expect(
			await runCli(
				["logs", "api", "--follow", "--lines", "5", "--json"],
				tmpDir,
				{
					connect,
				},
			),
		).toBe(0);
		expect(calls).toEqual([
			["streamLogs", { name: "api", follow: true, lines: 5, json: true }],
		]);

		const refusing = client({
			streamLogs: async () => ({
				ok: false,
				reason: "refused",
				message: "404 Unknown process",
			}),
		});
		expect(await runCli(["logs", "nope"], tmpDir, refusing)).toBe(1);
		expect(errors).toEqual([expect.stringContaining("404 Unknown process")]);
	});

	it("counts a process whose readyPattern hasn't matched as starting in the startup summary", async () => {
		writeFileSync(
			join(tmpDir, "braid.config.ts"),
			`export default [
	{ name: "api", command: "node", args: ["-e", "setTimeout(() => {}, 300)"] },
	{ name: "web", command: "node", args: ["-e", "setTimeout(() => {}, 300)"], readyPattern: "never printed" },
];\n`,
		);
		const { connect } = client({ running: false });
		expect(await runCli(["start", "--foreground"], tmpDir, { connect })).toBe(
			0,
		);
		expect(logged[0]).toMatch(/1 running, 1 starting \(pid \d+\)$/);
		expect(logged[1]).toMatch(/^ {2}● api {2}pid \d+$/);
		expect(logged[2]).toMatch(/^ {2}◐ web {2}pid \d+$/);
	}, 15000);

	it("reports a refused follow in the foreground, but stays quiet when the daemon has just gone", async () => {
		writeFileSync(
			join(tmpDir, "braid.config.ts"),
			`export default [{ name: "once", command: "node", args: ["-e", "0"] }];\n`,
		);
		const refusing = client({
			streamLogs: async () => ({
				ok: false,
				reason: "refused",
				message: "401 Unauthorized",
			}),
		});
		expect(await runCli(["start", "--foreground"], tmpDir, refusing)).toBe(0);
		expect(errors).toEqual([expect.stringContaining("logs: 401 Unauthorized")]);

		errors = [];
		const gone = client({
			streamLogs: async () => ({
				ok: false,
				reason: "unreachable",
				message: "couldn't reach",
			}),
		});
		expect(await runCli(["start", "--foreground"], tmpDir, gone)).toBe(0);
		expect(errors).toEqual([]);
	}, 15000);
});
