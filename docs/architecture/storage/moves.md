# Moves between hosts

A move gives an imp from one host, the source, to another, the target. Either host can stop at any
moment, and any message between them can be lost, so one commit on the source decides who has the
imp. Before that commit the imp belongs to the source, and after it to the target. Each host stores
what it is about to do before the other host can hear of it, so after a restart it goes on from its
own record. A lost answer can delay the end of a move, and can't leave two usable imps or none.

```mermaid
sequenceDiagram
    participant S as Source
    participant T as Target
    S->>T: check
    S->>S: claim and stop the imp, capture its disk
    S->>T: open the ticket
    T->>S: read the index and the files
    T->>T: create the imp under a claim
    T->>S: accept
    S->>S: commit: the imp is given away
    S-->>T: moved, with the grants that are left
    T->>T: commit: the imp is here
    T->>S: done
    S->>S: remove its copy
```

A ticket is the row that each host keeps about one move, under an ID that both share. Its phase says
how far that host has come. A claim marks an imp as belonging to one piece of work. impd then
refuses everybody else who wants to change the imp, except to take a grant away from it.

[Saved disks and memory](./artifacts.md) covers how impd stores the files that a move sends, and
[Guest networking](../network/guest-networking.md) the link that a guest's memory expects.

## Tickets

A phase changes in the same transaction as the claim, the imp and the holds that the phase is about,
so a restart never finds a phase that its records contradict. One loop on each host takes a ticket
one step on from its phase, and tries a failed step again, so each step has to be safe to repeat. A
call between the hosts gets the same answer the second time while the two still trust each other,
because the host that asks may have lost the first one.

A move is no durable operation: the work belongs to two hosts, and outlives the imp on one of them.
A ticket stays when its imp goes, so a late question still gets its answer, and a host that goes
back to an older copy of its database can find out which imps it gave away.

## What the source sends

The source asks the target whether it would take the imp before it touches the imp, so a target that
is full, or has an imp of that name, leaves a running imp running and a sleeping imp its memory. An
imp whose move fails after the stop stays stopped on the source.

The source claims the imp before it stops it, and exports it in the same commit, so nothing can be
added to the imp after its copy is written. A grant can still be taken away, which
[the hand-over](#the-sources-outcome) accounts for. The ticket holds every file of the copy until it
ends, so a file stays readable after somebody removes the checkpoint that it belongs to.

The files cross oldest first, each as the blocks in which it differs from the one before, and the
imp's own disk crosses last. Blocks mean the same on XFS and on ZFS, so neither host has to know how
the other stores a disk. A file keeps its ID and its digest on the target, which skips one that it
has already, such as when an imp moves back. The index that the source signs names the digest of
everything that it sends, and the target keeps no file whose bytes don't match.

## The source's outcome

The target creates its copy under a claim, hidden from everybody, and stores that it is about to ask
before it sends `accept`. From then on it drops nothing by itself: the source may have given the imp
away and only its answer may be lost. The target asks until it hears an outcome.

The source answers `accept` with one commit that stores the outcome, and answers every later
`accept` from what it stored. In that commit it exports the imp again, because a grant may have been
taken away since the first export. The target removes each grant that the second export lacks in the
commit that ends its claim, so nobody can use the imp there with a grant that was taken back.

The target sends `done` only once that commit is stored, because `done` makes the source remove the
only other copy. A source that gave its imp away removes nothing until it hears `done`, however long
that takes. Such a wait shows among the host's warnings, and ends when the other host answers.

Either side can give a move up before the source commits, and the source gives up an offer that
nobody reads. The two outcomes exclude each other in the source's database, so an abort that comes
too late is refused, and a target that asks afterwards hears which one was first.

## Trust

Each host signs its calls and its answers with a key of its own, and listens only to a host whose
key an operator pinned. A host reads that trust again in the transaction that acts on a call, so
ending the trust stops a move at its next step.

The target keeps the grants of an imp only when its operator trusted the source with `--grants`. The
call that starts a move goes to the source alone, so a target that kept grants unasked would let a
caller on the source attach the target's own secrets by name. The target reads the setting when it
creates the imp and again when it ends its claim, because the operator can change it in between.

## Saved memory

The target wakes the memory of a sleeping imp as it is, so everything that the memory names has to
be the same there: the Firecracker version, the snapshot format, the host kernel, the CPU, the data
folder, the storage backend and the subnet. The source compares them before it claims the imp. When
the memory can't wake on the target, the source refuses the move, names every reason and leaves the
imp asleep. With `--stop` it discards the memory, and moves the imp stopped.

The source refuses these sleeping imps in the same way:

- An imp with an IPv6 address of its host, which it can't take along.
- An imp on a private network, because the network belongs to one host. An imp can join a network
  while the source still compares the two hosts, so the source reads the networks again in the
  commit that claims the imp.
- A fork that hasn't woken yet, whose memory still names the disk of the imp that it was forked
  from.

The guest reaches its network through a namespace that looks alike on every slot, so the imp can
take any free slot on the target.

The guest has its system drive open while it sleeps, so a target that lacks that drive takes it
along with the memory. See [Guest lifecycle](../guests/lifecycle.md) for the wake.

## Upgrades with an open move

impd can't tell which host owns an imp whose move began on a release with another form of a move, so
an upgrade refuses while one is open. The database stays as it was, and the message names each move
with the way to settle it. Settle each one on the release that is running, then upgrade.

`deploy/upgrade.sh` makes the same check on the host that is still running, before it puts any imp
to sleep. It asks impd for its open moves, which includes an imp that was given away and whose
target hasn't said `done`. An impd that has no such call keeps its moves in older tables, and the
script reads those. A release before `v9.0.0-rc.16` has no SQLite client in its image, so on such a
host the new impd makes the first check, when it starts.
