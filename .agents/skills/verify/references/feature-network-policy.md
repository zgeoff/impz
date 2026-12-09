# network-policy

An operator sets what an imp may reach: `open` for anywhere, `box` for a list of hosts, `none` for
nothing, or `public`. Imps can also share a private network, and an imp can be served to the
internet on the operator's domain. On a real VM.

## Sub-features

- policy: `impz policy <imp>` shows it, and `impz policy <imp> none` or `box --allow <host>` sets
  it. The guest's next connection follows the new policy.
- private networks: `impz net create`, `impz new --net`, `join` and `leave`. Drive them only as far
  as `impz net ls`.
- expose: `impz expose <imp>` serves the imp on the operator's domain. Can't be driven: impd refuses
  it with no `IMP_DOMAIN` and `IMP_PUBLIC_IP`, which neither launch target sets.
- port forwards: `impz proxy <imp> <port>`. Not covered by this map.

## How a user reaches it

- The CLI, in the `shell` terminal program on `local-kvm`.

## How to drive it

```wringer
bun verify action create-imp --name wv-net
bun verify action exec-imp --name wv-net --command 'wget -q -T 5 -O /dev/null http://1.1.1.1 && echo reached'
bun verify terminal start shell
bun verify terminal type --text 'impz policy wv-net none'
bun verify terminal press enter
bun verify action exec-imp --name wv-net --command 'wget -q -T 5 -O /dev/null http://1.1.1.1 && echo reached'
```

- See the guest reach the address under `open`, and be refused under `none`. Set it back with
  `impz policy wv-net open`, and see it reach the address again.
- End with `bun verify action destroy-imp --name wv-net`.

## Gotchas

- The reach test needs the machine to reach the internet. When `open` fails too, the machine is
  offline: name it in `--not-reached`.
