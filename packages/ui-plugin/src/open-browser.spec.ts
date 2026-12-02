import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
	LAUNCH_PAGE_TTL_MS,
	openerFor,
	skipReason,
	writeLaunchPage,
} from "./open-browser.js";

describe("openerFor", () => {
	it.each([
		["darwin", { command: "open", args: ["file:///x"] }],
		["linux", { command: "xdg-open", args: ["file:///x"] }],
		["freebsd", { command: "xdg-open", args: ["file:///x"] }],
		["win32", { command: "cmd", args: ["/c", "start", "", "file:///x"] }],
	] as const)("uses the platform's own opener on %s", (platform, expected) => {
		expect(openerFor(platform, "file:///x")).toEqual(expected);
	});
});

describe("skipReason", () => {
	it.each([
		["darwin", {}],
		["win32", {}],
		["linux", { DISPLAY: ":0" }],
		["linux", { WAYLAND_DISPLAY: "wayland-0" }],
	] as const)("opens on %s with %j", (platform, env) => {
		expect(skipReason(platform, env)).toBeUndefined();
	});

	it.each([
		["linux", {}, "no display"],
		["darwin", { SSH_CONNECTION: "1.2.3.4 5 6.7.8.9 22" }, "an SSH session"],
		["linux", { DISPLAY: ":0", CI: "true" }, "running in CI"],
	] as const)("doesn't open on %s with %j", (platform, env, reason) => {
		expect(skipReason(platform, env)).toBe(reason);
	});
});

describe("writeLaunchPage", () => {
	it("writes a private page that sends the browser to the dashboard, then removes it", () => {
		vi.useFakeTimers();
		try {
			const target = "http://127.0.0.1:4000/#token=secret";
			const { url } = writeLaunchPage(target);
			const path = fileURLToPath(url);
			expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
			expect(statSync(path).mode & 0o777).toBe(0o600);
			const html = readFileSync(path, "utf8");
			expect(html).toContain(`content="0;url=${target}"`);
			expect(html).toContain(`location.replace(${JSON.stringify(target)})`);

			vi.advanceTimersByTime(LAUNCH_PAGE_TTL_MS);
			expect(existsSync(dirname(path))).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("can be removed sooner", () => {
		const page = writeLaunchPage("http://127.0.0.1:1/");
		page.remove();
		expect(existsSync(fileURLToPath(page.url))).toBe(false);
	});
});
