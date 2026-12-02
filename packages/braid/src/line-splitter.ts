import { StringDecoder } from "node:string_decoder";

/** Longest line handed over in one piece, in characters - a longer one is cut into several, so one
 *  enormous line can't grow the buffer without bound. */
export const MAX_LINE_LENGTH = 64 * 1024;

export type LineSplitter = {
	/** Adds a chunk of a stream's output, handing over each line it completes. */
	write(chunk: Buffer): void;
	/** Hands over whatever is left (an unfinished last line) - for when the stream has ended. */
	flush(): void;
};

/**
 * Turns one stream's byte chunks into whole lines of text, without their newline. A pipe hands
 * output over in arbitrary chunks, so a line - or a multi-byte character (é, 日, an emoji) - can be
 * split across two of them; both are held back until the rest arrives. Carriage returns and empty
 * lines are kept as written.
 */
export function lineSplitter(onLine: (text: string) => void): LineSplitter {
	const decoder = new StringDecoder("utf8");
	let pending = "";

	function take(text: string): void {
		const lines = (pending + text).split("\n");
		pending = lines.pop() as string;
		for (const line of lines) emitCut(line);
		while (pending.length > MAX_LINE_LENGTH) {
			onLine(pending.slice(0, MAX_LINE_LENGTH));
			pending = pending.slice(MAX_LINE_LENGTH);
		}
	}

	function emitCut(line: string): void {
		for (let start = 0; ; start += MAX_LINE_LENGTH) {
			onLine(line.slice(start, start + MAX_LINE_LENGTH));
			if (start + MAX_LINE_LENGTH >= line.length) return;
		}
	}

	return {
		write(chunk) {
			take(decoder.write(chunk));
		},
		flush() {
			// Whatever the decoder was still holding: a character cut off at the very end.
			const rest = pending + decoder.end();
			pending = "";
			if (rest.length > 0) emitCut(rest);
		},
	};
}
