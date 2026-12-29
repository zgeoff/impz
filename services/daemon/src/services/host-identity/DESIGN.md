# Which host this is

Keep `tailnet-names/host-id` with the host's data. Registering the host with Tailscale again leaves
the ID alone. If you copy the whole data folder, run only one copy. Both copies identify themselves
as the same host.

If you copy only the database to an empty data folder, impd makes a new host ID. The copied imps
keep their original owners. Even with the same token ID, a caller on the second host has a different
issuer. A grant limited to the new owner skips the copied imps. A grant on all imps still covers
them.

Before opening the database, impd reads [the host ID](./read-value.ts) and trims surrounding
whitespace. If the file is missing, impd publishes a complete ID of 32 random lowercase hexadecimal
digits with a newline and mode `0600`. If a startup is killed during that write, the next start
finds a complete ID or creates one. An existing file with an invalid ID stops startup with the
file's path.

impd passes the ID to authentication and tailnet naming.
[Moves](../../features/moves/trust/load-or-create-host-key.ts) uses the issuer, `host:<ID>`, as the
public key's identifier (`kid`).

The host identity service has no tables, hooks or procedures, so it stays outside the list of
registered parts.
