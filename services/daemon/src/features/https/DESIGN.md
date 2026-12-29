# HTTPS on the operator's domain

HTTPS shares the wake proxy with the plain imp listeners. The parsed host selects the API or an imp.
A listener set supplies its routing and redirect rules. The tailnet and public sets share the
certificate, so renewal replaces both sets' TLS listeners while existing connections drain.

## Settings and API answers

`IMP_DOMAIN` enables HTTPS and requires a DNS provider. `IMP_API_HOST` defaults to the domain. An
override must be one label under the domain so that the wildcard certificate covers it. The daemon
reserves that label so an imp cannot take the API's address. The shared config loader checks the
public listener ports against the daemon's other ports.

`imps.url` derives the HTTPS URL from the configured domain and port before a certificate arrives.
The HTTPS section of `system.info` reports the domain, the API host and the DNS token check.

## Certificates and DNS

The domain and wildcard share a certificate. Impd stores the key and chain together under `tls/` in
the data directory, where the certificate and retry files have mode 0600. An ACME order records its
TXT names and values before writing to Cloudflare and saves each record ID when it arrives. The next
order cleans up entries for the configured DNS zone. Impd saves the issued pair before cleaning up
the order. The challtestsrv fixture keeps TXT values until teardown because its delete command
clears a whole name.

Impd loads the saved certificate at startup, even if it has expired, and checks for renewal at
startup and every ten minutes. A readable certificate with the required names is due for renewal
after two thirds of its lifetime. Failed renewals leave the served certificate in place and back off
from 15 minutes up to 24 hours. The retry state counts an attempt before issuance so a restart
observes the same backoff.

The API host and wildcard records follow the host's tailnet address. Public imp records carry a
separate owner for the domain, so public record cleanup cannot remove records it does not own. A
configured DNS token file can be replaced while impd runs.
