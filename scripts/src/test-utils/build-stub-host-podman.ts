import { formatShellWord } from '@impz/shared/test-utils/format-shell-word';

interface StubHostPodman {
  readonly image: string;
  readonly pulledLabel: string;
  readonly pulledUnit: string;
  readonly pulledIsRunning?: boolean;

  // Left unset, Podman runs imp-host; false leaves it to Docker, or to nothing.
  readonly runsHost?: boolean;
  readonly awakeImps?: readonly string[];
  readonly sleeplessImp?: string;

  // what the running host's CLI prints for its imps, in place of the awake ones, and its operations
  readonly impList?: string;
  readonly operationList?: string;

  // the work that the pulled image dropped
  readonly droppedWork?: string;

  // The answer of the running impd to a call for its open moves. Left unset, that impd has no such
  // call.
  readonly moveTickets?: { readonly status: number; readonly body: string };

  // The query for open moves in the pulled image, and the database of the running host that it reads.
  // Left unset, the host has no open move; null is a host image without sqlite3.
  readonly openMoves?: { readonly queryPath: string; readonly databasePath: string } | null;

  // true when Podman cannot run a shell in the running host
  readonly failsShell?: boolean;

  // what a database copy prints; null fails it, and left unset, the copy is whole
  readonly databaseCopy?: string | null;
  readonly impInfo?: string | null;

  // imp and impz-old-names have the command names from before 9.0.0
  readonly runningCLI?: 'imp' | 'impz' | 'impz-old-names';
  readonly unreadableFile?: string;

  // The inspect that fails, as one does when its container or image is gone: imp-host's image id,
  // or the pulled image's own id.
  readonly failedInspect?: 'host' | 'pulled';
}

export function buildStubHostPodman(stub: StubHostPodman): string {
  const imps =
    stub.impList ??
    JSON.stringify((stub.awakeImps ?? []).map((name) => ({ name, state: 'running' })));

  const impInfo =
    stub.impInfo === null ? 'exit 1' : `printf '%s\\n' ${formatShellWord(stub.impInfo ?? '{}')}`;

  const cli = stub.runningCLI === 'imp' ? 'imp' : 'impz';
  const hasOldNames = stub.runningCLI === 'imp' || stub.runningCLI === 'impz-old-names';
  const list = hasOldNames ? 'ls --json' : 'list';
  const copy = hasOldNames ? 'db copy --json' : 'system copy-database';
  const info = hasOldNames ? 'info --json' : 'info';
  const listText = hasOldNames ? 'ls' : 'list --human';
  const oldNameHelp = hasOldNames ? ':' : 'exit 2';

  const databaseCopy =
    stub.databaseCopy === null
      ? 'exit 1'
      : `echo ${formatShellWord(stub.databaseCopy ?? '{"path":"/var/lib/imp/db-copies/imp-1.sqlite","integrity":"ok"}')}`;

  const version = cli === 'impz' ? 'echo 0.0.0' : 'exit 126';
  const runsHost = stub.runsHost === false ? 'exit 1' : '';
  const noSuchObject = 'echo "Error: no such object" >&2; exit 125';
  const hostImage = stub.failedInspect === 'host' ? noSuchObject : 'echo old';

  const pulledImage =
    stub.failedInspect === 'pulled'
      ? noSuchObject
      : `echo ${stub.pulledIsRunning === true ? 'old' : 'new'}`;

  const tickets = stub.moveTickets ?? { status: 404, body: 'not found' };
  const moveTickets = `printf '%s\\n%s' ${formatShellWord(tickets.body)} ${String(tickets.status)}`;
  const moves = stub.openMoves ?? null;
  const foundClient = stub.openMoves === null ? '' : 'echo /usr/bin/sqlite3';
  const clientPath = stub.failsShell === true ? 'exit 126' : foundClient;

  // sqlite3 -readonly ... <database> gets the test's database in place of the last argument
  const openMoves =
    moves === null
      ? 'cat > /dev/null'
      : `sqlite3 "\${@:5:$#-5}" ${formatShellWord(moves.databasePath)}`;

  // Podman prints an image id without the sha256: that Docker puts before it.
  return `#!/bin/bash
case "$*" in
  "container exists imp-host") ${runsHost} ;;
  "inspect -f {{.Image}} imp-host") ${hostImage} ;;
  "pull -q "${formatShellWord(stub.image)}) ;;
  "image inspect -f {{.Id}} "${formatShellWord(stub.image)}) ${pulledImage} ;;
  "image inspect -f "*" "${formatShellWord(stub.image)}) echo ${formatShellWord(stub.pulledLabel)} ;;
  "run --rm "${formatShellWord(stub.image)}" cat "*${formatShellWord(stub.unreadableFile ?? 'none')}) exit 1 ;;
  "run --rm "${formatShellWord(stub.image)}" cat "*.service) printf '%s' ${formatShellWord(stub.pulledUnit)} ;;
  "run --rm "${formatShellWord(stub.image)}" cat "*/dropped-work.json) echo ${formatShellWord(stub.droppedWork ?? '[]')} ;;
  "run --rm "${formatShellWord(stub.image)}" cat "*/open-moves.sql) ${moves === null ? 'echo' : `cat ${formatShellWord(moves.queryPath)}`} ;;
  "run --rm "${formatShellWord(stub.image)}" cat "*.json) echo '{}' ;;
  "run --rm -i --network none --pull=never -v "*":/var/lib/imp "*" bash -s -- /var/lib/imp/db-copies/"*) ;;
  "exec imp-host impz --version") ${version} ;;
  "exec imp-host ${cli} ls --help") ${oldNameHelp} ;;
  "exec imp-host ${cli} ${list}") echo ${formatShellWord(imps)} ;;
  "exec imp-host impz operations list") echo ${formatShellWord(stub.operationList ?? '[]')} ;;
  "exec imp-host sh -c "*/rpc/moves/list) ${moveTickets} ;;
  "exec imp-host sh -c command -v sqlite3 || true") ${clientPath} ;;
  "exec -i imp-host sqlite3 "*" /var/lib/imp/db/imp.sqlite") ${openMoves} ;;
  "exec imp-host ${cli} sleep "${formatShellWord(stub.sleeplessImp ?? '')}) exit 1 ;;
  "exec imp-host ${cli} sleep "*) ;;
  "exec imp-host ${cli} ${copy}") ${databaseCopy} ;;
  "exec imp-host ${cli} ${info}") ${impInfo} ;;
  "exec imp-host ${cli} ${listText}") ;;
  *) echo "unexpected: podman $*" >&2; exit 1 ;;
esac`;
}
