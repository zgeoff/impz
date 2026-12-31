import type { SecretStore } from '../../services/secrets-and-grants/types';

// for a test that wires the secrets service and makes no call on a secret
export function buildStubSecretStore(): SecretStore {
  return {
    addSecret: refuseCall,
    listSecrets: refuseCall,
    refreshSecret: refuseCall,
    removeSecret: refuseCall,
  };
}

function refuseCall(): Promise<never> {
  return Promise.reject(new Error('Unexpected call on a secret.'));
}
