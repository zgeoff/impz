# Keep an imp awake while you work

Take a lease when your client needs an imp to stay awake between requests. Renew the lease while the
work runs and release it when the work ends. For a task you run by hand, set a timed hold with
`impz hold`. For the rules impd uses to put an imp to sleep, see
[Which imps can sleep](../architecture/guests/memory.md#which-imps-can-sleep).

## Take a lease from a client

1. Call `system.info` and check that `features.leases` is `true`. If the flag is missing, report
   that the server needs an upgrade before the client can lease the imp.
2. Call `leases.acquire({ name: 'workbench', label: 'index-build', ttlSeconds: 120 })` with
   credentials that have `exec` access to the imp. Start the work after the call returns. The imp is
   awake. Use the returned `until` as the lease deadline. If impd returns `RAM_BUDGET_EXCEEDED`,
   free RAM on the host before retrying. impd creates no lease when the call fails.
3. Before the deadline, call
   `leases.renew({ name: 'workbench', label: 'index-build', ttlSeconds: 120 })` with the same owner.
   For a two-minute lease, try renewing after one minute to leave time for a retry. Use the returned
   `until` to schedule the next renewal. If you get `LEASE_NOT_HELD`, check that you used the same
   owner and label. If the work still needs the imp, acquire a new lease before continuing. Renewing
   alone never wakes the imp.
4. When the work ends, including on error, call
   `leases.release({ name: 'workbench', label: 'index-build' })`. Check for `released: true` to
   confirm that you removed your lease. If the client exits before it can release the lease, the
   lease expires at its deadline.

## Owners

Use the same token to acquire, renew and release a lease. A dashboard session made with that token
and a key bound to it share the same owner. When you replace a token, any leases you take with the
replacement belong to a separate owner, even if you reuse the old token's name. If a tagged tailnet
node has no stable identity, use a token to take a lease or set a hold.

Ask someone with host-wide `manage` access who holds the leases counted under `otherCount` in
`impz ls --json`. You can release only your own client lease.

## Set a hold from the CLI

1. Run `impz hold workbench 15m` before starting work. impd records your hold and brings the imp up.
   If the boot or wake fails, the hold can still be in effect.
2. When you finish or abandon the work, run `impz hold workbench 0`. impd clears your hold and any
   hold left from before leases were introduced. The imp can stay awake if another caller still has
   a hold.

## Sleep, stop or move an imp during a lease

If sleep, stop or a move of a running imp returns `LEASED`, ask the client to release its lease or
wait for the lease to expire. When a forced sleep or stop changes the imp's state, impd ends its
client leases. To force the change, run `impz sleep` or `impz stop`. Holds survive an explicit sleep
or stop.

Use `impz move --stop` only when you can interrupt the work. impd can end client leases when it
stops the imp, before the move starts, even if the transfer later fails. impd copies the imp to the
destination without its leases or holds. Take any lease or hold you still need on the destination
before resuming work. See [Verifying the copy](../architecture/storage/moves.md#verifying-the-copy).
