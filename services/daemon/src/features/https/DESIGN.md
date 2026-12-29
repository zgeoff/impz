# HTTPS on the operator's domain

HTTPS shares the wake proxy with the plain imp listeners. The parsed host selects the API or an imp.
A listener set supplies its routing and redirect rules. The tailnet and public sets share the
certificate, so renewal replaces both sets' TLS listeners while existing connections drain.

The certificate and retry state live under `tls/` in the daemon's data directory. An ACME order
records its TXT names and values before writing to Cloudflare and saves each record ID when it
arrives. The next order cleans up entries for the configured DNS zone. impd saves the issued pair
before cleaning up the order. The disposable challtestsrv fixture keeps TXT values until teardown
because its delete command clears a whole name.

The [early migration plan](../../../../../docs/design/plan.md#folders-that-move-early) keeps
`system.info` and `imps.url` answers stable. The HTTPS diagnostics and URL readiness changes in the
[HTTPS design](../../../../../docs/design/features/https.md#what-an-agent-reads) ship with step 17.
The prepared ingress still uses the existing wake proxy transport and lookup until 17.8b.
