# Connect an agent to impz over MCP

Use stdio when the agent's MCP client can start `impz mcp`. Use [HTTP](#http) when the client can
reach the control API directly. Set up the [public route](#public-route) for clients that sign in
with OAuth.

## Add it to an agent

1. Point the CLI at the host the agent will use. To let the agent manage imps named `trial-*`
   outside a project, create a token.

   ```sh
   impz tokens create test-agent --scope manage --imps 'trial-*'
   ```

2. In the client's stdio configuration, set the command to `impz` and the arguments to
   `mcp --prefix trial-`. In the server process's environment, set `IMP_URL` to the control API
   address and `IMP_TOKEN` to the token from step 1. If the client sets `IMP_HOST` or passes
   `--host`, the CLI uses that saved host's token. Check the full
   [CLI credential order](./install.md#cli-credential-precedence).
3. Connect and ask the agent to list its imps. The `impz mcp` server filters the list using its
   guard, and impd filters it using the token. If the guard refuses a reference, check how the agent
   spelled it. If you set `--allow kiln/sample`, use `kiln/sample` in the tool call. Keep broader
   credentials out of the agent's reach because impd enforces the token when the agent calls the API
   directly.

## HTTP

1. Create a token with the grants the agent needs. To let the agent list imps across the host and
   run commands only on imps labelled `tier=qa` in the `kiln` project, run this command.

   ```sh
   impz tokens create test-runner --grant read:all --grant exec:project=kiln,label=tier=qa
   ```

2. Add a Streamable HTTP server in the client. Use the control API address with `/mcp` appended and
   set `Authorization` to `Bearer <imp_token>`. If the client uses a configured
   [tailnet identity](./tokens.md#tailnet-identity), omit the header. For a browser client, connect
   from the control API's own origin. Use a token or tailnet identity even if you have a dashboard
   session cookie. If you get `401`, check the token or tailnet identity.
3. Ask the agent to list imps, then ask it to run a command on an imp covered by the grant. In HTTP,
   impd lists tools based on the caller's highest scope. When you use a tool, impd checks for a
   grant that covers both the action and the target, including project and label selectors. If the
   agent sees an imp but cannot use a tool on it, check the grant for that action on that imp. See
   [authorization](../architecture/access/authorization.md#scope-and-reach).

If a client that uses MCP sessions gets `404` for its session after an impd restart, reconnect to
open a new session.

## Use the tools

1. Open the client's tool list or call `tools/list` to see the tool descriptions and inputs. With
   stdio, you see the full list. impd applies the token's grants when the agent calls a tool.
2. Ask the agent to select a test imp from `imp_list`. If the grant allows the agent to create an
   imp, you can ask it to create one. If the grant selects a project or label, give the new imp an
   explicit name and the required project or labels.
3. Pass the reference you saw in `imp_list` as `imp`, for example `{"imp":"kiln/sample"}`. Use
   `imp_inspect` for the computer's addresses. When you see a cursor, pass it with the same filters
   for the next 20 results. Restart at page one if the list changes.
4. Run a command with `imp_exec`, for example `{"imp":"kiln/sample","command":"pwd"}`. Read the text
   in `content`. Look for guest text between matching tags such as `<output>` and `</output>`. Read
   status and continuation instructions outside the tags. A silent success returns `Done.` Check
   `isError` for a tool failure.
5. If you lose the reply to a create, fork or restore, check the imp before retrying. impd finishes
   work it started for those calls.

### Continue a command

You wait up to 10 seconds by default. Set `waitSeconds` to zero to get a command reference right
away. Pass that reference as `command` to `imp_output` for new output or to `imp_stop` to stop the
command group. The command can run for 120 seconds by default. Set `timeoutSeconds` up to 1800 when
you start it. A process that starts a separate session can survive a stop.

You get up to 4096 bytes of combined output by default. When you see a gap, pass the suggested byte
`offset` to `imp_output` to read earlier output without running the command again. Save larger logs
in the guest if you need every byte. You can retrieve the first and last 512 KiB for up to ten
minutes after exit. When the server reaches its command limit, it discards the oldest completed
results first.

Use the same HTTP credential or keep the same stdio process open. You still need exec access to the
original computer to read output or stop a command. If an older host omits the imp ID, update impd
before you rely on command continuation. You lose command references when the server restarts. If
you lose a connection before you receive a reference, check what ran before retrying.

### Work with files

Read a file with `imp_read`, for example
`{"imp":"kiln/sample","path":"/app/main.ts","startLine":40,"lines":5}`. Follow the suggested line
and byte offset to continue a long line. Use `encoding` set to `base64` for binary data.

For a small change, use `imp_edit` with the same imp and path. Copy the exact text without line
numbers into `old` and supply the replacement in `new`. Include more context if you see several
matches, or set `replaceAll` to change them all. Use `imp_write` to replace the whole file. Avoid
concurrent writes while editing.

### Update an existing client

Read plain text from `content` instead of parsing JSON or using `structuredContent`. Refresh the
tool list. Pass `imp` for an existing computer. Keep `name` for a new one and `source` for the
computer you fork. Use `mode` set to `memory` to copy running processes.

| Previous call                                  | Use now                                                                                            |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `imp_url`                                      | `imp_inspect`                                                                                      |
| `imp_image_list`                               | `imp_list_images`                                                                                  |
| `imp_read_file`, `imp_write_file`              | `imp_read`, `imp_write`                                                                            |
| `imp_checkpoint_list`, `imp_checkpoint_delete` | `imp_list_checkpoints`, `imp_delete_checkpoint`                                                    |
| `imp_event_list`                               | Use the [events API](../architecture/state/events.md) for history or `imp_list` for current state. |

## Public route

1. Choose a dedicated HTTPS origin, such as `https://mcp.example.com`. In the
   [host settings](./install.md#change-host-settings), set `IMP_MCP_PUBLIC_URL` to that origin
   without a trailing slash.
2. If you use the release unit, append `-p 127.0.0.1:7071:7071` to `IMP_PUBLIC_PORTS` in
   `/etc/imp/imp-host.env`. Restart `imp-host`. On NixOS, add `"127.0.0.1:7071:7071"` to
   `services.imp.publicPorts` and apply the configuration.
3. Configure your TLS reverse proxy to send all requests for that origin to `http://127.0.0.1:7071`
   so discovery, sign-in and MCP use the same public listener. Preserve the request's `Host` header
   and disable caching. Check that `/.well-known/oauth-protected-resource/mcp` returns metadata for
   your public `/mcp` URL. If discovery fails, check that the public listener is running and that
   your proxy preserves the public `Host` header.

### Sign in

1. Use host-wide `manage` access on the control API to register the client's exact callback URL.
   Save the client ID printed by the command. Use a client that can take a registered client ID
   without a client secret.

   ```sh
   impz auth client add test-connector --redirect-uri https://client.example.com/oauth/callback
   ```

2. Run `impz auth passkey enroll`. Open the printed URL and enter the one-use token to enroll your
   passkey.
3. Enter `https://mcp.example.com/mcp` and the registered client ID in the client. Start sign-in and
   use the passkey when the browser prompts you. If authorization rejects the callback, compare the
   client's redirect URI with the one you registered.
4. On the consent page, check the client name and callback. Approve only a sign-in you started. Keep
   only the scopes the client needs. Enter imp names or prefixes, such as `trial-*`, to grant access
   to matching imps. You grant access only to imps outside a project, even if you enter `*`. After
   you approve the sign-in, return to the client and ask it to list the imps covered by the grant.

If the client loses a refresh response or reuses a spent refresh token, sign in again. If you write
the client, send one refresh request at a time. To end access, find the grant with
`impz auth grant list` and remove it with `impz auth grant remove <grant_id>`. The client's next
request with that grant gets `401`.

### Service clients

1. To connect a job without user sign-in, store a random client secret in the job's secret store. In
   the file named by `IMP_MCP_SERVICE_TOKEN_FILE`, put the lowercase SHA-256 hex digest of the whole
   secret and the scopes the job needs.

   ```json
   {
     "resource": "https://mcp.example.com/mcp",
     "clients": {
       "test-runner": { "scopes": ["exec"], "secretDigests": ["<secret_digest>"] }
     }
   }
   ```

2. In the file named by `IMP_MCP_SERVICE_CLIENTS_FILE`, add the same client name and its imp
   patterns. Give impd read access to both files and restart impd to load them. If you leave a
   client out of the second file, that client can get a token but receives `401` on `/mcp`.

   ```json
   { "clients": { "test-runner": { "imps": ["trial-*"] } } }
   ```

3. In the job's OAuth client, set the token URL to `https://mcp.example.com/oauth2/token`, the grant
   type to `client_credentials` and the authentication method to `client_secret_basic`. Use
   `service:test-runner` as the client ID and the original secret as the password. Send the returned
   access token as a bearer token to `https://mcp.example.com/mcp`. List imps to check that the job
   can access the imps you intended.
4. If the access token expires or impd restarts, request another token. To rotate the secret, add a
   second digest and restart impd. Switch the job to the new secret and check that the job can get a
   token. Remove the old digest and restart impd again.
