import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { SnapshotMeta } from '../../../vm/sleep/snapshot-meta';
import type { Artifact } from '../../../vm/storage/artifacts/types';

type WriteInTransaction = (trx: ImpTransaction) => Promise<void>;

// The memory that an imp sleeps on, or that its running guest woke from
export interface SleepMemoryRecord {
  readonly artifact: Artifact;

  // the identity, sessions and services that the sleep recorded
  readonly meta: SnapshotMeta;
  readonly vmstate: string;
  readonly memFile: string;
}

export interface SleepMemory {
  // the memory under the imp's `sleep` tag, or null when it has none whole
  readonly read: (impId: string) => Promise<SleepMemoryRecord | null>;
  readonly readMeta: (impId: string) => Promise<SnapshotMeta | null>;

  // the memory that a wake loads or has loaded: under the tag until a guest resumes from it, and
  // after that the one that the wake holds
  readonly readLoaded: (impId: string) => Promise<SleepMemoryRecord | null>;

  // The memory that the imp's running guest woke from, which a sleep builds its diff on, or null
  // for an imp that booted cold.
  readonly readBase: (impId: string) => Promise<SleepMemoryRecord | null>;

  // keeps the memory for the imp's wake, so retention never takes it while the guest runs on it
  readonly hold: (impId: string, record: SleepMemoryRecord) => Promise<void>;

  // Takes the `sleep` tag off the memory that a guest resumed from, so no wake loads it again. The
  // hold stays, as the guest's base. The imp's row says so in the same transaction.
  readonly spend: (impId: string, artifactId: string, trx: ImpTransaction) => Promise<void>;

  // Puts the `sleep` tag back on memory that no guest resumed from, so a later wake loads it. The
  // write that it returns runs in the transaction that says so on the imp's row.
  readonly prepareRestore: (impId: string, artifactId: string) => Promise<WriteInTransaction>;

  // lets go of every hold the imp has on a sleep, so retention takes what no tag names
  readonly release: (impId: string) => Promise<void>;

  // Lets go of the boot template that the imp's restored guest maps, for a guest that is gone and
  // left no sleep to commit.
  readonly releaseTemplates: (impId: string) => Promise<void>;

  // The imp has no memory: no tag and no hold, whatever state it was in. A boot template that its
  // guest restored from goes too, because the guest it mapped for is gone. The one that the next
  // boot restores stays.
  readonly drop: (impId: string, keptTemplateID?: string) => Promise<void>;

  // The same, for a row that changes with it: the memory is marked as used at once, and the write
  // that it returns runs in the row's transaction, so no restart finds one without the other.
  readonly prepareDrop: (impId: string, keptTemplateID?: string) => Promise<WriteInTransaction>;
}
