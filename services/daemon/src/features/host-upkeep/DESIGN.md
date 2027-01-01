# Host upkeep

The feature reports what the host runs, how full it is and whether a new imp would fit. It also
takes the calls that clean up unused files and copy the database for an upgrade.

Each part of impd reports its own fact about the host. The feature joins those facts into one
answer, so impd builds the feature from the list of the other parts. When a part's fact is late or
fails, the answer names it as missing and holds the rest. The whole answer fails when impd can't
read its imps, their sessions, how each one booted, the memory in use, the disk or the tailnet.

A part also lists its warnings, the faults that stay until somebody acts. The feature itself warns
of parked work and of a disk with little room left. `/health` gives every warning to anyone who
reaches the API, so no message names an imp. `system.info` gives them too, and names the parked
operations to a caller who may read the host.

A clean-up is a stored operation, so it goes on when its caller leaves, and its report is there for
whoever asks later. When impd stops in the middle, the next start runs it again. One clean-up runs
at a time. It cleans the files first and the kept secret values second. When one of them fails, the
report says so, and the other is still cleaned.

The composition root supplies the clean-up, the database copy and the check of a new imp. They
belong to the storage and the core, and the feature only decides who may ask for them.

The [host upkeep design](../../../../../docs/design/features/host-upkeep.md) defines the calls and
their answers, and lists what is still open.
