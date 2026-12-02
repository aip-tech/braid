// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProcessStatus } from "./api.js";
import { TableView } from "./table-view.js";

function makeProcess(overrides: Partial<ProcessStatus> = {}): ProcessStatus {
	return {
		name: "api",
		pid: 111,
		alive: true,
		startedAt: new Date(0).toISOString(),
		cpu: 1.2,
		memory: 2 * 1024 * 1024,
		restartCount: 0,
		...overrides,
	};
}

let container: HTMLDivElement;

beforeEach(() => {
	container = document.createElement("div");
	document.body.appendChild(container);
});

afterEach(() => {
	act(() => render(null, container));
	container.remove();
});

describe("TableView", () => {
	it("sorts rows by name regardless of input order", () => {
		act(() =>
			render(
				<TableView
					processes={[
						makeProcess({ name: "worker" }),
						makeProcess({ name: "api" }),
						makeProcess({ name: "client" }),
					]}
					pending={new Set()}
					rowErrors={new Map()}
					onAction={() => {}}
				/>,
				container,
			),
		);

		const names = [...container.querySelectorAll("#processes tbody tr a")].map(
			(a) => a.textContent,
		);
		expect(names).toEqual(["api", "client", "worker"]);
	});

	it('shows only a Start button for a never-started process ("autoStart: false", not yet run)', () => {
		act(() =>
			render(
				<TableView
					processes={[
						makeProcess({ alive: false, startedAt: undefined, pid: undefined }),
					]}
					pending={new Set()}
					rowErrors={new Map()}
					onAction={() => {}}
				/>,
				container,
			),
		);

		expect(container.querySelector(".badge-status")?.textContent).toBe(
			"not started",
		);
		expect(container.querySelector(".btn-stop")).toBeNull();
		expect(container.querySelector(".btn-restart")?.textContent).toContain(
			"Start",
		);
	});

	it("shows Stop (enabled) and Restart for a running process that has started before", () => {
		act(() =>
			render(
				<TableView
					processes={[makeProcess({ alive: true })]}
					pending={new Set()}
					rowErrors={new Map()}
					onAction={() => {}}
				/>,
				container,
			),
		);

		expect(container.querySelector(".badge-status")?.textContent).toBe(
			"running",
		);
		const stopButton = container.querySelector<HTMLButtonElement>(".btn-stop");
		expect(stopButton?.disabled).toBe(false);
		expect(stopButton?.textContent).toContain("Stop");
	});

	it('shows a disabled Stop button and "stopped" status for a process that ran before but exited', () => {
		act(() =>
			render(
				<TableView
					processes={[makeProcess({ alive: false })]}
					pending={new Set()}
					rowErrors={new Map()}
					onAction={() => {}}
				/>,
				container,
			),
		);

		expect(container.querySelector(".badge-status")?.textContent).toBe(
			"stopped",
		);
		expect(
			container.querySelector<HTMLButtonElement>(".btn-stop")?.disabled,
		).toBe(true);
	});

	it("disables every action button for a process with a pending request, and shows its row error", () => {
		act(() =>
			render(
				<TableView
					processes={[makeProcess({ name: "api", alive: true })]}
					pending={new Set(["api"])}
					rowErrors={new Map([["api", "couldn't reach braid"]])}
					onAction={() => {}}
				/>,
				container,
			),
		);

		expect(
			container.querySelector<HTMLButtonElement>(".btn-stop")?.disabled,
		).toBe(true);
		expect(
			container.querySelector<HTMLButtonElement>(".btn-restart")?.disabled,
		).toBe(true);
		expect(container.querySelector(".row-error")?.textContent).toBe(
			"couldn't reach braid",
		);
	});

	it("shows an em-dash for cpu/memory while neither has been sampled yet", () => {
		act(() =>
			render(
				<TableView
					processes={[makeProcess({ cpu: undefined, memory: undefined })]}
					pending={new Set()}
					rowErrors={new Map()}
					onAction={() => {}}
				/>,
				container,
			),
		);

		const statCells = container.querySelectorAll(".stat-cell");
		expect(statCells[0]?.textContent).toBe("–");
		expect(statCells[1]?.textContent).toBe("–");
	});

	it("calls onAction with start when the Start button is clicked for a never-started process", () => {
		const onAction = vi.fn();
		act(() =>
			render(
				<TableView
					processes={[
						makeProcess({
							name: "cron",
							alive: false,
							startedAt: undefined,
							pid: undefined,
						}),
					]}
					pending={new Set()}
					rowErrors={new Map()}
					onAction={onAction}
				/>,
				container,
			),
		);

		act(() =>
			container.querySelector<HTMLButtonElement>(".btn-restart")?.click(),
		);

		expect(onAction).toHaveBeenCalledWith("start", "cron");
	});

	it("shows '...' on the Start button while a start action is pending for a never-started process", () => {
		act(() =>
			render(
				<TableView
					processes={[
						makeProcess({
							name: "cron",
							alive: false,
							startedAt: undefined,
							pid: undefined,
						}),
					]}
					pending={new Set(["cron"])}
					rowErrors={new Map()}
					onAction={() => {}}
				/>,
				container,
			),
		);

		expect(container.querySelector(".btn-restart")?.textContent).toContain(
			"...",
		);
	});

	it("shows the restart count, and an em-dash for uptime while stopped", () => {
		act(() =>
			render(
				<TableView
					processes={[makeProcess({ alive: false, restartCount: 3 })]}
					pending={new Set()}
					rowErrors={new Map()}
					onAction={() => {}}
				/>,
				container,
			),
		);

		const statCells = container.querySelectorAll(".stat-cell");
		expect(statCells[2]?.textContent).toBe("3");
		expect(statCells[3]?.textContent).toBe("–");
	});

	it("shows a formatted uptime for a running process", () => {
		act(() =>
			render(
				<TableView
					processes={[
						makeProcess({
							alive: true,
							startedAt: new Date(Date.now() - 5000).toISOString(),
						}),
					]}
					pending={new Set()}
					rowErrors={new Map()}
					onAction={() => {}}
				/>,
				container,
			),
		);

		const statCells = container.querySelectorAll(".stat-cell");
		expect(statCells[3]?.textContent).toMatch(/^\ds$/);
	});

	it("shows an em-dash for restarts (not undefined/0) when talking to a pre-0.9.5 daemon that doesn't send it", () => {
		act(() =>
			render(
				<TableView
					processes={[makeProcess({ restartCount: undefined })]}
					pending={new Set()}
					rowErrors={new Map()}
					onAction={() => {}}
				/>,
				container,
			),
		);

		const statCells = container.querySelectorAll(".stat-cell");
		expect(statCells[2]?.textContent).toBe("–");
	});

	it("calls onAction with the action and process name when a button is clicked", () => {
		const onAction = vi.fn();
		act(() =>
			render(
				<TableView
					processes={[makeProcess({ name: "api", alive: true })]}
					pending={new Set()}
					rowErrors={new Map()}
					onAction={onAction}
				/>,
				container,
			),
		);

		act(() =>
			container.querySelector<HTMLButtonElement>(".btn-restart")?.click(),
		);

		expect(onAction).toHaveBeenCalledWith("restart", "api");
	});
});

/** The first row's cell under the column headed `heading`. */
function cellUnder(heading: string): HTMLElement {
	const headings = [...container.querySelectorAll("thead th")].map(
		(th) => th.textContent,
	);
	const index = headings.indexOf(heading);
	if (index < 0) throw new Error(`no "${heading}" column`);
	return container.querySelectorAll("tbody tr td")[index] as HTMLElement;
}

function renderRow(overrides: Partial<ProcessStatus>) {
	act(() =>
		render(
			<TableView
				processes={[makeProcess(overrides)]}
				pending={new Set()}
				rowErrors={new Map()}
				onAction={() => {}}
			/>,
			container,
		),
	);
}

describe("TableView url column", () => {
	it("sits straight after the name", () => {
		renderRow({});
		const headings = [...container.querySelectorAll("thead th")].map(
			(th) => th.textContent,
		);
		expect(headings.slice(0, 4)).toEqual(["Name", "URL", "Ports", "PID"]);
	});

	it("links a process's url, opening in a new tab", () => {
		renderRow({ url: "http://localhost:3000" });
		const link = cellUnder("URL").querySelector(
			"a.process-url",
		) as HTMLAnchorElement;
		expect(link.href).toBe("http://localhost:3000/");
		expect(link.textContent).toBe("localhost:3000");
		expect(link.target).toBe("_blank");
		expect(link.rel).toBe("noopener noreferrer");
	});

	it("keeps a url's path and query in the link text", () => {
		renderRow({ url: "https://app.test/admin?tab=1" });
		expect(cellUnder("URL").textContent).toBe("app.test/admin?tab=1");
	});

	it("shows a url that isn't a web address as text, never as a link", () => {
		renderRow({ url: "javascript:alert(1)" });
		expect(cellUnder("URL").querySelector("a")).toBeNull();
		expect(cellUnder("URL").textContent).toBe("javascript:alert(1)");
	});

	it("shows a dash for a process without a url, and leaves the name alone", () => {
		renderRow({});
		expect(cellUnder("URL").textContent).toBe("–");
		expect(cellUnder("Name").textContent).toBe("api");
	});
});

describe("TableView ports column", () => {
	it("lists the ports a process is listening on", () => {
		renderRow({ ports: [3000, 9229] });
		expect(cellUnder("Ports").textContent).toBe(":3000 :9229");
	});

	it("shows a dash when none are known or none are open, never a stray 0", () => {
		renderRow({});
		expect(cellUnder("Ports").textContent).toBe("–");
		renderRow({ ports: [] });
		expect(cellUnder("Ports").textContent).toBe("–");
		expect(cellUnder("Name").textContent).toBe("api");
	});
});

describe("TableView starting", () => {
	it("shows a running process whose readyPattern hasn't matched as starting", () => {
		renderRow({ ready: false });
		const badge = cellUnder("Status").querySelector(".badge") as HTMLElement;
		expect(badge.textContent).toBe("starting");
		expect(badge.classList.contains("status-starting")).toBe(true);
	});

	it("shows running once it's ready, or from a daemon that doesn't say", () => {
		renderRow({ ready: true });
		expect(cellUnder("Status").textContent).toBe("running");
		renderRow({});
		expect(cellUnder("Status").textContent).toBe("running");
	});

	it("doesn't call a stopped process starting", () => {
		renderRow({ alive: false, ready: false });
		expect(cellUnder("Status").textContent).toBe("stopped");
	});
});
