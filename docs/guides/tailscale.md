# Tailscale

The host container joins the tailnet as one node, tagged `tag:imp` (set other tags with
`IMP_TAILSCALE_TAGS`; this guide assumes the default). Every imp is reachable through that node on
its own port. For the URLs, see
[Networking](../architecture/network/guest-networking.md#wake-proxy); for the variables, see
[configuration](./configuration.md#host-container).

To put the host on a tailnet, give the container a key, add the [ACL](#how-it-works), then
[verify reachability](#verify-reachability). The ACL is the boundary: it decides which members reach
the host and its imps.

## How it works

`host/scripts/tailscale-up.sh` runs inside the host container. The key comes from
`TAILSCALE_AUTHKEY`, or from the file at `IMP_TAILSCALE_AUTHKEY_FILE` (the
[NixOS module](./nixos.md#the-tailscale-key) mounts one). With neither a key nor saved node state it
does nothing. Otherwise it:

1. Replaces `/etc/resolv.conf` with public resolvers (`IMP_DNS`, default `1.1.1.1,8.8.8.8`) if it
   points at `100.100.100.100`. See [DNS](#dns).
2. Starts `tailscaled` in kernel TUN mode (`tailscale0`) unless one already runs. The container has
   `NET_ADMIN`, `/dev/net/tun` and its own netns, so the TUN device and routes never touch the host.
3. With saved state, waits up to 15 s for the saved node to be `Running`. Then:
   - If the node is `Running` under the wanted hostname and control server, with the tags in
     `IMP_TAILSCALE_TAGS` when that is set, it skips the login and never uses a key, because a key
     would make a second node. `deploy/bootstrap.sh` blanks the key once the node has joined.
   - If the node is `Running` under another hostname or control server, it logs in again with the
     key at step 4. Without a key it keeps running as it is.
   - If `IMP_TAILSCALE_TAGS` is set and the running node has other tags, it logs in again with the
     key at step 4. Without a key the node goes down.
   - If the node needs a login (`NeedsLogin`: it logged out, or Tailscale deleted it after a long
     time offline), it goes on to step 4 with the key, and fails without one.
   - If the node is still `Starting` after 15 s (no network yet), the script counts it as good and
     returns. In the background it waits up to 30 minutes for `Running`, or for a login, which it
     then makes with the key.
4. Runs
   `tailscale up --auth-key=file:... --hostname=${IMP_TAILSCALE_HOSTNAME:-imp} --advertise-tags=${IMP_TAILSCALE_TAGS:-tag:imp} --accept-dns=false --reset --timeout=60s`.
   The key goes through a 0600 temp file, or the key file itself, so it never shows in argv. With
   `IMP_TAILSCALE_LOGIN_SERVER` set, it passes `--login-server` in place of `--advertise-tags`
   ([Headscale](#headscale)).
5. Waits for `Running` and prints the tailnet IP and MagicDNS name.

`host/scripts/tailscale-down.sh` runs `tailscale logout` and stops `tailscaled`. Logout deletes an
ephemeral node at once. A plain container stop does **not** log out.

Add the ACL `autogroup:member -> tag:imp:*`. Members reach the host on any port. The host (and so
any imp traffic that leaves through it) cannot open connections to members. Replies to member
connections pass. With more than one host, add `tag:imp -> tag:imp:7070`, so hosts can reach each
other's impd API for [moves](./hosts.md#the-acl). Guests never use that rule: their egress refuses
`100.64.0.0/10`.

## Headscale

Set `IMP_TAILSCALE_LOGIN_SERVER` to point the node at a [Headscale](https://headscale.net) control
server in place of Tailscale's. Headscale refuses a pre-auth key join that advertises any tag, and
gives the node the tags of its key instead, so `tailscale-up.sh` advertises none. Make the key with
its tags:

```sh
headscale preauthkeys create --tags tag:imp-e2e
```

The tag check of step 3 works the same way: set `IMP_TAILSCALE_TAGS` to the tags the key must give.
A tag other than `tag:imp`, such as the e2e harness's `tag:imp-e2e`, needs its own ACL lines. A node
on another control server, such as Tailscale's, joins the server in `IMP_TAILSCALE_LOGIN_SERVER`
with the key and `--force-reauth`, which `tailscale` needs to change servers. Without a key it stays
where it is, and `tailscale-up.sh` says so on stderr. `bun run test:headscale` joins a Headscale
tailnet in Docker this way.

## State and ephemeral keys

State lives in `/var/lib/imp/tailscale` (`IMP_TAILSCALE_STATE_DIR`). `IMP_TAILSCALE_STATE_DIR=mem`
keeps the node in memory and its TLS certificates in `/var/lib/imp/tailscale`, so an HTTPS name
still works; the e2e harness uses it.

By default impz keeps the node state on disk even with an ephemeral key, because the name matters
more than the node lifetime:

- With persisted state, a restart reuses the same node: same IP, same name. This was checked by
  killing `tailscaled` and running `tailscale-up.sh` again: the IP stayed the same.
- With `mem`, every start registers a new node. The old node stays until Tailscale removes it, so
  the new one becomes `imp-1`, `imp-2` and so on. The URLs change.

Tailscale deletes an ephemeral node that stays offline. Tailscale picks how long it waits, and a
reinstall can take that long. After that, the saved state no longer works: `tailscale-up.sh` sees
`NeedsLogin` and joins again with the key, which registers a fresh node with a new IP (and the old
name, if it is free). Without a key the node stays off the tailnet.

For a long-lived host, use a non-ephemeral, tagged key, or an OAuth client
(`--auth-key=tskey-client-...?ephemeral=false`). Tagged nodes have no key expiry. Keep the ephemeral
key for smoke tests.

**CAUTION:** Remove a test container without `tailscale-down.sh` and its node stays on the tailnet
as an offline orphan until Tailscale deletes it. The next node with that hostname gets a `-1`
suffix.

impd reports the name the node got (the first label of its MagicDNS name) in `impz info` and uses it
in `impz url`, so the URLs follow a `-1` suffix. The orphan keeps the plain name: `imp` then
resolves to a dead node. Find the node by its IP (`impz info`), not by `HostName`, which both nodes
share.

## Tailnet identity

impd can give tailnet members access to its API without a token: `IMP_TAILNET_IDENTITIES` maps
logins and tags to scopes, and impd checks each connection with `tailscale whois`. For the rules and
how impd keeps them safe, see [Tokens and identities](./tokens.md#tailnet-identity).

## URL scheme

| URL                                                   | Routes to                                    |
| ----------------------------------------------------- | -------------------------------------------- |
| `http://imp:<20000+slot>/`                            | the imp in that slot (one listener per slot) |
| `http://imp:7080/` with `Host: <label>.imp.localhost` | Host-header routing, same as local           |
| `http://imp.<tailnet>.ts.net:...`                     | the same, by full MagicDNS name              |

`imp` alone resolves on member devices through the MagicDNS search domain. Both the short name and
the FQDN were checked from WSL and from Windows.

## HTTPS with `tailscale serve`

`tailscale serve` gives HTTPS per port, with a Let's Encrypt cert for the node's FQDN. Checked on
this tailnet (HTTPS certs are on, `CertDomains` lists the node):

```sh
tailscale serve --bg --https=20000 http://127.0.0.1:20000
tailscale serve --bg --https=21000 http://127.0.0.1:20000
```

- Both answer `https://imp.<tailnet>.ts.net:<port>/` from WSL and from Windows.
- Serve takes the port on the tailnet IP even when the backend listens on `0.0.0.0` with the same
  port. Plain HTTP to that port then fails (`Client sent an HTTP request to an HTTPS server`). So a
  port is either HTTP or HTTPS on the tailnet, not both.
- The cert is for one name only. HTTPS works only with the FQDN, not with `imp` or the IP.
- The first request waits for ACME issuance (some seconds). It needs working DNS (see below).
- `--tcp=<port> tcp://127.0.0.1:<port>` forwards raw TCP; `--tls-terminated-tcp=<port>` adds TLS in
  front of a raw TCP backend. Both bypass HTTP, so no Host-header routing.

impd does not use `tailscale serve` for per-port URLs; only [per-imp names](#per-imp-names) use it.
With a domain of your own, impd terminates TLS itself, with a wildcard certificate, and every imp
gets a name instead of a port ([HTTPS](./https.md)). A serve config on 443 or 80 takes that port
before impd sees the traffic, so impd warns about one at start. Serve config is part of the node
state, so it survives restarts with persisted state.

## DNS

Docker and Podman copy the host's resolv.conf into the container. On a host that runs Tailscale with
MagicDNS (this WSL machine does), that is `nameserver 100.100.100.100`. A normal container reaches
the host's quad100 through the host. The imp host container runs its own `tailscaled`, which
captures `100.64.0.0/10` in its own netns. With `--accept-dns=false` its quad100 has no upstream, so
every lookup fails, including ACME for `tailscale serve`. `tailscale-up.sh` rewrites resolv.conf in
that case. `scripts/dev/dev.sh` also starts the host container with `--dns 1.1.1.1 --dns 8.8.8.8`.

## Per-imp names

With `IMP_TAILNET_NAMES=1`, each imp also gets a name of its own on the tailnet,
`https://<prefix><label>.<tailnet>.ts.net` and `http://` the same, with no port. The label is the
imp's name, or `<name>--<project>` for an imp in a project. The prefix is `IMP_TAILNET_NAME_PREFIX`,
empty unless you set it. impd makes each name a
[Tailscale Service](https://tailscale.com/kb/1552/tailscale-services): a virtual IP and a MagicDNS
name that this host serves. Per-imp names are off by default.

**CAUTION:** The tailnet-names suite runs per-imp names on a test tailnet
([development](../runbooks/development.md#end-to-end-tests)), but the unit tests use fake API
answers and `tailscale serve status` output. Before anyone turns `IMP_TAILNET_NAMES` on, replace
those fakes with what a live run returns for a name a device holds and for a served name.

**NOTE:** [A domain of your own](./https.md) is the recommended way to give imps names. It needs no
API credential, puts no name in the tailnet's service list, and one wildcard certificate covers
every imp. Use per-imp names when you have no domain to give impd.

### What it needs

Tailscale v1.86 or later on the host (the image's is newer), and on the tailnet:

1. The tag `tag:imp-svc`, which tag:imp and admins may set, a rule that lets tag:imp hosts serve
   services that carry it, and a grant that lets members reach them:

   ```json
   {
     "tagOwners": { "tag:imp-svc": ["tag:imp", "autogroup:admin"] },
     "autoApprovers": { "services": { "tag:imp-svc": ["tag:imp"] } },
     "grants": [{ "src": ["autogroup:member"], "dst": ["tag:imp-svc"], "ip": ["80", "443"] }]
   }
   ```

   The autoApprovers form is the documented one. A grant to a service tag is the documented way to
   reach services, and the tailnet-names suite reaches each service's virtual IP through it.
   Tailscale's docs do not say which tag owner a service made through the API needs, so admins own
   the tag too.

2. An OAuth client with the `services` scope and nothing more, and the tag `tag:imp-svc`. impd
   defines and deletes the services with it.
3. HTTPS certificates turned on for the tailnet, for the `https://` names.

**CAUTION:** The `services` scope reaches every service on the tailnet, not only impd's. impd
changes only services it made (see [ownership](#ownership)), but the secret can change any of them.
Keep it in a file only root can read, and give it no other scope.

### Set it up

1. Write the client to a file, mode 0600:

   ```sh
   mkdir -p /var/lib/imp/tailnet-names
   install -m 600 /dev/null /var/lib/imp/tailnet-names/oauth.json
   cat > /var/lib/imp/tailnet-names/oauth.json <<'JSON'
   {"clientId": "<client id>", "clientSecret": "<client secret>"}
   JSON
   ```

   impd reads it each time it needs a token, so the secret is never in its env, in `impz info` or in
   a log line. impd refuses a file that group or others can read. To keep the file elsewhere, set
   `IMP_TAILNET_OAUTH_FILE`.

2. Once the fakes in the caution under [Per-imp names](#per-imp-names) are replaced, set
   `IMP_TAILNET_NAMES=1` in the host's env file and restart the host container. Set
   `IMP_TAILNET_NAME_PREFIX` to put a prefix on every name, for example `imp-` for `imp-box`.

3. `impz url <name>` prints the name once it works, after the https URL of a domain and before the
   others. `impz info` counts the live names and lists each one that failed, with the reason.

### What impd does

- A pass runs at start, after every create and destroy, and every 10 minutes. It reads the tailnet's
  services, then for each imp:
  1. Reads the service again just before any write. If one by that name exists and is not this
     host's, impd never overwrites it: that imp's name fails with
     `svc:<prefix><label> exists and this host does not own it`. The API has no conditional write,
     so a service someone makes in the moment between that read and the write is overwritten.
  2. Writes the service, `svc:<prefix><label>`, with ports `tcp:80` and `tcp:443`.
  3. Serves it with one `tailscale serve set-config --service`, HTTP on 80 and HTTPS on 443, both to
     `unix:<data dir>/tailnet-names/sockets/<hash>.sock`, a socket that impd serves for this imp
     alone. A request on it wakes a sleeping imp, as a tailnet request to its port does. impd
     rewrites a service whose stored config is not exactly those two handlers, an extra mount
     included. The write replaces every handler of the service at once, so a failed write leaves the
     config as it was.
- For a service of this host's that no imp has any more, impd takes the imp's lock, checks that no
  imp has the name, then runs `tailscale serve clear` and deletes the service. There is no
  `tailscale serve drain` first: the imp is gone, so no connection through it is left to finish.
- impd writes serve config only for a service that this host owns or that no one has. It clears its
  serve config for a service that is gone from the tailnet or that another owner holds, and never
  writes it.
- When a write for an imp fails, impd clears any other target the service held. Another target stays
  only while that clear fails, or, for a target that is not a slot's port, while the API call fails:
  with no answer from the API, impd writes nothing and clears only a slot-port target.
- A service whose imp is gone, and whose removal failed, points at a socket that no listener serves.
  It reaches nothing, and not the imp that takes the old imp's slot, until a pass removes it.
- A service made before impd served sockets targets the imp's port on loopback, and reaches
  whichever imp holds that slot until the first pass after the upgrade. That pass moves the service
  of a current imp to that imp's socket, and clears the rest. While the API call fails, a pass can't
  tell who owns a service, so it clears every service on a slot's port, a current imp's too, and the
  next pass after the API answers serves that imp again. If a clear fails, impd logs it and the
  service stays on its old target until a pass clears it.
- A failure (the API, a name a device holds, a missing policy) fails that name only. It never fails
  the create, and the next pass tries again.

A request through a name reaches the imp like any other: the Host header is the name,
`X-Forwarded-For` is the member's tailnet IP, and `Tailscale-User-Login` names the member. It can
never reach impd's API, whatever its Host says.

### Ownership

A service is this host's when it has the tag `tag:imp-svc` and the comment `imp host <id>`. The ID
is in `<data>/tailnet-names/host-id`, made on first use. It lives in the data dir, not in the node,
so a node that registers again under an ephemeral key still owns its services. A second imp host on
the tailnet has its own ID and never touches the first one's services.

If the host-id file is lost (a wiped data dir, a restore without it), impd makes a new ID, and every
name fails with `exists and this host does not own it`: the services still carry the old one. To
recover, take the old ID from any of the services' comments (the Services page of the admin
console), write it back, and restart the host container:

```sh
printf '%s\n' '<old id>' > /var/lib/imp/tailnet-names/host-id
chmod 600 /var/lib/imp/tailnet-names/host-id
```

Or delete those services in the admin console; the next pass makes them again with the new ID.

### Limits

- Each name gets its own Let's Encrypt certificate on first HTTPS use, and every certificate is in
  the public Certificate Transparency logs. Anyone can read the names of your imps there, with your
  tailnet's name.
- Let's Encrypt allows 50 new certificates a week for each registered domain, and each
  `<tailnet>.ts.net` counts as one. Many new imps in a week, or other HTTPS names on the tailnet,
  can reach it; the first HTTPS request to a new name then fails until the week rolls on. Plain
  `http://` keeps working.
- A service cannot take a name a device already has. That imp's name fails; set a prefix.
- A service name is one DNS label, so it holds at most 63 characters and cannot end in a hyphen. An
  imp whose prefix and label together break either limit gets no tailnet service, `impz url` prints
  none for it, and `impz info` lists it as failed with that reason.

## Limits

- No wildcard MagicDNS names, so no `<label>.imp.<tailnet>.ts.net`. Per-imp URLs on the tailnet are
  per-port, unless you give impd a domain of your own ([HTTPS](./https.md)) or turn on
  [per-imp names](#per-imp-names).
- A plain `tailscale serve` port has one cert for one name, the node's FQDN.
- The host is one node: one IP and one name for all imps, besides the virtual IPs and names that
  per-imp names add.

## Verify reachability

The `tailscale` suite of the end-to-end harness checks the tailnet through a member the harness
starts:

```sh
scripts/test-e2e.sh --only tailscale
```

It waits for impd's node to come up, checks DNS inside the host container, then fetches an imp by
the node's IP, MagicDNS name and short name, on the imp's own port and on the proxy port. Last, it
sleeps the imp and checks that a tailnet request wakes it. The suite needs no key: the harness
starts a Headscale tailnet of the run's own ([the e2e tailnet](../runbooks/e2e-tailnet.md)).
`scripts/test-e2e.sh --clean` logs the node out with `tailscale-down.sh` before it wipes the
instance.
