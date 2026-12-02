import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	defaultPortsIo,
	listeningPorts,
	type PortsIo,
	parseLsofListening,
	parseProcNetTcp,
	portsOfTrees,
	runLsof,
} from "./listening-ports.js";

describe("parseLsofListening", () => {
	it("reads each process's listening ports from lsof's field output, once each", () => {
		const output = [
			"p100",
			"f12",
			"n*:3000",
			"f13",
			"n[::]:3000",
			"f14",
			"n127.0.0.1:9229",
			"p200",
			"f5",
			"n[::1]:5432",
			"",
		].join("\n");
		expect(parseLsofListening(output)).toEqual(
			new Map([
				[100, [3000, 9229]],
				[200, [5432]],
			]),
		);
	});

	it("is empty for no output, and skips lines it can't read", () => {
		expect(parseLsofListening("")).toEqual(new Map());
		expect(parseLsofListening("n*:80\np1\nnnonsense\nf3\n")).toEqual(
			new Map([[1, []]]),
		);
	});
});

describe("parseProcNetTcp", () => {
	const header =
		"  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
	it("maps each listening socket's inode to its port, ignoring other states", () => {
		const table = [
			header,
			"   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 41234 1 0000000000000000 100 0 0 10 0",
			"   1: 0100007F:2405 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 41235 1 0000000000000000 100 0 0 10 0",
			"   2: 0100007F:1F90 0100007F:D3C2 01 00000000:00000000 00:00000000 00000000  1000        0 41236 1 0000000000000000 20 4 30 10 -1",
		].join("\n");
		expect(parseProcNetTcp(table)).toEqual(
			new Map([
				["41234", 3000],
				["41235", 9221],
			]),
		);
	});

	it("reads tcp6 addresses the same way", () => {
		const table = [
			header,
			"   0: 00000000000000000000000000000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 50001 1 0000000000000000 100 0 0 10 0",
		].join("\n");
		expect(parseProcNetTcp(table)).toEqual(new Map([["50001", 3000]]));
	});
});

describe("listeningPorts", () => {
	function linuxIo(
		files: Record<string, string>,
		fds: Record<string, string[]>,
	) {
		const io: PortsIo = {
			platform: "linux",
			lsof: async () => {
				throw new Error("not on linux");
			},
			readFile: async (path) => {
				if (path in files) return files[path];
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			},
			readDir: async (path) => {
				const pid = path.split("/")[2];
				if (pid in fds) return fds[pid].map((_, i) => String(i));
				throw Object.assign(new Error("EACCES"), { code: "EACCES" });
			},
			readLink: async (path) => {
				const [, , pid, , fd] = path.split("/");
				const target = fds[pid][Number(fd)];
				// An fd closed between listing and reading it.
				if (target === "gone") throw new Error("ENOENT");
				return target;
			},
		};
		return io;
	}

	const tcp = (rows: Array<[string, string]>) =>
		[
			"  sl  local_address rem_address   st",
			...rows.map(
				([port, inode], i) =>
					`   ${i}: 00000000:${port} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1`,
			),
		].join("\n");

	it("on Linux, matches each process's socket fds against the listening sockets", async () => {
		const io = linuxIo(
			{
				"/proc/net/tcp": tcp([
					["0BB8", "11"],
					["0050", "12"],
				]),
				"/proc/net/tcp6": tcp([["2405", "22"]]),
			},
			{
				"100": [
					"/dev/null",
					"socket:[11]",
					"gone",
					"socket:[99]",
					"socket:[12]",
					"pipe:[5]",
				],
				"200": ["socket:[22]"],
				"300": ["/dev/null"],
			},
		);
		expect(await listeningPorts([100, 200, 300], io)).toEqual(
			new Map([
				[100, [80, 3000]],
				[200, [9221]],
				[300, []],
			]),
		);
	});

	it("on Linux, leaves out a process whose fds it can't read, and copes without tcp6", async () => {
		const io = linuxIo(
			{ "/proc/net/tcp": tcp([["0BB8", "11"]]) },
			{ "100": ["socket:[11]"] },
		);
		expect(await listeningPorts([100, 400], io)).toEqual(
			new Map([[100, [3000]]]),
		);
	});

	it("on macOS, asks lsof once for every pid, and lists a pid with none as empty", async () => {
		const calls: number[][] = [];
		const io: PortsIo = {
			...defaultPortsIo,
			platform: "darwin",
			lsof: async (pids) => {
				calls.push(pids);
				return "p100\nf1\nn*:3000\n";
			},
		};
		expect(await listeningPorts([100, 200], io)).toEqual(
			new Map([
				[100, [3000]],
				[200, []],
			]),
		);
		expect(calls).toEqual([[100, 200]]);
	});

	it("passes on lsof failing to run", async () => {
		const io: PortsIo = {
			...defaultPortsIo,
			platform: "darwin",
			lsof: async () => {
				throw new Error("spawn lsof ENOENT");
			},
		};
		await expect(listeningPorts([1], io)).rejects.toThrow("ENOENT");
	});

	it("knows nothing on Windows, and asks nothing for no pids", async () => {
		expect(
			await listeningPorts([1], { ...defaultPortsIo, platform: "win32" }),
		).toEqual(new Map());
		expect(await listeningPorts([], defaultPortsIo)).toEqual(new Map());
	});

	it("finds a real process's listening port", async () => {
		const child = spawn(process.execPath, [
			"-e",
			"const s = require('node:net').createServer().listen(0, () => console.log(s.address().port))",
		]);
		try {
			const port = await new Promise<number>((resolve) =>
				child.stdout.once("data", (data) => resolve(Number(String(data)))),
			);
			const ports = await listeningPorts([child.pid as number]);
			expect(ports.get(child.pid as number)).toEqual([port]);
		} finally {
			child.kill();
		}
	});
});

describe("portsOfTrees", () => {
	const rows = [
		{ pid: 100, ppid: 1, rssBytes: 0, cpuMs: 0 },
		{ pid: 101, ppid: 100, rssBytes: 0, cpuMs: 0 },
		{ pid: 102, ppid: 101, rssBytes: 0, cpuMs: 0 },
		{ pid: 200, ppid: 1, rssBytes: 0, cpuMs: 0 },
	];

	it("gathers the ports of every process in each app's tree, under the app's pid", async () => {
		const io: PortsIo = {
			...defaultPortsIo,
			platform: "darwin",
			lsof: async () => "p101\nn*:3000\np102\nn*:9229\nn*:3000\np200\n",
		};
		expect(await portsOfTrees([100, 200, 300], rows, io)).toEqual(
			new Map([
				[100, [3000, 9229]],
				[200, []],
			]),
		);
	});

	it("leaves out an app none of whose processes could be inspected", async () => {
		const io: PortsIo = {
			...defaultPortsIo,
			platform: "linux",
			readFile: async () => "",
			readDir: async () => {
				throw new Error("EACCES");
			},
		};
		expect(await portsOfTrees([100], rows, io)).toEqual(new Map());
	});
});

describe("the real OS reads", () => {
	it("reads files, directories and links", async () => {
		const dir = mkdtempSync(join(tmpdir(), "braid-ports-io-"));
		try {
			writeFileSync(join(dir, "file"), "contents");
			symlinkSync("file", join(dir, "link"));
			expect(await defaultPortsIo.readFile(join(dir, "file"))).toBe("contents");
			expect((await defaultPortsIo.readDir(dir)).sort()).toEqual([
				"file",
				"link",
			]);
			expect(await defaultPortsIo.readLink(join(dir, "link"))).toBe("file");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects when lsof can't run at all", async () => {
		await expect(runLsof([1], "braid-no-such-lsof")).rejects.toThrow("ENOENT");
	});

	const hasLsof = (() => {
		try {
			execFileSync("lsof", ["-v"], { stdio: "ignore" });
			return true;
		} catch (error) {
			return (error as { code?: unknown }).code !== "ENOENT";
		}
	})();
	it.skipIf(!hasLsof)(
		"treats lsof finding nothing as an answer, not a failure",
		async () => {
			expect(await defaultPortsIo.lsof([process.pid])).toBe("");
		},
	);
});
