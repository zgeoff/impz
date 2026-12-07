# Tokens and identities

When you own an imp host, decide who may call its impd: make each client a token limited to its
scope and its imps with `impz token new` ([manage tokens](#manage-tokens)), and give it secrets or
image names only when it needs them.

Every call to impd runs as someone: a token, the dashboard session made with one, an SSH key, or a
tailnet member. Each has a scope, and it can be limited to some imps.

## The root token

impd makes the root token on its first start and keeps it in `<dataDir>/token`
(`/var/lib/imp/token`), readable by the owner only. It has every scope on every imp, and it is not
in the token list: `impz token rm` cannot remove it. To change it, stop impd, delete the file and
start impd again. A new root token ends every dashboard session.

## Scopes

Scopes nest: `manage` includes `exec`, and `exec` includes `read`.

| Scope    | What it may do                                                                                                                                                                                                                                                                                                                                                        |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`   | List and read: imps, URLs, egress policies, checkpoints, sessions, services, images, secrets (names and grants only), networks, the audit logs, the event stream, `impz info`, and the backup list for a token with no imp patterns.                                                                                                                                  |
| `exec`   | Run things in imps: `impz exec`, `impz console`, `attach`, `impz proxy` and its reverse forwards, and ticket requests for the dashboard console. Start, stop, sleep, wake and hold an imp, and take its [leases](./leases.md); kill a session; add, restart and remove a service, and `impz logs`.                                                                    |
| `manage` | Create, destroy and fork imps; resize a disk; set an egress policy; `impz set` CPU limits and HTTP port; checkpoints; `impz cp`, to copy files in and out, as root; `impz move` from this host. Host-wide: images, secrets and grants, creating and deleting networks, backups, `impz gc`, `impz db copy`, tokens, taking in an `impz move`, and `impz exec --agent`. |

Each procedure of the API contract in `packages/api/src/contract/` declares its scope in its
metadata. A test fails on a new procedure without a rule, and impd refuses such a procedure to every
caller. A refused call fails with `FORBIDDEN`, except a call that names an imp outside the token's
patterns: that fails with `NOT_FOUND`, as a name that does not exist does.

## Imp patterns

A token can be limited to some imps with patterns: an imp name with `*` for any run of characters,
such as `dev-*`. Such a token:

- touches only the imps its patterns match. A fork needs both the source and the new name to match,
  and so does a create from a [template](./templates.md): the template's source imp must match. A
  token with a list of secrets may not fork at all, whatever its patterns.
- copies into a fork only the source's grants it could make itself, which today is none: a token
  with no list of secrets can grant none, and one with a list may not fork
  ([granting secrets](#granting-secrets)). The fork's answer names the rest in `grantsNotCopied`. A
  host-wide caller copies every grant ([forks and grants](./connectors.md#secrets-and-grants)).
- must name the imp it creates. impd never picks a name for it.
- sees only its imps in lists, in the event stream, in the grants of `impz secret ls`, in
  `impz net ls`, and in both audit logs. Rows of the API audit log that name no imp are hidden from
  it.
- cannot make the host-wide `manage` calls, whatever its scope: changes to images, secrets and
  grants, backups and tokens, creating or deleting a network, and `impz exec --agent`, which runs as
  root outside the imp's container
  ([outer exec](../architecture/guest/agent.md#execs-and-services)). A grant hands a host secret to
  an imp, so a `dev-*` token could otherwise grant itself any secret. A `manage` token may join one
  of its imps to a network, or take it off one, with `impz net join` and `impz net leave`, and may
  expose or unexpose its imps. It cannot pass `--net` to `impz new` either. The host owner can open
  two exceptions, and no others: a token made with a list of secrets may grant those
  ([granting secrets](#granting-secrets)), and a token given an image ref prefix may add, pin and
  unpin images under its own names ([adding images](#adding-images)), and build none.

A token with patterns still sees host-wide totals. `system.info` shows the RAM budget, use and
reserve, the RAM that sleeping imps hold (`ramSleepingMib`), the count of imps, awake and in all,
and the storage: used and free space, the reserve, and the sum of every imp's disk size. It also
shows the host's defaults, the default image among them (`defaults.image`), and whether nft enforces
egress policies (`egress.isEnforced`). With `IMP_KSM`, it shows what KSM shares and keeps free
(`ksm`), and how many awake imps it cannot merge. A `GovernorDecision` event for one of its imps
shows the host's RAM use and budget. Neither names an imp it cannot see. This is accepted: the
totals tell it why a wake waits.

A token with patterns sees every image in `impz image ls`, with its name, ref and digest, and not
only the images its own imps boot from. An image belongs to the host, any imp may boot from it, and
a create takes one by name, so a `manage` token on `dev-*` must see the images before it has an imp.
A template's ref holds the name of the imp it was copied from, which can be an imp outside the
token's patterns: the owner shares that imp's disk with every token that may create when they make
the template.

## Grants

A token can hold several grants instead of one scope and one set of imp patterns. A grant is a scope
and the imps it reaches: every imp (`all`), or the imps that match every dimension of a selector. A
selector can list projects, labels, name patterns and owners. The token may do what any one of its
grants allows.

```sh
impz token new ci --grant exec:project=shop,label=tier=web
impz token new ci --grant read:all --grant exec:project=shop --grant 'manage:name=pr-*'
```

A grant is `<scope>:<selector>`. The selector is `all`, or a comma list of:

| Entry                 | The imp must be                                          |
| --------------------- | -------------------------------------------------------- |
| `project=<name>`      | in that project; `project=-` is an imp with no project   |
| `label=<key>=<value>` | labelled with that pair; give one entry per pair         |
| `name=<glob>`         | named by the pattern, with `*` for any run of characters |
| `owner=<iss>\|<sub>`  | owned by that principal                                  |

Repeat `project`, `name` or `owner` to list more than one value: the imp may match any of them. An
imp must match every dimension that the selector lists. A selector with `name` and no `project`
reaches only imps with no project.

A token holds at most 32 grants, and a selector lists at most 32 entries of each kind. `--grant`
replaces `--scope` and `--imps`, and `impz token new` refuses both together. A token never holds a
`self` grant, which only an imp holds.

You can make a token only with grants that one of your own grants covers. One of your grants covers
a new grant when its scope is at or above the new grant's scope, and either it is on `all`, or the
new grant keeps every dimension that yours lists and gives each one only values that yours lists.
The new grant may add dimensions of its own, which narrows it further. For example,
`exec:project=shop` covers `exec:project=shop,name=pr-*`, but not `exec:name=pr-*` or
`exec:project=shop,project=blog`. Otherwise `tokens.create` fails with `FORBIDDEN`. Only a `manage`
grant on `all` manages tokens, so only the root token and tokens with `manage` on `all` make tokens.

A token made with grants still shows `scope` and `imps` in `impz token ls --json`: its highest
scope, and its name patterns, or `null` when a grant is on `all`. They summarise the grants for a
client from before grants. impd decides access from the grants alone. A token made before grants has
no `grants` of its own, and holds the one grant that its scope and imps make.

`--grantable` and `--image-ref-prefix` need a token with a `manage` grant and no grant on `all`.

`impz token ls` and `impz token whoami` print each grant in the same spelling. The dashboard's
Tokens page adds a grant row with **Add grant**: the scope and imps fields stay the first grant.

## Manage tokens

Only a token with a `manage` grant on every imp manages tokens, which a `manage` token with no
patterns has.

```sh
impz token new ci --scope exec --imps 'dev-*'   # prints the secret once, on stdout
impz token ls                                   # names, scopes, imps, grants, grantable secrets, SSH keys
impz token whoami                               # who impd takes this CLI for
impz token set agent --grantable 'gh,npm'       # change the secrets it may grant
impz token set tansy --image-ref-prefix ghcr.io/zgeoff/tansy-   # let it add its images
impz token rm ci
```

The secret is `imp_<id>.<secret>`. impd keeps only the SHA-256 of the secret: the secret has 256
random bits, so a slow hash adds nothing. A call finds the token by its id and compares the hash in
constant time. Use the secret as any token: `impz login`, `IMP_TOKEN`, or the dashboard's login.

The dashboard has a **Tokens** page for a `manage` token with no patterns. It shows the secret of a
new token once, with a copy button.

Removing a token ends what it opened at once: its dashboard sessions, its event streams, its open
`/exec` and `/tunnel` sockets (close code 1008), the SSH logins made with its keys, and exec tickets
it asked for that are not used yet.

A call that is already waiting when you remove its token, such as a stop queued behind another call
on the same imp, fails with `UNAUTHORIZED` and changes nothing. A call whose token expires while it
waits fails with `FORBIDDEN`. A call that has already started its work, such as an image pull, runs
to its end. The root token and a tailnet caller have nothing to remove, so their calls still run.

## Granting secrets

A `manage` token with imp patterns can also be given secrets it may grant to its imps and revoke
from them. A client then manages the credentials of its own imps without host-wide `manage`:

```sh
impz token new agent --scope manage --imps 'agent-*' --grantable 'gh,npm'
```

The API takes the list as `grantable` on `tokens.create`: 1 to 32 secret names, no two the same.
Each secret must exist; a missing one fails with `NOT_FOUND`. A list without `manage`, or on a token
with no patterns, fails with `BAD_REQUEST`. `impz token ls` and `tokens.whoami` show the list.

`grants.add` and `grants.delete` from such a token need both the imp within its patterns and the
secret on its list. Each refusal is `FORBIDDEN` with `data.reason` and `data.closest`, the token's
own grant that reaches the most of the call, or `null`:

| Reason             | Why                                                                          |
| ------------------ | ---------------------------------------------------------------------------- |
| `scope`            | The caller's scope is below `manage`.                                        |
| `imp_out_of_scope` | The imp is outside the caller's patterns.                                    |
| `not_grantable`    | The secret is not on the list, or it is no longer the secret the list named. |

An imp that exists outside the token's patterns fails as `NOT_FOUND`, the same as a name that does
not exist. `imp_out_of_scope` stays for a name that a create or a fork would make, and an image
name.

The check runs before the call looks anything up, so a secret that is not on the list is `FORBIDDEN`
whether it exists or not. After the check, the usual errors apply: `NOT_FOUND` for the imp or the
grant, `CONFLICT` when another grant already covers one of the secret's hosts
([one credential per host](./connectors.md#secrets-and-grants)), and `MOVING`. `grants.list` needs
only `read` on the imp, as before.

The list names each secret as it was when the token was made. Every secret has a random generation,
set when it is created and kept by a rotation. A rebind, or a secret deleted and made again under
the name, gives it another ([rotate or rebind](./connectors.md#rotate-or-rebind)), so the list no
longer covers it: the host owner names it again with `impz token set`
([change the list](#change-the-list)). impd reads the secret's generation at each call, never from
the token's cache, and reads it again, with the token, in the transaction that makes or removes the
grant. A token removed between the check and the transaction fails with `UNAUTHORIZED`; a secret
changed in between fails with `not_grantable`.

`tokens.list` shows `staleGrantable`: the names in a token's list whose secret was rebound or
deleted since the list was set. The token cannot grant those secrets until the host owner sets the
list again.

The token may not grant a secret's value or change its hosts: secrets, and tokens, stay host-wide.

In this version, such a token may not fork an imp or move one: `imps.fork`, `moves.prepare`,
`moves.send` and `moves.resume` fail with `FORBIDDEN` before they make anything. A move carries the
imp's grants to the target, so it could hand an imp a secret the list does not name. A fork is
refused too, though impd could copy only the grants on the list. `moves.abort` stays open to it. The
refusal holds while the list names any secret, even one that is gone; a list cleared with
`impz token set` lifts it. Grants stay with the imp through sleep, wake, a checkpoint restore and a
restart of impd. A destroyed imp takes its grants with it, and an imp made from a
[template](./templates.md) gets none. The fork and move refusal covers the token's dashboard
sessions and the SSH keys bound to it too. `backups.restore` stays host-wide.

An impd older than 0.27.0 drops `grantable` unread and makes a token with no list. Before you send
`grantable` from a client, check that `system.info()` has `features.grantableTokens`.
`impz token new --grantable` does that check, and against an older impd it fails before it makes the
token.

### Change the list

A `manage` token with no patterns changes another token's list in place. The token keeps its secret,
its SSH keys, its scope and its patterns, so its clients keep working:

```sh
impz token set agent --grantable 'gh,npm,pypi'   # the whole new list
impz token set agent --grantable ''              # no list
```

The API call is `tokens.update` with `name` and `grantable`: the whole new list, 0 to 32 secret
names, no two the same. The same call takes `imageRefPrefix` ([adding images](#adding-images)), and
a call with only one of the two leaves the other as it is. `generations` maps a secret name to the
generation you last read from `secrets.list`; when any named secret has another generation, or is
gone, the call fails with `CONFLICT` and changes nothing. It answers with the token, never its
secret. It refuses what `tokens.create` refuses: `BAD_REQUEST` for a non-empty list on a token
without `manage` or with no patterns, and `NOT_FOUND` for a missing token or secret. It needs the
same caller as a host-wide grant, so a token with patterns gets `FORBIDDEN`, whatever its own list.

Each secret on the new list takes its generation now, as on a new token. A secret the list already
named but that a rebind changed since is covered again.

A secret taken off the list loses its grants on every imp within the token's patterns, in the same
transaction, whoever made them. This is the rule a rebind follows: the token can no longer manage
those grants, so they end. A grant of the secret that a host-wide caller made on one of those imps
ends too; `grants.add` makes it again. Grants on imps outside the patterns stay.

A grant or a revoke reads the token's list again in its own transaction, so a call checked before
the change and run after it cannot use a secret taken off. The audit log (`impz audit --kind api`)
records each `tokens.update` with its caller and outcome.

An impd older than 0.34.0 has no `tokens.update`. `impz token set` checks that `system.info()` has
`features.tokenUpdate` first.

## Adding images

A `manage` token with imp patterns can be given an image ref prefix. It may then add images from a
registry itself, so a service that runs its guests on impd adds its released images at start,
without the host owner adding each one first:

```sh
impz token new tansy --scope manage --imps 'tansy-*' --image-ref-prefix ghcr.io/zgeoff/tansy-
impz token set tansy --image-ref-prefix ''   # take the permission away
```

The token adds an image only when all of these hold, and each other add is `FORBIDDEN`:

- The image's name is within its patterns, so `tansy-sandbox` and never `base`. The call must name
  the image.
- The ref starts with the prefix, so `ghcr.io/zgeoff/tansy-sandbox@sha256:<digest>` and never an
  image from another repository or registry.
- The ref is pinned by its `sha256` digest. A tag can move to other content after the token's owner
  checked it, and a digest cannot.
- The add is from a ref. A template from an imp's disk, a build and `images.delete` stay host-wide.

The same token may pin and unpin an image that impd holds, so an eviction keeps its released images
between releases ([evicting images](./images.md#evict-images-under-storage-pressure)). impd checks
the held image, not the call's input: its name is within the token's patterns and its ref starts
with the prefix. Each other pin or unpin is `FORBIDDEN`, a template's among them, because its ref
names an imp and no registry. A pin needs no digest in the ref, because a pin only keeps an image
that impd holds.

The prefix is a registry host with a dot, a port or `localhost`, then the start of a path. A bare
path such as `zgeoff/tansy-` fails with `BAD_REQUEST`, because docker would read it as a repository
on Docker Hub. The prefix is the host owner's choice when they make the token or change it with
`impz token set`, never the token's: a token with patterns cannot call `tokens.update`. A prefix on
a token without `manage`, or with no patterns, fails with `BAD_REQUEST`. `impz token ls` and
`impz token whoami` show it. A name the token adds again points at the new image, as for any add,
and imps made before keep theirs.

The API takes `imageRefPrefix` on `tokens.create` and `tokens.update`, where `null` takes it away.
`images.add` and `images.addStream` from the token run the checks above before they pull anything,
and `images.pin` and `images.unpin` run theirs before they change the pin. An OAuth grant never
adds, pins or unpins an image, whatever its token may. An impd older than this feature drops
`imageRefPrefix` unread, so `impz token new` and `impz token set` check that `system.info()` has
`features.tokenImageAdd` first.

## Each way in

| Way in                   | Runs as                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `Authorization: Bearer`  | the token                                                                                            |
| Dashboard session cookie | the token it logged in with; the audit log says `dashboard`                                          |
| Exec ticket              | the caller that asked for it; it opens its one imp only                                              |
| `/exec`, `/tunnel`       | a token or a tailnet identity; each start or tunnel needs `exec`                                     |
| SSH key                  | the key; see below                                                                                   |
| Tailnet peer             | the identity a rule gives it; see below                                                              |
| Move ticket              | nothing but its one move's `/move/*` steps ([moves](../architecture/storage/moves.md#one-live-copy)) |
| OAuth access token       | its grant, within the scopes and imps the consent gave; on the public `/mcp` only (see below)        |

A wrong bearer token is refused outright: it never falls through to the cookie or the tailnet. An
`/exec` or `/tunnel` socket that a token without `exec` opens is accepted, and each start on it
fails with `FORBIDDEN` over the socket. A refused WebSocket upgrade has no status a client can read.

### SSH keys

A key bound to a token logs in as that token, with its scope and imps; the login needs `exec` on the
imp. Each key in `authorized_keys` gives `exec` and forwards (`ssh -L`, `ssh -R`) on every imp: the
file is the host owner's, like the root token. [Keys bound to tokens](./ssh.md#keys-bound-to-tokens)
covers binding, moving keys out of the file, and `IMP_SSH_AUTHORIZED_KEYS`.

### MCP

`impz mcp` calls impd with the CLI's token, so impd enforces that token's scope. Run it with a
scoped token to give an agent a real limit:

```sh
IMP_TOKEN=$(impz token new agent --scope manage --imps 'agent-*') impz mcp --prefix agent-
```

The server's `--prefix` guard stays a convenience. impd's own MCP endpoint, `/mcp`, takes a token
per client instead, and its tools follow that token's scope and patterns: see
[MCP over HTTP](./mcp.md#http).

### OAuth grants

On the [public MCP route](./mcp.md#public-route), a client signs in and the owner approves it with a
passkey on the consent page. The grant gets the scopes and imps the consent names, and no secrets.
impd checks both on every request, and the audit log names the caller `<client>/<grant id>`.
Removing a token ends each grant it approved before impd 7. `impz oauth grant ls` lists the grants,
and `impz oauth grant rm` ends one.

## Tailnet identity

With `IMP_TAILNET_IDENTITIES` set, a tailnet member reaches the API without a token. impd asks
`tailscale whois` who is behind the connection's address and gives the first rule that matches its
scope and patterns. No rule, no access. Without the variable, every caller needs a token.

```sh
IMP_TAILNET_IDENTITIES='[
  {"match": "user:me@example.com", "scope": "manage"},
  {"match": "tag:ci", "scope": "exec", "imps": ["ci-*"]}
]'
```

| `match`        | Matches                                                         |
| -------------- | --------------------------------------------------------------- |
| `user:<login>` | the nodes of that user, by login name                           |
| `tag:<tag>`    | a tagged node with that tag; a tagged node matches by tags only |
| `*`            | any tailnet peer                                                |

impd shows the identity by the user's login, or by the node's name for a tagged node, which has no
login. impd keeps each whois answer for a minute.

The address must be the client's own:

- Only an address in `100.64.0.0/10` or `fd7a:115c:a1e0::/48` is asked about. `setup-net.sh` drops
  packets from those ranges that do not come in on `tailscale0`, as tailscaled itself does, so no
  other network can claim one. impd refuses an `IMP_SUBNET` that overlaps `100.64.0.0/10`.
- The node's own tailnet addresses are no peer. That rule lets packets from local addresses pass, so
  an imp's traffic out through the node, or impd's own, would otherwise get the node's tags.
- Over the [HTTPS domain](./https.md), the wake proxy calls the API on loopback. It hands the
  client's address over in-process: it registers the address and sends the API a random handle in
  `x-imp-peer`, which the API redeems once, and only from a loopback peer. The proxy removes any
  `x-imp-peer` a client sends, on every route. `x-forwarded-for` never counts.

A tailnet identity is ambient: a browser on that machine sends it with every page's requests, as it
would a cookie. So impd takes it only when:

- the `Host` names impd: loopback, the node's MagicDNS name or short name, its tailnet addresses
  (IPv4 and IPv6), or the domain. A page on a name of its own that resolves to impd (DNS rebinding)
  is refused.
- the request comes from impd's own origin, or from a client that is not a browser (no `Origin`). A
  page on an imp's port is another origin and is refused, on `/rpc`, `/exec` and `/tunnel` alike.

The dashboard needs no login for a tailnet member a rule matches.

## Tests

- `packages/api/src/contract/collect-procedure-access.test.ts`: every contract path has a rule.
- `packages/daemon/src/surface/procedure-access.test.ts`: impd refuses a procedure with no rule.
- `packages/daemon/src/surface/create-router.test.ts`: every procedure refuses a token whose scope
  is too low, and every host-wide one a token with patterns. It also covers patterns, the event
  stream, sockets, tickets, revocation, the peer handle and cross-site sockets.
- `packages/daemon/src/identity/auth/authenticate.test.ts`: sessions, a rebound host and an imp's
  page.
- `packages/daemon/src/surface/require-call-access.test.ts`: the middleware's check of every rule,
  for imps, images, grants, forks and creates. `create-token-routes.test.ts` changes a list in
  place. `db/create-checked-grant.test.ts` races grants, revokes, fork copies and replaces against
  one another.
- The `tokens` e2e suite drives it all through the CLI. The `tailscale` suite reboots impd with a
  rule and calls the API over the tailnet without a token.
