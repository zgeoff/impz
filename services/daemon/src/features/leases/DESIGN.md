# Keeping an imp awake

Take a lease when a job must keep running through quiet periods. Set a hold when you want to leave
an imp on but still let someone stop it. Both keep the imp awake through idle checks and attempts to
free memory.

## Which calls wake the imp

To write a lease or hold, you need a stable identity and permission to run commands on the imp. The
root token has both. A caller without a stable identity can still list leases. Two callers can use
the same label without changing each other’s leases. A replacement token starts with no leases, even
if you reuse the name.

| Call                                 | When the clock starts | What happens if the imp is asleep                                           |
| ------------------------------------ | --------------------- | --------------------------------------------------------------------------- |
| `leases.acquire`                     | After the imp wakes   | You get the full duration. If the wake fails, you get no new lease.         |
| `leases.renew`                       | When you renew        | The imp stays asleep. If the lease has ended, you get `LEASE_NOT_HELD`.     |
| `imps.hold` with a positive duration | When you set the hold | The imp wakes. If the wake fails, the hold still applies at the next start. |

Choose a lease duration of 10 seconds to one hour. Acquiring the same lease again or renewing it
never shortens it. You can shorten a hold, or set it past the last date the host can represent to
give it no end.

Use `leases.release` to end your lease or hold. The label `hold` is reserved for holds. You can list
and release your holds. Setting a hold for zero seconds also clears a hold from an older host that
recorded no holder. Neither way of releasing a hold wakes the imp.

## Who sees a lease

Use `leases.list` to see only your live leases and holds on imps where you can run commands. You can
filter by imp name or ID and by label. When you read the imp itself, you see your own leases and a
count of the others. Host managers see every holder in both views. Events disclose no holder
identities.

## What happens when an imp stops

You can ask to stop or sleep an imp with a hold. The hold stays in place. With a live lease, you get
`LEASED` and a summary of the leases that blocked the request. A move that needs to stop the imp
follows the same rule. Save the blocking rows privately with the refusal. When returning the
refusal, show only the holders the caller may see. Never reread the table to build the answer
because a lease can end or a new one can start before the answer goes out.

If you force a stop or sleep, you end only the leases still blocking it when the stop succeeds. A
failed stop leaves the leases alone. So does a request to stop an already stopped imp. Leases and
holds survive a restart of the daemon. A move leaves both behind and reports how many it skipped.

## Changing leases

Write each lease change and the imp’s awake deadline in one transaction. Use the latest end among
the live rows, counting holds too. Clear the deadline when no live rows remain. Idle sleep and
memory reclamation rely on that deadline.

See the
[shared wiring rules](../../../../../docs/design/core/features-and-wiring.md#what-you-edit-to-add-a-feature)
when you change a declaration.
