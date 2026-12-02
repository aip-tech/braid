import { describe, expect, it } from "vitest";
import { DEFAULT_LOG_MAX_SIZE_BYTES, defineConfig } from "./config.js";

describe("defineConfig", () => {
	it("returns the config exactly as given - defaults are filled in when braid loads it", () => {
		const config = { processes: [{ name: "api", command: "node" }] };
		expect(defineConfig(config)).toBe(config);
	});

	it("still exports the log size default for configs that refer to it", () => {
		expect(DEFAULT_LOG_MAX_SIZE_BYTES).toBe(5 * 1024 * 1024);
	});
});
