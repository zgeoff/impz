# Finishing the tunnel migration

## What moves together

In the [early move](../plan.md#folders-that-move-early) for 17.16, register `/tunnel` and remove its
old reservation and mount together. Move both directions of forwarding into `features/tunnels`. Keep
the shared channel helpers in the driver and authenticate before upgrade in the API listener.

Require [a stable identity](../../../services/daemon/src/features/tunnels/DESIGN.md#who-can-connect)
for reverse forwarding in this change. Record each refused open or listen once, including refusals
during lookup and capacity checks. Run the tunnel tests against the new route.

## When the shared services take over

Use [access](../services/access.md) to identify the caller and check permission to run commands.
Keep the removal signal separate from changes to grants. A signal that also fires when grants narrow
would end established connections.

Use [guest access](../core/holding-an-imp.md) for each connection. Count the use before waiting for
the imp’s turn.

| Request        | If the guest sleeps                        | When to release the counted use                                           |
| -------------- | ------------------------------------------ | ------------------------------------------------------------------------- |
| Forward        | Wake it.                                   | On failure or when the connection ends.                                   |
| Reverse listen | Wake it.                                   | Take no counted use. Close a listener that opens after the caller leaves. |
| Reverse accept | Wait for the imp’s turn without waking it. | On cancellation, failure or when the connection ends.                     |

Share the [guest listener](../contract/services/guest-listener.ts) with [SSH](./ssh.md). Recheck the
original VM after waiting. Keep the
[two capacity limits](../../../services/daemon/src/features/tunnels/DESIGN.md#how-to-read-the-limits)
distinct.

Keep the current answer if the VM changed during the wait. Impd sends an error message with
`the listener is gone from this guest` and no error code, then closes with 1000. Defer the
`NOT_FOUND` code for that case to [step 17](../plan.md#17-the-other-folders-and-the-api).

Check the forward and reverse journeys and the tunnel tests before removing the adapters.
