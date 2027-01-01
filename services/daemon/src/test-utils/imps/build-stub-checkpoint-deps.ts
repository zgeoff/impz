import { buildCheckpointStore } from '../../impd/build-checkpoint-store';
import type { CheckpointDeps } from '../../impd/create-parts';
import type { ImpDatabase } from '../../platform/db/open-database';

// What the checkpoints need, for an impd on which no test calls them.
export function buildStubCheckpointDeps(db: ImpDatabase): CheckpointDeps {
  return {
    store: buildCheckpointStore(db),
    openStore: refuseCall,
    transact: refuseCall,
    writeImp: refuseCall,
    files: { dropFiles: refuseCall },
    begin: refuseCall,
    withImp: refuseCall,
    appendRemoved: refuseCall,
    readDiskState: refuseCall,
    probeDisk: refuseCall,
    toCheckpoint: refuseCall,
    requireRoom: refuseCall,
    runRetention: refuseCall,
    limits: { maxCount: 0, maxBytes: 0 },
    nowMs: refuseCall,
    buildLog: refuseCall,
    logWarning: refuseCall,
  };
}

function refuseCall(): never {
  throw new Error('This test calls no checkpoint.');
}
