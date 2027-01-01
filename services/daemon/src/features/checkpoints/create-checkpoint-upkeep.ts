import { buildImpHolder } from './build-imp-holder';
import { listCheckpointFiles, listGoneImpIDs } from './checkpoint-record';
import type { CheckpointDeps } from './types';

type UpkeepDeps = Pick<
  CheckpointDeps,
  'store' | 'openStore' | 'transact' | 'files' | 'readDiskState' | 'logWarning'
>;

export function createCheckpointUpkeep(deps: UpkeepDeps) {
  const found: { missing: ReadonlySet<string> } = { missing: new Set() };

  // A removal that a restart cut, or one that undoes a create, leaves the holds of its imp.
  const dropGoneImps = async (): Promise<void> => {
    await deps.transact(async (trx) => {
      const gone = await listGoneImpIDs(deps.openStore(trx));

      for (const id of gone) {
        await deps.files.dropFiles(trx, { holder: buildImpHolder(id) });
      }
    });
  };

  const listMissing = async (): Promise<ReadonlySet<string>> => {
    const listed = await listCheckpointFiles(deps.store);

    const probes = await Promise.all(
      listed.map(async (files) => ({
        id: files.id,
        state: await deps.readDiskState(files.storageKey),
      })),
    );

    const suspects = probes.filter((probe) => probe.state === 'missing').map((probe) => probe.id);

    // A checkpoint that is removed loses its holds before its files, so a second read tells one
    // that went during the probes from one whose files are gone.
    const current = suspects.length === 0 ? [] : await listCheckpointFiles(deps.store);

    const currentIDs = new Set(current.map((files) => files.id));

    return new Set(suspects.filter((id) => currentIDs.has(id)));
  };

  return {
    runUpkeep: async (): Promise<void> => {
      await dropGoneImps();

      const missing = await listMissing();

      for (const id of missing) {
        if (!found.missing.has(id)) {
          deps.logWarning('the files of checkpoint {id} are missing', { id });
        }
      }

      found.missing = missing;
    },

    listWarnings: () => {
      const count = found.missing.size;

      if (count === 0) {
        return [];
      }

      const subject = count === 1 ? '1 checkpoint' : `${String(count)} checkpoints`;

      return [
        {
          code: 'FILES_MISSING',
          message: `FILES_MISSING: the files of ${subject} are missing; \`impz info\` shows which to remove or unpin`,
        },
      ];
    },
  };
}
