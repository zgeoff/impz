# HTTPS on your own domain

Give your imps HTTPS URLs on your tailnet using a domain you manage in Cloudflare. You can get a
Let's Encrypt wildcard certificate without opening any internet-facing ports. If visitors need to
reach an imp from the internet, [publish that imp](#public-imps) after you set up HTTPS.

## Set it up

1. Choose a host name such as `imp.example.com`. Leave the wildcard `*.imp.example.com` free for
   impd to manage. If you use the bare name for another site, choose a different domain or
   [put the API on its own host](#the-api-on-its-own-host).
2. [Create a Cloudflare API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)
   with Zone Read and DNS Edit permissions limited to your domain's zone. Keep the token private
   because anyone with the token can change any DNS record in that zone.
3. Add the settings below to the root-only host env file, `/etc/imp/imp-host.env`, and
   [save the token in a file](#the-token-in-a-file). On NixOS, set the domain and provider in
   `services.imp.settings` and use [`services.imp.dnsApiTokenFile`](./nixos.md#the-dns-api-token).

   ```sh
   IMP_DOMAIN=imp.example.com
   IMP_DNS_PROVIDER=cloudflare
   IMP_DNS_API_TOKEN_FILE=/etc/imp/dns-api-token
   ```

4. Restart the host container. On first setup, confirm in the `impd.https` logs that impd obtained a
   certificate. If the host is on a tailnet, check Cloudflare for DNS-only A records for the API
   host and wildcard that point to the host's tailnet IP. If a check fails, see
   [Fix DNS or certificate failures](#fix-dns-or-certificate-failures).
5. If the host has no tailnet, skip to [Public imps](#public-imps). From a device on the
   [host's tailnet](./tailscale.md), run `impz url web` for an existing imp named `web` and open its
   HTTPS URL. Expect the app at `https://web.imp.example.com`. For an imp in a project, expect a
   name like `web--demo.imp.example.com`. To open the [dashboard](./install.md#open-the-dashboard),
   visit `https://imp.example.com`. To connect the CLI to the API, run
   `impz login https://imp.example.com`.

### A URL for each service

To give a service its own URL, name the port it listens on when you add it. You need a token that
can manage the imp.

```sh
impz services add shop web --port 3000 --cmd "node server.js"
impz url shop
```

Expect `https://web--shop.imp.example.com` on the last line. For an imp in the project `demo`,
expect `https://web--shop--demo.imp.example.com`. The imp's own URL keeps going to the imp's HTTP
port. If you have no domain, use the `http://web--shop.imp.localhost:7080` URL that impz prints on
the host.

impz refuses the port when another imp or service already has that address, or when the part before
the domain is longer than 63 characters. Choose a shorter or different name, as the message asks. To
give an existing service a URL, add it again with `--replace` and its full command. To remove the
URL, remove the service.

If you make the imp [public](#public-imps), its service URLs stay on your tailnet.

### The token in a file

Save the token alone in `/etc/imp/dns-api-token`, owned by root with mode `0400`. The systemd unit
mounts `/etc/imp` read-only into the host container. If you keep the token in the root-only env file
instead, set `IMP_DNS_API_TOKEN` in place of `IMP_DNS_API_TOKEN_FILE`. When you replace the contents
of the token file, impd uses the new token on its next Cloudflare call.

### The API on its own host

If you use `imp.example.com` for another service, add `IMP_API_HOST=dash.imp.example.com` before you
restart. Choose a free host name one label below your domain so the wildcard certificate covers it.
If an existing imp uses that host name, choose a different one.

Use `https://dash.imp.example.com` for the API and dashboard. Imp URLs keep the same form. If you
used the bare domain for the API before, update the old DNS record in Cloudflare before you reuse
the name. impd leaves that record in place.

## Public imps

If the host has no tailnet, use your existing CLI connection to publish the imp.

1. Set `IMP_PUBLIC_IP` to the IPv4 address that visitors use to reach the host from the internet. If
   the host is behind a router, forward TCP ports 443 and 80 to the host.
2. Publish the container's public listeners. With the systemd unit and the default listener ports,
   add the line below to `/etc/imp/imp-host.env`. On NixOS, set
   [`services.imp.publicPorts`](./nixos.md#what-it-sets) to `[ "443:7443" "80:7480" ]`. If you
   changed the container listener ports, adjust the container side of each mapping. Allow TCP ports
   443 and 80 through the host firewall and restart the host container. Visitors reach the exposed
   imps on port 443. Port 80 redirects them to HTTPS. The API and dashboard stay on the tailnet
   listener.

   ```sh
   IMP_PUBLIC_PORTS=-p 443:7443 -p 80:7480
   ```

3. Run `impz expose web` with a CLI token that can manage the imp. Save the bearer token from the
   command's output. To replace a lost token, run the command again. If the app needs its own
   `Authorization` header, use `impz expose web --auth none` only when the app is ready to handle
   access from the internet. The command prints no public credential in that mode.
4. From outside your tailnet, request the printed URL and check that the app responds. If you used
   the default auth mode, send the bearer token in the `Authorization` header. The imp's own DNS
   record takes precedence over the tailnet wildcard, so you reach the public listener through that
   name even from the tailnet. If you connect directly to the tailnet listener, you can still reach
   the imp without its public credential. See
   [how the wake proxy handles public requests](../architecture/network/guest-networking.md#wake-proxy).
5. To take the imp private again, run `impz unexpose web`. impd ends the requests and WebSockets
   that visitors have open to the imp, and the public listener forwards no new ones, even while a
   resolver still has the public DNS record cached.

## Fix DNS or certificate failures

- **impd cannot update DNS.** Check `impz info` for token file errors and the `impd.https` logs for
  Cloudflare errors. Cloudflare can reject a token even if impd can read the token file. In
  Cloudflare, check the token's zone and permissions, and check for conflicting A, AAAA or CNAME
  records. Move impd to a free name if you need to keep an existing record. impd leaves records that
  belong to you in place.
- **A tailnet device cannot resolve or reach the name.** Check that the host and client are on the
  same tailnet and that the private DNS records point to the host's tailnet IP. If a resolver
  filters addresses in `100.64.0.0/10`, allow the domain in that resolver or use the tailnet
  resolver. If you see in the logs that `tailscale serve` holds port 443 or 80, free that port in
  its configuration.
- **You get a certificate error or no response on either web port.** Check the logs for the result
  of the Let's Encrypt DNS challenge. If Let's Encrypt cannot find the TXT records, check that the
  domain delegates to Cloudflare and that Cloudflare's nameservers answer for
  `_acme-challenge.imp.example.com` during the attempt. After you fix the cause, wait for the retry
  reported in the logs. impd keeps the retry delay across restarts and keeps serving a stored
  certificate even if it expired. If impd has no certificate, use its original API endpoint to check
  status while the HTTPS and redirect listeners wait.
- **You cannot reach the public URL after `impz expose`.** Check whether the imp's name resolves to
  the public IPv4 address you set. If you got a DNS warning, impd has marked the imp public. After
  you fix the DNS problem, impd will retry the record. If the address is right, check the firewall
  and port mappings from outside the tailnet. If the credential works but the app still fails, try
  the app through the tailnet listener to check whether you get a response from the guest.

## Testing with Pebble

For a development check without a Cloudflare zone, use the `https` suite in the
[end-to-end harness](../runbooks/development.md).
