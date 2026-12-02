# braid

braid runs a set of local development processes together under one daemon, restarting, ordering and stopping them as a unit.

## Language

**Process**:
One entry in the user's braid config, identified by its name. It outlives any single run of its command.
_Avoid_: service, task, job

**App**:
The user's own command that a process runs. Each restart starts a new run of the app.
_Avoid_: child, program

**Worker**:
braid's own short-lived process that carries out one run of an app, standing between the daemon and the app.
_Avoid_: wrapper, runner

**Stack**:
Every process under one daemon, taken together.
_Avoid_: group, project, fleet

**Slot**:
One process's place in the stack and the lifecycle state it is in right now.
_Avoid_: entry, handle

**Worker channel**:
The connection between the daemon and one worker, over which the worker's lifecycle reaches the daemon.
_Avoid_: IPC, pipe
