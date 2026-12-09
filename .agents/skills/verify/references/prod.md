# On prod

When your task says impd was deployed, or names `prod`, read the deployed impd through its public
MCP route on `prod`, after you finish every check on a launch target. Attach to it with no `up`, as
`service:wringer-ro`, a service client that impd gives the `read` scope on every imp. `prod` refuses
each `[write]` command but `publish`, so run no action there.

- When a step fails, give the command or the check's name and its `error.code` in your reply, and
  leave out any URL or host name its message holds. Still run step 5.
- Record no verdict on `prod`, and run no `publish` after these steps. The report keeps each
  feature's latest verdict, so a later `publish` would put what prod holds into the public PR.
- The deployed imps and events show the work of the people who use prod. In your reply, give counts
  and `isError` only: no imp, image or event name, and nothing from the run's evidence under
  `.wringer/`.

1. Run `bun verify down` to end the launch target's run. Then run `bun verify use --target prod` and
   `bun verify use --feature mcp-service-client`.
2. Check that `IMP_OP_VAULT` is set. It names the 1Password vault that holds the item
   `impz verify prod mcp client`, whose `origin` field holds the deployed origin and whose
   `credential` field holds the secret. When it is empty, report that you could not read the item,
   and go to step 5. Start the run with both fields read inside the `attach` command, so no other
   command holds the secret. Never run `op read` on its own: it prints the secret.

   ```bash
   IMPZ_VERIFY_PROD_ORIGIN="$(op read "op://$IMP_OP_VAULT/impz verify prod mcp client/origin")" \
     IMPZ_VERIFY_PROD_SECRET="$(op read "op://$IMP_OP_VAULT/impz verify prod mcp client/credential")" \
     bun verify attach
   ```

   Expect: `ok: true` and `data.status` `running`.

3. Run `bun verify doctor`. On `prod`, `mcp-route` checks that the route answers and offers the
   `client_credentials` grant, and `service-client` checks that `service:wringer-ro` signs in. The
   checks of the launch targets report `skipped`. Expect: `data.passed: true`. When `service-client`
   fails, the deployed impd's service-token file lacks the digest in the item's `digest` field, or
   its service-clients file lacks `wringer-ro`. Report it: you can't fix it from here.
4. Read through the route:

   ```bash
   bun verify mcp tools
   bun verify mcp call imp_list
   bun verify mcp call imp_image_list
   bun verify mcp call imp_event_list
   ```

   See only the read tools, each with `inReadTools: true`, because a `read` client sees no other
   tool. See each call answer with no tool error.

5. Run `bun verify detach`, then `bun verify use --target local`. `detach` removes the run's copy of
   the secret, which it kept to scrub the secret from the evidence. When `attach` never started the
   run, `detach` fails with nothing to end: ignore that.
