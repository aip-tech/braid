import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

/** A command run as part of a restart, retried on non-zero exit since a dependency it needs (an API server, a workspace package's build) may still be catching up. */
export type RestartHook = {
	command: string;
	args?: string[];
	cwd?: string;
	/** @default 5 */
	retries?: number;
	/** Delay between retries, in ms. @default 1000 */
	retryDelayMs?: number;
};

export type ProcessConfig = {
	/** Unique name used for log prefixes, the pidfile, and status output. */
	name: string;
	/** Command to run, e.g. "pnpm". */
	command: string;
	args?: string[];
	/** Working directory, resolved relative to wherever the CLI was invoked. Defaults to that same directory. */
	cwd?: string;
	/** Extra environment variables merged over process.env for this process only. */
	env?: Record<string, string>;
	/** ANSI color name used for this process's log prefix (see COLOR_CODES in prefix.ts). */
	color?: string;
	/**
	 * How long to wait after sending SIGTERM (to this process's whole tree) before escalating to
	 * SIGKILL - e.g. for a process that traps SIGTERM for its own cleanup but occasionally hangs,
	 * or a wrapper script that doesn't forward the signal to its own children. Applies to every
	 * stop of this process: a manual `stop`/`restart`, a `dependsOn` cascade, and daemon shutdown.
	 * @default 5000
	 */
	stopTimeoutMs?: number;
	/** Paths to watch for changes; when set, braid restarts the process on a matching change. */
	watch?: string[];
	/**
	 * File extensions to watch, comma-separated. Only used when `watch` is set.
	 * @default "ts,js,json"
	 */
	ext?: string;
	/**
	 * Paths to exclude from `watch` - e.g. a generated-code directory inside an otherwise-watched
	 * folder. Resolved relative to `cwd` the same way `watch` entries are. Each entry excludes
	 * itself and everything under it, so a directory excludes its whole subtree; a glob is also
	 * accepted (passed straight through to the underlying watcher). Only used when `watch` is set.
	 */
	exclude?: string[];
	/**
	 * A regex (as a string, passed to `new RegExp()`) matched against each line of this process's
	 * own stdout/stderr after each restart - the line as the app printed it, without braid's
	 * `[name]` prefix, timestamp or colors, and never braid's own `braid: ...` notices. Until it matches (or `readyTimeoutMs` elapses), `onRestart`
	 * and any dependents' `dependsOn` cascades are held off - e.g. an API's own
	 * `"Server listening"` log line, so a client's codegen hook doesn't run against a server that's
	 * merely been re-spawned but hasn't finished its own startup yet. Without this, both are held
	 * off only until the new process has been (re)spawned (a fresh spawn is otherwise
	 * indistinguishable from "ready"), and a `run`/`onRestart` hook's own retry is the only thing
	 * bridging the remaining gap.
	 */
	readyPattern?: string;
	/** How long to wait for `readyPattern` before giving up and proceeding anyway. @default 10000 */
	readyTimeoutMs?: number;
	/**
	 * Restart this process automatically when it exits with a non-zero code, instead of stopping
	 * the whole stack the way an unhandled crash does by default. Retried with exponential backoff
	 * (see `restartDelayMs`) up to `maxRestarts` attempts before falling back to that same
	 * stop-everything behavior. A crash-triggered restart is otherwise indistinguishable from a
	 * `watch`-triggered one: `onRestart` runs and `dependsOn` dependents cascade exactly the same
	 * way, once per attempt.
	 * @default false
	 */
	autoRestart?: boolean;
	/**
	 * Auto-restart (see `autoRestart`) this process up to this many times in a row; if it keeps
	 * crashing past that, fall back to stopping the whole stack instead. The count resets once the
	 * process stays up for `minUptimeMs`. Only used when `autoRestart` is set.
	 * @default 10
	 */
	maxRestarts?: number;
	/**
	 * Base delay before an `autoRestart` attempt; each consecutive failure doubles it, capped at
	 * 10 seconds, in ms. Only used when `autoRestart` is set.
	 * @default 1000
	 */
	restartDelayMs?: number;
	/**
	 * How long an `autoRestart`ed process must stay up to count as recovered, resetting the
	 * consecutive-restart counter used by `maxRestarts` - so an occasional crash after hours of
	 * uptime doesn't count against a real crash loop. Only used when `autoRestart` is set.
	 * @default 1000
	 */
	minUptimeMs?: number;
	/**
	 * Whether this process forks when `braid start` boots the whole stack. Set `false` for a
	 * process you only want running on demand (a cron-style job, say) - it's still fully
	 * configured (visible in `status`/the dashboard as "not started"), just never spawned
	 * automatically. Start it later with `braid start <name>`, the dashboard's Start button, or
	 * `PluginContext.startProcess()`. Cannot be combined with a non-empty `dependsOn` (a
	 * dependency's restart would force-start it early) or be named as a `startAfter` target of
	 * another process (that dependent would never see it become ready) - both rejected at
	 * startup. Can itself declare `startAfter`: doing so delays its *manual* first start until
	 * those processes are ready, exactly like it would delay an automatic first start.
	 * @default true
	 */
	autoStart?: boolean;
	/**
	 * Restart this process whenever any of these other configured processes restarts (a
	 * `watch`-triggered restart, or one cascaded from its own `dependsOn`). Referencing an
	 * unknown process name, or a chain that loops back on itself, is rejected at startup.
	 */
	dependsOn?: {
		/** Names of other processes in this same config; any of their restarts triggers this one. */
		processes: string[];
		/** Command run after a dependency restarts and before this process restarts. */
		run?: RestartHook;
	};
	/**
	 * Wait for these other configured processes to be ready before forking this one for the first
	 * time - e.g. a client that talks to an API on boot shouldn't fork until that API is actually
	 * up, not just started. "Ready" means the named process's own `readyPattern` has matched (or
	 * its `readyTimeoutMs` elapsed - same best-effort semantics `readyPattern` already has for
	 * restarts), or simply that it has been forked if it sets no `readyPattern`. Note this means a
	 * process named here newly has its own `readyPattern` evaluated at its initial spawn too, not
	 * just on restart, but only because something depends on it this way - `readyPattern` is still
	 * restart-only for any process nothing depends on via `startAfter`. Only affects each process's
	 * very first spawn - later watch-triggered/`dependsOn`/manual restarts are unaffected. Distinct
	 * from `dependsOn`: that restarts a process when a dependency restarts, this only delays an
	 * initial start. Referencing an unknown process, itself, or a chain that loops back on itself
	 * is rejected at startup.
	 */
	startAfter?: {
		/** Names of other processes in this same config; this one won't spawn until all are ready. */
		processes: string[];
	};
	/**
	 * Run a command after this process itself restarts (a `watch`-triggered restart) - e.g.
	 * rebuilding a shared workspace package other processes read from without themselves needing
	 * to restart. Dependents (via `dependsOn`) aren't notified of this restart until the hook
	 * succeeds, and not at all if it never does.
	 */
	onRestart?: RestartHook;
	/**
	 * Run a command once this process's own watched files change, after the old process is
	 * confirmed dead and before a fresh one starts - e.g. regenerating something the new process
	 * needs on disk before it boots. Requires `watch`. Retried like `onRestart`/`dependsOn.run`;
	 * if it keeps failing, the process is left stopped and the watcher stays active, so the next
	 * matching file change retries the whole cycle rather than requiring a manual restart.
	 */
	beforeRestart?: RestartHook;
	/**
	 * Purely informational - shown in the startup summary and status output as
	 * `http://<host>:<port>`. braid never verifies the process is actually listening here.
	 */
	url?: string;
};

export type PidfileWorker = {
	name: string;
	pid: number;
	startedAt: string;
	/** Exact process identity, recorded where cheaply available (Linux) - see process-identity.ts. */
	startId?: string;
};

export type Pidfile = {
	managerPid: number;
	startedAt: string;
	workers: PidfileWorker[];
	/** Loopback port of the always-on local control server (see control-server.ts). */
	controlPort: number;
	/** Per-run bearer token the control server requires on every request. */
	controlToken: string;
	/** The manager's own exact process identity (Linux), like `PidfileWorker.startId`. */
	managerStartId?: string;
	/** The longest an orderly shutdown of this stack can legitimately take - how long `braid stop`
	 *  waits before resorting to SIGKILL. Absent in a pidfile written by braid <0.10. */
	shutdownTimeoutMs?: number;
};

/** A `plugins` entry: a package name/path, or a [name, options] tuple. */
export type PluginConfigEntry = string | [string, Record<string, unknown>];

/** The object form a config file can default-export. A bare `ProcessConfig[]` also works. */
export type BraidConfig = {
	processes: ProcessConfig[];
	plugins?: PluginConfigEntry[];
	/** Per-process log file settings. */
	logs?: {
		/** @default ".braid/logs" (a "logs" directory next to the pidfile) */
		dir?: string;
		/** Size-based rotation backstop, in bytes. @default 5242880 (5MB) */
		maxSizeBytes?: number;
		/**
		 * Prepend a `HH:MM:SS.mmm` timestamp to every log line, in both the log files/API and the
		 * `[name]` prefix shown in the terminal during `braid start` - they're the same bytes, see
		 * `prefix.ts`'s `renderLine`, so there's no way to enable one without the other.
		 * @default false
		 */
		timestamps?: boolean;
	};
	/**
	 * Run `start` attached to the terminal instead of forking a background daemon. Overridable per
	 * invocation with `--foreground`/`--daemon`. @default false
	 */
	foreground?: boolean;
	/**
	 * How often to sample every running app's CPU/memory (its whole process tree), surfaced through
	 * `PluginContext.getProcesses()`/`GET /api/status`/`braid status`. Lower values react faster
	 * but poll more often; a persistently CPU-heavy `ps`/`/proc` read isn't likely at typical
	 * process counts, but this is here to tune if it ever matters. @default 2000
	 */
	statsPollIntervalMs?: number;
	/**
	 * How long `braid start` waits for the background daemon to confirm it started (every plugin
	 * registered, the control server listening, every process forked) before giving up and stopping
	 * it. Raise this if a plugin's `register()` or a cold TypeScript compile is legitimately slow.
	 * Ignored with `--foreground`. @default 5000
	 */
	startupTimeoutMs?: number;
};

/** Lifecycle events plugins can subscribe to via PluginContext.on(). */
export type PluginLifecycleEvent =
	/** A new run of a process has started; `pid` is its worker's. */
	| { type: "processStart"; name: string; pid: number }
	| {
			/** A run of a process has ended - every run, planned or not. `code`/`signal` are its app's
			 *  own; both are null-or-signal for a worker that died without reporting. */
			type: "processExit";
			name: string;
			code: number | null;
			signal: NodeJS.Signals | null;
	  }
	| { type: "processCrash"; name: string; code: number | null }
	| {
			/** A process has begun restarting, whatever triggered it (a manual restart, a `dependsOn`
			 *  cascade, a file change, or autoRestart after its backoff). Its old app's `processExit`
			 *  and new app's `processStart` follow. */
			type: "processRestart";
			name: string;
	  }
	| {
			/**
			 * One line of a process's log, without its newline: its app's output (`source: "app"`),
			 * one of its hooks' (`"hook"`), or one of braid's own messages about it (`"braid"`).
			 * `text` is exactly what was printed, the app's own colors included - no `[name]` tag or
			 * timestamp. `at` is when braid received it, in milliseconds since the epoch.
			 */
			type: "processLine";
			name: string;
			stream: "stdout" | "stderr";
			source: "app" | "hook" | "braid";
			text: string;
			at: number;
	  }
	| {
			/**
			 * One line of a process's log, rendered the way braid shows it: `[name]` tag, optional
			 * timestamp, trailing newline. Fires straight after the matching `processLine`.
			 * @deprecated Use `processLine`, which carries the line's text and source separately.
			 * `processOutput` will be removed in braid 0.12.
			 */
			type: "processOutput";
			name: string;
			stream: "stdout" | "stderr";
			chunk: Buffer;
	  }
	| { type: "daemonShutdown" }
	| {
			/** Every process has stopped and its last output has been delivered - fires after
			 *  `daemonShutdown`, just before the control server closes. */
			type: "daemonStopped";
	  }
	| {
			/**
			 * Fires once, after the control server is listening and every core/external plugin has
			 * finished register()'ing - the earliest point a plugin can know its own reachable
			 * port/token, e.g. to log a browser-openable URL for content it served via
			 * `registerStatic`.
			 */
			type: "controlServerReady";
			port: number;
			token: string;
	  };

/** Result of `PluginContext.stopProcess`/`restartProcess`/`startProcess`: "unknown" means the name
 * isn't configured, or (for `stopProcess`) isn't currently running; "busy" means the process is
 * already being stopped, or the stack is shutting down. */
export type ProcessActionResult = "ok" | "unknown" | "busy";

/** Everything the daemon needs from the CLI's loaded config to run the stack. */
export type DaemonInput = Pick<
	BraidConfig,
	"processes" | "plugins" | "logs" | "statsPollIntervalMs"
> & {
	configPath?: string;
	pidfilePath: string;
};

/**
 * The CLI's first message to a freshly forked daemon: its input, sent over IPC rather than in an
 * environment variable, which every process the daemon spawns would inherit (and which `ps eww`
 * shows) - it carries every process's own `env`, secrets included. The distinctive `type` keeps
 * it apart from anything else that might share the channel.
 */
export type DaemonInputMessage = {
	type: "braid-daemon-input";
	input: DaemonInput;
};

/** Sent from the daemon entrypoint back to the CLI over IPC once startup succeeds or fails. */
export type DaemonHandshakeMessage =
	| { type: "ready" }
	| { type: "error"; message: string }
	| {
			/**
			 * A plugin's own ctx.log() line, relayed to the CLI's terminal in addition to
			 * daemon.log - only reaches the CLI if sent before "ready"/"error", since the CLI
			 * disconnects the IPC channel right after receiving either of those. In practice
			 * (today, at least) that means only a plugin's `controlServerReady` handler, e.g.
			 * `@aip-tech/braid-plugin-ui` announcing its open-this-URL line.
			 */
			type: "log";
			message: string;
	  };

export type RouteHandler = (
	req: IncomingMessage,
	res: ServerResponse,
) => void | Promise<void>;

export type UpgradeHandler = (
	req: IncomingMessage,
	socket: Duplex,
	head: Buffer,
) => void;

/** The capability surface handed to a plugin's register(). One instance per plugin. */
export type PluginContext = {
	/** Registers an HTTP route on the shared control server. Throws if method+path is already taken. */
	registerRoute(method: string, path: string, handler: RouteHandler): void;
	/** Serves files under `dir` for any request path starting with `prefix`. Throws if `prefix` is already taken. */
	registerStatic(prefix: string, dir: string): void;
	/** Handles a raw HTTP Upgrade request (e.g. a future WebSocket) whose path matches exactly. */
	registerUpgrade(path: string, handler: UpgradeHandler): void;
	on<T extends PluginLifecycleEvent["type"]>(
		type: T,
		handler: (
			event: Extract<PluginLifecycleEvent, { type: T }>,
		) => void | Promise<void>,
	): void;
	getProcesses(): Array<{
		name: string;
		/** braid's own wrapper process for this entry - the pid `braid stop` and the pidfile track. */
		pid: number | undefined;
		/** The app itself (the configured `command`), while it's running. Absent until its first
		 *  spawn is reported, while it's stopped, and when talking to braid <0.10. */
		appPid?: number;
		alive: boolean;
		/** Whether it's running and has said it's ready: its `readyPattern` has matched since it last
		 *  started, or it has none. False while it's starting, and when it isn't running. */
		ready: boolean;
		/** Absent for a configured process that has never been forked yet (`autoStart: false`, not yet started). */
		startedAt?: string;
		/** Percent of one CPU core used by the app and every process it started, sampled every
		 *  `statsPollIntervalMs`. Absent until two samples have been taken, and while stopped. */
		cpu?: number;
		/** Memory in bytes for the app and every process it started: physical footprint on macOS,
		 *  RSS elsewhere. Absent until the first sample, while stopped, and on Windows. */
		memory?: number;
		/** Total completed restarts (watch-triggered, `autoRestart`, manual, or `dependsOn`-cascaded)
		 *  since this daemon started - 0, not absent, for a process that hasn't restarted. */
		restartCount: number;
		/** The TCP ports the app and every process it started are listening on, sorted. Refreshed
		 *  every few stats polls and shortly after each start; absent until first looked up, while
		 *  stopped, on Windows, and if the lookup can't run (no `lsof` on macOS). */
		ports?: number[];
		/** This process's own `ProcessConfig.url`, if it set one. Purely informational. */
		url?: string;
	}>;
	/**
	 * Stops one named process. Available to any plugin, not just core - a plugin can stop/restart
	 * any configured process, not only ones it registered itself, the same trust level as any other
	 * capability in `node_modules` gets, but worth knowing before wiring it up to something you
	 * didn't write. A stop wins over a restart in progress, cancelling it and any hook it's running.
	 * Resolves "unknown" if `name` isn't configured or isn't currently running, "busy" if the stack
	 * is shutting down, "ok" once fully stopped.
	 */
	stopProcess(name: string): Promise<ProcessActionResult>;
	/**
	 * Stops and respawns one named process, then runs its `onRestart` hook (if any) and cascades to
	 * `dependsOn` dependents exactly as a watch-triggered restart would. Can take a while to resolve
	 * if `onRestart` keeps retrying (bounded by its own `retries`/`retryDelayMs`). A restart requested
	 * while one is already in progress is folded into it. Resolves "unknown" if `name` isn't
	 * configured, "busy" if it's being stopped or the stack is shutting down, "ok" once the process
	 * has come to rest (running, or stopped by a failing hook or a stop).
	 */
	restartProcess(name: string): Promise<ProcessActionResult>;
	/**
	 * Starts a configured process that isn't currently running - the "not started" counterpart to
	 * `restartProcess`. Idempotent: returns "ok" as a no-op if `name` is already alive, rather than
	 * killing and respawning it the way `restartProcess` would. Resolves "unknown" if `name` isn't
	 * configured, "ok" once the start has been kicked off (which, for a process with its own
	 * `startAfter`, may still be waiting on a dependency in the background - this doesn't block on
	 * that, matching how a `braid start` of the whole stack never blocks on `startAfter` either).
	 */
	startProcess(name: string): Promise<ProcessActionResult>;
	/** Writes a line to stderr, prefixed with this plugin's name. */
	log(message: string): void;
	/**
	 * Stops every process and shuts the daemon down, the same orderly way `braid stop` does (it's
	 * what `braid stop` itself calls, via `POST /api/shutdown`). Returns immediately; the shutdown
	 * runs in the background. A no-op if called during `register()`, before the daemon is up.
	 */
	shutdown(): void;
};

/** The contract every plugin implements, core or external. */
export type BraidPlugin = {
	name: string;
	register(
		ctx: PluginContext,
		options?: Record<string, unknown>,
	): void | Promise<void>;
};
