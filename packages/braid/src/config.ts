import type { BraidConfig } from "./types.js";

export { DEFAULT_LOG_MAX_SIZE_BYTES } from "./defaults.js";

/**
 * Types a config file's default export, for editor completion and checking. It returns the config
 * unchanged: braid checks it and fills in its defaults when it loads it (see resolve-config.ts).
 */
export function defineConfig(config: BraidConfig): BraidConfig {
	return config;
}
