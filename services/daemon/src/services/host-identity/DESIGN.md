# Which host this is

Keep `tailnet-names/host-id` with the host's data. Registering the host with Tailscale again leaves
the ID alone. If you copy the whole data folder, run only one copy. Both copies identify themselves
as the same host.

If you copy only the database to an empty data folder, impd makes a new host ID. The copied imps
keep their original owners. Even with the same token ID, a caller on the second host has a different
issuer. A grant limited to the new owner skips the copied imps. A grant on all imps still covers
them.

Before opening the database, impd reads [the host ID](./read-value.ts) once and trims surrounding
whitespace. If the file is missing, impd creates it with 32 random hexadecimal digits and a newline.
It requests read and write permissions for the file owner alone (`0600`). The reader accepts the
trimmed contents of an existing file without checking the format or replacing the file.

impd passes the raw ID to authentication and tailnet naming. The signing key loader uses the issuer,
`host:<ID>`, as the public key's identifier (`kid`). It generates the key pair independently of the
ID.

The host identity service has no tables, hooks or procedures, so it stays outside the list of
registered parts.
