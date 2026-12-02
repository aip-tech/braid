# The daemon owns every app restart; a worker lives for one app run

Every way an app restarts (a manual restart, a `dependsOn` cascade, `watch`, `autoRestart`) goes through the process's slot in the daemon, and each restart forks a fresh worker. The worker is a thin shim that runs one app, reports its pid and how it exited, and stops it on request. We chose this so there is one restart path and one hook runner with one cancellation rule: before this, the worker restarted apps itself for `watch` and `autoRestart` while the daemon re-forked workers for everything else, and most lifecycle race bugs sat where those two paths met.

## Consequences

- A watch restart pays for a Node fork (roughly 50 to 100ms). Don't move watching back into the worker to save it; that recreates the second restart path.
- File watching, the autoRestart backoff and the `beforeRestart` hook run in the daemon.
