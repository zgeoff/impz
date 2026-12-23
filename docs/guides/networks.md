# Connect imps on a private network

Put two imps on the same private network so they can reach each other. Connect from one imp using
the other imp's qualified DNS name. Wake the peer before connecting because traffic on a private
network does not wake a sleeping imp.

## Join and check the connection

Use two existing imps named `web` and `db` on the same host. If you use more than one host,
[select the host](./hosts.md) for each command.

1. Run `impz networks create lab` to create an empty network. If your token is limited to some imps,
   ask a host administrator to create the network.

2. Before you join an existing network, check which imps are on it. Members can reach each other
   over IPv4. A peer with broader egress can relay traffic for a more restricted member. If your
   token is limited to some imps, you see only the members your token can access when you run
   `impz networks list`. Ask the host administrator to check the full membership.

3. Add both imps to `lab`.

   ```sh
   impz networks join lab web
   impz networks join lab db
   impz networks list
   ```

   Check that both imps appear under `lab`. If you need to create `web`, replace its join command
   with `impz create web --net lab`. If impz warns about broader egress, the join succeeded. Remove
   the imp from `lab` if you need to block that extra access.

4. Run `impz hold db 15m` to wake `db` and keep it awake while you connect. For a single connection,
   run `impz wake db` to wake `db` without a hold.

5. Look up `db` from inside `web` with the guest's DNS resolver.

   ```sh
   impz exec web -- nslookup db.lab.internal
   ```

   Expect the peer's IPv4 address. For an imp named `app/db`, look up `db--app.lab.internal`. If you
   get `NXDOMAIN`, check the name and confirm that both imps are on `lab`. Once the name resolves,
   use it to connect to the service. If the connection fails, check that `db` is awake and that the
   service listens on the guest network interface.

Run `impz networks leave lab db` to remove `db` from `lab`. The imps lose their connections to each
other if `lab` was their last shared network. Run `impz networks remove lab` to remove the network
and all its memberships.

Read [guest networking](../architecture/network/guest-networking.md#egress-and-dns) for how impd
applies network membership to forwarding and DNS.
