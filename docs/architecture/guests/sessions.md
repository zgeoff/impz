# Sessions

You can leave a named terminal session and return to the same guest process. The guest agent owns
the process and its recent output. Through its attachment, the client holds a connection and the
right to control the terminal. If you request logging when the process starts, impd can keep output
on the host after the session ends. To read a continuous stream of bytes, resume within the same
execution and check the reported gaps for missing bytes.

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
over which impd copies raw terminal output and sees when the process exits.

See [Guest lifecycle](./lifecycle.md) for what survives a sleep or a cold boot, and
[Authorization](../access/authorization.md) for the authority to open and keep a connection.

## Guest processes

The guest agent owns a named session's pseudoterminal, so the process keeps running when the client
disconnects. For a plain exec, the agent sends a hangup if the connection closes while the process
is running. Keep detach separate from kill. When you kill a session, the agent frees its name so you
can start a new run while the old process winds down.

When you send a named `start` on `/exec`, the agent can reuse the process running under that name.
The command, environment, capabilities and logging choice from that run still apply. Refuse a start
that requires dropping `CAP_SYS_ADMIN` if the existing session started with that capability. The
guest requires a valid session name and a terminal for a named start. It caps the number of session
entries, including exited entries it still holds. Use `attach` to open an existing session. The
agent can return `NO_SESSION` and never starts a replacement process for an attachment.

After exit, the agent keeps the output tail and exit status and removes the entry when it
successfully writes the exit message to an attachment. With a matching resume request, you can use
start to recover an exited generation that the agent still holds. When impd reads the exit through a
tap, the agent keeps the exit available for an attachment. The agent keeps a limited number of
previous runs' final offsets and exit statuses and can report the last one for the name even in
`NO_SESSION`. Use that record to recognize a completed run after the bytes are gone.

## Client attachments

The guest agent gives terminal control to one attachment at a time. Validate a resume before handing
over control, so a resume the guest refuses leaves the current attachment in place. When a new
attachment takes control, the agent ends the old attachment. Bound the output queued for an
attachment and drop a reader that falls behind, so a stalled client cannot hold up the guest
process.

Impd counts open exec connections as activity. Impd does not keep the imp awake for a detached
session or a log tap alone. CPU and network activity can still keep the imp awake. The agent can
keep the process and output history across sleep even when the client has to reconnect. Impd can
list sessions from the last observation or from the list it saved at sleep, so the list can be
stale. With `wake: false`, impd returns `INVALID_STATE` when its state check finds the imp outside
the running state. Killing a session can wake the imp.

## Output after reconnect

When you open a fresh terminal attachment, you get bounded replay with an optional mode prelude. The
CLI opens a fresh attachment after a lost connection. If you supply a terminal size on reattach, you
can prompt a redraw. To resume by byte offset, pass the generation and the next raw output byte you
need in `resumeFrom`. Count raw bytes from the reported offset and exclude the prelude. The offset
in a detach or exit message is the starting offset plus the number of raw bytes impd passed to the
socket. When you resume after a lost connection, track the bytes you've consumed.

When the generation matches, the guest agent resumes at any offset in the retained range, including
at the end. For an offset before the range, the agent reports missing bytes with `gap` and starts at
the first retained byte. For an offset past the end, the agent returns `INVALID_RESUME` and the
bounds. If the session name now points to another run, the agent reports `generation_changed` and
starts at that run's first retained byte. Impd adds recent cold boot records to offset-aware replies
and to `NO_SESSION` replies that carry a boot ID. Older agents can offer terminal replay without
byte offsets.

## Host logs

Impd tries to open a tap soon after a generation starts with logging on. It looks for logged
generations in guest activity reports. The agent refuses a tap if logging was off when the process
started. For a logged session, the agent can briefly pause terminal reads before its buffer drops
bytes that impd has yet to read through a tap. The agent lets the process continue when the wait
expires, so a logging failure can leave a gap. Impd resumes a tap at the log's end when that offset
is nonzero. When the guest reports a gap on resume, impd preserves the offsets of the bytes it
keeps. If impd finds a different generation when it resumes a tap, it ends the old log and can open
a separate log for the new run.

Impd stores segments at their original output offsets, outside the guest disk. It syncs segment
bytes before committing the metadata that counts them, then checks both when recovering a live log
so it can resume from the end it kept. To read a log, specify its session and generation. Impd reads
the bytes it kept on the host, so you can read them while the imp sleeps or after a stop or
checkpoint restore. Impd refuses to read a generation it has no log for under that session name.
Listing log metadata takes read access. Reading or deleting the output takes exec access.

Keep the log end separate from the final output offset. Impd can end a log without knowing where the
process's output ended. When you read at the log end, impd returns no bytes. Past the log end, impd
returns `INVALID_RESUME`. If you read from a hole, impd reports the gap. Impd marks an ended log
complete when its recorded start is zero and its byte count equals its recorded final offset.

Impd can decline a new tap at its live log limit, trim old output to bound storage, or stop logging
at the disk reserve or when it cannot trim enough. The guest process can continue when impd applies
those limits to the log. Impd removes ended logs based on age. When you delete a log, impd closes
its tap and writes a durable deletion marker. Impd refuses to recreate the log while the marker
exists. Keep pending tap and log work tied to the imp's lifetime so it cannot write into a later
instance of the same imp ID.
