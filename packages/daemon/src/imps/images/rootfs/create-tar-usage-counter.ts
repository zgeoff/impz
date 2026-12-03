import { parseTarListing } from './parse-tar-listing';
import type { TarPathKind, TarUsage } from './types';

export interface TarUsageCounter {
  readonly add: (line: string) => void;
  readonly read: () => TarUsage;
}

export function createTarUsageCounter(): TarUsageCounter {
  const state: { bytes: number; inodes: number; etc: TarPathKind; etcImp: TarPathKind } = {
    bytes: 0,
    inodes: 0,
    etc: 'missing',
    etcImp: 'missing',
  };

  return {
    add: (line) => {
      const entry = parseTarListing(line);

      state.bytes += entry.bytes;
      state.inodes += 1;

      if (entry.path === 'etc') {
        state.etc = entry.kind;
      }

      if (entry.path === 'etc/imp') {
        state.etcImp = entry.kind;
      }
    },
    read: () => ({ ...state }),
  };
}
