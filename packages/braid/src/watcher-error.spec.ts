import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { resolveConfig } from "./resolve-config.js";

// chokidar's own errors (EACCES, EMFILE) are hard to provoke for real on every platform; a fake
// watcher shows they reach onError instead of being thrown from an EventEmitter with no listener.
vi.mock("chokidar", () => ({
	watch: vi.fn(() =>
		Object.assign(new EventEmitter(), { close: vi.fn(async () => {}) }),
	),
}));

import { watch as watchFiles } from "chokidar";
import { watchProcess } from "./watcher.js";

describe("watchProcess errors", () => {
	it("hands chokidar's errors to onError rather than throwing them", () => {
		const errors: Error[] = [];
		watchProcess(
			resolveConfig([{ name: "api", command: "node", watch: ["src"] }], "test")
				.processes[0],
			"/project",
			() => {},
			(error) => errors.push(error),
		);
		const watcher = vi.mocked(watchFiles).mock.results[0]
			?.value as EventEmitter;
		const error = new Error("EACCES: permission denied");
		expect(() => watcher.emit("error", error)).not.toThrow();
		expect(errors).toEqual([error]);
	});
});
