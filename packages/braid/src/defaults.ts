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
/** How long to keep waiting for an exit after SIGKILL before giving up on ever seeing one - a lost
 *  exit event must not hang a stop (or every later restart) forever. */
export const SIGKILL_EXIT_WAIT_MS = 2000;
export const DEFAULT_READY_TIMEOUT_MS = 10_000;
