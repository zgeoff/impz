import { toTagged } from '@zgeoff/std';
import type { Files, Hold } from '../../core/files/types';
import type { FilesID, Trx } from '../../core/tables/types';

interface HoldSourcesDeps {
  readonly files: Pick<Files, 'holdFiles'>;

  // keeps the files of a run until its upload has ended
  readonly runHold: Hold;
}

// Holds the files for the run, and returns the IDs of those that are still here.
export async function holdSources(
  deps: Readonly<HoldSourcesDeps>,
  trx: Trx,
  sources: readonly { readonly id: string }[],
): Promise<Set<string>> {
  const held = new Set<string>();

  for (const id of new Set(sources.map((source) => source.id))) {
    if ((await deps.files.holdFiles(trx, toTagged<FilesID>(id), deps.runHold)) === null) {
      held.add(id);
    }
  }

  return held;
}
