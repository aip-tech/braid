import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BraidPlugin } from "@aip-tech/braid";
import {
	type Launch,
	launchDetached,
	openerFor,
	skipReason,
	writeLaunchPage,
} from "./open-browser.js";

// __dirname here is dist/ at runtime (this file compiles to dist/index.js) - the frontend build
// puts its output at dist/public, a sibling of this compiled file, so this path holds whether
// running from source (a workspace/local-path plugin entry) or from the published npm tarball.
const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, "public");

/**
 * Reads the host project's own installed `@aip-tech/braid` version straight from its
 * package.json - there's no other way to know it, since this plugin is built and published
 * independently and could be paired with any `@aip-tech/braid` version satisfying its peer range.
 * Exported so index.spec.ts can drive both fallback branches (a version-less package.json, and the
 * resolve/read failing outright) directly, rather than only ever exercising this against the real,
 * always-present @aip-tech/braid installed in this monorepo.
 */
export function getBraidVersion(): string {
	try {
		const pkgUrl = import.meta.resolve("@aip-tech/braid/package.json");
		const pkg = JSON.parse(readFileSync(fileURLToPath(pkgUrl), "utf8")) as {
			version?: string;
		};
		return pkg.version ?? "unknown";
	} catch {
		return "unknown";
	}
}

type UiPluginOptions = {
	/** URL prefix the dashboard is served under. @default "/" */
	path?: string;
	/** Open the dashboard in the default browser once braid has started. @default false */
	open?: boolean;
};

/** Where the plugin reaches the outside world when opening a browser - replaced in tests. */
type UiPluginDeps = {
	launch: Launch;
	platform: NodeJS.Platform;
	env: NodeJS.ProcessEnv;
};

export function createUiPlugin({
	launch = launchDetached,
	platform = process.platform,
	env = process.env,
}: Partial<UiPluginDeps> = {}): BraidPlugin {
	return {
		name: "ui",
		register(ctx, rawOptions) {
			const options = (rawOptions ?? {}) as UiPluginOptions;
			const prefix = options.path ?? "/";
			// Resolved once at register() time, not per-request - it can't change while the daemon runs.
			const braidVersion = getBraidVersion();

			ctx.registerStatic(prefix, PUBLIC_DIR);
			ctx.registerRoute("GET", "/api/ui/version", (_req, res) => {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ braidVersion }));
			});
			// Fires once the control server's real port/token are known - can't be read any earlier,
			// register() itself runs before controlServer.listen() resolves.
			ctx.on("controlServerReady", ({ port, token }) => {
				// The token goes in the fragment, which the browser keeps to itself: the page reads it
				// from there and sends it as a header (frontend/src/auth.ts).
				const link = `http://127.0.0.1:${port}${prefix}#token=${token}`;
				ctx.log(`dashboard ready - open ${link} in your browser`);
				if (!options.open) return;
				const reason = skipReason(platform, env);
				if (reason) {
					ctx.log(`not opening the browser: ${reason}`);
					return;
				}
				const page = writeLaunchPage(link);
				// The page holds the token, so it goes when braid does, even within its minute.
				ctx.on("daemonStopped", () => page.remove());
				const { command, args } = openerFor(platform, page.url);
				launch(command, args, (error) =>
					ctx.log(`couldn't open the browser: ${error.message}`),
				);
			});
		},
	};
}

export const uiPlugin: BraidPlugin = createUiPlugin();

export default uiPlugin;
