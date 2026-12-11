# Reach an imp over Tailscale

Grant tailnet access to the people who need to reach your imps. Join the impz host to the tailnet
with a tagged key, then fetch an imp's URL from another device on the tailnet. If you want an HTTPS
name for each imp and have no domain to use, set up per-imp names once you can reach the imp.

<a id="how-it-works"></a>

## Join the host

1. Define `tag:imp` in your tailnet policy and grant access to the people who need it. To give all
   members access to every port on the host, merge these entries into your policy.

   ```json
   {
     "tagOwners": { "tag:imp": ["autogroup:admin"] },
     "grants": [{ "src": ["autogroup:member"], "dst": ["tag:imp"], "ip": ["*"] }]
   }
   ```

   To restrict access, narrow the source and ports. Check your existing grants for broader access.
   To move imps between hosts, add the [host-to-host grant](./hosts.md#the-acl). To access the impd
   API without a token, configure [tailnet identity](./tokens.md#tailnet-identity) separately.

2. Create a non-ephemeral auth key tagged `tag:imp`. If device approval is on, pre-approve the key
   or approve the host after it joins. Keep the key in a root-only file. Follow the
   [bootstrap](./install.md#the-tailscale-key) or [NixOS](./nixos.md#the-tailscale-key) steps to
   give the host the key. If you run the container yourself, mount the file and set
   `IMP_TAILSCALE_AUTHKEY_FILE` to the path of the key file inside the container.

   Choose a distinct `IMP_TAILSCALE_HOSTNAME` for each host. If you use a different tag, set
   `IMP_TAILSCALE_TAGS` and use that tag in both the key and the policy. Set these variables in
   your [host settings](./install.md#change-host-settings).

3. Start the host. Run `impz info` against the host to find its tailnet IP and name. Keep the
   Tailscale state on disk so you can reuse the same node when you restart the host.

   If the host stays offline in Tailscale, check its logs for `tailscale-up`. The container can
   start while the node is still connecting. If the saved node needs a fresh login or the configured
   tag changed, supply a valid key with the intended tag and start the host again. If the host
   cannot resolve public names, check the container's DNS settings and `IMP_DNS`. If you see a name
   ending in `-1`, use the IP in `impz info` to identify the active device in the Tailscale admin
   console. An old device can still hold the original name.

## Check access from another device

1. Pick an imp with a working HTTP server. Run `impz url <imp>` and copy the URL that uses the
   host's tailnet name and the imp's port.
2. Run `curl -f '<tailnet-url>'` on another device that has access through your tailnet grant.
   Expect a response from the imp's HTTP server. If the name fails to resolve, try the host's
   tailnet IP with the same port and check MagicDNS on the peer. If the request to the IP times out,
   check the host's connection and the grant for that peer and port.
3. To check that a request wakes an imp, run `impz sleep <imp>` on a test imp. Once the test imp is
   asleep, fetch its URL again from the peer. Expect the imp to wake and answer. See the
   [wake proxy](../architecture/network/guest-networking.md#wake-proxy).

## Per-imp names

Use Tailscale Services to give each imp an HTTPS URL such as `https://imp-web.<tailnet>.ts.net`. If
you have your own domain, you can [set up HTTPS on that domain](./https.md) without a Tailscale
OAuth client.

1. Enable MagicDNS and HTTPS certificates in the tailnet's DNS settings. Use imp names you can share
   publicly because you can see the full names in the certificate logs.
   [Tailscale HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates)
2. Merge these entries into your tailnet policy to let hosts tagged `tag:imp` serve services tagged
   `tag:imp-svc` and give members access. If you use a different tag for the hosts, use that tag in
   place of `tag:imp`.

   ```json
   {
     "tagOwners": { "tag:imp-svc": ["tag:imp", "autogroup:admin"] },
     "autoApprovers": { "services": { "tag:imp-svc": ["tag:imp"] } },
     "grants": [{ "src": ["autogroup:member"], "dst": ["tag:imp-svc"], "ip": ["80", "443"] }]
   }
   ```

3. Create a Tailscale OAuth client with only the Services write scope and the tag `tag:imp-svc`.
   Anyone with the credential can change any service on the tailnet. Save the credential to
   `/var/lib/imp/tailnet-names/oauth.json` with mode `0600`. If the host uses a different data
   directory, save the file as `tailnet-names/oauth.json` in that directory. To use another path,
   set `IMP_TAILNET_OAUTH_FILE` to the file's path inside the container.

   ```json
   { "clientId": "<client-id>", "clientSecret": "<client-secret>" }
   ```

4. Set `IMP_TAILNET_NAMES=1` in the [host settings](./install.md#change-host-settings). To avoid
   collisions with device names or services on other hosts, set a distinct `IMP_TAILNET_NAME_PREFIX`
   such as `imp-`. If the imp is in a project, expect the service name to include the project name,
   as in `imp-web--orchard`. [Restart the host container](./operations.md#restart-the-host).
5. Run `impz url <imp>`, then fetch the HTTPS service URL from another device on the tailnet. If you
   don't see the URL, check `impz info` to see what went wrong. If the peer cannot connect, check
   the Services page for host approval and check the peer's grant to `tag:imp-svc`. If HTTP works
   and HTTPS fails, check certificate issuance in the Tailscale logs. If the peer is on Linux with
   Tailscale 1.93 or earlier, follow the instructions to accept service routes.
   [Access Tailscale Services from other devices](https://tailscale.com/docs/features/tailscale-services#step-4-access-tailscale-services-from-other-devices)

If you see a service ownership error after a restore, recover `tailnet-names/host-id` from the
original host's data backup and restart the container. You can recover the original ID from the
`imp host <id>` comment on a service you know belonged to that host. If another device or host holds
the name, choose a different prefix. Changing the prefix changes the service URLs.

## Headscale

1. Grant your peers access to the host tag in Headscale's policy. Create a pre-auth key with that
   tag and [give the host the key](#join-the-host).
2. Set `IMP_TAILSCALE_LOGIN_SERVER` to your Headscale URL and `IMP_TAILSCALE_TAGS` to the tag on the
   key. Start the host and check `impz info` for its tailnet IP. When you switch control servers, use
   a key from the destination server before restarting the host.
3. Fetch the imp's port URL from a Headscale peer and check that the imp answers. Use port URLs or
   [your own domain](./https.md) with Headscale.

To reproduce the port URL and wake checks on an isolated Headscale tailnet, run
`scripts/test-e2e.sh --only tailscale` from a checkout with the
[end-to-end test prerequisites](../runbooks/development.md#end-to-end-tests). The harness creates
its own Headscale tailnet and key. To test per-imp names, use a dedicated Tailscale tailnet. On that
tailnet, create one OAuth client for writing auth keys and another for writing services. Run only
the `tailnet-names` suite with `IMP_E2E_TAILNET_NAMES=1`.
