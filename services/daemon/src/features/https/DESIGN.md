# HTTPS on the operator's domain

HTTPS shares the wake proxy with the plain imp listeners. The parsed host selects the API or an imp.
A listener set supplies its routing and redirect rules. The tailnet and public sets share the
certificate, so renewal replaces both sets' TLS listeners while existing connections drain.

The certificate and retry state live under `tls/` in the daemon's data directory. An ACME order
records its TXT names and values before writing to DNS. A later order clears those values before it
contacts the CA, even if the DNS provider never returned record IDs to the earlier order.
