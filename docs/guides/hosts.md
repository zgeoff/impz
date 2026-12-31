# Place and move imps between hosts

Save each host in the CLI so you can see where your imps run and choose where to place new ones.
Before you move an imp, give the hosts access to each other over the tailnet and register their keys
on both sides. Use a cold move to transfer the disk. Use a warm move to transfer the disk and saved
memory.

## Save your hosts

1. Run `impz login <api_url> --name <host>` for each host and enter its token when prompted. The CLI
   saves the host and makes it current after each successful login.
2. Run `impz hosts list` to check the saved names. To select a specific host, use
   `impz --host <host>`.

## The ACL

Before you register the hosts' keys, allow each host to reach the other's impd API port. If both
hosts use the `tag:imp` tag and port `7070`, add this rule to your [tailnet ACL](./tailscale.md).

```json
{ "action": "accept", "src": ["tag:imp"], "dst": ["tag:imp:7070"] }
```

Keep any access from the CLI and allow connections in both directions on each host's API port.

## Trusting a host

1. Run `impz --host <host> hosts read-key` for each host. Verify the issuer and thumbprint against
   the values from the host you intend to trust. Use the thumbprint to verify the key and the issuer
   to verify the host's identity.
2. Add each verified key to the other host. Use a host-wide manage token on each host. Use a literal
   tailnet IP address and port in each peer's API origin. The commands below use the saved host
   names `cedar` and `flint`.

   ```sh
   impz --host cedar hosts read-key | impz --host flint hosts trust cedar --key - --url http://100.64.0.7:7070
   impz --host flint hosts read-key | impz --host cedar hosts trust flint --key - --url http://100.64.0.8:7070
   ```

3. Run `impz --host <host> hosts list-trusted` on both hosts. Check that each host lists the other
   with the verified thumbprint and expected URL. To replace a key or URL, run
   `impz --host <host> hosts untrust <trusted_name>` on the host that holds the old entry. Add the
   verified entry again.

To keep credential grants when you move an imp, add `--grants` to the trust command on the
destination. Use this flag only when you trust the source to grant access to the destination's
secrets. Because the destination matches secrets by name, check what each matching secret can access
there before you use the flag. To move imps without keeping their grants, repeat the trust command
without `--grants`.

## One view

1. Run `impz list --all --human`. Use the host column to find the imp before running a command
   against it.
2. If any host fails to return its list, fix the connection or saved login and run the command
   again. The CLI exits with status `3` when it gets a partial list. In scripts, leave out `--human`
   and check `errors` in the JSON before relying on the list. You see only the imps that each host's
   saved token can access.

## Placement

1. Load the required image and create any required networks on the hosts you want to use.
2. Run `impz create <name> --place`. The CLI asks each host whether the imp fits there. It skips a
   host where the imp doesn't fit, and prints every reason. The CLI tries the eligible host with the
   most free RAM. It tries another host only if the host it just tried refuses the request because
   it would exceed the RAM budget.
3. If the request fails, check the reported host for the imp before retrying. A lost reply can leave
   the imp there.

Check for the name yourself if you can't reach a host or a restricted saved token could hide the
imp. The CLI checks for the same imp name on hosts that answer.

## Moves

Before you move an imp, [configure tailnet access](#the-acl) and
[register both hosts' keys](#trusting-a-host). If a host has `IMP_MOVE_SETS=false`, set it to
`true`. Before stopping an imp, the CLI checks that both hosts support moves over artifact sets and
trust each other. If the imp is public, run `impz --host <source> unexpose <imp>`. You can
[expose it again](./https.md#public-imps) on the destination after the move. You can move an imp to
a host that lacks its original image because the move transfers the imp's disk.

### Cold moves

1. Plan for downtime. The imp arrives stopped. If the imp is asleep on the source, a cold move
   discards its saved memory and ends its leases.
2. Run `impz --host <source> move <imp> <destination>`. Add `--stop` if the imp is asleep or you
   need to end a running imp's leases. Wait for the CLI to report that the imp moved.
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

If a live lease prevents you from stopping a running imp, wait for the lease to end or use `--stop`
when you can interrupt the lease holder. Take any leases you still need on the destination after
either kind of move.

### Check the destination

1. Run `impz --host <destination> url <imp>` before reconnecting. If you use a
   [per-imp tailnet name](./tailscale.md#per-imp-names), you may have to wait for the name to work
   again after the move.
2. If the imp needs a private network, run
   `impz --host <destination> networks join <network> <imp>`.
3. Run `impz --host <destination> checkpoints list <imp>` before reusing a checkpoint ID because the
   destination assigns each checkpoint a new ID. Pin any checkpoints you want to keep on the
   destination.
4. Run `impz --host <destination> grants list <imp>` to check access to secrets. Regrant what the
   imp needs if the destination skipped a grant because of its trust settings, a missing secret or a
   different binding on a scoped grant.

### Recover an interrupted move

1. If the CLI disconnects or you press Ctrl-C, run `impz list --all --human` before trying again.
   The hosts can continue the move after the CLI exits. If you see the imp on the source, run
   `impz --host <source> explain <imp>` to check its move status. While impd prepares checkpoint
   history, you may see a source row without `sending` in the `NOTE` column.
2. If you see `sending` in the source row's `NOTE` column, wait for the move to finish or run
   `impz --host <source> move <imp> <destination> --abort` to keep the source copy. After an abort,
   check the imp's state before retrying. If the move stopped the imp, the imp stays stopped.
3. If you see `moved` in the source row, check the destination and reconnect either host that is
   offline. The destination uses the
   [source's recorded outcome](../architecture/storage/moves.md#the-sources-outcome) to finish the
   move. The source refuses an abort as soon as it records `moved`.
4. If you see the imp only on the destination and the move mark is gone,
   [check the destination](#check-the-destination).

If the CLI reports an abort without a reason, look for the ticket ID in the destination's impd logs
before retrying.

If `deploy/upgrade.sh` refuses because a move is open, settle each move that the message names, and
run it again. If impd itself refuses to start for that reason, start the older impd first. See
[Upgrades with an open move](../architecture/storage/moves.md#upgrades-with-an-open-move).
