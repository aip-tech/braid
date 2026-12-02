import { resolve } from "node:path";
import { watch as watchFiles } from "chokidar";
import { DEFAULT_EXT, RESTART_DEBOUNCE_MS } from "./defaults.js";
import type { ProcessConfig } from "./types.js";

// Mirrors nodemon's own default ignore list (its `ignore-by-default` dependency) - deliberately
// not extended with dotfile exclusion, which nodemon does *not* do by default either, so a
// config watching a dotfile (.env, .eslintrc.js) keeps working.
const DEFAULT_IGNORED = [
	"**/.git/**",
	"**/.nyc_output/**",
	"**/.sass-cache/**",
	"**/bower_components/**",
	"**/coverage/**",
	"**/node_modules/**",
];

export type ProcessWatcher = {
	/** Resolves once the initial scan is done - changes before then may be missed. */
	ready: Promise<void>;
	/** Stops watching; a change still inside its debounce window is dropped. */
	close(): Promise<void>;
};

/**
 * Watches `config.watch` (resolved against `processCwd`, the process's own working directory) and
 * calls `onChange` once per burst of matching file changes. `onError` gets chokidar's own errors
 * (EACCES, EMFILE) - without a listener, an EventEmitter throws them, taking the daemon down.
 */
export function watchProcess(
	config: ProcessConfig,
	processCwd: string,
	onChange: () => void,
	onError: (error: Error) => void,
): ProcessWatcher {
	// resolve(), not join(), so an already-absolute watch entry isn't mangled. Only ever called for
	// a config that sets `watch`.
	const paths = (config.watch as string[]).map((path) =>
		resolve(processCwd, path),
	);
	const allowedExts = (config.ext ?? DEFAULT_EXT)
		.split(",")
		.map((ext) => ext.trim().toLowerCase());
	// Each entry excludes itself (matters if it's a file, or for the directory node chokidar tests
	// before deciding whether to recurse) and its whole subtree via the /** suffix - a plain glob
	// entry (already containing wildcards) just gets a second, harmlessly-unmatched pattern.
	const excluded = (config.exclude ?? []).flatMap((path) => {
		const resolved = resolve(processCwd, path);
		return [resolved, `${resolved}/**`];
	});
	const watcher = watchFiles(paths, {
		ignored: [...DEFAULT_IGNORED, ...excluded],
		ignoreInitial: true,
		// chokidar's own default (2000ms) is too slow for a prompt, reliable restart.
		awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 50 },
	});
	watcher.on("error", (error) => onError(error as Error));
	const ready = new Promise<void>((resolveReady) =>
		watcher.once("ready", () => resolveReady()),
	);

	let debounceTimer: NodeJS.Timeout | undefined;
	let closed = false;
	watcher.on("all", (_event, changedPath) => {
		const ext = changedPath.split(".").pop()?.toLowerCase();
		if (!ext || !allowedExts.includes(ext)) return;
		clearTimeout(debounceTimer);
		debounceTimer = setTimeout(() => {
			// istanbul ignore else -- close() clears this timer, so it can only fire while open; the
			// guard covers a callback already queued in the same tick close() ran.
			if (!closed) onChange();
		}, RESTART_DEBOUNCE_MS);
	});

	return {
		ready,
		async close() {
			closed = true;
			clearTimeout(debounceTimer);
			await watcher.close();
		},
	};
}
