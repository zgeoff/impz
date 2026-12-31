import type { SecretStore } from '../../services/secrets-and-grants/types';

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
