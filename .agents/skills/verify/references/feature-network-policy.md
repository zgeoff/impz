# network-policy

An operator sets what an imp may reach: `open` for anywhere, `box` for a list of hosts, `none` for
nothing, or `public`. Imps can also share a private network, and an imp can be served to the
internet on the operator's domain. On a real VM.

## Sub-features

- policy: `impz policy <imp>` shows it, and `impz set-policy <imp> none` or `box --allow <host>`
  sets it. The guest's next connection follows the new policy.
- private networks: `impz networks create`, `impz create --net`, `join` and `leave`. An imp reaches
  another on its network by name, and `impz networks list` lists each network's imps.
- expose: `impz expose <imp>` serves the imp on the operator's domain. Can't be driven: impd refuses
  it with no `IMP_DOMAIN` and `IMP_PUBLIC_IP`, which neither launch target sets.
- port forwards: `impz proxy <imp> <local>:<port>` forwards a port on this machine to the imp, and
  wakes it on connect. `--reverse` forwards the other way.

## How a user reaches it

- The CLI, in the `shell` terminal program on `local-kvm`.

## How to drive it

```wringer
bun verify action create-imp --name wv-net
bun verify action exec-imp --name wv-net --command 'wget -q -T 5 -O /dev/null http://1.1.1.1 && echo reached'
bun verify terminal start shell
bun verify terminal type --text 'clear; impz set-policy wv-net none --human'
bun verify terminal press enter
bun verify terminal wait --regex '^none'
bun verify action exec-imp --name wv-net --command 'wget -q -T 5 -O /dev/null http://1.1.1.1 && echo reached'
```

- See the guest reach the address under `open`, and be refused under `none`. Set it back with
  `impz set-policy wv-net open`, and see it reach the address again.
- Make `wv-net-b` with `impz create wv-net-b --image tiny --net wv-lan` after
  `impz networks create wv-lan` and `impz networks join wv-lan wv-net`. Then fetch
  `http://wv-net-b:8080/` from `wv-net` with `exec-imp`, and see the page of the `tiny` image's
  `www` service.
- In `shell`, run `impz proxy wv-net 18080:8080 &`, fetch `http://127.0.0.1:18080/` with
  `curl --retry 5 --retry-connrefused`, which waits for the proxy to listen, and see the same page.
  Then `kill %1`.
- End with `destroy-imp` on each imp, and `impz networks remove wv-lan`.

## Gotchas

- The reach test needs the machine to reach the internet. When `open` fails too, the machine is
  offline: name it in `--not-reached`.
