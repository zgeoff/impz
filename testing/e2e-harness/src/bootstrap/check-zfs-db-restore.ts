import { join } from 'node:path';
import { buildMigrationHistory } from '@impz/daemon/test-utils/platform/build-migration-history';
import invariant from 'tiny-invariant';
import { BootstrapTestError } from './bootstrap-test-error';
import { STUB_IMAGE } from './create-stub-images';
import { expectInContainer } from './expect-in-container';
import { readInContainer } from './read-in-container';
import { runInContainer } from './run-in-container';
import type { BootstrapRun, BootstrapTarget } from './types';
import { waitForImpHost } from './wait-for-imp-host';

const COPY = '/var/lib/imp/db-copies/before.sqlite';

// restore-db.sh mounts the real dataset on the host while imp-host still has it mounted, as impd's
// container does, and the second run finds what the first one left.
export async function checkZfsDbRestore(run: BootstrapRun, target: BootstrapTarget): Promise<void> {
  const distro = target.distro;

  run.log(`[${distro}] zfs: restore-db.sh puts a database copy back, twice`);

  const container = run.state.container;

  invariant(container !== null, 'no test container is running');

  await run.io.runShell((shell) =>
    shell`docker cp ${join(run.root, 'deploy')} ${`${container}:${join('/root', 'deploy')}`}`.quiet(),
  );

  await mountDataset(run);

  await runInImpHost(
    run,
    `set -e
    cd /var/lib/imp
    mkdir -p db/receipts db-copies
    sqlite3 db/imp.sqlite <<'SQL'
CREATE TABLE marker(value);
INSERT INTO marker VALUES('copy');
CREATE TABLE imps(id,name,move_state,move_ticket_id);
CREATE TABLE move_send_tickets(id,imp_id,phase,done_at);
CREATE TABLE move_send_outcomes(ticket_id,outcome,at_ms);
CREATE TABLE move_lineage(id,lineage);
INSERT INTO move_lineage VALUES(1,'0123456789abcdef0123456789abcdef');
CREATE TABLE move_handovers(ticket_id,imp_id,at_ms);
CREATE TRIGGER keep_handover BEFORE DELETE ON move_handovers BEGIN SELECT RAISE(ABORT,'keep'); END;
CREATE TRIGGER freeze_handover BEFORE UPDATE ON move_handovers BEGIN SELECT RAISE(ABORT,'freeze'); END;
CREATE TRIGGER retain_handover AFTER INSERT ON move_send_outcomes BEGIN SELECT 1; END;
${buildMigrationHistory()}
VACUUM INTO '${COPY}';
UPDATE marker SET value='first';
SQL
    touch "db/receipts/$(sha256sum < ${COPY} | cut -d ' ' -f 1)"`,
  );

  const checker = await runInContainer(run, [
    'podman',
    'image',
    'inspect',
    '-f',
    '{{.Id}}',
    STUB_IMAGE,
  ]);

  await runInImpHost(
    run,
    `echo ${checker.replace(/^sha256:/v, '')} > /var/lib/imp/db/restore-image`,
  );

  await restoreCopy(run, target);
  await runInImpHost(run, `sqlite3 /var/lib/imp/db/imp.sqlite "UPDATE marker SET value='second'"`);
  await restoreCopy(run, target);

  const saved = await runInImpHost(
    run,
    'cd /var/lib/imp/db && for f in imp.sqlite before-restore-*/imp.sqlite; do sqlite3 "$f" "SELECT value FROM marker"; done | sort',
  );

  if (saved !== 'copy\nfirst\nsecond') {
    throw new BootstrapTestError(`[${distro}] restore-db.sh left other databases: ${saved}`);
  }

  await expectInContainer(run, {
    argv: ['test', '-e', '/var/lib/imp/db'],
    failure: `[${distro}] restore-db.sh wrote to the host's own /var/lib/imp`,
    fails: true,
  });
}

// The stand-in image mounts nothing itself, and has no ZFS tools for mount to call.
async function mountDataset(run: BootstrapRun): Promise<void> {
  await runInImpHost(run, `mount -i -t zfs ${run.zfsPool}/imp /var/lib/imp`);
}

function runInImpHost(run: BootstrapRun, script: string): Promise<string> {
  return runInContainer(run, ['podman', 'exec', 'imp-host', 'sh', '-c', script]);
}

async function restoreCopy(run: BootstrapRun, target: BootstrapTarget): Promise<void> {
  const restore = await readInContainer(run, [
    'bash',
    '-c',
    `bash /root/deploy/restore-db.sh ${COPY} 2>&1`,
  ]);

  run.io.writeStdout(`  | ${restore.output}`);

  if (restore.exitCode !== 0) {
    throw new BootstrapTestError(
      `[${target.distro}] restore-db.sh on zfs exited ${String(restore.exitCode)}`,
    );
  }

  if (!(await waitForImpHost(run))) {
    throw new BootstrapTestError(`[${target.distro}] imp-host is not running after restore-db.sh`);
  }

  const mounts = await readInContainer(run, ['findmnt', '-n', '-S', `${run.zfsPool}/imp`]);

  if (mounts.output !== '') {
    throw new BootstrapTestError(
      `[${target.distro}] restore-db.sh left the dataset mounted: ${mounts.output}`,
    );
  }

  await mountDataset(run);
}
