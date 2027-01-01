# The imps API

The feature serves `imps.create`, `list`, `get`, `start`, `wake`, `stop`, `sleep`, `update`,
`resizeDisk`, `url`, `explain` and `remove`. Another feature serves each other call of the `imps`
group, such as `imps.fork`.

It also builds the view of an imp that a caller gets. A view joins the imp's own fields with the
fields that other parts add, such as its open sessions. It says whether the caller may run commands
in the imp, and lists what the caller may ask of it now: that depends on the caller's rights, the
state that the view shows, a claim on the imp and parked work. An imp that the caller can't see is
left out of a list, and any other answer about it is `NOT_FOUND`. Another feature whose answer has
an imp asks for the same view through `call.showImp`.

Because the view needs the fields of every part, impd builds this feature from the list of the other
parts. A part that is late or fails is named in the view's `missing`, and the rest of the view
stays. `imps.url` joins the addresses that the parts give in the same way.

The composition root supplies the commands on an imp. Each one takes the call's own check, and
decides on the imp again once it has the imp's turn. A caller whose access ended during the wait
changes nothing. A command gives back the imp as impd stored it, and the feature builds the view
once the imp's turn has ended. The event log and a restored backup show an imp through the same
view, without what depends on the caller.

`imps.explain` answers with what keeps an imp awake, who claims it, its parked work, its last cold
boots, and whether its next boot will be cold. impd reads the answer from the imp's row, its files
and its own memory, and never from the event log, because impd prunes that log.

A create is stored work from the moment the imp is recorded: its answer names the operation, and
impd goes on with the disk and the boot when the caller's wait is over. A retry with the same key
follows the first create, so it ends with the same imp or the same failure. The caller's access is
read again for a retry, since the imp may have moved out of the caller's sight.

The [imps API design](../../../../../docs/design/features/imps-api.md) defines the calls and their
answers, and lists what is still open.
