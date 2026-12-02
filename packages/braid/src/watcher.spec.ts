import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveConfig } from "./resolve-config.js";
import type { ProcessConfig } from "./types.js";
import { type ProcessWatcher, watchProcess } from "./watcher.js";

// Long enough for chokidar's awaitWriteFinish (300ms) plus the debounce to settle on any machine.
const SETTLE_MS = 1200;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("watchProcess", () => {
	let dir: string;
	let watcher: ProcessWatcher | undefined;
	let changes: number;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "braid-watcher-"));
		mkdirSync(join(dir, "src"));
		mkdirSync(join(dir, "src", "generated"));
		mkdirSync(join(dir, "node_modules"));
		changes = 0;
	});

	afterEach(async () => {
		await watcher?.close();
		watcher = undefined;
		rmSync(dir, { recursive: true, force: true });
	});

	async function start(config: Partial<ProcessConfig>): Promise<void> {
		watcher = watchProcess(
			resolveConfig(
				[{ name: "api", command: "node", watch: ["src"], ...config }],
				"test",
			).processes[0],
			dir,
			() => {
				changes++;
			},
			() => {},
		);
		await watcher.ready;
	}

	it("reports a change to a watched file with a default extension", async () => {
		await start({});
		writeFileSync(join(dir, "src", "index.ts"), "x");
		await sleep(SETTLE_MS);
		expect(changes).toBe(1);
	});

	it("coalesces several files saved together into one change", async () => {
		await start({});
		writeFileSync(join(dir, "src", "a.ts"), "x");
		writeFileSync(join(dir, "src", "b.ts"), "x");
		writeFileSync(join(dir, "src", "c.json"), "x");
		await sleep(SETTLE_MS);
		expect(changes).toBe(1);
	});

	it("ignores files outside the configured extensions", async () => {
		await start({ ext: "py" });
		writeFileSync(join(dir, "src", "index.ts"), "x");
		await sleep(SETTLE_MS);
		expect(changes).toBe(0);
		writeFileSync(join(dir, "src", "main.py"), "x");
		await sleep(SETTLE_MS);
		expect(changes).toBe(1);
	});

	it("ignores node_modules by default and anything listed in exclude", async () => {
		await start({ watch: ["."], exclude: ["src/generated"] });
		writeFileSync(join(dir, "node_modules", "dep.js"), "x");
		writeFileSync(join(dir, "src", "generated", "types.ts"), "x");
		await sleep(SETTLE_MS);
		expect(changes).toBe(0);
	});

	it("reports nothing once closed", async () => {
		await start({});
		await watcher?.close();
		writeFileSync(join(dir, "src", "index.ts"), "x");
		await sleep(SETTLE_MS);
		expect(changes).toBe(0);
	});
});
