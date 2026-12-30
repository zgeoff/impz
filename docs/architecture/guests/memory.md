# Guest memory

impd admits boots, wakes, and memory growth against a shared host RAM budget. It counts the RAM imps
hold now and the RAM admitted work can use before the host measures that use. When RAM runs short,
impd can ask running guests to return spare memory before putting an imp to sleep. impd uses
Firecracker's report of how much memory the guest has added or returned to coordinate changes to the
host limit.

A reservation is a temporary charge for RAM that impd has agreed to let an imp use. An elastic imp
boots with base memory and can add memory up to its configured maximum. Plugged memory is the
additional memory the guest currently holds.

See [guest lifecycle](./lifecycle.md) for how impd commits a sleep or wake, and
[isolation](../isolation.md) for what the host and guest cgroups contain.

## RAM charges

impd counts Firecracker's share of anonymous and shared-memory pages in its proportional RAM
measurements. It adds explicit huge pages, which Linux accounts for separately, and boot template
pages that impd locks in RAM outside any VM. Use host measurements for budget decisions and guest
statistics for sizing the guest. Firecracker's balloon can return the backing for free pages even
when the guest's configured size stays the same.

impd charges each VM, and one imp can have two, such as when an old VM outlives its stop. When
checking the whole RAM budget, impd charges the greater of a VM's measured RAM and its live
reservation, and the reservation of a VM still starting. The charge ends when impd records that the
VM stopped, or proves that it is gone. Keep the reservation alive past the agent readiness timeout
to cover measurement lag. Keep the check and the charge together under the admission lock so two
requests cannot reserve the same RAM. Waiting foreground requests go ahead of queued background
work, including growth and enforcement. When the cheaper resident counts fit the budget, impd can
admit a boot or wake without taking the more expensive proportional measurements.

When Kernel Same-page Merging (KSM) combines identical pages, impd keeps a configurable share of the
net savings as admission headroom because guest writes can split those pages again. Periodic
enforcement uses only measured usage, including locked RAM. Account for reservations and KSM
headroom when admitting requests.

## Huge pages and priority RAM

When the host has a reserved pool of explicit huge pages, impd subtracts the pool from the whole
budget and floors the ordinary RAM budget at zero. A guest on pool pages still uses ordinary RAM for
the part of its host footprint outside the pool. Fixed guests take the pool when it is on. Elastic
guests take it only with `IMP_ELASTIC_POOL_PAGES=on`. Their plugged memory comes from the pool too,
because Firecracker gives the hot-plug region the guest's page size. Without that setting they can
use transparent huge pages when enabled and supported, and those pages still count as ordinary RAM
because they come from outside the pool.

impd charges an elastic guest on the pool its base memory plus what it has plugged, has asked to
plug or has been admitted to plug, whichever is largest. impd takes the page type from what is
recorded for the VM or its saved memory, never from the setting, so turning the setting off leaves a
running guest's pages reserved. The charge and the check that admits it share one lock, so a boot
and a grow can't claim the same pages. A grow of a guest on the pool is never bounded by the
ordinary budget.

- **Grow.** impd checks the pool for the step before it raises anything. A short pool first takes
  spare memory back from idle elastic imps on it, and sleeps none. If the pool is still short, impd
  refuses the grow, logs it, and the guest asks again later. If the reply to a plug request is lost,
  the higher charge stays until the guest can be read.
- **Shrink.** The charge falls only once the unplug has settled and the host counts no more pool
  pages in the guest than the smaller size holds. A plug that stalls settles at what the guest has
  plugged.
- **Sleep and fork.** A snapshot of a guest on the pool writes only the pages the guest holds. For a
  woken guest, Firecracker writes them over a copy of the memory it last woke from. That takes no
  page the guest wasn't charged for, so a guest can sleep on a spent pool. After a failed snapshot,
  the next one works the same way, because Firecracker reads what the guest holds afresh each time
  and needs no dirty page log. Only a woken guest whose earlier memory can't be copied takes a full
  snapshot. That one reads the base memory and every slot with a block plugged. If the guest has
  memory plugged, impd first charges the pool memory that the VM has mapped readable, or the base
  and whole hot-plug region where that is unknown or the guest is still moving blocks. If the pool
  has no room, the sleep or the fork fails and the imp keeps running.
- **Failed stop.** A VM that outlives its stop may still run, so impd charges it at its maximum
  until it is gone, also after impd restarts.
- **Wake.** impd charges the base plus the plugged size saved with the snapshot, or the maximum when
  no size is saved.
- **Restart.** impd reads each running guest's plugged and requested sizes, and the pool pages it
  holds. A guest that can't be read counts its maximum until it can.

### The cap on pool pages

impd caps each elastic pool VM's cgroup at its charge with the cgroup's hugetlb limit, raising the
cap before a plug and lowering it after an unplug settles. The page handler of a woken VM runs in
the same cgroup, so the pages it serves count too. A guest that keeps to its plugged memory never
needs a page past the cap, so impd charges blocks rather than whole slots.

The cap doesn't stop root in a guest that works against impd. Firecracker maps a whole hot-plug slot
while any block in it is plugged, so root can touch blocks that were never plugged. When the cap
refuses the page, KVM can retry the fault in a kernel worker. The worker runs outside the VM's
cgroup, so the guest gets the page if the pool has one free. Without that retry, the VM dies. On a
woken VM, the page handler that fails to copy the page kills Firecracker.

impd accepts that risk. Such a guest can take pages up to its base and whole hot-plug region, past
its charge. If the pool then runs dry, another imp's VM can die. That imp loses its running
processes and keeps its disk.

Without the hugetlb cgroup controller impd can't cap a VM. It then charges each elastic pool imp its
base and whole hot-plug region from admission until its VM exits, and logs that once at start. impd
also charges that much at admission to a VM whose limit it can't write. It lowers the charge of a
running VM only when the VM's process is in the capped cgroup and that cgroup was charged for every
pool page the VM holds, because the kernel leaves a page's charge behind when a process changes
cgroup.

Keep the pool check separate from the RAM reservation. Firecracker can fault in pool pages after
admission and can die if the pool runs dry. impd therefore requires enough free pages for the whole
incoming guest, the pages awake guests can still take, and guests already admitted but not yet
awake. A VM that resumes counts only the part of its charge it doesn't hold yet. Guests take pages
and give them back while impd reads, so impd samples each guest's pool usage before and after it
counts the free pages, and keeps the lower figure. The whole charges of all guests must fit the
whole pool too, because a guest can give pages back and take others between two samples.

If the pool is short of pages, impd refuses the request before the governor tries to sleep other
imps. For a cold boot of an elastic imp, impd boots the guest outside the pool instead, as it would
with `IMP_ELASTIC_POOL_PAGES` off, and records the pages the guest got. A short pool never moves a
wake off the pool. For snapshot restores on the pool, Firecracker needs access to `userfaultfd`.

impd keeps RAM for imps whose names match `IMP_PRIORITY_IMPS`. For builders, impd can match the
image name. The unused share counts against other admissions. impd calculates that share separately
for the whole budget, ordinary RAM, and the pool, so priority guests on ordinary pages cannot use up
the share kept in the pool. Periodic enforcement can sleep priority imps when measured usage is over
budget.

## Boot and wake reservations

Check the configured maximum against the applicable budget before trying to make room, so a guest
whose maximum exceeds that budget cannot displace other imps. For a cold boot, reserve a configured
share of the base memory. For a wake, reserve the greater of the RAM recorded at sleep and the
configured wake minimum. With KSM enabled, impd measures the sleep charge without the anonymous-page
sharing discount, because the wake must allow for those pages before they merge again.

An ordinary RAM shortage on wake can produce `no-room` if a fixed imp is eligible to boot on pool
pages. An elastic imp is never eligible, so its refused wake leaves it asleep. impd boots a fresh
guest if it admits the fallback boot request. impd reports a RAM shortage as `RAM_BUDGET_EXCEEDED`
when it refuses the request. If it still cannot admit the request after a victim ran out of snapshot
space, it can return that disk error. In a RAM refusal, the user can see the names of protected imps
they can manage. See [authorization](../access/authorization.md).

The governor alone knows which VMs hold a grant, and it refuses a launch without one. The grant
lasts from admission until the VM is gone. If Firecracker exits before a wake loads its memory, impd
launches it again on the same grant, so no other imp can take that memory in between.

Background boot template builds, and the boots and wakes that impd finishes after a restart, can use
only free RAM. impd charges every VM it finds on the host before that unfinished work asks for RAM.
After a restart, an admission refusal never costs an imp its processes. impd leaves the imp asleep
with its memory when the guest it was waking hasn't run yet, and adopts a guest that already runs
even without room. When replaying the undo of a sleep or resuming a fork source after restart, the
same kind of admission refusal leaves the VM paused for reconciliation. Keep these checks even when
the VM or its saved memory already exists, because reservations live in daemon memory.

## Which imps can sleep

When making room by sleeping imps is allowed, the governor first tries to unplug spare memory from
elastic imps that have no tracked connections or lifecycle work. It measures again before picking an
imp to sleep, because guest unplug progress does not establish how much host RAM is free. To free
ordinary RAM, the governor considers only imps that run outside the pool. For a non-priority
admission, it skips priority imps because sleeping them can increase the share of RAM set aside for
priority use. When making room for growth, the governor neither reclaims memory from the growing imp
nor puts it to sleep.

When the governor measures RAM, it rules out each imp that a feature has claimed, such as an image
builder or an imp that is moving. It tries the others in order of least recent activity. Before
sleeping an imp, take its lifecycle lock without waiting and check for an open tracked connection,
an active hold, or a claim. Keep the lock attempt nonblocking, because a boot can hold that lock
while it waits for admission. The idle timer uses additional activity signals, such as guest CPU and
TCP, and checks for newer recorded activity when it takes the lifecycle lock. The governor can pick
an imp before its idle timeout elapses.

The governor sleeps an imp for a request only while eligible victims appear able to cover the
remaining shortfall. It measures RAM again after each sleep. If it cannot get an imp's lock or put
the imp to sleep, it skips that imp for the pass. A request can still fail after some imps have gone
to sleep. When measured RAM is already over budget, enforcement keeps trying eligible victims even
if it cannot reclaim enough from them.

impd limits how long one request may spend making room, so a slow disk cannot hold up the queue
behind it for long. At the limit, impd tries no other victim and refuses the request with
`SERVICE_UNAVAILABLE`, which tells the caller to try again. It never interrupts the sleep already
under way. The next request waits for that sleep to finish, and can then use the memory it freed.

## Plugging and unplugging memory

Keep enough base memory for kernel allocations. impd asks Linux to online hot-plugged memory as
movable so it can migrate pages away during unplug, and the guest kernel needs base memory for its
own allocations. impd rejects a maximum below the base or above four times the base. For an elastic
imp, both sizes must align to Firecracker's plug blocks. Cap growth at the user's maximum because
rounding can make the device region larger than the configured growth range.

The controller uses Firecracker's balloon statistics to detect low available memory or sustained
swap-in, with major faults as a fallback for missing swap-in counts. Growth requires guest-agent
support and a reservation for the step and its kernel bookkeeping. Under the lifecycle lock, impd
tries to raise the host cgroup allowance before requesting a plug. Where the host enforces the
memory cgroup, its limit includes overhead above the guest's size. impd releases the growth
reservation if the sleep operation takes the lock first or if impd reads back a different target
after a failed request. If the reply is lost and impd cannot rule out a plug, it keeps the
reservation and the higher allowance it requested.

Treat the size impd requests, the size the guest has plugged, and the total the guest reports as
separate readings. The guest can take time to plug a block, and the balloon can take longer to
report the new total. After requesting growth, the controller waits for the plug and gives the
statistics a bounded time to catch up before growing again. When the periodic controller finds a
stalled change, it requests the size already plugged and backs off in that direction.

Leave room for the guest to read back what it still has in swap. Normal shrink waits for sustained
spare memory. Recent swap-in can postpone an unplug or stop it at the size the guest has reached,
even under pressure or before sleep. For scheduled cuts, wait for the unplug to settle. Defer the
cut while measured RAM exceeds the smaller guest size. The agent sizes a hotplug guest's workload
limit from Linux's reported memory total. It bounds a cut by current workload use plus a reserve,
and keeps the current limit if it cannot read that use.

Before sleep, impd gives an elastic guest a bounded chance to unplug spare memory and can save its
plugged size with the snapshot's wake charge. Before loading a snapshot, set the host cgroup
allowance using base memory plus any saved plugged size. Reset the allowance to base memory on a
cold boot, so a fresh guest does not inherit the previous guest's growth.
