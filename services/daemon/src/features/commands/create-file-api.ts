import { FILES_GUEST_DIR } from '@impz/api';
import type { Call } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { OpenGuest } from '../../core/uses/types';
import { nameMissingImp } from './name-missing-imp';
import type { FileDeps } from './types';

interface NamedFile {
  // what the caller called the imp
  readonly name: string;
  readonly path: string;
}

type FileCall = Pick<Call, 'impID' | 'by' | 'caller'>;

export function createFileApi(deps: FileDeps) {
  const withGuest = async <T>(
    name: string,
    call: FileCall,
    work: (guest: OpenGuest) => Promise<T | Refused>,
  ): Promise<T | Refused> => {
    const guest = await deps.openGuest(
      call.caller,
      { id: call.impID, by: call.by },
      { countAs: 'exec', mode: 'wake' },
    );

    if (isRefused(guest)) {
      return nameMissingImp(guest, name);
    }

    try {
      return await work(guest);
    } finally {
      guest.end();
    }
  };

  return {
    writeFile: (file: NamedFile & { readonly content: string }, call: FileCall) =>
      withGuest(file.name, call, async (guest) => {
        const refused = await deps.writeFile(guest, file.path, file.content);

        return refused ?? { path: `${FILES_GUEST_DIR}/${file.path}` };
      }),
    removeFile: (file: NamedFile, call: FileCall) =>
      withGuest(file.name, call, async (guest) => {
        const removed = await deps.removeFile(guest, file.path);

        return isRefused(removed) ? removed : { removed };
      }),
  };
}
