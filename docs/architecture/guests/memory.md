# Guest memory

impd admits boots, wakes, and memory growth against a shared host RAM budget. It budgets for both
RAM that imps hold now and RAM that admitted work can take before it shows up in host measurements.
When room runs short, impd can ask running guests for spare memory before it puts an imp to sleep.
Firecracker reports how much memory the guest has added or returned, which lets impd coordinate
changes to the limit on the host.

A reservation is a temporary charge for RAM that impd has agreed to let an imp use. An elastic imp
boots with base memory and can add memory up to its configured maximum. Plugged memory is the
additional memory the guest currently holds.

See [guest lifecycle](./lifecycle.md) for how impd commits a sleep or wake, and
[isolation](../isolation.md) for what the host and guest cgroups contain.

## RAM charges

In its proportional RAM measurements, impd charges Firecracker's anonymous and shared-memory pages
by their share. It adds explicit huge pages, which Linux accounts for separately, and boot template
pages that impd locks in RAM outside any VM. Use host measurements for budget decisions and guest
statistics for sizing the guest. Firecracker's balloon can return the backing for free pages even
when the guest's configured size stays the same.

For whole-budget admission, impd charges the greater of a running imp's measured RAM and its live
reservation. It also charges reservations for imps still starting. The reservation lifetime exceeds
the agent readiness timeout to cover measurement lag. Keep the check and the charge together under
the admission lock so two requests cannot spend the same room. Waiting foreground requests go ahead
of queued background work, including growth and enforcement. Boot and wake admissions can skip the
more expensive proportional measurements when the cheaper resident counts already fit.

When Kernel Same-page Merging (KSM) combines identical pages, impd keeps a configurable share of the
net savings as admission headroom because guest writes can split those pages again. Periodic
enforcement uses measured usage, including locked RAM. Reservations and KSM headroom affect what
impd can promise, so they do not by themselves trigger enforcement sleeps.

## Huge pages and priority RAM

When the host has a reserved pool of explicit 2 MiB pages, impd subtracts the pool from the whole
budget and floors the ordinary RAM budget at zero. A guest on pool pages still uses ordinary RAM for
the part of its host footprint outside the pool. Elastic guests can use transparent huge pages when
enabled and supported, but those pages still count as ordinary RAM because they come from outside
the pool.

Keep the pool check separate from the RAM reservation. Firecracker can fault in pool pages after
admission and can die if the pool runs dry. impd therefore requires enough free pages for the whole
incoming guest, the pages awake guests can still take, and guests already admitted but not yet
awake. Read the pool after sampling what awake guests hold, so a page fault between reads cannot
make the same page look available twice. A pool shortage is a refusal before the governor tries to
sleep other imps for the request. For snapshot restores on the pool, Firecracker needs access to
`userfaultfd`.

impd keeps RAM for names matching `IMP_PRIORITY_IMPS`. For builders, it can match the image name.
The unused share counts against other admissions. impd calculates that share separately for the
whole budget, ordinary RAM, and the pool, so priority guests on ordinary pages cannot use up the
share kept in the pool. Periodic enforcement can sleep priority imps when measured usage is over
budget.

## Boot and wake reservations

Check the configured maximum against the applicable budget before trying to make room, so a guest
whose maximum exceeds that budget cannot displace other imps. For a cold boot, reserve a configured
share of the base memory. For a wake, reserve the greater of the RAM recorded at sleep and the
configured wake minimum. With KSM enabled, impd measures the sleep charge without the anonymous-page
sharing discount, because the wake must allow for those pages before they merge again.

An ordinary RAM shortage on wake can produce `no-room` if the imp is eligible to boot on pool pages.
The fallback boots a fresh guest if it wins its own admission. impd reports a RAM shortage as
`RAM_BUDGET_EXCEEDED` when it refuses the request. If it still cannot admit the request after a
victim ran out of snapshot space, it can return that disk error. In a RAM refusal, the user can see
the names of protected imps they can manage. See [authorization](../access/authorization.md).

Background boot template builds and replays of the wake operation's resume step can use free room
only. When replaying the undo of a sleep or resuming a fork source after restart, the same kind of
admission refusal leaves the VM paused for reconciliation. Keep these checks even when the VM or its
saved memory already exists, because reservations live in daemon memory.

## Which imps can sleep

When making room by sleeping imps is allowed, the governor first tries to unplug spare memory from
elastic imps that have no tracked connections or lifecycle work. It measures again before picking an
imp to sleep, because guest unplug progress does not establish how much host RAM is free. To free
ordinary RAM, it picks sleep candidates from imps off the pool. For a non-priority admission it
leaves priority imps out of the sleep candidates, since sleeping them can leave more RAM kept for
priority use. For growth it protects the growing imp from both reclaim and sleep.

The governor tries candidates in order of least recent activity. The sleep path takes the imp's
lifecycle lock without waiting and checks for an open tracked connection, an active hold, or a
builder. Keep the lock attempt nonblocking, because a boot can hold that lock while it waits for
admission. The idle timer uses additional activity signals, such as guest CPU and TCP, and checks
for newer recorded activity when it takes the lifecycle lock. The governor can pick an imp before
its idle timeout elapses.

The governor sleeps an imp for a request only while eligible victims appear able to cover the
remaining shortfall. It remeasures after a sleep and skips a failed or contended victim on that
pass, so a request can still fail after some imps have gone to sleep. When measured RAM is already
over budget, enforcement keeps trying eligible victims even if it cannot reclaim enough from them.

## Plugging and unplugging memory

Keep enough base memory for kernel allocations. impd asks Linux to online hot-plugged memory as
movable so it can migrate pages away during unplug, and the guest kernel needs base memory for its
own allocations. impd rejects a maximum below the base or above four times the base. For an elastic
imp, both sizes must align to Firecracker's plug blocks. The rounded device region can exceed the
configured growth range, so the controller still caps growth at the user's maximum.

The controller uses Firecracker's balloon statistics to detect low available memory or sustained
swap-in, with major faults as a fallback for missing swap-in counts. Growth requires guest-agent
support and a reservation for the step and its kernel bookkeeping. Under the lifecycle lock, impd
tries to raise the host cgroup allowance before requesting a plug. Where the host enforces the
memory cgroup, its limit includes overhead above the guest's size. If sleep takes the lock first or
impd reads back a different target after a failed request, it gives back the grow reservation. If
the reply is lost and impd cannot rule out a plug, it keeps the reservation and the higher allowance
it requested.

Treat the size impd requests, the size the guest has plugged, and the total the guest reports as
separate readings. The guest can take time to plug a block, and the balloon's total can lag even
after that block lands. After requesting growth, the controller waits for the plug and gives the
statistics a bounded time to catch up before growing again. When the periodic controller finds a
stalled change, it requests the size already plugged and backs off in that direction.

Leave room for the guest to read back what it still has in swap. Normal shrink waits for sustained
spare memory. Recent swap-in can postpone an unplug or stop it at the size the guest has reached,
even under pressure or before sleep. For scheduled cuts, wait for the unplug to settle and defer the
cut while measured RAM exceeds the smaller guest size. The agent sizes a hotplug guest's workload
limit from Linux's reported memory total. It bounds a cut by current workload use plus a reserve,
and keeps the current limit if it cannot read that use.

Before sleep, impd gives an elastic guest a bounded chance to unplug spare memory and can record an
allowance for plugged memory with the snapshot's wake charge. Set the host cgroup allowance from
that record before loading the snapshot. Reset the allowance to base memory on a cold boot, so a
fresh guest does not inherit the previous guest's growth.
