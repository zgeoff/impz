# The RAM governor

The governor keeps the RAM of every awake imp under one budget, which the owner sets for the host.
Imps share the host with everything else on it, and a host that runs out of RAM kills processes at
random. So the governor admits every boot, wake and memory grow before it happens, asks the
lifecycle to sleep the least recently active imps to make room, and sleeps more when use passes the
budget between admissions ([enforcement](#enforcement)). The [lifecycle](./lifecycle.md) asks it for
room under the imp's lock; [elastic memory](./elastic-memory.md) covers the grows it admits.

## What it measures

The governor counts what each Firecracker owns: the anonymous and shared pages of its proportional
set size, from the kernel's per-process memory summary. It leaves out clean file pages on purpose. A
woken guest maps its memory file privately, so the pages it has only read are clean pages of that
file, which the host can drop and read again. A guest restored from a
[boot template](./boot-templates.md#ram) shares its template's file the same way. Counting those
pages would charge each woken imp for memory the host can take back at any time. A guest on huge
pages holds its memory in the host's pool, which neither count includes, so the governor adds the
VM's pool pages to what it owns ([huge pages](./huge-pages.md#ram)). The pages impd locks for boot
templates are the exception: the host cannot drop them, so the governor counts them as used beside
the VMs.

To answer for one VM, the kernel walks every page that VM maps, which takes longer the more memory
the guest uses. The governor therefore reads every awake VM's summary at once, off impd's event
loop. One read after another would hold every other request until the last read ended.

An admission skips that walk while use is well under the budget. The kernel keeps a count of each
process's resident anonymous and shared pages, and the governor reads that count without a page
walk. A page counts in full there and at most in full in the summary, so the counts never fall below
what the summaries would hold at the same moment, with KSM or without it. The governor sums the
counts as it sums the summaries, and when that sum and the new reservation fit the budget, it admits
with no walk. When they do not fit, it reads every summary and makes room as below.

The governor, the resource sampler, the idle loop, sleep and the host info read the host through
`HostResources`, and name a VM by its handle. On Linux the adapter reads the VM's group record to
find its processes, then reads `/proc`. It reads nothing when the process at that pid started at
another time than the record says, because the pid came round again. A reading that only some hosts
have, such as KSM or the huge page pool, is null on the others, and a caller checks for null before
it reads. The resource sampler also reads the VM's resident set size, which the interface exposes as
`readVmMemory`.

A VM that just booted or woke measures small for some seconds while it faults its pages in. So each
admission also leaves a reservation: a share of the memory for a cold boot, and for a wake the
larger of what the VM owned at its sleep and a floor. A reservation counts until the measurement
passes it, or for a bounded time.

## Admission

One admission runs at a time, under the governor's own lock. When the new imp's reservation fits
beside what is measured and reserved, it is admitted. When it does not:

1. Idle elastic guests give back the memory they can spare, which costs no imp its memory, and the
   governor measures again.
2. It picks the least recently active imp that it may sleep, and sleeps it, then measures and picks
   again. An imp is never a victim while it is held, has its lock taken, or has an open exec,
   proxied request, SSH connection or tunnel.
3. It sleeps one victim at a time, because after a skip or a failure the rest of a pick is stale,
   and sleeping the rest anyway could sleep imps for an admission that then gives up.

The governor never waits for a victim's lock: it holds admission, and a boot that waits on admission
may hold another imp's lock. A victim locked by the time its turn comes is skipped, as is one whose
sleep fails or whose snapshot the disk cannot take. When the imps it may sleep could not free enough
even all together, the request fails with `RAM_BUDGET_EXCEEDED` at once, before it sleeps any of
them, and the error includes the awake imps it could not sleep. An imp whose own memory is larger
than the whole budget is never admitted. A refusal that comes later, once a skip or a failure leaves
the rest short, still costs the sleeps done before it, and each of those imps wakes on its next
request. A caller of the wake proxy gets a 503 for a refusal; an API caller gets the error.

A boot or wake on huge pages must also fit the free pool of huge pages, and the governor sleeps no
imp to make pool room. On a host with a pool, a boot, wake or grow on ordinary pages must also fit
the budget less the pool ([huge pages](./huge-pages.md#ram)).

Work no caller waits on, such as a boot template's build, is admitted only into free room, never by
sleeping an imp.

### Priority imps

The owner can keep part of the budget for priority imps, the imps whose names match
`IMP_PRIORITY_IMPS` ([configuration](../../guides/configuration.md)). An imp that serves people
waiting on it, such as a chat assistant's sandbox, then wakes even when the other imps fill the rest
of the host.

For each image add or image build, impd boots a builder imp, which pulls or builds the image, and
removes the builder when the add or build ends. The governor matches the image's name against the
same patterns as an imp's name. When the name matches, the governor counts the builder as a priority
imp at each of its boots, and the builder draws on the kept RAM like any other priority imp. An
image named like a priority imp, such as `chat-notes` under the pattern `chat-*`, then adds or
builds even when the other imps fill the rest of the host. impd keeps the image's name only in
memory, and removes any builder left from before a restart.

The governor checks an admission against up to three limits: the whole budget, and on a host with a
pool, the budget less the pool and the pool itself. The whole budget and the pool each keep the full
`IMP_PRIORITY_RAM_MIB`, and the budget less the pool keeps `IMP_PRIORITY_ORDINARY_RAM_MIB`, which is
`IMP_PRIORITY_RAM_MIB` when unset. Each limit keeps that RAM less what the awake and admitted
priority imps measure and reserve against it. The pool and the budget less the pool share no pages,
so a priority imp on ordinary pages takes nothing from the RAM kept in the pool.

Set `IMP_PRIORITY_ORDINARY_RAM_MIB` below `IMP_PRIORITY_RAM_MIB` when the priority imps run on the
pool and elastic imps outside the patterns need the budget less the pool. At 0, a priority imp on
ordinary pages finds no RAM kept there and makes room by sleeping imps outside the patterns.

- A boot, wake or grow of an imp outside the patterns counts the kept RAM of each limit as in use.
  When it fits only by taking kept RAM, the governor refuses it with `RAM_BUDGET_EXCEEDED`, and
  writes the kept RAM and the patterns in the error message.
- To make room for an imp outside the patterns, the governor never sleeps a priority imp. A sleeping
  priority imp frees its RAM into the kept RAM, which the other imp cannot use.
- A priority imp can use the whole budget. To make room for it, the governor sleeps any imp that
  step 2 of the admission allows, priority imps included. The pool is the exception: no imp sleeps
  to make pool room, for a priority imp either.

The kept RAM counts only at admission. [Enforcement](#enforcement) treats every imp alike.

`system.info` reports the kept RAM of the whole budget as `ramPriorityKeptMib`, which is 0 when
`IMP_PRIORITY_RAM_MIB` is unset, so a caller can hold a launch of another imp that would not fit
beside it. `impz info --json` prints it.

## Enforcement

A guest can grow past its reservation, so measured use can pass the budget between admissions. On a
short tick, the governor sleeps least recently active imps while measured use is over the budget,
regardless of the idle timeout. When the imps it may sleep cannot bring use under the budget, it
sleeps all of them, to get as close as it can. This puts the host before availability: an imp that
served a request a moment ago can go to sleep. While use stays over, every boot and wake fails with
`RAM_BUDGET_EXCEEDED`, so an imp the governor slept does not wake only to sleep again.

impd writes each decision to the event log as a `GovernorDecision`, with the imps it slept and why.

## KSM

Kernel samepage merging lets the host keep one copy of a page that several guests hold. It is off by
default, and the owner turns it on for the whole host.

**CAUTION:** merged pages let one guest learn about another. A write to a merged page is slower,
because the kernel copies it first, so a guest can time its writes to learn which pages another
guest holds, and shared pages are a Rowhammer target. Imps run agent code that a prompt injection
can take over, so KSM is a trade the owner of a single-owner host accepts. The jailer does not
change it: the kernel merges physical pages whatever process, uid or namespace maps them.

Firecracker has no KSM setting, and its seccomp filter traps the call that would set one. So impd
starts each VM through a small launcher that marks the process's memory mergeable and execs the
jailer in place. The mark belongs to the process's memory and survives each exec. That needs Linux
6.10 or later, where the kernel scans an exec'd process, and impd refuses to start with KSM on an
older kernel. After each boot, wake and adopt, impd checks the mark, and reports a VM that lost it.

A merged page's share splits across the VMs that map it, so measured use falls by what KSM saves
with no change to the governor. A write splits a merged page again at write speed, faster than an
enforcement tick, so the governor keeps free, beside the budget, a headroom the size of what KSM
saves. At the full headroom, a split of every merged page at once still fits, and KSM lowers the
host's real RAM use without fitting more imps; a smaller headroom fits more imps and takes the risk.
A sleep then records a VM's unshared size, not its shared one, for the next wake's reservation.
