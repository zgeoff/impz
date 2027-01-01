import type { WiredImpViews } from '../../impd/wire-imp-views';
import type { ImpsAPIWiring } from '../../impd/wire-imps-api-deps';

interface StubWiring extends Omit<ImpsAPIWiring, 'governed' | 'views'> {
  readonly creates: ImpsAPIWiring['governed']['creates'];
  readonly views: WiredImpViews;
}

// What the imps API needs, for an impd that no test sends a call to.
export function buildStubImpsAPIWiring(): StubWiring {
  return {
    creates: { startCreate: refuseCall },
    imps: {
      listImps: refuseCall,
      readImp: refuseCall,
      findImp: refuseCall,
      startImp: refuseCall,
      wakeImp: refuseCall,
      stopImp: refuseCall,
      sleepImp: refuseCall,
      updateImp: refuseCall,
      resizeDisk: refuseCall,
      destroyImp: refuseCall,
      findParked: refuseCall,
      readBootStatus: refuseCall,
    },
    views: {
      toSeenImp: refuseCall,
      readBaseViews: refuseCall,
      toApi: refuseCall,
      readViews: refuseCall,
      readRecordApi: refuseCall,
      urls: {
        findPort: refuseCall,
        formatLocalURL: refuseCall,
        formatHTTPSURL: refuseCall,
        readPublicURL: refuseCall,
        readServiceURL: refuseCall,
        readTailnetHost: null,
      },
    },
    storedImages: { resolveCallerImage: refuseCall, requireImageFiles: refuseCall },
    networks: { requireNetworks: refuseCall },
  };
}

function refuseCall(): never {
  throw new Error('This test sends no call on an imp.');
}
