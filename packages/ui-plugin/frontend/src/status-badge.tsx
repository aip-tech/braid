import { type ProcessStatus, processState } from "./api.js";

const BADGE_CLASS = {
	running: "status-running",
	starting: "status-starting",
	stopped: "status-stopped",
	"not started": "status-stopped",
} as const;

/** A process's state as a coloured badge: green running, amber starting, grey otherwise. */
export function StatusBadge({ process }: { process: ProcessStatus }) {
	const state = processState(process);
	return (
		<span class={`badge badge-status ${BADGE_CLASS[state]}`}>{state}</span>
	);
}
