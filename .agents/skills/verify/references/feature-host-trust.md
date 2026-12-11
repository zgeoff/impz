# host-trust

Each impd host has a signing key. An operator trusts another host's key under a name, with the URL
to reach it, so the two hosts can move imps between them. Trust moves nothing by itself.

## Sub-features

- this host's key: `impz host key` prints the host's issuer, `host:` and its ID, its thumbprint, and
  the public key.
- trust: a host is trusted under one name, with one key and one URL. impd refuses another key, or
  the same key with another URL, under a trusted name.
- grants: `impz host trust <name> --key <file> --grants` makes the host keep the grants of an imp
  that the named host moves here over a set; trusting again without it turns that off. When the host
  has a URL, repeat its `--url` on each call.
- list: `impz host trusted` lists the trusted hosts, with each one's issuer, thumbprint, URL and
  whether it keeps grants.
- untrust: `impz host untrust <name>` removes it.

## How a user reaches it

- The CLI, in the `shell` terminal program.
- The `try-host-trust` action, which makes a peer key, trusts it as `wv-peer`, tries both refusals,
  and untrusts it, so no key file passes through the screen.

## How to drive it

```wringer
bun verify terminal start shell
bun verify terminal type --text 'impz host key'
bun verify terminal press enter
bun verify action try-host-trust
bun verify terminal type --text 'impz host trusted'
bun verify terminal press enter
```

- In the action's `data`, see the peer listed with its URL, `grantsKept` on after the trust call
  with `isGrantsKept` and off after the same call without it, what impd answered to each refusal,
  and no `wv-peer` left at the end. Then see `impz host trusted` without it.
- To see the grants column in the CLI, save a peer's key with `impz host key`, trust it by hand with
  `impz host trust <name> --key <file> --grants`, and list it with `impz host trusted`. Trust it
  again without `--grants`, see the column turn off, and untrust it. When the peer has a URL, repeat
  its `--url` on each trust call, or impd answers CONFLICT. The action removes its own peer before
  the CLI lists any.

## Gotchas

- `try-host-trust` untrusts a `wv-peer` that an earlier check left, before it starts.
