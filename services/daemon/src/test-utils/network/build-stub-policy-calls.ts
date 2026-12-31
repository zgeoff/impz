import type { NetworkPolicyCalls } from '../../services/network-policy/create-network-policy-part';

// The network policy for a test that assembles the parts and changes no policy.
export function buildStubPolicyCalls(): NetworkPolicyCalls {
  return {
    egress: { setPolicy: refuseCall },
    networks: {
      listNetworks: refuseCall,
      createNetwork: refuseCall,
      removeNetwork: refuseCall,
      joinNetwork: refuseCall,
      leaveNetwork: refuseCall,
      readTrustWarnings: refuseCall,
    },
    store: { readSlot: refuseCall },
    nowMs: () => 0,
  };
}

function refuseCall(): Promise<never> {
  return Promise.reject(new Error('Unexpected policy call.'));
}
