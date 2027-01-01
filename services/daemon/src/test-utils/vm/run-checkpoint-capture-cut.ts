import { copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';

const [dataDir, cut] = Bun.argv.slice(2);

invariant(dataDir !== undefined);
invariant(cut === 'frozen' || cut === 'renamed' || cut === 'published');

const guest = { isFrozen: false };

await using stack = new AsyncDisposableStack();

const harness = await startTestImpd(stack, {
  dataDir,
  guest: {},
  openDatabase: (now) => openSharedDatabase(join(dataDir, 'checkpoint.sqlite'), now),
  onGuestRequest: (request) => {
    if (request.op === 'freeze') {
      guest.isFrozen = true;
    } else if (request.op === 'thaw') {
      guest.isFrozen = false;
    }
  },
  createStorage: (directory) => {
    const storage = createXfsBackend({
      dataDir: directory,
      run: runCommand,
      now: Date.now,
      cloneFile: copyFile,
    });

    return {
      ...storage,
      captureArtifactDisk: async (stage, impID) => {
        const sizeBytes = await storage.captureArtifactDisk(stage, impID);

        if (cut === 'frozen') {
          invariant(guest.isFrozen, 'the capture must still be frozen');

          process.kill(process.pid, 'SIGKILL');
        }

        return sizeBytes;
      },
      renameArtifact: async (stage, key) => {
        await storage.renameArtifact(stage, key);

        if (cut === 'renamed' && key.startsWith('saved-')) {
          invariant(!guest.isFrozen, 'the capture must thaw before publication');

          process.kill(process.pid, 'SIGKILL');
        }
      },
    };
  },
});

await harness.createTestImage('base');

const imp = await createReadyImp(harness.client, { name: 'capture-cut', image: 'base' });

await writeFile(harness.storage.resolveImpPaths(imp.id).disk, 'before capture');

const checkpoint = await harness.client.checkpoints.create({ name: imp.name, label: 'clean' });

if (cut === 'published') {
  process.kill(process.pid, 'SIGKILL');
}

throw new Error(`Missed the ${cut} cut for ${checkpoint.id}`);
