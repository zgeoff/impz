# Connect an agent to impz over MCP

Use stdio when the agent's MCP client can start `impz mcp`. Use [HTTP](#http) when the client can
reach the control API directly. Set up the [public route](#public-route) for clients that sign in
with OAuth.

## Add it to an agent

1. Point the CLI at the host the agent will use. To let the agent manage imps named `trial-*`
   outside a project, create a token.

   ```sh
   impz token new test-agent --scope manage --imps 'trial-*'
   ```

2. In the client's stdio configuration, set the command to `impz` and the arguments to
   `mcp --prefix trial-`. Set `IMP_URL` to the control API address and `IMP_TOKEN` to the token from
   step 1 in the server process's environment. If the client sets `IMP_HOST` or passes `--host`, the
   CLI uses that saved host's token. See [CLI configuration](./configuration.md).
3. Connect and ask the agent to list its imps. Expect only the imps that both the guard and the
   token allow. If the guard refuses a reference, check how the agent spelled it. If you set
   `--allow kiln/sample`, use `kiln/sample` in the tool call. Keep broader credentials out of the
   agent's reach because impd enforces the token when the agent calls the API directly.

## HTTP

1. Create a token with the grants the agent needs. To let the agent list imps across the host and
   run commands only on imps labelled `tier=qa` in the `kiln` project, run this command.

   ```sh
   impz token new test-runner --grant read:all --grant exec:project=kiln,label=tier=qa
   ```

2. Add a Streamable HTTP server in the client. Use the control API address with `/mcp` appended and
   set `Authorization` to `Bearer <imp_token>`. If the client uses a configured
   [tailnet identity](./tokens.md#tailnet-identity), omit the header. For a browser client, connect
   from the control API's own origin. If you get `401`, check the token or tailnet identity. The
   dashboard session cookie cannot sign the client in.
3. Ask the agent to list imps, then run a command on an imp in the grant. In HTTP, impd lists tools
   based on the caller's highest scope. When you use a tool, impd checks for a grant that covers
   both the action and the target, including project and label selectors. If the agent sees an imp
   but cannot use a tool on it, check the grant for that action on that imp. See
   [authorization](../architecture/access/authorization.md#scope-and-reach).

If a client that uses MCP sessions gets `404` for its session after an impd restart, reconnect to
open a new session.

## Use the tools

1. Open the client's tool list or call `tools/list` to see the server's descriptions and inputs. In
   stdio, the client sees the full list, and impd applies the token's grants when the agent calls a
   tool.
2. Ask the agent to select a test imp from `imp_list`. If its grant allows creation, it can create
   an imp instead. For a grant that selects a project or label, give the new imp an explicit name
   and the required project or labels.
3. Ask the agent to run a check in that imp and read its output. For a job that needs to outlast a
   call, start it in the background and redirect its output to a guest file.

   ```sh
   nohup ./run-checks </dev/null >/tmp/checks.log 2>&1 &
   ```

   Read `/tmp/checks.log` in a later call. If an old guest agent leaves processes running after a
   cancel, see [upgrading an imp](./operations.md#upgrade).

4. If you lose the reply to a create, fork or restore, check the imp before retrying. impd finishes
   work it started for those calls.

## Public route

1. Choose a dedicated HTTPS origin, such as `https://mcp.example.com`. Set `IMP_MCP_PUBLIC_URL` to
   that origin without a trailing slash. Configure the deployment to publish the public listener on
   host loopback, for example with `-p 127.0.0.1:7071:7071`. See
   [public MCP settings](./configuration.md#public-mcp-route).
2. Point your TLS reverse proxy for that origin at `http://127.0.0.1:7071`. Preserve the request's
   `Host` header and disable caching. Send all requests for this origin to the public listener so
   discovery, sign-in and MCP reach the same origin. Check that
   `/.well-known/oauth-protected-resource/mcp` returns metadata for your public `/mcp` URL. If
   discovery fails, check that the public listener is running and the proxy preserves the public
   host.

### Sign in

1. Use host-wide `manage` access on the control API to register the client's exact callback URL.
   Save the client ID printed by the command. Use a client that can take a registered client ID
   without a client secret.

   ```sh
   impz oauth client add test-connector --redirect-uri https://client.example.com/oauth/callback
   ```

2. Run `impz oauth passkey enroll`. Open the printed URL and enter the one-use token to enroll your
   passkey.
3. Enter `https://mcp.example.com/mcp` and the registered client ID in the client. Start sign-in and
   use the passkey when the browser prompts you. If authorization rejects the callback, compare the
   client's redirect URI with the one you registered.
4. On the consent page, check the client name and callback. Approve only a sign-in you started. Keep
   only the scopes the client needs. Enter the names or prefixes of the imps you want the client to
   reach, such as `trial-*`. Even if you enter `*`, you grant access only to imps outside a project.
   After approval, return to the client and ask it to list the imps its grant reaches.

If the client loses a refresh response or reuses a spent refresh token, sign in again. If you write
the client, send one refresh request at a time. To end access, find the grant with
`impz oauth grant ls` and remove it with `impz oauth grant rm <grant_id>`. The client's next request
with that grant gets `401`.

### Service clients

1. For a job that connects without a person, store a random client secret in the job's secret store.
   In the file named by `IMP_MCP_SERVICE_TOKEN_FILE`, put the lowercase SHA-256 hex digest of the
   whole secret and the scopes the job needs.

   ```json
   {
     "resource": "https://mcp.example.com/mcp",
     "clients": {
       "test-runner": { "scopes": ["exec"], "secretDigests": ["<secret_digest>"] }
     }
   }
   ```

2. In the file named by `IMP_MCP_SERVICE_CLIENTS_FILE`, add the same client name and its imp
   patterns. Make both files readable by impd and restart impd to load them. A client missing from
   the second file can get a token but receives `401` on `/mcp`.

   ```json
   { "clients": { "test-runner": { "imps": ["trial-*"] } } }
   ```

3. In the job's OAuth client, set the token URL to `https://mcp.example.com/oauth2/token`, the grant
   type to `client_credentials` and the authentication method to `client_secret_basic`. Use
   `service:test-runner` as the client ID and the original secret as the password. Send the returned
   access token as a bearer token to `https://mcp.example.com/mcp`. List imps to confirm the job
   reaches the intended set.
4. If the access token expires or impd restarts, request another token. To rotate the secret, add a
   second digest and restart impd. Switch the job to the new secret and check that the job can get a
   token. Remove the old digest and restart impd again.
