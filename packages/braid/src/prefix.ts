const COLOR_CODES: Record<string, string> = {
	black: "30",
	red: "31",
	green: "32",
	yellow: "33",
	blue: "34",
	magenta: "35",
	cyan: "36",
	white: "37",
	gray: "90",
};

export function colorize(text: string, color?: string): string {
	const code = color ? COLOR_CODES[color] : undefined;
	return code ? `\x1b[${code}m${text}\x1b[0m` : text;
}

// The well-known `ansi-regex` pattern (sindresorhus/ansi-regex), vendored rather than hand-rolled:
// a process's own raw output is unconstrained (it can emit its own colors, OSC 8 hyperlinks, cursor
// movement), so a narrower SGR-color-only pattern would under-strip and leave stray escape bytes in
// text meant to be machine-parsed (see `logs --json`, the one consumer of this).
const ANSI_PATTERN = [
	"[\\u001B\\u009B][[\\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]+)*|[a-zA-Z\\d]+(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]*)*)?\\u0007)",
	"(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-ntqry=><~]))",
].join("|");

/** Strips ANSI escape sequences (color, cursor movement, OSC hyperlinks, ...) from `text`. */
export function stripAnsi(text: string): string {
	return text.replace(new RegExp(ANSI_PATTERN, "g"), "");
}

// Every process gets its own configured color for its "[name]" prefix - braid's own messages
// (and plugins') use one fixed, neutral color instead, so they read as clearly "not a process"
// wherever they appear alongside real process output (most visibly interleaved in `--foreground`).
const INTERNAL_TAG_COLOR = "gray";

/** The tag `emitDiagnostic`/crash/failure messages use: `colorize("[braid]", "gray")`. */
export function braidTag(): string {
	return colorize("[braid]", INTERNAL_TAG_COLOR);
}

/** The tag a plugin's own `ctx.log()` output uses: `colorize('[plugin:name]', "gray")`. */
export function pluginTag(pluginName: string): string {
	return colorize(`[plugin:${pluginName}]`, INTERNAL_TAG_COLOR);
}

function pad(n: number, width = 2): string {
	return String(n).padStart(width, "0");
}

/** `HH:MM:SS.mmm` in local time - no date, since a rotated log's total retention is bounded to a
 *  couple of megabytes either side of "now" (see DEFAULT_LOG_MAX_SIZE_BYTES), never spans enough
 *  real time for the date to matter the way it would for long-term-archived logs. */
function formatTimestamp(date: Date): string {
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

export type RenderOptions = {
	/** The process the line belongs to. */
	name: string;
	/** Its configured color, for the `[name]` tag. */
	color?: string;
	/** Put a gray `HH:MM:SS.mmm` from the line's `at` before the tag. */
	timestamps?: boolean;
};

/**
 * One line of a process's output as braid shows it in log files, `--foreground` and `braid logs`:
 * `[name] text`, with the tag in the process's color, an optional timestamp, and a newline.
 */
export function renderLine(
	line: { text: string; at: number },
	{ name, color, timestamps }: RenderOptions,
): string {
	const tag = `${colorize(`[${name}]`, color)} `;
	const stamp = timestamps
		? `${colorize(formatTimestamp(new Date(line.at)), "gray")} `
		: "";
	return `${stamp}${tag}${line.text}\n`;
}
