import { join } from 'node:path';
import { E2E_IMAGES } from '../e2e-images';
import type { BootstrapIO } from './types';

// Fully qualified, as podman load names them, so the test container's Podman resolves no short
// name.
export const STUB_IMAGE = 'localhost/imp-host-stub:test';
export const STALE_STUB_IMAGE = 'localhost/imp-host-stub:stale';

// upgrade.sh pulls the image it moves to, so the Docker host move runs a registry in the test
// container. Docker pushes over plain HTTP to a loopback address.
export const MOVE_REGISTRY = '127.0.0.1:5000';
export const MOVE_STUB_IMAGE = `${MOVE_REGISTRY}/imp-host-stub:move`;

// Its tailscale reports Running and it saves node state, so bootstrap.sh's tailscale phase (wait,
// then blank the key) runs as on a server.
const STUB_DOCKERFILE = `FROM ${E2E_IMAGES.debianTrixieSlim}
RUN apt-get update && apt-get install -y --no-install-recommends curl sqlite3 && rm -rf /var/lib/apt/lists/*
LABEL imp.tailscale-keyless="1"
LABEL imp.host-contract="no-docker"
COPY --chmod=755 <<'SH' /usr/local/bin/tailscale
#!/bin/sh
echo '{"BackendState":"Running"}'
SH
COPY <<'SH' /usr/local/lib/imp/tailscale-up.sh
# stand-in: starts tailscaled from the saved node state
SH
COPY <<'JSON' /usr/local/share/imp/deploy/imp-host.seccomp.json
{"defaultAction": "SCMP_ACT_ALLOW"}
JSON
CMD ["sh", "-c", "mkdir -p /var/lib/imp/tailscale && echo stub >/var/lib/imp/tailscale/tailscaled.state && exec sleep infinity"]
`;

// upgrade.sh reads the unit, the list of dropped work and the query for open moves from the image it
// moves to, asks impd for its open moves, which this one has no call for, lists the imps and the
// work and copies the database through the CLI, and waits for impd's health to say ready.
const MOVE_STUB_DOCKERFILE = String.raw`FROM ${STUB_IMAGE}
COPY imp-host.service /usr/local/share/imp/deploy/imp-host.service
COPY <<'JSON' /usr/local/share/imp/deploy/lib/dropped-work.json
[]
JSON
COPY <<'SQL' /usr/local/share/imp/deploy/lib/open-moves.sql
SELECT value FROM marker WHERE false;
SQL
COPY --chmod=755 <<'SH' /usr/local/bin/impz
#!/bin/sh
case "$*" in
  "ls --help") exit 2 ;;
  "list" | "operations list") echo '[]' ;;
  "system copy-database")
    set -e
    cd /var/lib/imp
    mkdir -p db db-copies tailnet-names
    echo 0123456789abcdef0123456789abcdef > tailnet-names/host-id
    sqlite3 db/imp.sqlite "CREATE TABLE IF NOT EXISTS marker(value); VACUUM INTO 'db-copies/imp-stub.sqlite';"
    echo '{"path": "/var/lib/imp/db-copies/imp-stub.sqlite", "integrity": "ok"}' ;;
esac
SH
COPY <<'PL' /usr/local/lib/imp/serve-health.pl
use IO::Socket::INET;
my $server = IO::Socket::INET->new(LocalPort => 7070, Listen => 5, ReuseAddr => 1) or die "listen: $!";
while (my $client = $server->accept) {
  my $asked = <$client> // '';
  my $length = 0;
  while (my $line = <$client>) {
    $length = $1 if $line =~ /^content-length: *(\d+)/i;
    last if $line =~ /^\r?$/;
  }
  read $client, my $body, $length;
  my $status = $asked =~ m{ /health } ? '200 OK' : '404 Not Found';
  print $client "HTTP/1.0 $status\r\nContent-Type: application/json\r\n\r\n{\"ready\":true}\n";
  close $client;
}
PL
CMD ["perl", "/usr/local/lib/imp/serve-health.pl"]
`;

export async function createStubImages(io: BootstrapIO, root: string): Promise<void> {
  await io.runShell((shell) =>
    shell`docker build -q -t ${STUB_IMAGE} - < ${new Response(STUB_DOCKERFILE)}`.quiet(),
  );

  const stale = `FROM ${STUB_IMAGE}\nLABEL imp.host-contract="unprivileged"\n`;

  await io.runShell((shell) =>
    shell`docker build -q -t ${STALE_STUB_IMAGE} - < ${new Response(stale)}`.quiet(),
  );

  await io.runShell((shell) =>
    shell`docker build -q -t ${MOVE_STUB_IMAGE} -f - ${join(root, 'deploy')} < ${new Response(MOVE_STUB_DOCKERFILE)}`.quiet(),
  );
}
