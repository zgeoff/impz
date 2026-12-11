# Sessions

The user can leave a named terminal session and return to the same guest process. The guest agent
owns the process and its recent output, while a client attachment owns a connection and the right to
drive the terminal. If the user requests logging when the process starts, impd can keep output on
the host after the session ends. A reader that needs byte continuity resumes within one execution
and uses the reported gaps to tell which bytes it missed.

```mermaid
flowchart LR
    PTY["Guest process and terminal"] --> Agent["Guest agent with output history"]
    Agent -->|Terminal replay or raw bytes| Attachment["Client attachment"]
    Agent -->|Raw bytes| Tap["Log tap"]
    Tap --> Log["Host log"]
    Log --> Reader["Log reader"]
```

An execution generation identifies one run under a session name. The boot ID identifies the guest
boot in which that run started. A log tap is a read-only connection from impd to the guest agent
that copies raw terminal output and observes exit.

See [Guest lifecycle](./lifecycle.md) for what survives a sleep or a cold boot, and
[Authorization](../access/authorization.md) for the authority to open and keep a connection.

## Guest processes

A named session gives the guest agent ownership of the pseudoterminal, so losing the client leaves
the process running. For a plain exec, the agent sends a hangup if the connection closes while the
process is running. Keep detach separate from kill. When you kill a session, the agent frees its
name so you can start a new run while the old process winds down.

A named `start` on `/exec` can reuse the process already running under that name. The original
command, environment, capabilities and logging choice still apply. Keep the refusal when a start
requires dropping `CAP_SYS_ADMIN` and the existing session started without dropping it. The guest
requires a valid session name and a terminal for a named start. It caps the number of session
entries, including exited entries it still holds. An `attach` can open an existing session or report
`NO_SESSION`. It cannot create a replacement process.

After exit, the agent keeps the output tail and exit status and removes the entry when it
successfully writes the exit message to an attachment. A start with a matching resume request can
still recover an exited generation that the agent holds. A tap can read the exit without consuming
the attachment's chance to get it. The agent keeps a limited number of previous runs' final offsets
and exit statuses and can report the last one for the name even in `NO_SESSION`. The reader can use
that record to recognize a completed run after the bytes are gone.

## Client attachments

The guest agent gives terminal control to one attachment at a time. Validate a resume before handing
over control, so a resume the guest refuses leaves the current attachment in place. A successful
takeover ends the old attachment. Bound the output queued for an attachment and drop a reader that
falls behind, so a stalled client cannot hold up the guest process.

Impd counts open exec connections as activity. A detached session or a log tap does not hold the imp
awake by itself, though CPU and network activity can still keep it awake. The agent can keep the
process and output history across sleep even when the client has to reconnect. Impd can list
sessions from the last observation or from the list it saved at sleep, so the list can be stale.
With `wake: false`, impd returns `INVALID_STATE` when its state check finds the imp outside the
running state. Killing a session can wake the imp.

## Output after reconnect

A fresh terminal attachment gets bounded replay with an optional mode prelude, and supplying a size
can prompt a redraw on reattach. This is how the CLI reattaches after a lost connection. A client
using `resumeFrom` instead names the generation and the next raw output byte it needs. Count raw
bytes from the reported offset and exclude the prelude. The offset in a detach or exit message is
the starting offset plus the number of raw bytes impd passed to the socket. A reader resuming after
a loss should track the bytes it consumed.

For the same generation, the guest agent resumes exactly within its retained range, including at the
end. Before the range it reports a gap and starts at the first retained byte. Past the end it
refuses with `INVALID_RESUME` and reports the bounds. If the name now leads to a different
generation, the agent reports the change and starts at that generation's first retained byte. Keep
these outcomes distinct so a reader cannot mistake a replacement run or missing bytes for continuous
output. Impd adds recent cold boot records to offset-aware replies and to `NO_SESSION` replies that
carry a boot ID. Older agents can offer terminal replay without byte offsets.

## Host logs

Impd promptly tries to tap a newly logged generation and looks for logged generations in guest
activity reports. The agent refuses a tap if logging was off when the process started. For a logged
session, it can briefly hold terminal reads before untapped bytes would roll out of its buffer. It
lets the process carry on when that wait expires, so a logging failure can leave a gap. Impd resumes
a tap at the log's end when that offset is nonzero. When the guest reports a gap on resume, impd
preserves the offsets of the bytes it keeps. If a tap resume finds a different generation, impd ends
the old log and can open a separate log for the new run.

Impd stores segments at their original output offsets, outside the guest disk. It syncs segment
bytes before committing the metadata that counts them, then checks both when recovering a live log
so it can resume from the end it kept. A read names the session and generation and uses the bytes
retained on the host, so it can succeed while the imp sleeps or after a stop or checkpoint restore.
Impd refuses to read a generation it has no log for under that session name. Listing log metadata
takes read access. Reading or deleting the output takes exec access.

Keep the log end separate from the final output offset. Impd can end a log without knowing where the
process's output ended. A read at the log end returns no bytes, a read past it returns
`INVALID_RESUME`, and a read in a hole reports the gap. Impd marks an ended log complete when its
recorded start is zero and its byte count equals its recorded final offset.

Impd can decline a new tap at its live log limit, trim old output to bound storage, or stop logging
at the disk reserve or when it cannot trim enough. Those limits apply to the log, so the guest
process can continue. Age limits remove ended logs. Deleting a log closes its tap and writes a
durable deletion marker that blocks recreation while the marker exists. Keep pending tap and log
work tied to the imp's lifetime so it cannot write into a later instance of the same imp ID.
