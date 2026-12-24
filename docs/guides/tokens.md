# Give a client access to impz

Give each client a token for the work it needs to do. Start with a scoped token for a person or
automation, then delegate secrets or image imports if the client needs them. If your client connects
over Tailscale, you can give its tailnet identity access without issuing a token.

## Scopes

1. Use the root token or an identity with `manage` on `all`. Check your grants with
   `impz tokens whoami`. List client tokens and their grants with `impz tokens list`. A token with
   `read:all` and `manage` on one project can report `scope: manage` and `imps: null` without having
   host-wide `manage`. See
   [scope and reach](../architecture/access/authorization.md#scope-and-reach).
2. Run the command that fits your client. Give a reader access to the `orchard` project, let CI run
   commands on imps in that project with `tier=web`, or let a worker manage imps named `preview-*`
   outside any project.

   ```sh
   impz tokens create orchard-reader --grant 'read:project=orchard'
   impz tokens create orchard-ci --grant 'exec:project=orchard,label=tier=web'
   impz tokens create preview-worker --grant 'manage:name=preview-*'
   ```

   Save the `secret` from the output. impd shows it only this once. To print the secret alone, such
   as to pipe it into a secret store, add `--human`. If you lose it, follow the
   [token replacement steps](#revoke-a-client-token).

3. Sign in with the new secret using `impz login <impd_url> --name <client_profile>`. Run
   `impz --host <client_profile> tokens whoami` to check the identity and
   `impz --host <client_profile> list` to check which imps the client can see. If an expected imp is
   missing, check its project, name and labels against the grant. If a client can see an imp but
   cannot act on it, check that the same grant covers the imp and the operation's scope.

To connect an agent, follow the [MCP guide](./mcp.md). To give the client SSH access,
[bind its key to the token](./ssh.md#keys-bound-to-tokens).

## Granting secrets

1. As the host owner, [add the secret](./connectors.md) before you create the token. For an existing
   secret named `artifact-key`, issue a token that manages preview imps and can grant that secret.

   ```sh
   impz tokens create preview-deployer --grant 'manage:name=preview-*' --grantable artifact-key
   ```

   When you use `--grantable`, keep every grant scoped to selected imps. You cannot delegate secrets
   with even one `read:all` grant. If you sign in with a token that has a delegation list, you
   cannot fork or move an imp, even when the entries are stale.

2. Sign in with the new token. On an existing matching imp, run
   `impz grants add preview-web artifact-key`. Run `impz grants list preview-web` to check the
   grant.
3. After you [rebind the secret](./connectors.md#rotate-or-rebind), run `impz tokens list` as the
   host owner. Find the secret under `staleGrantable`. Impd removes the secret's grants from every
   imp when you rebind it.
4. As host owner, restore delegation with
   `impz tokens update preview-deployer --grantable artifact-key`. Pass the whole list each time.
   Have the client use the same token to grant the secret again where needed. If you omit a name,
   impd removes that secret's grants on every imp the token can manage, even if another caller made
   those grants.

## Adding images

1. As the host owner, issue a scoped token with a registry prefix.

   ```sh
   impz tokens create fern-publisher --grant 'manage:name=fern-*' \
     --image-ref-prefix ghcr.io/fern-labs/fern-
   ```

   Use a name selector for the images you want the client to import.

2. Sign in with the new token and import an image by digest. Replace `<digest>` with the registry's
   SHA-256 digest in hex.

   ```sh
   impz images add 'ghcr.io/fern-labs/fern-web@sha256:<digest>' --name fern-web
   ```

   Check for `fern-web` in `impz images list`. If impd refuses the import, check the image name
   against the grant and the reference against the prefix. You cannot authorize a pull with a tag
   alone. You can pin or unpin a held image when its name and stored reference match. See
   [image storage](./images.md#evict-images-under-storage-pressure).

3. As host owner, run `impz tokens update fern-publisher --image-ref-prefix ''` to withdraw
   permission to import, pin and unpin images. The client can still list images and use its imp
   grants.

## Revoke a client token

1. If the client still needs access, issue a replacement. Have the client sign in with it and
   confirm its identity with `impz tokens whoami` before you revoke the old token.
2. As the host owner, run `impz tokens remove orchard-ci` to revoke the old token. Expect its
   dashboard sessions and open exec, tunnel and token-bound SSH connections to end. If impd refuses
   because a bound key is also in the host's `authorized_keys`, remove the key from the file first
   so the client cannot regain access through that file. See
   [SSH keys](./ssh.md#keys-bound-to-tokens).

## Rotate the root token

1. When you rotate the root token, impd invalidates every dashboard session. Clients that use the
   old root token need the replacement. Stop impd. On a systemd install, run
   `sudo systemctl stop imp-host`.
2. Remove the `token` file from impd's data directory. On the standard install, it is
   `/var/lib/imp/token`.
3. Start impd again. On a systemd install, run `sudo systemctl start imp-host`. Impd creates a new
   root token at the same path.
4. Run `impz login <impd_url> --name <admin_profile>` with the replacement. Verify it with
   `impz --host <admin_profile> tokens whoami`. Update other clients that used the old root token.

## Tailnet identity

1. Once your host has [joined your tailnet](./tailscale.md), set `IMP_TAILNET_IDENTITIES` in the
   host's environment and restart impd. On a systemd install, put the following on one line in
   `/etc/imp/imp-host.env`. Replace the login and tag with your own.

   ```dotenv
   IMP_TAILNET_IDENTITIES=[{"match":"user:operator@example.net","scope":"read"},{"match":"tag:ci","scope":"exec","imps":["ci-*"]}]
   ```

   Impd uses the first matching rule. Put any catch-all rule (`"match":"*"`) last. Match a tagged
   device by its tag. With these rules, CI can use `exec` on matching imps outside any project. If
   impd fails to start after the change, check its log for errors in the rules.

2. From a separate tailnet device that matches a rule, open `/ui/` at impd's tailnet address in a
   private browser window. You should reach the dashboard without entering a token. To check the CLI
   from that device, run the following with your host's API URL.

   ```sh
   env -u IMP_HOST -u IMP_TOKEN IMP_URL='http://imp:7070' impz tokens whoami
   ```

   Expect a tailnet identity with the configured grant. If access fails, use the host's tailnet
   address or MagicDNS name directly and check which rule matches the device. When a client sends an
   invalid bearer token, remove it before trying again. See
   [caller identity](../architecture/access/authorization.md#caller-identity).
