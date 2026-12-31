import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOpenOperations } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { waitFor } from '@zgeoff/testing';
import type { Restic } from '../../features/backups/restic';
import { readImpByName } from '../../platform/db/list-imps';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { runKillTrial } from '../platform/run-kill-trial';
import type { TrialImpd } from '../platform/run-kill-trial';
import { runWithStack } from '../platform/run-with-stack';
import { listGrants } from '../secrets/list-grants';
import { buildStubRestic } from './build-stub-restic';
import { createSampleRepository } from './create-sample-repository';

interface RestoreKillTrial {
  readonly point: number;
  readonly restore: (host: TrialImpd, restic: Restic, name: string) => Promise<unknown>;
}

// Restores one imp with a checkpoint and a grant, kills impd after one commit, write, download or
// copy of a disk, starts it again and reads what is there once it has finished what was left. A
// transaction cut before its commit leaves what the point before it left.
export function runRestoreKillTrial(trial: RestoreKillTrial) {
  return runWithStack(async (stack) => {
    const repoDir = mkdtempSync(join(tmpdir(), 'impd-restore-kill-'));

    stack.defer(() => {
      rmSync(repoDir, { recursive: true, force: true });
    });

    await createSampleRepository({ release: 'v9.0.0-rc.16', repoDir });

    let points = 0;

    const cut = await runKillTrial({
      stopAt: (at) => {
        if (at.moment === 'after') {
          points += 1;

          return points === trial.point;
        }

        return false;
      },
      buildOptions: (resolveWrapCall) => ({
        frozenClockMs: Date.UTC(2026, 9, 3),
        createStorage: (dataDir) => {
          const wrapCall = resolveWrapCall();

          return createXfsBackend({
            dataDir,
            run: runCommand,
            now: Date.now,
            cloneFile: (from, to) => wrapCall('cloneFile', () => copyFile(from, to)),
          });
        },
      }),
      arrange: async (ctx, wrapCall) => {
        await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_fixture' });

        const stub = buildStubRestic({ repoDir, now: () => new Date(ctx.now()) });

        const restic: Restic = {
          ...stub.restic,
          restore: (...args) => wrapCall('restore', () => stub.restic.restore(...args)),
        };

        return {
          run: () => trial.restore(ctx, restic, 'rowan'),
          read: async () => {
            await waitFor(async () => {
              const open = await readOpenOperations(ctx.db);

              expectNone(open.map((operation) => operation.kind));
            });

            // impd's own pass over files that nothing holds
            await ctx.impd.files.sweep({
              isDryRun: false,
              removesUnknown: false,
              onlyTracked: true,
            });

            const imp = await readImpByName(ctx.db, 'rowan');

            const grants = imp === undefined ? [] : await listGrants(ctx, 'rowan');

            const files = await ctx.db.selectFrom('artifacts').select('kind').execute();

            return {
              imp:
                imp === undefined
                  ? null
                  : {
                      state: imp.state,
                      grants: grants.map((grant) => grant.secret),
                      disk: readFileSync(ctx.storage.resolveImpPaths(imp.id).disk, 'utf8'),
                    },
              files: files
                .filter((file) => file.kind === 'checkpoint' || file.kind === 'backup')
                .map((file) => file.kind),
            };
          },
        };
      },
    });

    return { killed: cut.killed, points, left: cut.result };
  });
}

function expectNone(open: readonly string[]): void {
  if (open.length > 0) {
    throw new Error(`impd still works on ${open.join(', ')}`);
  }
}
