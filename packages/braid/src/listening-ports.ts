import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { type ProcessRow, treeOf } from "./process-stats.js";

/**
 * The TCP ports each process is listening on. Linux reads `/proc` (each process's socket fds,
 * matched against the listening sockets in `/proc/net/tcp` and `tcp6`), with no subprocess; macOS
 * asks `lsof` once for every pid. Windows isn't supported.
 */

/** What the scan reads from the OS - injectable, so every platform's path is testable anywhere. */
export type PortsIo = {
	platform: NodeJS.Platform;
	/** `lsof`'s field output for the listening TCP sockets of `pids`; rejects if it can't run. */
	lsof(pids: number[]): Promise<string>;
	readFile(path: string): Promise<string>;
	readDir(path: string): Promise<string[]>;
	readLink(path: string): Promise<string>;
};

/** Runs `command` (lsof) for the listening TCP sockets of `pids`, as field output. */
export function runLsof(pids: number[], command = "lsof"): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			command,
			["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", pids.join(","), "-Fpn"],
			{ encoding: "utf8" },
			(error, stdout) => {
				// lsof exits 1 when nothing matched - none of the pids is listening - which is an
				// answer, not a failure. Only being unable to run it at all is.
				if (error && typeof error.code !== "number") reject(error);
				else resolve(stdout);
			},
		);
	});
}

export const defaultPortsIo: PortsIo = {
	platform: process.platform,
	lsof: (pids) => runLsof(pids),
	readFile: (path) => readFile(path, "utf8"),
	readDir: (path) => readdir(path),
	readLink: (path) => readlink(path),
};

/** The port at the end of an address: `*:3000`, `127.0.0.1:3000`, `[::1]:3000`. */
function portOf(address: string): number | undefined {
	const port = Number(address.slice(address.lastIndexOf(":") + 1));
	return Number.isInteger(port) && port > 0 ? port : undefined;
}

/** Ports per pid from `lsof -F pn` output: a `p<pid>` line, then that process's `n<address>`
 *  lines. A port listened on over both IPv4 and IPv6 is listed once. */
export function parseLsofListening(output: string): Map<number, number[]> {
	const ports = new Map<number, number[]>();
	let current: number[] | undefined;
	for (const line of output.split("\n")) {
		if (line.startsWith("p")) {
			current = [];
			ports.set(Number(line.slice(1)), current);
		} else if (line.startsWith("n") && current) {
			const port = portOf(line.slice(1));
			if (port !== undefined && !current.includes(port)) current.push(port);
		}
	}
	for (const list of ports.values()) list.sort((a, b) => a - b);
	return ports;
}

/** Listening sockets (state 0A) in a `/proc/net/tcp` or `tcp6` table, as inode -> port. */
export function parseProcNetTcp(table: string): Map<string, number> {
	const ports = new Map<string, number>();
	for (const line of table.split("\n").slice(1)) {
		const fields = line.trim().split(/\s+/);
		if (fields[3] !== "0A") continue;
		ports.set(fields[9], Number.parseInt(fields[1].split(":")[1], 16));
	}
	return ports;
}

async function readOrEmpty(io: PortsIo, path: string): Promise<string> {
	try {
		return await io.readFile(path);
	} catch {
		return ""; // no IPv6 in this kernel, say
	}
}

async function linuxPorts(
	pids: number[],
	io: PortsIo,
): Promise<Map<number, number[]>> {
	const portByInode = new Map([
		...parseProcNetTcp(await readOrEmpty(io, "/proc/net/tcp")),
		...parseProcNetTcp(await readOrEmpty(io, "/proc/net/tcp6")),
	]);
	const result = new Map<number, number[]>();
	await Promise.all(
		pids.map(async (pid) => {
			let fds: string[];
			try {
				fds = await io.readDir(`/proc/${pid}/fd`);
			} catch {
				return; // exited, or another user's process
			}
			const ports = new Set<number>();
			for (const fd of fds) {
				const target = await io
					.readLink(`/proc/${pid}/fd/${fd}`)
					.catch(() => "");
				const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
				const port = inode === undefined ? undefined : portByInode.get(inode);
				if (port !== undefined) ports.add(port);
			}
			result.set(
				pid,
				[...ports].sort((a, b) => a - b),
			);
		}),
	);
	return result;
}

/**
 * The ports each of `pids` is listening on, sorted. A pid that can't be inspected is left out;
 * one with no listening sockets maps to []. Empty on Windows. Rejects only if the platform's own
 * tool (`lsof`) can't run.
 */
export async function listeningPorts(
	pids: number[],
	io: PortsIo = defaultPortsIo,
): Promise<Map<number, number[]>> {
	if (pids.length === 0 || io.platform === "win32") return new Map();
	if (io.platform === "linux") return linuxPorts(pids, io);
	const found = parseLsofListening(await io.lsof(pids));
	return new Map(pids.map((pid) => [pid, found.get(pid) ?? []]));
}

/**
 * The ports each app's whole process tree listens on, by the app's pid, from one snapshot of the
 * process table. An app whose tree couldn't be inspected at all (gone, or not ours) is left out.
 */
export async function portsOfTrees(
	appPids: number[],
	rows: ProcessRow[],
	io: PortsIo = defaultPortsIo,
): Promise<Map<number, number[]>> {
	const trees = new Map<number, number[]>();
	for (const appPid of appPids) {
		const tree = treeOf(rows, appPid);
		if (tree)
			trees.set(
				appPid,
				tree.map((row) => row.pid),
			);
	}
	const found = await listeningPorts([...trees.values()].flat(), io);
	const result = new Map<number, number[]>();
	for (const [appPid, members] of trees) {
		const known = members.filter((pid) => found.has(pid));
		if (known.length === 0) continue;
		const ports = new Set(known.flatMap((pid) => found.get(pid) as number[]));
		result.set(
			appPid,
			[...ports].sort((a, b) => a - b),
		);
	}
	return result;
}
