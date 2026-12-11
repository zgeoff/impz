# Place and move imps between hosts

Save each host in the CLI to see where your imps run and place new ones. Before you move an imp,
give the hosts access to each other over the tailnet and register their keys on both sides. Use a
cold move to transfer the disk. Use a warm move to transfer the disk and saved memory.

## Save your hosts

1. Run `impz login <api_url> --name <host>` for each host and enter its token when prompted. The CLI
   saves the host and makes it current after each successful login.
2. Run `impz host ls` to check the saved names. To select a specific host, use `impz --host <host>`.

## The ACL

Before you register the hosts' keys, allow each host to reach the other's impd API port. If both
hosts use the `tag:imp` tag and port `7070`, add the following rule to your
[tailnet ACL](./tailscale.md).

```json
{ "action": "accept", "src": ["tag:imp"], "dst": ["tag:imp:7070"] }
```

Use each host's API port. Allow connections in both directions in addition to any access from the
CLI.

## Trusting a host

1. Run `impz --host <host> host key` for each host. Verify the issuer and thumbprint against the
   values from the host you intend to trust. Compare both because the thumbprint covers the key and
   the issuer identifies the host.
2. Add each verified key to the other host. Use a host-wide manage token on each host. Use a literal
   tailnet IP address and port in each peer's API origin. In this example, the saved host names are
   `cedar` and `flint`.

   ```sh
   impz --host cedar host key | impz --host flint host trust cedar --key - --url http://100.64.0.7:7070
   impz --host flint host key | impz --host cedar host trust flint --key - --url http://100.64.0.8:7070
   ```

3. Run `impz --host <host> host trusted` on both hosts. Check that each host lists the other with
   the verified thumbprint and expected URL. To replace a key or URL, run
   `impz --host <host> host untrust <trusted_name>` on the host that holds the old entry. Add the
   verified entry again.

To keep credential grants when you move an imp, add `--grants` to the trust command on the
destination. Use this flag only when you trust the source to grant access to the destination's
secrets. Check what each matching secret can access before you use the flag, because the destination
matches secrets by name. To stop keeping grants on future moves, repeat the trust command without
`--grants`.

## One view

1. Run `impz ls --all`. Use the host column to find the imp before running a command against it.
2. If any host fails to return its list, fix the connection or saved login and list again. The CLI
   exits with status `3` when it gets a partial list. In scripts, use `impz ls --all --json` and
   check `errors` before relying on the list. You see only the imps that each host's saved token can
   access.

## Placement

1. Load any required image or create any required network on the hosts you want to use. Placement
   skips hosts that lack them.
2. Run `impz new <name> --place`. The CLI reports which host it tries, starting with the eligible
   host with the most free RAM.
3. If the create fails after the CLI sends the request, check that host for the imp before retrying.
   The CLI tries the next host only when the current host refuses to boot the imp because it would
   exceed the RAM budget. A lost reply can leave the imp on the host that received the request.

The CLI checks for the same imp name on hosts that answer. Check for the name yourself if a host is
unreachable or a restricted saved token could hide the imp.

## Moves

Before you move an imp, [configure tailnet access](#the-acl) and
[register both hosts' keys](#trusting-a-host). Enable `IMP_MOVE_SETS` on both hosts. Before stopping
an imp, the CLI checks that both hosts support moves over artifact sets and trust each other. If the
imp is public, run `impz unexpose` on the source. You can [expose it again](./https.md#public-imps)
on the destination after the move. You can move an imp to a host that lacks its original image. The
imp brings its disk with it.

### Cold moves

1. Plan for downtime. A running imp stops for the move, and the imp arrives stopped. For a sleeping
   imp, use `--stop` only if you can discard its saved memory and end its leases.
2. Run `impz --host <source> move <imp> <destination>`. Add `--stop` to force a cold move of a
   sleeping imp or to end leases before moving a running imp. Wait for the CLI to report that the
   imp moved.
3. Run `impz --host <destination> start <imp>` when you are ready to boot it.

### Warm moves

1. Check that the destination can
   [load the saved memory](../architecture/storage/moves.md#saved-memory). If the imp belongs to a
   [private network](./networks.md), leave the network before moving it. If a fork is waiting for
   its first wake, wake it on the source first.
2. If the imp is running, run `impz --host <source> sleep <imp>`. Check that the imp is asleep
   before you move it.
3. Run `impz --host <source> move <imp> <destination>`. The imp arrives asleep. If impz reports a
   missing tap after a host restart, wake the imp on the source, sleep it again, and retry. If the
   hosts cannot load the same snapshot, use a cold move when you can discard the saved memory.
4. Run `impz --host <destination> wake <imp>` when you are ready to resume work. If a resumed
   process still uses the source's broker CA and gets a TLS error, restart that process.

### Leases

If a live [lease](./leases.md) prevents you from stopping a running imp, wait for the lease to end
or use `--stop` when you can interrupt the lease holder. Take any leases you still need on the
destination after either kind of move.

### Check the destination

1. Run `impz --host <destination> url <imp>` before reconnecting. If you use a
   [per-imp tailnet name](./tailscale.md#per-imp-names), you may have to wait for the name to work
   again after the move.
2. If the imp needs a private network, join the network on the destination.
3. Run `impz --host <destination> checkpoints <imp>` before reusing a checkpoint ID. The destination
   assigns each checkpoint a new ID. Pin any checkpoints you want to keep on the destination.
4. Run `impz --host <destination> grants <imp>` to check access to secrets. Regrant what the imp
   needs if the destination skipped a grant because of its trust settings, a missing secret or a
   different binding on a scoped grant.

### Recover an interrupted move

1. If the CLI disconnects or you press Ctrl-C, run `impz ls --all` before trying again. The hosts
   can continue the move after the CLI exits. If you see the imp on the source, run
   `impz --host <source> explain <imp>` to check its move status.
2. If the source row shows `sending` in the `NOTE` column, wait for the move to finish or run
   `impz --host <source> move <imp> <destination> --abort` to keep the source copy. After an abort,
   check the imp's state before retrying. If the move stopped the imp, the imp stays stopped.
3. If the source row shows `moved`, check the destination and reconnect either host that is offline.
   The destination uses the
   [source's recorded outcome](../architecture/storage/moves.md#the-sources-outcome) to finish the
   move. The source refuses an abort as soon as it records `moved`.
4. If you see the imp only on the destination and the move mark is gone,
   [check the destination](#check-the-destination).

If the CLI reports an abort without a reason, look for the ticket ID in the destination's impd logs
before retrying.

If impd warns that an upgrade ended an old direct-stream move, follow the
[upgrade recovery procedure](../architecture/storage/moves.md#moves-from-an-older-impd).
