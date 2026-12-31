# SSH gateway

An SSH client names the imp by ID, name or `project/name`. The gateway handles shells, commands,
`scp`, `sftp` and forwarding, including the client's SSH agent. The guest image needs no SSH server.

SSH authenticates the client before asking the imp to wake. A successful login holds one SSH use
even when the client opens no channel. Closing the connection or stopping its VM releases the use.
The login remembers the imp's ID so a new imp with the same name can't inherit the connection. A key
offered without a signature can pass the public-key query. The signed request establishes the
caller.

The gateway checks token-bound keys before the optional `authorized_keys` file. The file is enabled
by default. Removing a line from it affects subsequent logins. Revoking a token or its bound key
ends its connections. The gateway gives the same login refusal for a bad signature, an unknown key,
an unknown or hidden imp, and a caller without access.

At most 32 clients can wait to log in, with 30 seconds and six tries each. Impd sends a keepalive
every 15 seconds after login and drops a client after three misses.

## Channel lifetime

Each channel checks access again against the current imp. The daemon opens programs through the
shared Programs service. Each program open writes an SSH audit row, including when the login wake
refuses it. One channel tells the client of a failed wake, and the next one tries again. A forced
sleep ends streams on that VM. The same SSH connection can open a program that wakes the imp again.

Local forwards can reach the guest's loopback and Unix sockets outside `/run/imp`. Remote TCP
forwards bind on guest loopback. An accepted guest client belongs to the VM where the listener
opened. Agent forwarding compares that VM with the current one before passing `SSH_AUTH_SOCK` to a
program. The caller's key stays with its SSH agent.

Each reverse forward accepts at most 64 concurrent clients. A login accepts at most 16 agent
channels and closes any additional agent channel immediately. Before a program starts, the gateway
accepts `LANG` and names matching `LC_[A-Z_]+` and refuses other environment requests. If the guest
stream ends without an exit event while the client is connected, the gateway reports `HUP`.

## Startup and shutdown

The SSH part opens its listener during startup and returns its closer to impd. `IMP_SSH_PORT`
defaults to 22. Setting it to zero skips listener and key setup. The host key lives in the data
directory, readable by impd alone, so a restart keeps the host identity that clients know. Logins
and their channels live in memory. A configured listener that fails to open leaves impd running. The
log and the `SSH_OFF` health warning give the reason. During shutdown, impd closes SSH connections
before putting imps to sleep.

For client setup, see the [SSH guide](../../../../../docs/guides/ssh.md).
