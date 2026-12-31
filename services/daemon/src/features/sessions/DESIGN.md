# Sessions

Sessions owns the terminal list and host logs for named guest sessions. It keeps the logs through
the `LogStore` port, whose files sit in `drivers/session-logs`. Programs still owns start and
attach. Opening a tap streams raw bytes without taking terminal control or reserving an exec use.

The last live observation belongs to a VM ID. A busy guest can use that observation. When impd sees
the VM leave, it discards the observation. A sleeping imp uses a detached list bound to its active
memory artifact. Event replay also checks the VM that supplied the observation. For older saved
rows, the current view uses a list corroborated by the active artifact’s legacy metadata.

The stop hook reads the list while the guest can still answer. The sleep operation writes the list
with the commit that publishes sleeping memory. When a part refuses sleep or the snapshot fails, the
captured list has no row to publish. Recovery without a fresh list leaves the new sleep's list
unknown. Legacy snapshot writers keep the old form for existing readers, including move senders.
Imported memory cannot supply the local Sessions row on a receiving host.

## Log folders and recovery

Migration 087 assigns a random folder identity to existing imps eligible for legacy import. Startup
adopts the legacy folder by recording that identity inside the folder, then renaming the folder to
its assigned name. Retrying either side of the rename checks the marker before using the folder. A
new imp gets a different folder identity even if it returns with the same imp ID. Cascade deletion
drops the reference, and the sweep removes unreferenced folders.

When startup has reconciled VMs and claims, Sessions repairs each live log to its durable count. It
closes logs for guests that are gone, then serves reads. A surviving guest resumes the tap from the
count and reports a gap when its ring has passed that offset. During shutdown the stop hook can copy
the last available bytes after the API closes. The final log flush runs after the sleep pass and
before operations and storage close. Before the flush, Sessions waits for the log work under way and
opens no log after it. The next start writes an end that the shutdown missed.
