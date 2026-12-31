# Host upkeep

The feature answers for the host as a whole: what it runs and how full it is, whether a new imp
would fit, the clean-up of unused files, and a copy of the database for an upgrade.

Each part of impd reports its own fact about the host. The feature joins those facts into one
answer, so impd builds it from the list of the other parts. A fact that a part can't read in time is
named in the answer as missing, and the rest still arrives.

The composition root supplies the clean-up, the database copy and the check of a new imp. They
belong to the storage and the core, and the feature only decides who may ask for them.

The [host upkeep design](../../../../../docs/design/features/host-upkeep.md) defines the calls and
their answers, and lists what is still open.
