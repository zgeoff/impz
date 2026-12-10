# secrets-and-broker

An operator stores an API credential in impd and grants it to an imp. The guest never holds the
credential: the broker on the host adds it to the imp's requests for the secret's hosts. On a real
VM.

## Sub-features

- store: `impz secret add <name> --kind static --hosts <host>` reads the value from stdin, and
  `impz secret ls` lists the secret with its hosts. `--upstream <origin>` sends a made-up host's
  requests to that origin.
- grant: `impz grant <imp> <secret>` lets the imp use it, and `impz grants <imp>` lists its grants.
- scope: `impz grant <imp> <secret> --repos <names>` names the repos of a GitHub App secret's
  tokens, or `--repos all`. A GitHub App secret's grant fails without `--repos`, a name with its
  owner fails, and a secret of another kind takes no `--repos`. A grant that succeeds needs a stored
  GitHub App secret, which needs a real App. Can't be driven: no App here.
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
bun verify terminal type --text 'printf wv-value | impz secret add wv-key --kind static --hosts api.wv.test'
bun verify terminal press enter
bun verify terminal type --text 'impz new wv-broker --image tiny && impz grant wv-broker wv-key'
bun verify terminal press enter
bun verify terminal type --text 'impz exec wv-broker -- env'
bun verify terminal press enter
```

- See the secret in `impz secret ls`, the grant in `impz grants wv-broker`, and `HTTPS_PROXY` in the
  guest's environment, with no secret value.
- Then type `impz grant wv-broker wv-key --repos widgets` and
  `impz grant wv-broker wv-key --repos acme/widgets` for the secret `wv-key`, and see impd refuse
  the first for a secret that takes no scope, and the second for a repo name with an owner, which
  names dropping the owner.
- End with `impz rm wv-broker` and `impz secret rm wv-key`.

## Gotchas

- Use a made-up value: the screen keeps what you type as evidence.
