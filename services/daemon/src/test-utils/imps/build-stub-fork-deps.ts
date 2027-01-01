import { toTagged } from '@zgeoff/std';
import type { ForkDeps } from '../../impd/create-parts';

// What the forks need, for an impd on which no test makes one.
export function buildStubForkDeps(): ForkDeps {
  return {
    begin: refuseCall,
    runApart: refuseCall,
    withSource: refuseCall,
    readSource: refuseCall,
    readImp: refuseCall,
    writeImp: refuseCall,
    transact: refuseCall,
    toOwner: refuseCall,
    readCheckpoint: refuseCall,
    readDiskState: refuseCall,
    files: { dropFiles: refuseCall },
    hold: { holder: toTagged<ForkDeps['hold']['holder']>('forks:pending') },
    requireCreatable: refuseCall,
    createImp: refuseCall,
    hasMemoryForks: false,
  };
}

function refuseCall(): never {
  throw new Error('This test makes no fork.');
}
