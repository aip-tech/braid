import {
	DEFAULT_EXT,
	DEFAULT_HOOK_RETRIES,
	DEFAULT_HOOK_RETRY_DELAY_MS,
	DEFAULT_LOG_MAX_SIZE_BYTES,
	DEFAULT_MAX_RESTARTS,
	DEFAULT_MIN_UPTIME_MS,
	DEFAULT_READY_TIMEOUT_MS,
	DEFAULT_RESTART_DELAY_MS,
	DEFAULT_STARTUP_TIMEOUT_MS,
	DEFAULT_STATS_POLL_INTERVAL_MS,
	DEFAULT_STOP_TIMEOUT_MS,
} from "./defaults.js";
import {
	validateAutoStart,
	validateDependsOn,
	validateProcessNames,
	validateReadyPattern,
	validateStartAfter,
	validateUniqueNames,
} from "./dependency-graph.js";
import type { PluginConfigEntry, ProcessConfig, RestartHook } from "./types.js";

/**
 * A config as braid runs it: every field checked, every default filled in, and the dependency
 * graph worked out - from whatever a config file exported (or a library caller passed
 * `runManager`). Resolving a resolved config gives the same result, so it's safe to do at every
 * boundary that takes one.
 */

export type ResolvedHook = RestartHook & {
	retries: number;
	retryDelayMs: number;
};

export type ResolvedProcess = Omit<
	ProcessConfig,
	"dependsOn" | "onRestart" | "beforeRestart"
> & {
	stopTimeoutMs: number;
	readyTimeoutMs: number;
	autoRestart: boolean;
	maxRestarts: number;
	restartDelayMs: number;
	minUptimeMs: number;
	autoStart: boolean;
	ext: string;
	dependsOn?: { processes: string[]; run?: ResolvedHook };
	onRestart?: ResolvedHook;
	beforeRestart?: ResolvedHook;
};

export type ConfigGraph = {
	/** For each process, the names of those that restart when it does (`dependsOn`). */
	dependents: Map<string, string[]>;
	/** Every process some other process `startAfter`s. */
	startAfterTargets: Set<string>;
	/** Started straight away at boot, in config order. */
	immediate: string[];
	/** Started at boot once what they `startAfter` is ready (or are waited on by such), in config
	 *  order. `autoStart: false` processes are in neither list. */
	ordered: string[];
};

export type ResolvedConfig = {
	processes: ResolvedProcess[];
	plugins?: PluginConfigEntry[];
	logs: { dir?: string; maxSizeBytes: number; timestamps: boolean };
	foreground: boolean;
	statsPollIntervalMs: number;
	startupTimeoutMs: number;
	graph: ConfigGraph;
};

type Fields = Record<string, unknown>;

function isObject(value: unknown): value is Fields {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Checks one field at a time, saying which one is wrong and where. */
function checker(source: string, where = "") {
	const fail = (message: string): never => {
		throw new Error(`braid config at ${source}: ${where}${message}`);
	};
	return {
		fail,
		string(fields: Fields, key: string, label = key) {
			if (fields[key] !== undefined && typeof fields[key] !== "string") {
				fail(`"${label}" must be a string`);
			}
		},
		strings(fields: Fields, key: string, label = key) {
			const value = fields[key];
			if (
				value !== undefined &&
				!(
					Array.isArray(value) &&
					value.every((item) => typeof item === "string")
				)
			) {
				fail(`"${label}" must be an array of strings`);
			}
		},
		boolean(fields: Fields, key: string, label = key) {
			if (fields[key] !== undefined && typeof fields[key] !== "boolean") {
				fail(`"${label}" must be true or false`);
			}
		},
		/** A finite number of at least 0 (`whole`: a whole number), or above 0 (`positive`). */
		number(
			fields: Fields,
			key: string,
			{ whole = false, positive = false, label = key } = {},
		) {
			const value = fields[key];
			if (value === undefined) return;
			const ok =
				typeof value === "number" &&
				Number.isFinite(value) &&
				(positive ? value > 0 : value >= 0) &&
				(!whole || Number.isInteger(value));
			if (!ok) {
				fail(
					`"${label}" must be ${
						positive
							? "a number above 0"
							: whole
								? "a whole number of 0 or more"
								: "a number of 0 or more"
					}`,
				);
			}
		},
		object(fields: Fields, key: string, label = key) {
			if (fields[key] !== undefined && !isObject(fields[key])) {
				fail(`"${label}" must be an object`);
			}
		},
	};
}

function resolveHook(
	hook: unknown,
	label: string,
	check: ReturnType<typeof checker>,
): ResolvedHook | undefined {
	if (hook === undefined) return undefined;
	if (!isObject(hook)) return check.fail(`"${label}" must be an object`);
	if (typeof hook.command !== "string" || hook.command.length === 0) {
		check.fail(`"${label}.command" must be a non-empty string`);
	}
	check.strings(hook, "args", `${label}.args`);
	check.string(hook, "cwd", `${label}.cwd`);
	check.number(hook, "retries", { whole: true, label: `${label}.retries` });
	check.number(hook, "retryDelayMs", { label: `${label}.retryDelayMs` });
	return {
		...(hook as RestartHook),
		retries: (hook.retries as number | undefined) ?? DEFAULT_HOOK_RETRIES,
		retryDelayMs:
			(hook.retryDelayMs as number | undefined) ?? DEFAULT_HOOK_RETRY_DELAY_MS,
	};
}

function resolveProcess(
	entry: unknown,
	index: number,
	source: string,
): ResolvedProcess {
	const top = checker(source);
	if (!isObject(entry))
		return top.fail(`processes[${index}] must be an object`);
	if (typeof entry.name !== "string" || entry.name.length === 0) {
		top.fail(`processes[${index}] is missing a "name" string`);
	}
	const name = entry.name as string;
	if (typeof entry.command !== "string" || entry.command.length === 0) {
		top.fail(`process "${name}" is missing a "command" string`);
	}
	const check = checker(source, `process "${name}": `);
	check.strings(entry, "args");
	check.string(entry, "cwd");
	if (
		entry.env !== undefined &&
		!(
			isObject(entry.env) &&
			Object.values(entry.env).every((value) => typeof value === "string")
		)
	) {
		check.fail(`"env" must be an object of strings`);
	}
	check.string(entry, "color");
	check.number(entry, "stopTimeoutMs");
	check.strings(entry, "watch");
	check.string(entry, "ext");
	check.strings(entry, "exclude");
	check.string(entry, "readyPattern");
	check.number(entry, "readyTimeoutMs");
	check.boolean(entry, "autoRestart");
	check.number(entry, "maxRestarts", { whole: true });
	check.number(entry, "restartDelayMs");
	check.number(entry, "minUptimeMs");
	check.boolean(entry, "autoStart");
	check.string(entry, "url");
	check.object(entry, "dependsOn");
	check.object(entry, "startAfter");

	let dependsOn: ResolvedProcess["dependsOn"];
	if (isObject(entry.dependsOn)) {
		if (entry.dependsOn.processes === undefined) {
			check.fail(`"dependsOn.processes" must be an array of strings`);
		}
		check.strings(entry.dependsOn, "processes", "dependsOn.processes");
		const run = resolveHook(entry.dependsOn.run, "dependsOn.run", check);
		dependsOn = {
			processes: entry.dependsOn.processes as string[],
			...(run ? { run } : {}),
		};
	}
	if (isObject(entry.startAfter)) {
		if (entry.startAfter.processes === undefined) {
			check.fail(`"startAfter.processes" must be an array of strings`);
		}
		check.strings(entry.startAfter, "processes", "startAfter.processes");
	}
	const onRestart = resolveHook(entry.onRestart, "onRestart", check);
	const beforeRestart = resolveHook(
		entry.beforeRestart,
		"beforeRestart",
		check,
	);

	const process = entry as ProcessConfig;
	return {
		...(entry as Omit<
			ProcessConfig,
			"dependsOn" | "onRestart" | "beforeRestart"
		>),
		stopTimeoutMs: process.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS,
		readyTimeoutMs: process.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
		autoRestart: process.autoRestart ?? false,
		maxRestarts: process.maxRestarts ?? DEFAULT_MAX_RESTARTS,
		restartDelayMs: process.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS,
		minUptimeMs: process.minUptimeMs ?? DEFAULT_MIN_UPTIME_MS,
		autoStart: process.autoStart ?? true,
		ext: process.ext ?? DEFAULT_EXT,
		...(dependsOn ? { dependsOn } : {}),
		...(onRestart ? { onRestart } : {}),
		...(beforeRestart ? { beforeRestart } : {}),
	};
}

function graphOf(processes: ResolvedProcess[]): ConfigGraph {
	const dependents = new Map<string, string[]>();
	for (const process of processes) {
		for (const dependency of process.dependsOn?.processes ?? []) {
			dependents.set(dependency, [
				...(dependents.get(dependency) ?? []),
				process.name,
			]);
		}
	}
	const startAfterTargets = new Set(
		processes.flatMap((process) => process.startAfter?.processes ?? []),
	);
	// Anything that waits on another, or is waited on, starts through the ordered path.
	const ordered = new Set(startAfterTargets);
	for (const process of processes) {
		if (process.startAfter?.processes.length) ordered.add(process.name);
	}
	const booting = processes.filter((process) => process.autoStart);
	return {
		dependents,
		startAfterTargets,
		immediate: booting
			.filter((process) => !ordered.has(process.name))
			.map((process) => process.name),
		ordered: booting
			.filter((process) => ordered.has(process.name))
			.map((process) => process.name),
	};
}

/** Checks `input` (a config file's default export, or the same shape) and resolves it - see this
 *  module's doc comment. Throws one error naming `source` and the first thing wrong. */
export function resolveConfig(input: unknown, source: string): ResolvedConfig {
	const shapeError = () =>
		new Error(
			`braid config at ${source} must default-export a non-empty array or a { processes } object`,
		);
	const fields: Fields = Array.isArray(input)
		? { processes: input }
		: isObject(input)
			? input
			: {};
	if (!Array.isArray(fields.processes) || fields.processes.length === 0) {
		throw shapeError();
	}
	const check = checker(source);
	if (fields.plugins !== undefined) {
		if (!Array.isArray(fields.plugins))
			check.fail(`"plugins" must be an array`);
		(fields.plugins as unknown[]).forEach((entry, index) => {
			const ok =
				typeof entry === "string" ||
				// [name] alone has always worked too: the plugin just gets no options.
				(Array.isArray(entry) &&
					typeof entry[0] === "string" &&
					(entry.length === 1 || (entry.length === 2 && isObject(entry[1]))));
			if (!ok) {
				check.fail(
					`"plugins[${index}]" must be a module name, or [name, options]`,
				);
			}
		});
	}
	check.object(fields, "logs");
	const logs = (fields.logs ?? {}) as Fields;
	check.string(logs, "dir", "logs.dir");
	check.number(logs, "maxSizeBytes", {
		positive: true,
		label: "logs.maxSizeBytes",
	});
	check.boolean(logs, "timestamps", "logs.timestamps");
	check.boolean(fields, "foreground");
	check.number(fields, "statsPollIntervalMs", { positive: true });
	check.number(fields, "startupTimeoutMs", { positive: true });

	const processes = fields.processes.map((entry, index) =>
		resolveProcess(entry, index, source),
	);
	validateProcessNames(processes as ProcessConfig[]);
	validateUniqueNames(processes as ProcessConfig[]);
	validateDependsOn(processes as ProcessConfig[]);
	validateStartAfter(processes as ProcessConfig[]);
	validateAutoStart(processes as ProcessConfig[]);
	validateReadyPattern(processes as ProcessConfig[]);
	for (const process of processes) {
		if (process.beforeRestart && !process.watch?.length) {
			throw new Error(
				`braid: process "${process.name}" sets "beforeRestart" but no "watch" paths - nothing would ever trigger it`,
			);
		}
	}

	return {
		processes,
		...(fields.plugins !== undefined
			? { plugins: fields.plugins as PluginConfigEntry[] }
			: {}),
		logs: {
			...(logs.dir !== undefined ? { dir: logs.dir as string } : {}),
			maxSizeBytes:
				(logs.maxSizeBytes as number | undefined) ?? DEFAULT_LOG_MAX_SIZE_BYTES,
			timestamps: (logs.timestamps as boolean | undefined) ?? false,
		},
		foreground: (fields.foreground as boolean | undefined) ?? false,
		statsPollIntervalMs:
			(fields.statsPollIntervalMs as number | undefined) ??
			DEFAULT_STATS_POLL_INTERVAL_MS,
		startupTimeoutMs:
			(fields.startupTimeoutMs as number | undefined) ??
			DEFAULT_STARTUP_TIMEOUT_MS,
		graph: graphOf(processes),
	};
}
