# Which hosts does this host trust with its imps?

Read this before you change who may move an imp here, or how a host proves who it is. The
[moves](../../../../../docs/design/features/moves.md) and
[host calls](../../../../../docs/design/features/host-calls.md) pages say how a move works.

A move copies an imp from one impd to another. Each host signs what it says with a key of its own,
and listens only to a host whose key an operator has pinned. Trust goes one way, so the operator of
each host trusts the other one.

## The host's own key

impd reads its key from `identity/host-key.pem` of the data folder, before it opens the database. On
the first start it makes one. A start fails, and names the file, when the file holds another type of
key. A new key would be a new host to every peer, so impd never replaces the file by itself.

`hosts.readKey` gives the public half and its thumbprint, which any caller may read. No call gives
the private half. The key isn't in the database, so a copy of the database can't sign for the host.

## Trusting another host

An operator trusts a name, a key and the URL that a move goes to. The URL holds a literal tailnet
address. impd refuses a host name, because a lookup of the name could send the imp off the tailnet.

| What you ask for                        | What impd does                                  |
| --------------------------------------- | ----------------------------------------------- |
| The same name, key and URL again        | changes only whether grants are kept            |
| Another key or URL under a trusted name | refuses with `CONFLICT`                         |
| A trusted host under a second name      | refuses with `CONFLICT`                         |
| This host's own issuer, `host:<id>`     | refuses with `BAD_REQUEST`                      |
| Any other issuer, with a key in use     | refuses with `CONFLICT`                         |
| A name whose stored keys can't be read  | refuses with `CONFLICT`, and trusts no such key |

To change a key or a URL, untrust the host and trust it again. That makes the change two calls that
an operator chose, each in the audit log with the name of the host.

A trusted host can be set to keep grants. An imp that it moves here then keeps its grants of
secrets. Without the setting, the imp arrives with none.

## When trust ends

`hosts.untrust` removes the row, and then ends each file read that the host has open. A move reads
the row again for each call, and inside the transaction that acts on it, so nothing keeps an old
answer. A caller whose own token ended before the write changes nothing, because impd checks the
caller in the transaction of the write.

## Done when

The [host calls](../../../../../docs/design/features/host-calls.md#done-when) page holds the list
for the key, the trusted hosts and the calls between hosts.
