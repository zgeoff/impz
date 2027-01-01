import type { ImpsAPIWiring } from '../../impd/wire-imps-api-deps';

interface StubWiring extends Omit<ImpsAPIWiring, 'governed'> {
  readonly creates: ImpsAPIWiring['governed']['creates'];
}

// What the imps API needs, for an impd that no test sends a call to.
export function buildStubImpsAPIWiring(): StubWiring {
  return {
    creates: { startCreate: refuseCall },
    imps: {
      listImps: refuseCall,
      listImpRecords: refuseCall,
      readImp: refuseCall,
      readUrls: refuseCall,
      startImp: refuseCall,
      wakeImp: refuseCall,
      stopImp: refuseCall,
      sleepImp: refuseCall,
      updateImp: refuseCall,
      resizeDisk: refuseCall,
      destroyImp: refuseCall,
    },
    storedImages: { resolveCallerImage: refuseCall, requireImageFiles: refuseCall },
    networks: { requireNetworks: refuseCall },
  };
}

function refuseCall(): never {
  throw new Error('This test sends no call on an imp.');
}
