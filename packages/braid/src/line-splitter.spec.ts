import { describe, expect, it } from "vitest";
import { lineSplitter, MAX_LINE_LENGTH } from "./line-splitter.js";

function split(chunks: Array<string | Buffer>, flush = true): string[] {
	const lines: string[] = [];
	const splitter = lineSplitter((text) => lines.push(text));
	for (const chunk of chunks) {
		splitter.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	if (flush) splitter.flush();
	return lines;
}

describe("lineSplitter", () => {
	it("hands over each whole line, without its newline", () => {
		expect(split(["one\ntwo\n"])).toEqual(["one", "two"]);
	});

	it("joins a line split across chunks", () => {
		expect(split(["hel", "lo\nwor", "ld\n"])).toEqual(["hello", "world"]);
	});

	it("holds an unfinished line until a newline arrives", () => {
		expect(split(["Password: "], false)).toEqual([]);
		expect(split(["Password: ", "\n"], false)).toEqual(["Password: "]);
	});

	it("hands over an unfinished last line on flush, and nothing when there's none", () => {
		expect(split(["one\nBye"])).toEqual(["one", "Bye"]);
		expect(split(["one\n"])).toEqual(["one"]);
	});

	it("keeps a multi-byte character split across chunks", () => {
		const bytes = Buffer.from("café ✓\n");
		expect(split([bytes.subarray(0, 4), bytes.subarray(4)])).toEqual([
			"café ✓",
		]);
	});

	it("flushes a character left incomplete at the very end as a replacement character", () => {
		expect(split(["cut ", Buffer.from("日").subarray(0, 2)])).toEqual([
			"cut \uFFFD",
		]);
	});

	it("keeps carriage returns and empty lines as the app wrote them", () => {
		expect(split(["a\r\n\nb\n"])).toEqual(["a\r", "", "b"]);
	});

	it("cuts a long line that arrives whole in one chunk the same way", () => {
		const long = "z".repeat(MAX_LINE_LENGTH * 2 + 1);
		expect(split([`${long}\n`])).toEqual([
			"z".repeat(MAX_LINE_LENGTH),
			"z".repeat(MAX_LINE_LENGTH),
			"z",
		]);
	});

	it("cuts a line longer than MAX_LINE_LENGTH into several, losing nothing", () => {
		const long = `${"x".repeat(MAX_LINE_LENGTH)}${"y".repeat(10)}`;
		const lines = split([long.slice(0, 1000), long.slice(1000), "\nnext\n"]);
		expect(lines).toEqual([
			"x".repeat(MAX_LINE_LENGTH),
			"y".repeat(10),
			"next",
		]);
	});
});
