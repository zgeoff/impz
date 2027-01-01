import type { CheckpointDeps } from '../../impd/create-parts';
import type { ImpDatabase } from '../../platform/db/open-database';

// What the checkpoints need, for an impd on which no test calls them.
export function buildStubCheckpointDeps(db: ImpDatabase): CheckpointDeps {
  return {
    db,
    readQueries: refuseCall,
    transact: refuseCall,
    writeImp: refuseCall,
    files: { dropFiles: refuseCall },
    begin: refuseCall,
    withImp: refuseCall,
    writeLegacy: refuseCall,
    readDiskState: refuseCall,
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
