import { describe, expect, it } from "vitest";
import { resolveConfig } from "./resolve-config.js";

const SOURCE = "/project/braid.config.ts";

/** Resolves `processes` as a whole config. */
function resolve(processes: unknown[], rest: Record<string, unknown> = {}) {
	return resolveConfig({ processes, ...rest }, SOURCE);
}

const p = (name: string, fields: Record<string, unknown> = {}) => ({
	name,
	command: "node",
	...fields,
});

describe("resolveConfig: the config's shape", () => {
	it("accepts a bare array of processes, or a { processes } object", () => {
		expect(resolveConfig([p("api")], SOURCE).processes).toHaveLength(1);
		expect(
			resolveConfig({ processes: [p("api")] }, SOURCE).processes,
		).toHaveLength(1);
	});

	it.each([
		[undefined],
		[null],
		["a string"],
		[[]],
		[{}],
		[{ processes: [] }],
		[{ processes: "api" }],
	])("rejects %j as a config", (input) => {
		expect(() => resolveConfig(input, SOURCE)).toThrow(
			`braid config at ${SOURCE} must default-export a non-empty array or a { processes } object`,
		);
	});

	it.each([
		[{ plugins: "ui" }, '"plugins" must be an array'],
		[
			{ plugins: [3] },
			'"plugins[0]" must be a module name, or [name, options]',
		],
		[
			{ plugins: [["ui", "x"]] },
			'"plugins[0]" must be a module name, or [name, options]',
		],
		[{ logs: "x" }, '"logs" must be an object'],
		[{ logs: { dir: 1 } }, '"logs.dir" must be a string'],
		[
			{ logs: { maxSizeBytes: 0 } },
			'"logs.maxSizeBytes" must be a number above 0',
		],
		[
			{ logs: { timestamps: "yes" } },
			'"logs.timestamps" must be true or false',
		],
		[{ foreground: 1 }, '"foreground" must be true or false'],
		[
			{ statsPollIntervalMs: -1 },
			'"statsPollIntervalMs" must be a number above 0',
		],
		[
			{ startupTimeoutMs: Number.NaN },
			'"startupTimeoutMs" must be a number above 0',
		],
	])("rejects a bad top-level field: %j", (fields, message) => {
		expect(() => resolve([p("api")], fields)).toThrow(
			`braid config at ${SOURCE}: ${message}`,
		);
	});

	it("accepts plugin entries as names, [name], or [name, options]", () => {
		const plugins = ["ui", ["ui1"], ["ui2", { path: "/x/" }]];
		expect(resolve([p("api")], { plugins }).plugins).toEqual(plugins);
	});
});

describe("resolveConfig: each process's fields", () => {
	it.each([
		[3, "processes[0] must be an object"],
		[{ command: "node" }, 'processes[0] is missing a "name" string'],
		[{ name: "", command: "node" }, 'processes[0] is missing a "name" string'],
		[{ name: "api" }, 'process "api" is missing a "command" string'],
	])("rejects %j", (entry, message) => {
		expect(() => resolve([entry])).toThrow(
			`braid config at ${SOURCE}: ${message}`,
		);
	});

	it.each([
		["args", ["a", 1], "must be an array of strings"],
		["args", "a", "must be an array of strings"],
		["cwd", 1, "must be a string"],
		["env", { A: 1 }, "must be an object of strings"],
		["env", ["A"], "must be an object of strings"],
		["color", 1, "must be a string"],
		["stopTimeoutMs", "5000", "must be a number of 0 or more"],
		["stopTimeoutMs", -1, "must be a number of 0 or more"],
		["watch", "src", "must be an array of strings"],
		["ext", ["ts"], "must be a string"],
		["exclude", "dist", "must be an array of strings"],
		["readyPattern", /ready/, "must be a string"],
		[
			"readyTimeoutMs",
			Number.POSITIVE_INFINITY,
			"must be a number of 0 or more",
		],
		["autoRestart", "true", "must be true or false"],
		["maxRestarts", 1.5, "must be a whole number of 0 or more"],
		["maxRestarts", -1, "must be a whole number of 0 or more"],
		["restartDelayMs", null, "must be a number of 0 or more"],
		["minUptimeMs", "1s", "must be a number of 0 or more"],
		["autoStart", 0, "must be true or false"],
		["url", 3000, "must be a string"],
		["dependsOn", ["api"], "must be an object"],
		["dependsOn", {}, "must be an array of strings"],
		["startAfter", { processes: "db" }, "must be an array of strings"],
		["startAfter", {}, "must be an array of strings"],
		["onRestart", "node x", "must be an object"],
	])("rejects %s: %j", (field, value, problem) => {
		const shown =
			field === "dependsOn" && !Array.isArray(value)
				? "dependsOn.processes"
				: field === "startAfter"
					? "startAfter.processes"
					: field;
		expect(() => resolve([p("api", { [field]: value })])).toThrow(
			`braid config at ${SOURCE}: process "api": "${shown}" ${problem}`,
		);
	});

	it.each([
		[
			"onRestart",
			{ args: [] },
			'"onRestart.command" must be a non-empty string',
		],
		[
			"onRestart",
			{ command: "x", args: "y" },
			'"onRestart.args" must be an array of strings',
		],
		["onRestart", { command: "x", cwd: 1 }, '"onRestart.cwd" must be a string'],
		[
			"onRestart",
			{ command: "x", retries: -1 },
			'"onRestart.retries" must be a whole number of 0 or more',
		],
		[
			"onRestart",
			{ command: "x", retryDelayMs: "1s" },
			'"onRestart.retryDelayMs" must be a number of 0 or more',
		],
		[
			"dependsOn",
			{ processes: [], run: { command: "" } },
			'"dependsOn.run.command" must be a non-empty string',
		],
	])("rejects a bad hook: %s %j", (field, value, message) => {
		expect(() =>
			resolve([p("api", { [field]: value, watch: ["src"] }), p("db")]),
		).toThrow(`braid config at ${SOURCE}: process "api": ${message}`);
	});

	it("leaves fields it doesn't know alone", () => {
		expect(
			resolve([p("api", { myTool: { x: 1 } })]).processes[0],
		).toMatchObject({
			myTool: { x: 1 },
		});
	});
});

describe("resolveConfig: defaults", () => {
	it("fills in every default a process doesn't set", () => {
		const [api] = resolve([p("api")]).processes;
		expect(api).toEqual({
			name: "api",
			command: "node",
			stopTimeoutMs: 5000,
			readyTimeoutMs: 10_000,
			autoRestart: false,
			maxRestarts: 10,
			restartDelayMs: 1000,
			minUptimeMs: 1000,
			autoStart: true,
			ext: "ts,js,json",
		});
	});

	it("keeps what a process does set, including zeros", () => {
		const [api] = resolve([
			p("api", {
				stopTimeoutMs: 0,
				maxRestarts: 0,
				autoRestart: true,
				autoStart: false,
				ext: "py",
			}),
		]).processes;
		expect(api).toMatchObject({
			stopTimeoutMs: 0,
			maxRestarts: 0,
			autoRestart: true,
			autoStart: false,
			ext: "py",
		});
	});

	it("fills in each hook's retries and delay", () => {
		const [api] = resolve([
			p("api", {
				watch: ["src"],
				beforeRestart: { command: "a" },
				onRestart: { command: "b", retries: 0 },
				dependsOn: {
					processes: ["db"],
					run: { command: "c", retryDelayMs: 5 },
				},
			}),
			p("db"),
		]).processes;
		expect(api.beforeRestart).toEqual({
			command: "a",
			retries: 5,
			retryDelayMs: 1000,
		});
		expect(api.onRestart).toEqual({
			command: "b",
			retries: 0,
			retryDelayMs: 1000,
		});
		expect(api.dependsOn).toEqual({
			processes: ["db"],
			run: { command: "c", retries: 5, retryDelayMs: 5 },
		});
	});

	it("fills in the config-wide defaults", () => {
		expect(resolve([p("api")])).toMatchObject({
			logs: { maxSizeBytes: 5 * 1024 * 1024, timestamps: false },
			foreground: false,
			statsPollIntervalMs: 2000,
			startupTimeoutMs: 5000,
		});
		expect(resolve([p("api")]).logs.dir).toBeUndefined();
	});

	it("gives the same result resolving a config it has already resolved", () => {
		const once = resolve([
			p("api"),
			p("web", { dependsOn: { processes: ["api"] } }),
		]);
		const twice = resolveConfig(once, SOURCE);
		expect(twice.processes).toEqual(once.processes);
		expect(twice.graph).toEqual(once.graph);
	});
});

describe("resolveConfig: names", () => {
	it("accepts ordinary names, including dots, dashes, spaces and unicode", () => {
		expect(() =>
			resolve(
				["web", "api.v2", "my-app", "my app", "a..b", "日本"].map((name) =>
					p(name),
				),
			),
		).not.toThrow();
	});

	it.each([
		["../etc", "contains a path separator"],
		["a/b", "contains a path separator"],
		["a\\b", "contains a path separator"],
		[".", "is a path segment"],
		["..", "is a path segment"],
		["*", 'is reserved ("*" means every process)'],
		["line\nbreak", "contains a control character"],
		["bell\u0007", "contains a control character"],
	])("rejects %j: %s", (name, reason) => {
		expect(() => resolve([p(name)])).toThrow(
			`braid: process name ${JSON.stringify(name)} ${reason}`,
		);
	});

	it("rejects two processes with the same name", () => {
		expect(() => resolve([p("worker"), p("worker")])).toThrow(
			/duplicate process name "worker"/,
		);
	});

	it("rejects an invalid readyPattern up front", () => {
		expect(() => resolve([p("api", { readyPattern: "(" })])).toThrow(
			/"api" has an invalid readyPattern "\("/,
		);
	});
});

describe("resolveConfig: dependsOn", () => {
	const on = (name: string, processes: string[]) =>
		p(name, { dependsOn: { processes } });

	it("accepts a chain, and several dependents of one process", () => {
		expect(() =>
			resolve([
				p("api"),
				on("client", ["api"]),
				on("widget", ["client"]),
				on("other", ["api"]),
			]),
		).not.toThrow();
	});

	it("rejects depending on itself, or on an unknown process", () => {
		expect(() => resolve([on("api", ["api"])])).toThrow(
			/"api" cannot depend on itself/,
		);
		expect(() => resolve([on("client", ["missing-api"])])).toThrow(
			/"client" depends on unknown process "missing-api"/,
		);
	});

	it("rejects a cycle, naming its path, even beside an unrelated process", () => {
		expect(() =>
			resolve([
				p("standalone"),
				on("a", ["b"]),
				on("b", ["c"]),
				on("c", ["a"]),
			]),
		).toThrow("braid: circular restart dependency: a -> b -> c -> a");
	});

	it("rejects autoStart: false together with dependsOn", () => {
		expect(() =>
			resolve([
				p("api"),
				p("client", { autoStart: false, dependsOn: { processes: ["api"] } }),
			]),
		).toThrow(/"client" has autoStart: false and also declares dependsOn/);
	});
});

describe("resolveConfig: startAfter", () => {
	const after = (name: string, processes: string[], fields = {}) =>
		p(name, { startAfter: { processes }, ...fields });

	it("accepts a chain, and a dependent with autoStart: false", () => {
		expect(() =>
			resolve([
				p("db"),
				after("api", ["db"]),
				after("web", ["api"], { autoStart: false }),
			]),
		).not.toThrow();
	});

	it("rejects starting after itself, or after an unknown process", () => {
		expect(() => resolve([after("api", ["api"])])).toThrow(
			/"api" cannot start after itself/,
		);
		expect(() => resolve([after("api", ["db"])])).toThrow(
			/"api" starts after unknown process "db"/,
		);
	});

	it("rejects a target with autoStart: false", () => {
		expect(() =>
			resolve([p("db", { autoStart: false }), after("api", ["db"])]),
		).toThrow(/"api" starts after "db", but "db" has autoStart: false/);
	});

	it("rejects a cycle, naming its path", () => {
		expect(() =>
			resolve([p("x"), after("a", ["b"]), after("b", ["a"])]),
		).toThrow("braid: circular startup dependency: a -> b -> a");
	});
});

describe("resolveConfig: beforeRestart", () => {
	it("rejects beforeRestart without watch paths, since nothing would ever run it", () => {
		expect(() =>
			resolve([p("api", { beforeRestart: { command: "x" } })]),
		).toThrow(
			'braid: process "api" sets "beforeRestart" but no "watch" paths - nothing would ever trigger it',
		);
		expect(() =>
			resolve([p("api", { beforeRestart: { command: "x" }, watch: [] })]),
		).toThrow(/sets "beforeRestart" but no "watch" paths/);
	});
});

describe("resolveConfig: the dependency graph", () => {
	it("works out who restarts with whom, and what starts when", () => {
		const { graph } = resolve([
			p("db"),
			p("api", {
				startAfter: { processes: ["db"] },
				dependsOn: { processes: ["db"] },
			}),
			p("web", { dependsOn: { processes: ["api"] } }),
			p("worker", { dependsOn: { processes: ["db"] } }),
			p("report", { autoStart: false }),
		]);
		expect(graph.dependents).toEqual(
			new Map([
				["db", ["api", "worker"]],
				["api", ["web"]],
			]),
		);
		expect(graph.startAfterTargets).toEqual(new Set(["db"]));
		expect(graph.immediate).toEqual(["web", "worker"]);
		expect(graph.ordered).toEqual(["db", "api"]);
	});
});
