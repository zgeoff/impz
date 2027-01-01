import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseSnapshots } from '../../features/backups/restic';
import type { Restic, ResticSnapshot } from '../../features/backups/restic';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';

interface StubResticOptions {
  readonly repoDir: string;
  readonly now: () => Date;
}

export function buildStubRestic(options: Readonly<StubResticOptions>) {
  const indexPath = join(options.repoDir, 'snapshots.json');
  const calls: string[] = [];
  const restores: string[] = [];

  const state: {
    failCheck: boolean;
    failBackup: boolean;
    pruneErrors: Error[];
    onRestore: ((directory: string) => Promise<void>) | null;

    // runs before a backup or a check does its work, such as to hold it there
    onCommand: ((command: 'backup' | 'check') => Promise<void>) | null;
  } = {
    failCheck: false,
    failBackup: false,

    pruneErrors: [],

    onRestore: null,
    onCommand: null,
  };

  const readSnapshots = (): ResticSnapshot[] =>
    existsSync(indexPath) ? parseSnapshots(readFileSync(indexPath, 'utf8')) : [];

  const readSnapshot = (id: string): ResticSnapshot => {
    const found = readSnapshots().find((snapshot) => snapshot.id === id);

    if (found === undefined) {
      throw buildNotFoundError('backup', id);
    }

    return found;
  };

  const restic: Restic = {
    setupRepository: () => Promise.resolve(),
    backup: async (directory, tags, signal) => {
      await waitUnlessAborted(state.onCommand?.('backup'), signal);

      if (state.failBackup) {
        throw new Error('Fatal: unable to save snapshot: bucket full');
      }

      const snapshots = readSnapshots();
      const id = `snap${String(snapshots.length + 1)}`;

      cpSync(directory, join(options.repoDir, id), { recursive: true });

      const snapshot: ResticSnapshot = {
        id,
        time: options.now(),
        paths: [directory],
        tags: ['imp-backup', ...tags],
      };

      writeFileSync(indexPath, JSON.stringify([...snapshots, snapshot]));

      calls.push('backup');

      return {
        snapshotId: id,
        filesNew: 0,
        filesChanged: 0,
        filesUnmodified: 0,
        dataAddedBytes: 10,
      };
    },
    forget: () => {
      calls.push('forget');

      return Promise.resolve();
    },
    prune: () => {
      calls.push('prune');

      const failure = state.pruneErrors.shift();

      return failure === undefined ? Promise.resolve() : Promise.reject(failure);
    },
    check: async (_subset, signal) => {
      calls.push('check');

      await waitUnlessAborted(state.onCommand?.('check'), signal);

      if (state.failCheck) {
        throw new Error('Fatal: pack 9f2c: ciphertext verification failed');
      }
    },
    unlock: () => {
      calls.push('unlock');

      return Promise.resolve();
    },
    listSnapshots: () => Promise.resolve(readSnapshots()),
    dump: (id, path) =>
      Promise.try(() => {
        const snapshot = readSnapshot(id);

        return readFileSync(join(options.repoDir, id, readInside(snapshot, path)), 'utf8');
      }),
    restore: async (id, directory, target, signal) => {
      const snapshot = readSnapshot(id);
      const inside = readInside(snapshot, directory);

      restores.push(inside);

      await waitUnlessAborted(state.onRestore?.(inside), signal);

      cpSync(join(options.repoDir, id, inside), target, { recursive: true });
    },
  };

  return { restic, calls, restores, state, readSnapshots };
}

// the signal kills the real restic wherever it is, so a hold of the test ends with it too
async function waitUnlessAborted(held: Promise<void> | undefined, signal?: AbortSignal) {
  const killed = Promise.withResolvers<void>();

  const kill = () => {
    killed.resolve();
  };

  signal?.addEventListener('abort', kill, { once: true });

  await Promise.race([held, killed.promise]);

  signal?.removeEventListener('abort', kill);
  signal?.throwIfAborted();
}

function readInside(snapshot: Readonly<ResticSnapshot>, path: string): string {
  return relative(snapshot.paths[0] ?? '', path);
}
