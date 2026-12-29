# SSH gateway

SSH authenticates the client before asking the imp to wake. A successful login holds one SSH use
even when the client opens no channel. Closing the connection or stopping its VM releases the use.
The login remembers the imp's ID so a new imp with the same name can't inherit the connection. A key
offered without a signature can pass the public-key query. The signed request establishes the
caller.

## Channel lifetime

Each channel checks access again against the current imp. The daemon opens programs through the
shared Programs service. Each program open writes an SSH audit row, including when the login wake
refuses it. A forced sleep ends streams on that VM. The same SSH connection can open a program that
wakes the imp again.

Local forwards can reach the guest's loopback and Unix sockets outside `/run/imp`. Remote TCP
forwards bind on guest loopback. An accepted guest client belongs to the VM where the listener
opened. Agent forwarding compares that VM with the current one before passing `SSH_AUTH_SOCK` to a
program.

## Startup and shutdown

The SSH part opens its listener during startup and returns its closer to impd. It keeps its host key
in the data directory. A configured listener that fails to open leaves impd running. The log and the
`SSH_OFF` health warning give the reason. When SSH is disabled, the feature skips listener and key
setup. During shutdown, impd closes SSH connections before putting imps to sleep.

For client setup, see the [SSH guide](../../../../../docs/guides/ssh.md).
