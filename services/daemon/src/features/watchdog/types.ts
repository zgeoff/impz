import type { Hold } from '../../core/files/types';
import type { Refused } from '../../core/tables/refused';
import type { FilesID, Log } from '../../core/tables/types';

// the record that guest activity hands to those who follow it
export interface WatchedImp {
  readonly id: string;
  readonly name: string;
  readonly vmId: string | null;
}

interface KeptFiles {
  // the disk, which the imp's fields name, and the guest's memory beside it
  readonly id: FilesID;
  readonly memoryID: FilesID;
}

// an imp in its turn, on the VM that hangs
export interface HeldImp extends WatchedImp {
  // saves the disk and the memory of the guest under the hold; refused such as with DISK_FULL
  readonly capture: (hold: Hold) => Promise<KeptFiles | Refused>;
  readonly restart: () => Promise<void>;
}

export type LogForImp = (name: string) => Pick<Log, 'info' | 'warn'>;
