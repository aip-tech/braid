import { describe, expect, it } from "vitest";
import {
	APP_CLOSE_WAIT_MS,
	parseStatus,
	readWorkerSettings,
	SIGKILL_EXIT_WAIT_MS,
	workerEnv,
	workerStopTimeoutMs,
} from "./worker-protocol.js";

describe("workerStopTimeoutMs", () => {
	// The worker's slowest stop: SIGTERM, wait stopTimeoutMs, SIGKILL, wait SIGKILL_EXIT_WAIT_MS,
	// and if the app exits right at the end of that, wait APP_CLOSE_WAIT_MS for its pipes before
	// reporting. The daemon must not kill the worker before that report can arrive.
	it.each([
		undefined,
		0,
		300,
		5000,
		60_000,
	])("outlasts the worker's own slowest stop, with room for its report (stopTimeoutMs %s)", (stopTimeoutMs) => {
		const config = { name: "app", command: "node", stopTimeoutMs };
		const workerWorstCase =
			(stopTimeoutMs ?? 5000) + SIGKILL_EXIT_WAIT_MS + APP_CLOSE_WAIT_MS;
		expect(
			workerStopTimeoutMs(config) - workerWorstCase,
		).toBeGreaterThanOrEqual(1000);
	});
});

describe("the spawn handshake", () => {
	it("hands the worker its config and the timestamps setting", () => {
		const config = { name: "web", command: "node", args: ["server.js"] };
		expect(readWorkerSettings(workerEnv(config, true))).toEqual({
			config,
			timestamps: true,
		});
		expect(readWorkerSettings(workerEnv(config, false)).timestamps).toBe(false);
	});

	it("fails clearly in a worker started without a config", () => {
		expect(() => readWorkerSettings({})).toThrow(
			"braid worker started without BRAID_CONFIG",
		);
	});
});

describe("parseStatus", () => {
	it("reads the worker's own messages", () => {
		expect(
			parseStatus({ source: "braid-worker", type: "app", pid: 42 }),
		).toEqual({ type: "app", pid: 42 });
		expect(
			parseStatus({
				source: "braid-worker",
				type: "exit",
				code: 1,
				signal: null,
			}),
		).toEqual({ type: "exit", code: 1, signal: null });
	});

	it("ignores anything else on the channel", () => {
		expect(parseStatus({ type: "app", pid: 42 })).toBeUndefined();
		expect(parseStatus("hello")).toBeUndefined();
		expect(parseStatus(null)).toBeUndefined();
	});
});
