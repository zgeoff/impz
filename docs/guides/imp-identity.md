# Verify which imp called your service

If your service keeps state for each imp, use imp identity to identify the caller. Check the service
credential and verify the signed `Imp-Identity` header before using the caller's imp ID. Give each
impd its own issuer. Load replacement keys in your service before a planned switch. Read how the
broker forwards requests and what the signed header covers in
[request admission and forwarding](../architecture/network/guest-credentials.md#request-admission-and-forwarding).

## Set up the service and grant access

1. Set `IMP_IDENTITY_ISSUER=imp-host-a` in [impd's environment](./configuration.md) and restart
   impd. Run `impz info` against that host to confirm the issuer before you add the secret.

2. Export the host's public keys.

   ```sh
   impz identity jwks > imp-host-a.jwks.json
   ```

   Load the JSON document from trusted service configuration at startup. If your service accepts
   calls from several hosts, load one document per issuer.

3. In your TypeScript service, pass the parsed document to `loadIdentityIssuers` at startup. Pass
   the incoming header and the service's clock to `verifyImpIdentity` on each request. Use the
   hostname the imp calls as the audience, even when you set a separate upstream.

   ```ts
   import { loadIdentityIssuers, verifyImpIdentity } from '@impz/client/identity';

   const issuers = loadIdentityIssuers([hostDocument]);

   const imp = await verifyImpIdentity(request.headers.get('imp-identity'), {
     issuers,
     audience: 'tasks.imp.internal',
     nowSeconds: Math.floor(Date.now() / 1000),
   });
   ```

   Reject the request if verification returns `null`. For an accepted request, key your state by
   `imp.issuer` and `imp.id`. If you use another language, follow the
   [verifier's checks](../../packages/client/src/identity/verify-imp-identity.ts), including the
   retirement times, and reject requests with multiple identity headers.

4. Add the service credential with `--identity`, then grant it to the imp. To use a static secret
   with a separate origin, pass the token from `TASKS_TOKEN` and set `--upstream`.

   ```sh
   printf '%s' "$TASKS_TOKEN" | impz secret add tasks --kind static \
     --hosts tasks.imp.internal --upstream http://192.0.2.10:18090 --identity
   impz grant dev-7f3a tasks
   ```

   Use `--upstream` only with a static secret. For an [OAuth secret](./connectors.md#oauth-secrets),
   add `--identity` to its usual setup and use the service hostname directly. To change the identity
   setting on an existing secret, use `--replace --rebind`. Rebinding revokes all grants for that
   secret, so grant access again to each imp that still needs it.

5. Call the service from the imp. Substitute a route that requires verified identity.

   ```sh
   impz exec dev-7f3a --require broker -- curl --fail https://tasks.imp.internal/v1/tasks
   ```

   Expect a successful response. Check that the verifier returned the calling imp's issuer and ID.
   If your service rejects the identity, confirm that the verifier loaded the document for the
   issuer shown by `impz info`. Check that the audience matches `--hosts` and that the service and
   host clocks agree.

## Replace the key

1. You cannot cancel a staged switch. Choose a UTC switch time far enough ahead to update every
   service. Set `SWITCH_AT` to that time in ISO 8601 format and stage the key.

   ```sh
   impz identity key stage --at "$SWITCH_AT" > imp-host-a.staged.jwks.json
   ```

   Check that the document contains both keys and a `retire` entry for the old key at the switch
   time.

2. Before the switch, replace the host's document in every service and confirm that each running
   verifier loaded the replacement. Until you load the replacement in a service, that service
   rejects requests signed with the new key.

3. At least 60 seconds after the switch, run `impz identity jwks` again. Check that it contains only
   the new key, then load that document in every service. Repeat the request from the imp to confirm
   that the service accepts the new key.

## Replace a key that may have leaked

1. Before you replace the key, remove the affected issuer's document from every running verifier.
   Reject identity requests from that host until you install the new document. If your service
   trusts only that issuer, keep identity-protected requests disabled during the change.
2. Stop impd. To discard the signing key and any staged replacement, remove `broker/identity/` under
   the [data directory](./configuration.md#impd). Start impd with the same issuer to generate a
   fresh key.
3. Export the new document with `impz identity jwks` and load it in every service. Repeat the
   request from the imp to confirm that the service accepts the new key.
