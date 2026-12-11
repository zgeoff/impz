# Credential connectors

When an imp needs to call a service such as GitHub or a private API, use the CLI to store the
credential and grant the imp access. Impd keeps the credential on the host and gives tools in the
guest a placeholder when they need one. For how the broker sends requests to the service, see
[guest credentials](../architecture/network/guest-credentials.md).

## Secrets and grants

1. Add a GitHub token. Paste it when the CLI prompts you.

   ```sh
   impz secret add github-token --preset github
   ```

   Run `impz secret ls` to check the hosts and see which imps have the secret.

2. Grant the secret to an existing imp.

   ```sh
   impz grant dev github-token
   impz grants dev --filters
   ```

   The grant appears in the list. If the imp already has another credential for any of the same
   hosts, revoke that grant first. Separate path filters still count as a host conflict.

3. From a fresh exec in an image with `gh`, check the account behind the token.

   ```sh
   impz exec dev --require broker -- gh api user --jq .login
   impz audit dev
   ```

   Expect your GitHub login and a broker audit row for the request. Use HTTPS remotes for Git
   operations. For a refused request, check `impz audit dev --kind refused`. For a missing row,
   check whether the client uses the proxy.

4. When the imp no longer needs the token, run `impz revoke dev github-token` and check
   `impz grants dev`. A request already under way can finish. Check and revoke access on any forks
   separately.

### Narrow a grant

1. Grant only the methods and paths the task needs. This example allows reading GitHub issues under
   one repository's issues path.

   ```sh
   impz grant dev github-token --methods GET --paths '/repos/fern-labs/seed-catalog/issues/**'
   impz grants dev --filters
   ```

   Expect the filter in the grant list. The final `/**` includes the issues path itself. Method and
   path filters leave query strings and GraphQL operations unrestricted within an allowed request.

2. Test a request the imp needs and one that should be refused. Check
   `impz audit dev --kind refused` for the latter.

### Check grants after a fork

1. Use a credential with `manage` access to both the source and destination. If your credential has
   a secret delegation list, use another credential to fork. See
   [authorization](../architecture/access/authorization.md).
2. After `impz fork`, read its warnings and run `impz grants <fork> --filters`. With a `manage`
   grant on `all`, impd copies the source's current grants, including filters and repository scopes.
   A fork made with limited `manage` access starts without the source's grants. The fork can exist
   even if grant copying fails.
3. Add any missing grants the fork needs with an authorized credential. Check the list before you
   start work in the fork.

## Set up a coding imp

1. Build the `coder` image using the [image guide](./images.md). Start an imp with
   `impz new dev --image coder`. Use a free imp name.
2. For a Claude subscription, run `claude setup-token` on your own machine. Paste the token at the
   prompt for the following command.

   ```sh
   impz secret add claude --kind static --hosts api.anthropic.com --env CLAUDE_CODE_OAUTH_TOKEN
   ```

   For a Claude API key, use `impz secret add claude --preset anthropic`. If Claude Code asks to use
   the key, accept it. See [Claude Code sign-in](https://code.claude.com/docs/en/overview).

3. Run `impz grant dev claude`. Add and grant the GitHub token as above, or use a
   [GitHub App secret](#github-app-secrets). Check both grants before starting a shell.
4. Clone the repository and open a shell.

   ```sh
   impz exec dev --require broker -- git clone https://github.com/fern-labs/seed-catalog.git /root/seed-catalog
   impz console dev
   ```

   In the shell, go to `/root/seed-catalog` and run `claude`. Set your Git name and email in the imp
   before you commit. If cloning fails, check the GitHub grant and the credential's repository
   access.

## Connect to a service without a public hostname

1. Choose a hostname for the guest and a trusted origin that impd can reach. The guest hostname can
   be a name you made up. Give the origin as an HTTP or HTTPS URL with an optional port. If you use
   HTTPS, the origin's certificate must be trusted by the host.

   ```sh
   impz secret add inventory --kind static --hosts inventory.imp.internal \
     --upstream https://inventory.ops.example:8443
   impz grant dev inventory
   ```

   Check the guest hostname and upstream in `impz secret ls`. Impd sends the credential to that
   upstream.

2. Point the tool at the guest hostname and try a request.

   ```sh
   impz exec dev --require broker -- curl --fail https://inventory.imp.internal/v1/items
   ```

   Expect the service response. Check `impz audit dev` for the request under the guest hostname. If
   you move the service to a different origin, [rebind the secret](#rotate-or-rebind) before testing
   again.

## OAuth secrets

1. Obtain a refresh token for the same client ID and token endpoint you will register. Set aside
   that sign-in for impd. A provider can rotate the refresh token during exchange, which can leave
   another copy of the sign-in stale.
2. Add the refresh token at the prompt. Use the request format your provider expects.

   ```sh
   impz secret add inventory-oauth --kind oauth --hosts inventory.example \
     --token-url https://login.inventory.example/oauth/token --client-id '<client-id>'
   ```

   Check `impz secret ls` for `ready` before granting access. Impd can save the secret even if the
   first exchange fails. If the failure is temporary, retry with
   `impz secret refresh inventory-oauth`. If you see `needs_login`, sign in again and
   [rotate the secret](#rotate-or-rebind) with the new refresh token.

3. Grant the secret and make a request from a fresh exec.

   ```sh
   impz grant dev inventory-oauth
   impz exec dev --require broker -- curl --fail https://inventory.example/v1/items
   impz audit dev
   ```

   Expect the service response and an audit row. If a request with a body receives a 401, check the
   secret before retrying. The broker can renew the token but only replays requests that have no
   body.

## GitHub App secrets

1. Get the App's client ID, the installation ID and the private key. Pick the permissions the imp
   needs. To give different imps different permissions, add a separate secret for each permission
   set. See [GitHub App roles](../decisions/0004-github-app-roles-are-secrets.md).

   ```sh
   impz secret add repo-reader --kind github-app --client-id '<client-id>' \
     --installation-id '<installation-id>' --permissions contents=read < app-private-key.pem
   ```

   Impd tests the key and permissions by minting a token before it saves the secret. If the test
   fails, check the key, installation and permissions before trying again.

2. Grant access to the repositories the imp needs. Use bare repository names from the installation's
   account. Use `--repos all` only if the imp needs the entire installation.

   ```sh
   impz grant dev repo-reader --repos seed-catalog
   impz grants dev --filters
   ```

   Expect the repository scope in the grant list. Grant again with the full list you want when you
   change the scope.

3. Verify the scoped grant against a private repository it covers.

   ```sh
   impz exec dev --require broker -- git ls-remote https://github.com/fern-labs/seed-catalog.git
   ```

   For a repository with commits, expect its refs. A successful test mint checks the installation as
   a whole. If the repository request fails, check the scope and the installation's access to that
   repository. For a mint failure, look for `mint-failed` in `impz audit dev --kind refused`.

## Rotate or rebind

1. Before replacing the value, run `impz secret ls` to identify the imps that use it. Record their
   grants with `impz grants <imp> --filters`.
2. For a new value with the same binding, repeat the original add command with `--replace` and
   supply the new value. The grants and secret delegations stay in place.
3. To change the binding, such as an upstream origin or GitHub App permissions, repeat the add
   command with the new settings and both `--replace` and `--rebind`. Impd drops every grant for the
   secret. Regrant it only to the imps that need the new binding, with the intended filters and
   scopes. Update any tokens that must delegate the secret, since their old delegation entries cover
   the previous binding.
4. Check the grants and make a fresh request. If `--replace` reports `binding_changed`, check the
   settings you supplied, including any expanded preset. Use `--rebind` only if you intend the
   change and are ready to restore access.

## Requiring the broker

1. Use `impz exec <imp> --require broker -- <command>` when the command should start only with
   broker setup in place. If impd refuses to start it, check the detail, confirm the imp has a grant
   and remove any exec environment overrides for the broker.
2. Use a client that honors the HTTPS proxy and trusts the broker CA. Verify the request in
   `impz audit <imp>` even when exec starts successfully. For a shell or session opened before the
   grant, start a fresh one. For a [guest service](./services.md), use a fresh exec to read the
   broker environment and set those variables on the service.

## Restores

1. After a checkpoint restore, check the current grants. Impd keeps the grants the host has now.
2. After a [backup restore](./backups.md) or a move, read the skipped-grant report and list the
   destination's grants with `--filters`. A backup can recreate a grant you revoked after taking it.
   Check the destination secret before restoring access to a skipped grant. A scoped GitHub App
   grant can be skipped when the destination secret's binding differs. A backup made before
   repository scopes can restore access to the entire GitHub App installation. Check the restored
   scope before starting work.
3. After restoring the host database, check revocations again. The restored database can bring back
   grants you revoked. Check OAuth secrets for `needs_login` if the provider has already rotated a
   restored refresh token.

### Value files

After restoring the host database, recover any secret values you still need before you clean up
their files. Impd sets aside the value files the restored database no longer references. See
[storage cleanup](./operations.md#storage-cleanup).
