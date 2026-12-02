import { describe, expect, it } from "vitest";
import { braidTag, colorize, pluginTag, renderLine } from "./prefix.js";

describe("colorize", () => {
	it("wraps text in the matching ANSI color code", () => {
		expect(colorize("[api]", "blue")).toBe("\x1b[34m[api]\x1b[0m");
	});

	it("returns the text unchanged when no color is given", () => {
		expect(colorize("[api]")).toBe("[api]");
	});

	it("returns the text unchanged for an unknown color name", () => {
		expect(colorize("[api]", "not-a-color")).toBe("[api]");
	});
});

describe("braidTag", () => {
	it("colors [braid] a fixed neutral color, distinct from any process's own color", () => {
		expect(braidTag()).toBe(colorize("[braid]", "gray"));
	});
});

describe("pluginTag", () => {
	it("colors [plugin:name] the same fixed neutral color as braidTag", () => {
		expect(pluginTag("ui")).toBe(colorize("[plugin:ui]", "gray"));
	});
});

describe("renderLine", () => {
	const at = new Date(2026, 0, 1, 9, 5, 3, 42).getTime();

	it("prefixes the line with the process's colored [name] and ends it with a newline", () => {
		expect(
			renderLine({ text: "hello", at }, { name: "api", color: "blue" }),
		).toBe("\u001b[34m[api]\u001b[0m hello\n");
		expect(renderLine({ text: "hello", at }, { name: "api" })).toBe(
			"[api] hello\n",
		);
	});

	it("puts a gray HH:MM:SS.mmm timestamp, in local time, before the name when asked", () => {
		expect(
			renderLine(
				{ text: "hello", at },
				{ name: "api", color: "blue", timestamps: true },
			),
		).toBe(
			`${colorize("09:05:03.042", "gray")} ${colorize("[api]", "blue")} hello\n`,
		);
	});

	it("leaves the app's own text, colors included, untouched", () => {
		expect(
			renderLine({ text: "\u001b[32mok\u001b[0m\r", at }, { name: "api" }),
		).toBe("[api] \u001b[32mok\u001b[0m\r\n");
	});
});
