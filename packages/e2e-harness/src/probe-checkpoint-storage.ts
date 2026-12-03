import { runInContainer } from './instance';
import { readInfo } from './run-imp';
import { readGuestFile, writeGuestFile } from './wait-for-exec';

// A checkpoint is the dataset `<root>/artifacts/<checkpoint id>`, or on a host that made it before
// the artifact tables, a snapshot of the imp's disk that carries the checkpoint's id.
export function hasCheckpointDataset(listing: string, checkpointId: string): boolean {
  return listing.split('\n').some((line) => {
    const [name = '', deferDestroy = ''] = line.split('\t');

    return (
      name.endsWith(`/artifacts/${checkpointId}`) ||
      (name.endsWith(`@${checkpointId}`) && deferDestroy === 'off')
    );
  });
}

export function hasImpDir(impId: string): Promise<boolean> {
  return checkInContainer('test', '-e', `/var/lib/imp/imps/${impId}`);
}

export async function probeCheckpointStorage(
  impId: string,
  checkpointId: string,
): Promise<boolean> {
  const info = await readInfo();

  if (info.storage.backend === 'xfs') {
    const inArtifacts = await checkInContainer(
      'test',
      '-e',
      `/var/lib/imp/artifacts/${checkpointId}`,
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

  return hasCheckpointDataset(listed.stdout, checkpointId);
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
  await writeGuestFile(left, `/root/only-${tag}-a`, 'a');
  await writeGuestFile(right, `/root/only-${tag}-b`, 'b');

  const seenInA = await readGuestFile(left, `/root/only-${tag}-b`);
  const seenInB = await readGuestFile(right, `/root/only-${tag}-a`);
  const ownInB = await readGuestFile(right, `/root/only-${tag}-b`);

  return { seenInA, seenInB, ownInB };
}
