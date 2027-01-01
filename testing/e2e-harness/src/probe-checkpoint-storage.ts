import { runInContainer } from './instance';
import { readInfo } from './run-imp';
import { runImpdScript } from './run-impd-script';
import { readGuestFile, writeGuestFile } from './wait-for-exec';

// A checkpoint is a dataset under artifacts or a legacy snapshot named after the checkpoint.
export function hasCheckpointDataset(
  listing: string,
  checkpointId: string,
  storageKey = checkpointId,
): boolean {
  return listing.split('\n').some((line) => {
    const [name = '', deferDestroy = ''] = line.split('\t');

    return (
      name.endsWith(`/artifacts/${storageKey}`) ||
      (name.endsWith(`@${checkpointId}`) && deferDestroy === 'off')
    );
  });
}

export async function probeCheckpointStorage(
  impId: string,
  checkpointId: string,
): Promise<boolean> {
  const info = await readInfo();

  const stored = await runImpdScript(
    [
      "const { readCheckpoint } = await load('features/checkpoints/checkpoint-record');",
      "const { buildCheckpointStore } = await load('impd/build-checkpoint-store');",
      `const checkpoint = await readCheckpoint(buildCheckpointStore(db), ${JSON.stringify(impId)}, ${JSON.stringify(checkpointId)});`,
      'if (checkpoint) console.log(checkpoint.storageKey);',
    ].join('\n'),
  );

  const storageKey = stored.trim() || checkpointId;

  if (info.storage.backend === 'xfs') {
    const inArtifacts = await checkInContainer(
      'test',
      '-e',
      `/var/lib/imp/artifacts/${storageKey}`,
    );

    if (inArtifacts) {
      return true;
    }

    return checkInContainer('test', '-e', `/var/lib/imp/imps/${impId}/checkpoints/${checkpointId}`);
  }

  const listed = await runInContainer([
    'zfs',
    'list',
    '-H',
    '-t',
    'all',
    '-o',
    'name,defer_destroy',
  ]);

  if (listed.exitCode !== 0) {
    throw new Error(`zfs list exited ${String(listed.exitCode)}: ${listed.stderr.trim()}`);
  }

  return hasCheckpointDataset(listed.stdout, checkpointId, storageKey);
}

async function checkInContainer(...argv: readonly string[]): Promise<boolean> {
  const result = await runInContainer(argv);

  return result.exitCode === 0;
}

export interface CrossWrites {
  readonly seenInA: string;
  readonly seenInB: string;

  readonly ownInB: string;
}

export async function writeCrossFiles(
  left: string,
  right: string,
  tag: string,
): Promise<CrossWrites> {
  await writeGuestFile(left, `/home/dev/only-${tag}-a`, 'a');
  await writeGuestFile(right, `/home/dev/only-${tag}-b`, 'b');

  const seenInA = await readGuestFile(left, `/home/dev/only-${tag}-b`);
  const seenInB = await readGuestFile(right, `/home/dev/only-${tag}-a`);
  const ownInB = await readGuestFile(right, `/home/dev/only-${tag}-b`);

  return { seenInA, seenInB, ownInB };
}
