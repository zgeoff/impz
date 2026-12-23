# host-trust

Each impd host has a signing key. An operator trusts another host's key under a name, with the URL
to reach it, so the two hosts can move imps between them. Trust moves nothing by itself.

## Sub-features

- this host's key: `impz hosts read-key` prints the host's issuer, `host:` and its ID, its
  thumbprint, and the public key.
- trust: a host is trusted under one name, with one key and one URL. impd refuses another key, or
  the same key with another URL, under a trusted name.
- grants: run `impz hosts trust <name> --key <file> --grants` to keep the grants of an imp that the
  named host moves here over a set. Trust again without `--grants` to turn that off. When the host
  has a URL, repeat its `--url` on each call.
- list: run `impz hosts list-trusted` to list the trusted hosts, with each one's issuer, thumbprint,
  URL and whether it keeps grants.
- untrust: `impz hosts untrust <name>` removes it.

## How a user reaches it

- The CLI, in the `shell` terminal program.
- The `try-host-trust` action, which makes a peer key, trusts it as `wv-peer`, tries both refusals,
  and untrusts it, so no key file passes through the screen.

## How to drive it

```wringer
bun verify terminal start shell
bun verify terminal type --text 'impz hosts read-key --human'
bun verify terminal press enter
bun verify action try-host-trust
bun verify terminal type --text 'impz hosts list-trusted --human'
bun verify terminal press enter
```

- In the action's `data`, check that the peer is listed with its URL, that `grantsKept` is on after
  the trust call with `isGrantsKept` and off after the same call without it, what impd answered to
  each refusal, and that no `wv-peer` is left at the end. Then check that `impz hosts list-trusted`
  no longer lists it.
- To see the grants column in the CLI, save the JSON that `impz hosts read-key` prints on the peer,
  trust it by hand with `impz hosts trust <name> --key <file> --grants`, and list it with
  `impz hosts list-trusted --human`. Trust it again without `--grants`, check that the column turns
  off, and untrust it. When the peer has a URL, repeat its `--url` on each trust call, or impd
  answers CONFLICT. The action removes its own peer before the CLI lists any.

## Gotchas

- `try-host-trust` untrusts a `wv-peer` that an earlier check left, before it starts.
