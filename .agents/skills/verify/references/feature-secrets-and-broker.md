# secrets-and-broker

An operator stores an API credential in impd and grants it to an imp. The guest never holds the
credential: the broker on the host adds it to the imp's requests for the secret's hosts. On a real
VM.

## Sub-features

- store: `impz secrets add <name> --kind static --hosts <host>` reads the value from stdin, and
  `impz secrets list` lists the secret with its hosts. `--upstream <origin>` sends a made-up host's
  requests to that origin.
- grant: `impz grants add <imp> <secret>` lets the imp use it, and `impz grants list <imp>` lists
  its grants.
- scope: `impz grants add <imp> <secret> --repos <owner>/<name>,<owner>/<name>` limits a GitHub App
  secret's tokens to those repos of one owner, and `--repos <owner>:all` allows every repo the App's
  installation on that owner covers. impd refuses a GitHub App secret's grant without `--repos`, and
  a `--repos` on a secret of another kind. The CLI refuses a bare name, and repos of two owners,
  before it calls impd. You can drive the refusal of `--repos` on another kind of secret, and both
  CLI refusals. You can't drive the refusal without `--repos` or a grant that succeeds: each needs a
  stored GitHub App secret, which needs a real App, and this host has none.
- first use: a grant to an owner the App isn't installed on succeeds, and the imp's first request to
  GitHub fails with a refusal that names the owner. Can't be driven: it needs a stored GitHub App
  secret, and the `tiny` image has no client that sends HTTPS through the broker.
- the guest: an exec in a granted imp has `HTTPS_PROXY` set to the broker, and the broker's CA in
  `SSL_CERT_FILE`.
- the request: the broker adds the credential to the imp's HTTPS request for the host, and
  `impz audit` lists the request. Can't be driven: the broker takes only `CONNECT`, and the `tiny`
  image has no client that sends HTTPS through a proxy.

## How a user reaches it

- The CLI, in the `shell` terminal program on `local-kvm`.

## How to drive it

```wringer
bun verify terminal start shell
bun verify terminal type --text 'printf wv-value | impz secrets add wv-key --kind static --hosts api.wv.test'
bun verify terminal press enter
bun verify terminal type --text 'impz create wv-broker --image tiny && impz grants add wv-broker wv-key'
bun verify terminal press enter
bun verify terminal type --text 'impz exec wv-broker -- env'
bun verify terminal press enter
```

- See the secret in `impz secrets list`, the grant in `impz grants list wv-broker`, and
  `HTTPS_PROXY` in the guest's environment, with no secret value.
- Then type `impz grants add wv-broker wv-key --repos octo-org/widgets`, and see impd refuse it,
  because the static secret `wv-key` takes no scope. Type
  `impz grants add wv-broker wv-key --repos widgets`, and see the CLI refuse it before it calls
  impd, with the fix: owner/name pairs. Type
  `impz grants add wv-broker wv-key --repos octo-org/widgets,gizmo-co/gadgets`, and see the CLI
  refuse repos of two owners.
- End with `impz remove wv-broker` and `impz secrets remove wv-key`.

## Gotchas

- Use a made-up value: the screen keeps what you type as evidence.
