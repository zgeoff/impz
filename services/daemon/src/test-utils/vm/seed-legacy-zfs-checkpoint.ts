import type { CommandRunner } from '../../platform/process/command-runner';
import { createZfsCommands } from '../../vm/storage/zfs/zfs-commands';

// A checkpoint in the layout of a host that has not made one since the migration: a snapshot named
// for the checkpoint on the imp's disk dataset. It returns the bytes the snapshot holds.
export async function seedLegacyZfsCheckpoint(
  host: Readonly<{ run: CommandRunner; root: string }>,
  impId: string,
  checkpointId: string,
): Promise<number> {
  const zfs = createZfsCommands(host.run);
  const snapshot = `${host.root}/disks/${impId}@${checkpointId}`;

  await zfs.snapshot(snapshot);

  return zfs.readWritten(snapshot);
}
