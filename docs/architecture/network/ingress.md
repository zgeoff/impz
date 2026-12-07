# Ingress

Traffic reaches an imp's own servers through impd, by the wake proxy for HTTP, the SSH gateway,
tunnels from `impz proxy`, and reverse forwards that run the other way. The first three wake the imp
first; a reverse forward waits for a wake. impd listens inside the host container's own namespace,
the host publishes its ports on loopback only, and the tailnet reaches them through the container's
own tailscaled. A [public imp](#https-on-a-domain) is the one exception. For the WebSockets that
carry tunnels, see [the API](../control/api.md#exec-and-tunnels); for who may open them, see
[auth](../control/auth.md).

## The wake proxy

The proxy forwards HTTP and WebSockets to an imp's HTTP port. It picks the imp by the Host header or
by the port. On the proxy port, the first label of the Host header is the imp's host label, as
`<label>.imp.localhost` on the host or `<label>.<domain>` under an HTTPS domain. An imp with no
project has its name for a label, and an imp in a project has `<name>--<project>`. impd finds the
imp whose label equals the one in the Host header, and never splits a label into a name and a
project. A host that holds two imps with one label serves neither, and logs both at start. Each imp
also has a port of its own, set by its slot, and every request on it goes to that imp. Without an
HTTPS domain or per-imp names, the tailnet uses those ports, because MagicDNS has no wildcard names.
impd refuses to start when its own ports fall in the per-imp range.

For each request, the proxy asks the lifecycle for a running VM, which wakes a sleeping imp or boots
a stopped one, and then sends the request to the guest's address from the host container. When a
request needed a wake, its response gives the wake's duration in a header. The proxy sends
`Connection: close` upstream, so a finished request leaves no keep-alive socket in the guest that
would keep it awake. The proxy lifts its fetch's limit on a silent answer, so a long poll in the
guest or a long call to impd's API ends only when its client gives up, and when the client goes, the
upstream request ends. WebSockets are relayed message by message.

The proxy is open to anything that can reach it; the tailnet's ACL is the boundary. Browsers send a
host's cookies to every port of that host, and imps serve pages on other ports of impd's own host,
so the proxy strips the dashboard's session cookie from every request it forwards
([auth](../control/auth.md#the-dashboard-session)).

## HTTPS on a domain

With a domain of its own, impd serves every imp at `https://<label>.<domain>` on the tailnet, where
the label is the imp's name, or `<name>--<project>` for an imp in a project. It gets one wildcard
certificate for the domain by ACME's DNS challenge, renews it well before it expires, and points the
domain's wildcard record at the host's tailnet address. The TLS listener binds the tailnet address
and loopback only, so a port the container engine publishes to the internet never reaches it. It
hands each request to the wake proxy, and accepts exactly `<label>.<domain>` for an imp and
`<domain>`, or `IMP_API_HOST` when that is set, for impd's API, so the bare domain never reaches an
imp. When impd renews the certificate, it starts a second listener beside the old one and lets the
old listener's open connections finish, because Bun cannot change a running server's certificate.
For the setup and the records, see the [HTTPS guide](../../guides/https.md).

A public imp is the one route from the internet, and the owner opts each imp in. A second pair of
listeners, on every address, serves public imps only, behind credentials the owner sets per imp.
impd decides what a request may reach by the listener it arrives on, never by the client's address,
because a container engine's port publishing can make a public client look like the bridge. Anything
that is not a public imp gets the same not-found answer, so the internet cannot tell which names
exist. Each public imp has limits on open requests, wakes and wrong credentials, counted per imp,
and its own DNS record at the host's public address, which wins over the tailnet wildcard. A public
imp never moves to another host.

## Per-imp tailnet names

As an opt-in, each imp becomes a Tailscale Service of its own, served by the container's tailscaled
to a Unix socket that impd serves for that imp alone, so a request through the name wakes the imp as
any other does and can never reach impd's API. The socket is
`<data dir>/tailnet-names/sockets/<hash>.sock`, where the hash covers the imp's ID and its full
service name. The socket's listener reads the imp by ID on each request and answers 404 unless the
imp is on this host and its service name still gives that path. So a service that outlives its imp,
because impd failed to remove it, reaches nothing: the socket is gone, and no later imp takes its
path. impd checks no Host, `X-Forwarded-Host` or path to pick the imp. Tailscale sends
`Host: localhost` to a Unix target and keeps the client's Host in `X-Forwarded-Host`, so the socket
listener hands that value to the imp as its Host. The slot's port on the tailnet stays for direct
access, and its listener answers 404 once another imp holds the slot.

A pass reads the local serve config and the Tailscale API's services, then decides every step from
both. impd writes serve config only for a service this host owns or that no one has. For a service
that another owner holds, or that is gone from the tailnet, it only clears this host's serve config.

A pass publishes a socket target with one `tailscale serve set-config` call, which replaces every
handler of the service in one change to tailscaled. A failed write leaves the config as it was, and
no write leaves a part of the two handlers. A service whose config is anything but those two
handlers, such as one with an added mount or a root handler on another port, gets the same write.
When the write fails, or the socket goes away during it, impd clears the service unless it already
held exactly the two handlers to the imp's socket. So impd only ever writes the socket of the imp
that holds the name now, and a pass that finds any other target clears it. Another target survives
only while its clear fails, or, for a target that is not a slot's port, while the API call fails.

A service made before this change targets a slot's port, so it reaches whichever imp holds that slot
until a names pass replaces its target. A pass moves the service of a current imp to that imp's
socket in place, and clears the service of a gone imp. A service counts as made before this change
when any one of its handlers targets a slot's port, so a config that mixes a slot target with a
handler for another target gets the same repair. While the API call fails, a pass can't tell who
owns a service, so it clears every service with a slot target, a current imp's too, and a pass after
the API answers serves that imp again. If a clear fails, the old target survives until a later pass
clears it.

impd owns only the services it tagged and marked with this host's ID, and never overwrites one it
does not own. A service is named by the prefix and the imp's host label, and an imp whose service
name passes the 63 characters a tailnet allows, or ends in a hyphen, gets no service, which impd
logs. impd makes and removes the services in a pass after every create and destroy, and on a timer.
A failure fails that name only, never the create.

## The SSH gateway

The SSH gateway runs inside impd on `ssh2`, so it reaches the lifecycle, the activity counts and the
agent client directly; a separate SSH server would need the exec protocol again. The SSH user name
is the imp's name, and a login needs `exec` scope on it. The gateway accepts only public keys: a key
bound to a token, or one in the authorized-keys file. The key check, the scope check and the imp
lookup give the same refusal, and nothing before a verified signature for a known imp touches the
imp. A login opens an SSH connection in the activity counts and starts the wake, and channels wait
for it.

A shell, a command or SFTP is an agent exec, as `impz exec` is, and SFTP runs the system drive's
server, so every image gets SFTP. A local forward dials from inside the guest through the agent, so
it reaches servers that listen on the guest's loopback only, and a remote forward listens in the
guest through the agent. Agent forwarding puts a socket in the guest whose clients become channels
back to the user's ssh-agent. Client input waits until the agent connection took the last chunk, so
a slow guest holds back the client's SSH window instead of growing impd's memory. `ssh2` has no
post-quantum key exchange, and recent OpenSSH clients warn about it.

## Tunnels and reverse forwards

`impz proxy` makes ports in an imp reachable on the caller's machine. The CLI listens locally and
opens one tunnel WebSocket per TCP connection, and impd wakes the imp and dials the port inside the
guest through the agent, so a server on the guest's loopback is reachable. An open tunnel counts as
a connection, so it keeps the imp awake, and a forced sleep resets it. A reverse forward runs the
other way: impd asks the agent to listen on a socket or a port in the guest, and each client that
connects becomes a relay to the caller's machine. A reverse forward belongs to its caller and its
imp. A listener with no clients keeps nothing awake, so a forward alone lets the imp sleep; the CLI
waits for the imp's next wake on the event stream, without waking it, and listens again.
