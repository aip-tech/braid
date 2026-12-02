import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import treeKill from "tree-kill";
import { childEnv } from "./child-env.js";
import {
	DEFAULT_HOOK_RETRIES,
	DEFAULT_HOOK_RETRY_DELAY_MS,
	DEFAULT_STOP_TIMEOUT_MS,
} from "./defaults.js";
import { linePrefixer } from "./prefix.js";
import type { RestartHook } from "./types.js";

export type HookOutputSink = (
	name: string,
	stream: "stdout" | "stderr",
	line: string,
) => void;

export type HookRunOptions = {
	/** The process the hook belongs to: its output is prefixed and logged under this name. */
	name: string;
	color?: string;
	/** The directory `hook.cwd` is joined onto (or used as-is when the hook sets none). */
	cwd: string;
	/** The base environment - braid's internal variables are stripped from it. */
	env: NodeJS.ProcessEnv;
	/** Aborting kills a running hook (SIGTERM, then SIGKILL) and skips any remaining retries. */
	signal?: AbortSignal;
};

export type HookRunner = {
	/** Runs `hook` with retries; resolves true on a zero exit, false once retries run out or the
	 *  run is aborted. An aborted run resolves only once its hook process has actually exited. */
	run(hook: RestartHook, options: HookRunOptions): Promise<boolean>;
};

export function createHookRunner({
	emitOutput,
	timestamps = false,
	killTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
}: {
	emitOutput: HookOutputSink;
	timestamps?: boolean;
	/** How long an aborted hook gets after SIGTERM before SIGKILL. */
	killTimeoutMs?: number;
}): HookRunner {
	function runOnce(
		hook: RestartHook,
		options: HookRunOptions,
	): Promise<boolean> {
		return new Promise((resolve) => {
			const prefixer = (stream: "stdout" | "stderr") =>
				linePrefixer(
					(line) => emitOutput(options.name, stream, line),
					options.name,
					options.color,
					timestamps,
				);
			const stdout = prefixer("stdout");
			const stderr = prefixer("stderr");
			const child = spawn(hook.command, hook.args ?? [], {
				cwd: hook.cwd ? join(options.cwd, hook.cwd) : options.cwd,
				env: childEnv(options.env),
			});
			child.stdout?.on("data", (chunk: Buffer) => stdout.write(chunk));
			child.stderr?.on("data", (chunk: Buffer) => stderr.write(chunk));

			let settled = false;
			let killTimer: NodeJS.Timeout | undefined;
			const onAbort = () => abortChild(child);
			const settle = (ok: boolean) => {
				// istanbul ignore if -- Node may follow a spawn 'error' with an 'exit' (or not), so
				// whichever arrives first is the only one that counts; which one comes second isn't
				// something a test can choose.
				if (settled) return;
				settled = true;
				clearTimeout(killTimer);
				options.signal?.removeEventListener("abort", onAbort);
				stdout.flush();
				stderr.flush();
				resolve(ok);
			};
			function abortChild(target: ChildProcess) {
				// istanbul ignore if -- spawn() only omits a pid when it fails outright, which
				// reports through 'error' (settling this run) before an abort can matter.
				if (typeof target.pid !== "number") return;
				const pid = target.pid;
				treeKill(pid, "SIGTERM");
				killTimer = setTimeout(() => treeKill(pid, "SIGKILL"), killTimeoutMs);
			}
			child.on("exit", (code) => settle(code === 0));
			child.on("error", () => settle(false));
			options.signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	function wait(ms: number, signal?: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			const onAbort = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			}, ms);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	return {
		async run(hook, options) {
			const retries = hook.retries ?? DEFAULT_HOOK_RETRIES;
			const retryDelayMs = hook.retryDelayMs ?? DEFAULT_HOOK_RETRY_DELAY_MS;
			for (let attempt = 0; attempt <= retries; attempt++) {
				if (options.signal?.aborted) return false;
				if (await runOnce(hook, options)) return !options.signal?.aborted;
				if (attempt < retries) await wait(retryDelayMs, options.signal);
			}
			return false;
		},
	};
}
