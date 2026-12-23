# Credential connectors

When an imp needs to call a service such as GitHub or a private API, use the CLI to store the
credential and grant the imp access. Impd keeps the credential on the host and gives tools in the
guest a placeholder when they need one. For how the broker sends requests to the service, see
[guest credentials](../architecture/network/guest-credentials.md).

## Secrets and grants

1. Add a GitHub token. Paste it when the CLI prompts you.

   ```sh
   impz secrets add github-token --preset github
   ```

   Check the hosts and the imps that have the secret with `impz secrets list`.

2. If the imp has a grant for another credential on any of the same hosts, revoke that grant first.
   Separate path filters still count as a host conflict. Grant the secret to the existing imp.

   ```sh
   impz grants add dev github-token
   impz grants list dev
   ```

   Check that the grant appears in the list.

3. From a fresh exec in an image with `gh`, check the account behind the token.

   ```sh
   impz exec dev --require broker -- gh api user --jq .login
   impz audit dev
   ```

   Expect your GitHub login and a broker audit row for the request. Use HTTPS remotes for Git
   operations. For a refused request, check `impz audit dev --kind refused`. For a missing row,
   check whether the client uses the proxy.

4. When the imp no longer needs the token, run `impz grants remove dev github-token` and check
   `impz grants list dev`. A request already under way can finish. Check and revoke access on any
   forks separately.

### Narrow a grant

1. Grant only the methods and paths the task needs. This example allows reading GitHub issues under
   one repository's issues path.

   ```sh
   impz grants add dev github-token --methods GET --paths '/repos/fern-labs/seed-catalog/issues/**'
   impz grants list dev
   ```

   Check the filter in the grant list. The final `/**` includes the issues path itself. Within an
   allowed request, you can use any query string or GraphQL operation.

2. Test a request the imp needs and one that the broker should refuse. Check
   `impz audit dev --kind refused` for the refused request.

### Check grants after a fork

1. Use a credential with `manage` access to both the source and destination. If your credential has
   a secret delegation list, use another credential to fork. See
   [authorization](../architecture/access/authorization.md).
2. After `impz fork`, read its warnings and run `impz grants list <fork>`. If you fork with a
   `manage` grant on `all`, impd copies the source's current grants, including filters and
   repository scopes. If you fork with limited `manage` access, you get a fork without the source's
   grants. Impd can create the fork even if it fails to copy the grants.
3. Add any missing grants the fork needs with an authorized credential. Check the list before you
   start work in the fork.

## Add a Claude credential

If you have a Claude subscription, get a token with `claude setup-token` on your machine. Then run
the command below and paste the token when prompted.

```sh
impz secrets add claude --kind static --hosts api.anthropic.com --env CLAUDE_CODE_OAUTH_TOKEN
```

For an API key, run `impz secrets add claude --preset anthropic`. Then grant your coding imp access
to it.

## Connect to a service without a public hostname

1. Choose a hostname for the guest and a trusted origin that impd can reach. You can make up the
   guest hostname. Give the origin as an HTTP or HTTPS URL with an optional port. If you use HTTPS,
   use a certificate that the host trusts.

   ```sh
   impz secrets add inventory --kind static --hosts inventory.imp.internal \
     --upstream https://inventory.ops.example:8443
   impz grants add dev inventory
   ```

   Check the guest hostname and upstream in `impz secrets list`. Impd sends the credential to that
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
   impz secrets add inventory-oauth --kind oauth --hosts inventory.example \
     --token-url https://login.inventory.example/oauth/token --client-id '<client-id>'
   ```

   Check `impz secrets list` for `ready` before granting access. Impd can save the secret even if
   the first exchange fails. If the failure is temporary, retry with
   `impz secrets refresh inventory-oauth`. If you see `needs_login`, sign in again and
   [rotate the secret](#rotate-or-rebind) with the new refresh token.

3. Grant the secret and make a request from a fresh exec.

   ```sh
   impz grants add dev inventory-oauth
   impz exec dev --require broker -- curl --fail https://inventory.example/v1/items
   impz audit dev
   ```

   Expect the service response and an audit row. If a request with a body receives a 401, check the
   secret before retrying. The broker can renew the token. It replays only requests without a body.

## GitHub App secrets

1. Get the App's client ID and private key. Pick the permissions the imp needs. To give different
   imps different permissions, add a separate secret for each permission set. See
   [GitHub App roles](../decisions/0004-github-app-roles-are-secrets.md).

   ```sh
   impz secrets add repo-reader --kind github-app --client-id '<client-id>' \
     --permissions contents=read < app-private-key.pem
   ```

   Before it saves the secret, impd asks GitHub for the App, which checks the key and client ID. If
   the check fails, check both before trying again. The secret holds no installation ID, and a grant
   to an owner the App isn't installed on succeeds. The imp's first request to GitHub then fails
   with a refusal that names the owner.

2. Grant the imp access to the repositories it needs. Give each repository as `<owner>/<name>`, all
   of one owner, because one token covers one installation. Use `--repos <owner>:all` only if the
   imp needs every repository that the App's installation on that owner covers. An imp holds one
   credential per host, and every GitHub App secret covers the same GitHub hosts, so an imp reaches
   one owner's repositories at a time.

   ```sh
   impz grants add dev repo-reader --repos fern-labs/seed-catalog
   impz grants list dev
   ```

   Expect the repository scope in the grant list. Grant again with the full list you want when you
   change the scope.

3. Verify the scoped grant against a private repository it covers.

   ```sh
   impz exec dev --require broker -- git ls-remote https://github.com/fern-labs/seed-catalog.git
   ```

   For a repository with commits, expect its refs. If the repository request fails, check the scope
   and the installation's access to that repository. If impd fails to mint a token, look for
   `mint-failed` in `impz audit dev --kind refused`. When the App is not installed on the owner, the
   refusal names the owner: install the App there, or grant a repository it covers.

## Rotate or rebind

1. Before replacing the value, run `impz secrets list` to identify the imps that use it. Record
   their grants with `impz grants list <imp>`.
2. For a new value with the same binding, repeat the original add command with `--replace` and
   supply the new value. The grants and secret delegations stay in place.
3. To change the binding, such as an upstream origin or GitHub App permissions, repeat the add
   command with the new settings and both `--replace` and `--rebind`. Impd drops every grant for the
   secret. Regrant it only to the imps that need the new binding, with the intended filters and
   scopes. Update any tokens that must delegate the secret, since their old delegation entries cover
   the previous binding.
4. Check the grants and make a fresh request. If you get `binding_changed` when you use `--replace`,
   check the settings you supplied, including any expanded preset. Use `--rebind` only if you intend
   the change and are ready to restore access.

## Requiring the broker

1. Use `impz exec <imp> --require broker -- <command>` when the command should start only with
   broker setup in place. If impd refuses to start it, check the detail, confirm the imp has a grant
   and remove any exec environment overrides for the broker.
2. Use a client that honors the HTTPS proxy and trusts the broker CA. Verify the request in
   `impz audit <imp>` even when exec starts successfully. For a shell or session opened before the
   grant, start a fresh one. For a guest service, use a fresh exec to read the broker environment
   and set those variables on the service.

## Restores

1. After a checkpoint restore, check the current grants. Impd keeps the grants the host has now.
2. After a [backup restore](./backups.md), look for skipped grants in the restore report. After a
   move, look in the destination's impd logs. In either case, list the destination's grants with
   `--filters`. When you restore a backup, you can recreate a grant you revoked after taking the
   backup. Check the destination secret before restoring access to a skipped grant. Impd can skip a
   scoped GitHub App grant if the destination secret's binding differs, or if its scope has no
   owner. Grant those again with `--repos`.
3. After restoring the host database, check revocations again because you can bring back grants you
   revoked. Check OAuth secrets for `needs_login` if the provider has already rotated a restored
   refresh token.

### Value files

After restoring the host database, recover any secret values you still need before you clean up
their files. Impd sets aside the value files the restored database no longer references. See
[storage cleanup](./operations.md#storage-cleanup).
