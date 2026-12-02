import {
	displayPid,
	formatCpu,
	formatMemory,
	formatPorts,
	formatStarted,
	formatUptime,
	type HistorySample,
	type ProcessStatus,
} from "./api.js";
import { BackIcon, RestartIcon, StartIcon, StopIcon } from "./icons.js";
import { LogPane } from "./log-pane.js";
import { ProcessUrl } from "./process-url.js";
import { Sparkline } from "./sparkline.js";

type DetailViewProps = {
	name: string;
	process: ProcessStatus | undefined;
	statusLoaded: boolean;
	history: HistorySample[];
	pending: Set<string>;
	rowErrors: Map<string, string>;
	onAction: (action: "stop" | "restart" | "start", name: string) => void;
};

export function DetailView({
	name,
	process,
	statusLoaded,
	history,
	pending,
	rowErrors,
	onAction,
}: DetailViewProps) {
	const busy = pending.has(name);
	const rowError = rowErrors.get(name);
	// See table-view.tsx's identical comment - a first start must not be routed through "restart".
	const neverStarted = process !== undefined && process.startedAt === undefined;

	return (
		<div>
			<p class="detail-back">
				<a href="#/">
					<BackIcon />
					All processes
				</a>
			</p>
			<div class="detail-toolbar">
				<div class="detail-heading">
					<h1>{name}</h1>
					<span
						class={`badge badge-status ${process?.alive ? "status-running" : "status-stopped"}`}
					>
						{process
							? process.alive
								? "running"
								: neverStarted
									? "not started"
									: "stopped"
							: statusLoaded
								? "unknown"
								: ""}
					</span>
				</div>
				<div class="detail-meta">
					{process?.url !== undefined && (
						<span>
							<ProcessUrl url={process.url} />
						</span>
					)}
					{process?.ports !== undefined && process.ports.length > 0 && (
						<span>Ports {formatPorts(process.ports)}</span>
					)}
					<span>
						PID{" "}
						<span class="badge badge-pid">
							{process ? displayPid(process) : "-"}
						</span>
					</span>
					<span>
						Started {process ? formatStarted(process.startedAt) : "-"}
					</span>
					<span>
						Restarts{" "}
						{process?.restartCount !== undefined ? process.restartCount : "-"}
					</span>
					<span>
						Uptime{" "}
						{process?.alive && process.startedAt !== undefined
							? formatUptime(process.startedAt)
							: "-"}
					</span>
				</div>
				<div class="detail-actions">
					{neverStarted ? (
						<button
							type="button"
							class="btn-icon btn-restart"
							disabled={busy}
							onClick={() => onAction("start", name)}
						>
							<StartIcon />
							{busy ? "..." : "Start"}
						</button>
					) : (
						<>
							<button
								type="button"
								class="btn-icon btn-stop"
								disabled={busy || !process?.alive}
								onClick={() => onAction("stop", name)}
							>
								<StopIcon />
								{busy ? "..." : "Stop"}
							</button>
							<button
								type="button"
								class="btn-icon btn-restart"
								disabled={busy}
								onClick={() => onAction("restart", name)}
							>
								<RestartIcon />
								{busy ? "..." : "Restart"}
							</button>
						</>
					)}
				</div>
			</div>
			<p class="row-error" hidden={!rowError}>
				{rowError}
			</p>
			{history.length > 1 && (
				<div class="charts">
					<div class="chart-card">
						<div class="chart-label">
							<span>CPU</span>
							<span class="chart-value">
								{formatCpu(history[history.length - 1].cpu)}
							</span>
						</div>
						<Sparkline values={history.map((sample) => sample.cpu)} />
					</div>
					<div class="chart-card">
						<div class="chart-label">
							<span>Memory</span>
							<span class="chart-value">
								{formatMemory(history[history.length - 1].memory)}
							</span>
						</div>
						<Sparkline values={history.map((sample) => sample.memory)} />
					</div>
				</div>
			)}
			<LogPane name={name} />
		</div>
	);
}
