import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Opening the dashboard in the default browser. The link carries the control server's bearer
// token, and an opener's command line is readable by every user on the machine (`ps`), so the
// browser is pointed at a page only this user can read, which forwards it to the real link.

/** How long the forwarding page is kept - long enough for a browser to start up and load it. */
export const LAUNCH_PAGE_TTL_MS = 60_000;

/** Why not to open a browser here, or undefined if there's somewhere to show one. */
export function skipReason(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
): string | undefined {
	if (env.CI) return "running in CI";
	if (env.SSH_CONNECTION) return "an SSH session";
	if (platform === "darwin" || platform === "win32") return undefined;
	return env.DISPLAY || env.WAYLAND_DISPLAY ? undefined : "no display";
}

/** The platform's command for opening `url` in the default browser. */
export function openerFor(
	platform: NodeJS.Platform,
	url: string,
): { command: string; args: string[] } {
	if (platform === "darwin") return { command: "open", args: [url] };
	if (platform === "win32") {
		// `start` is a cmd built-in; its first quoted argument is a window title, hence the "".
		return { command: "cmd", args: ["/c", "start", "", url] };
	}
	return { command: "xdg-open", args: [url] };
}

/**
 * Writes a page that forwards the browser to `target`, in a new directory only this user can
 * read. Returns its file:// URL, and `remove` for the caller to delete it sooner than
 * LAUNCH_PAGE_TTL_MS - when braid stops first, say.
 */
export function writeLaunchPage(target: string): {
	url: string;
	remove(): void;
} {
	const dir = mkdtempSync(join(tmpdir(), "braid-open-"));
	const path = join(dir, "dashboard.html");
	const attribute = target.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
	writeFileSync(
		path,
		`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${attribute}"><script>location.replace(${JSON.stringify(target)})</script>\n`,
		{ mode: 0o600 },
	);
	const remove = () => {
		clearTimeout(timer);
		rmSync(dir, { recursive: true, force: true });
	};
	const timer = setTimeout(remove, LAUNCH_PAGE_TTL_MS);
	timer.unref();
	return { url: pathToFileURL(path).href, remove };
}

/** Starts `command` detached and silent; `onError` hears if it couldn't be started at all. */
export type Launch = (
	command: string,
	args: string[],
	onError: (error: Error) => void,
) => void;

// istanbul ignore next -- starts a real browser; every test injects its own launcher.
export const launchDetached: Launch = (command, args, onError) => {
	const child = spawn(command, args, { detached: true, stdio: "ignore" });
	child.on("error", onError);
	child.unref();
};
