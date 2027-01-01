import { formatShellWord } from '@impz/shared/test-utils/format-shell-word';

interface StubHostDocker {
  readonly awakeImps?: readonly string[];
  readonly sleeplessImp?: string;

  // what a database copy prints; null fails it, and left unset, the copy is whole
  readonly databaseCopy?: string | null;

  // imp and impz-old-names have the command names from before 9.0.0
  readonly runningCLI?: 'imp' | 'impz' | 'impz-old-names';

  // The containers on Docker's imp-host network, as a host with IPv6 has it; left unset, Docker
  // has no such network.
  readonly hostNetwork?: readonly string[];

  // Docker refuses to remove that network, as it does while an endpoint still holds it.
  readonly networkInUse?: boolean;
}

export function buildStubHostDocker(stub: StubHostDocker): string {
  const imps = JSON.stringify((stub.awakeImps ?? []).map((name) => ({ name, state: 'running' })));
  const cli = stub.runningCLI === 'imp' ? 'imp' : 'impz';
  const hasOldNames = stub.runningCLI === 'imp' || stub.runningCLI === 'impz-old-names';
  const list = hasOldNames ? 'ls --json' : 'list';
  const copy = hasOldNames ? 'db copy --json' : 'system copy-database';
  const oldNameHelp = hasOldNames ? ':' : 'exit 2';

  const databaseCopy =
    stub.databaseCopy === null
      ? 'exit 1'
      : `echo ${formatShellWord(stub.databaseCopy ?? '{"path":"/var/lib/imp/db-copies/imp-1.sqlite","integrity":"ok"}')}`;

  const version = cli === 'impz' ? 'echo 0.0.0' : 'exit 126';

  const network =
    stub.hostNetwork === undefined
      ? { inspect: 'echo "Error: No such network: imp-host" >&2; exit 1', remove: 'exit 1' }
      : {
          inspect: `printf '%s ' ${stub.hostNetwork.map((name) => formatShellWord(name)).join(' ')}; echo`,
          remove:
            stub.networkInUse === true
              ? 'echo "Error response from daemon: error while removing network: network imp-host has active endpoints" >&2; exit 1'
              : 'echo imp-host',
        };

  return `#!/bin/bash
case "$*" in
  "container inspect imp-host") ;;
  "inspect -f {{.Image}} imp-host") echo sha256:old ;;
  "exec imp-host impz --version") ${version} ;;
  "exec imp-host ${cli} ls --help") ${oldNameHelp} ;;
  "exec imp-host ${cli} ${list}") echo ${formatShellWord(imps)} ;;
  "exec imp-host impz operations list") echo '[]' ;;
  "exec imp-host sh -c "*/rpc/moves/list) printf 'not found\\n404' ;;
  "exec imp-host sh -c command -v sqlite3 || true") echo /usr/bin/sqlite3 ;;
  "exec -i imp-host sqlite3 "*" /var/lib/imp/db/imp.sqlite") cat > /dev/null ;;
  "exec imp-host ${cli} sleep "${formatShellWord(stub.sleeplessImp ?? '')}) exit 1 ;;
  "exec imp-host ${cli} sleep "*) ;;
  "exec imp-host ${cli} ${copy}") ${databaseCopy} ;;
  "rm -f imp-host") echo imp-host ;;
  "network inspect -f "*" imp-host") ${network.inspect} ;;
  "network rm imp-host") ${network.remove} ;;
  *) echo "unexpected: docker $*" >&2; exit 1 ;;
esac`;
}
