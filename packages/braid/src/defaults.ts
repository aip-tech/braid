// Tuning constants shared by the daemon (slots, hooks, the worker channel) and the worker shim, in
// one place so the two sides can't drift apart. Exported so specs drive fake-timer tests off the
// same values instead of their own copies.

/** File extensions a `watch` config reacts to by default. */
export const DEFAULT_EXT = "ts,js,json";
/** Coalesces several files saved together into one restart. */
export const RESTART_DEBOUNCE_MS = 100;
export const DEFAULT_HOOK_RETRIES = 5;
export const DEFAULT_HOOK_RETRY_DELAY_MS = 1000;
/** How long a stop waits after SIGTERM before escalating to SIGKILL. */
export const DEFAULT_STOP_TIMEOUT_MS = 5000;
export const DEFAULT_MAX_RESTARTS = 10;
export const DEFAULT_RESTART_DELAY_MS = 1000;
export const DEFAULT_MIN_UPTIME_MS = 1000;
/** Ceiling on a single autoRestart backoff wait - a backstop against a pathological
 *  restartDelayMs producing multi-minute waits, not user-configurable. */
export const DEFAULT_MAX_RESTART_DELAY_MS = 10_000;
export const DEFAULT_READY_TIMEOUT_MS = 10_000;
/** Rotation backstop for each process's log, in bytes. */
export const DEFAULT_LOG_MAX_SIZE_BYTES = 5 * 1024 * 1024;
/** How often each app's cpu/memory is sampled - the dashboard's own poll cadence. */
export const DEFAULT_STATS_POLL_INTERVAL_MS = 2000;
/** How long `braid start` waits for the daemon to confirm it's up. */
export const DEFAULT_STARTUP_TIMEOUT_MS = 5000;
