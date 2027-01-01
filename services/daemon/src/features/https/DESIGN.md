# HTTPS on the operator's domain

HTTPS shares the wake proxy with the plain imp listeners. The parsed host selects the API or an imp.
A listener set supplies its routing and redirect rules. The tailnet and public sets share the
certificate, so renewal replaces both sets' TLS listeners while existing connections drain. On the
tailnet, the API host serves the API and dashboard, and each imp has its own subdomain. Plain HTTP
redirects without waking an imp.

## Settings and API answers

`IMP_DOMAIN` enables HTTPS and requires a DNS provider. `IMP_API_HOST` defaults to the domain. An
override must be one label under the domain so that the wildcard certificate covers it. The daemon
reserves that label so an imp cannot take the API's address. The shared config loader checks the
public listener ports against the daemon's other ports.

`imps.url` lists the HTTPS URL of an imp and of each of its services once impd serves a certificate,
and none before, because nothing answers at them yet. The HTTPS section of `system.info` reports the
domain and the API host. With `IMP_DNS_API_TOKEN_FILE`, `dnsToken` reports whether impd can read the
file and whether its contents have a valid token format. With `IMP_DNS_API_TOKEN`, `dnsToken` is
`null`.

The same section reports when the certificate expires, why the last renewal failed, and when impd
tries again. While an order runs, or when the next ten-minute pass will try, it gives no time. It
also reports whether the last pass over the API host and wildcard records worked, and each address
that a listener set can't bind.

## Certificates and DNS

The domain and wildcard share a certificate. Impd stores the key and chain together under `tls/` in
the data directory, where the certificate and retry files have mode 0600. An ACME order records its
TXT names and values before writing to Cloudflare and saves each record ID when it arrives. Before
starting a new order, impd removes saved TXT values from the previous order in the configured zone.
If removal fails, impd keeps the remaining entries and retries them before starting another order.
When the pending domain and wildcard challenges share a TXT name, impd waits for propagation before
asking the CA to validate either challenge. For Cloudflare, both values must appear at every IPv4
address impd resolves for the zone's nameservers. The check fails if no nameserver resolves to an
IPv4 address. Impd saves the issued pair before cleaning up the order. The challtestsrv fixture
keeps TXT values until teardown because its delete command clears a whole name.

Impd loads the saved certificate at startup, even if it has expired, and checks for renewal at
startup and every ten minutes. Impd requests a certificate when the saved one is absent, unreadable,
missing a name or two thirds of the way through its lifetime. Failed renewals leave the served
certificate in place and back off from 15 minutes up to 24 hours. The retry state counts an attempt
before issuance so a restart observes the same backoff.

The API host and wildcard records follow the host's tailnet address. Public imp records carry a
separate owner for the domain, so public record cleanup cannot remove records it does not own. A
configured DNS token file can be replaced while impd runs.
