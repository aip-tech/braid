import { authFetch } from "./auth.js";

export type ProcessStatus = {
	name: string;
	pid: number | undefined;
	/** The app's own pid, as opposed to braid's wrapper's (`pid`). Absent while it isn't running,
	 *  and when talking to a braid daemon older than 0.10. */
	appPid?: number;
	alive: boolean;
	/** False while it's starting: running, but its `readyPattern` hasn't matched yet. Absent from a
	 *  braid daemon older than 0.11.1. */
	ready?: boolean;
	/** Absent for a configured process that has never been started (`autoStart: false`). */
	startedAt?: string;
	/** Percent of one CPU core. Absent until the daemon's first sample, or while stopped. */
	cpu?: number;
	/** RSS in bytes. Absent until the daemon's first sample, or while stopped. */
	memory?: number;
	/** Total completed restarts since the daemon started - 0, not absent, for a process that
	 *  hasn't restarted. Absent entirely when talking to a daemon running braid <0.9.5, which
	 *  doesn't send this field at all. */
	restartCount?: number;
	/** The process's own `url` from its config, if it set one - where to open it. */
	url?: string;
	/** The TCP ports the app's process tree is listening on. Absent until the daemon has looked,
	 *  while stopped, on Windows, and from a braid daemon older than 0.11. */
	ports?: number[];
};

/** Ports as the dashboard shows them: `:3000 :9229`. */
export function formatPorts(ports: number[]): string {
	return ports.map((port) => `:${port}`).join(" ");
}

/**
 * `url` if it's an http(s) address, safe to put in a link; otherwise undefined. A config value is
 * the user's own, but a `javascript:` one would still run in this page if clicked.
 */
export function linkableUrl(url: string | undefined): string | undefined {
	if (url === undefined) return undefined;
	try {
		const { protocol } = new URL(url);
		return protocol === "http:" || protocol === "https:" ? url : undefined;
	} catch {
		return undefined;
	}
}

export type ProcessState = "running" | "starting" | "stopped" | "not started";

/** What the status badge says: "starting" while a running process hasn't said it's ready, and
 *  "not started" for one that has never run (distinct from "stopped", which ran and exited). */
export function processState(process: ProcessStatus): ProcessState {
	if (process.alive) return process.ready === false ? "starting" : "running";
	return process.startedAt === undefined ? "not started" : "stopped";
}

/** The pid worth showing: the app's own, falling back to braid's wrapper's for an older daemon. */
export function displayPid(process: ProcessStatus): string {
	const pid = process.appPid ?? process.pid;
	return pid !== undefined ? String(pid) : "-";
}

export function formatCpu(cpu: number): string {
	return `${cpu.toFixed(1)}%`;
}

export function formatMemory(bytes: number): string {
	return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
}

export function formatUptime(startedAt: string): string {
	const totalSeconds = Math.max(
		0,
		Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000),
	);
	const days = Math.floor(totalSeconds / 86400);
	const hours = Math.floor((totalSeconds % 86400) / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${minutes}m`;
	if (minutes > 0) return `${minutes}m ${seconds}s`;
	return `${seconds}s`;
}

export type HistorySample = { cpu: number; memory: number };

// ~1 minute of history at the dashboard's poll cadence (2s) - enough for a sparkline to show a
// real trend without growing unbounded for a long-running dashboard tab.
const HISTORY_LENGTH = 30;

/**
 * Folds a fresh /api/status response into the rolling per-process cpu/memory history, capped at
 * HISTORY_LENGTH samples per process. Rebuilt from `data` alone (not `prev`'s own keys) - a name
 * no longer present in `data` at all (removed from config entirely) is dropped here rather than
 * kept forever, which is what let a long-running tab's history accumulate unboundedly across
 * process churn (e.g. an autoStart:false process added/removed over time). A name still present
 * but unsampled this tick (stopped, or mid-restart) keeps its existing history rather than being
 * evicted too.
 *
 * Exported standalone (pure, no component/hook dependency) so this can be unit-tested on its own.
 */
export function updateHistory(
	prev: Map<string, HistorySample[]>,
	data: ProcessStatus[],
): Map<string, HistorySample[]> {
	const next = new Map<string, HistorySample[]>();
	for (const process of data) {
		if (process.cpu === undefined || process.memory === undefined) {
			const existing = prev.get(process.name);
			if (existing) next.set(process.name, existing);
			continue;
		}
		const samples = prev.get(process.name) ?? [];
		next.set(
			process.name,
			[...samples, { cpu: process.cpu, memory: process.memory }].slice(
				-HISTORY_LENGTH,
			),
		);
	}
	return next;
}

export function formatStarted(iso: string | undefined): string {
	if (iso === undefined) return "-";
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export async function postAction(
	action: "stop" | "restart" | "start",
	name: string,
): Promise<{ ok: boolean; status: number; message: string }> {
	const res = await authFetch(
		`/api/processes/${action}?name=${encodeURIComponent(name)}`,
		{ method: "POST" },
	);
	const text = await res.text();
	return { ok: res.ok, status: res.status, message: text };
}

/** Fetched once - the running daemon's own braid version can't change without a restart. */
export async function fetchBraidVersion(): Promise<string | undefined> {
	try {
		const res = await authFetch("/api/ui/version");
		if (!res.ok) return undefined;
		const { braidVersion } = (await res.json()) as { braidVersion: string };
		return braidVersion;
	} catch {
		// Leave it blank - not worth a whole banner over a version label.
		return undefined;
	}
}
