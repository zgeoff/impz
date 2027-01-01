import type { SignInAccess } from '../../impd/create-parts';

// What sign-in needs, for an impd on which nobody signs in.
export function buildStubSignInAccess(): SignInAccess {
  return {
    oauth: {
      admin: {
        clients: {
          list: refuseCall,
          add: refuseCall,
          readByName: refuseCall,
          update: refuseCall,
          remove: refuseCall,
        },
        grants: { list: refuseCall, revoke: refuseCall },
        passkeys: {
          createEnrollmentToken: refuseCall,
          list: refuseCall,
          remove: refuseCall,
          reset: refuseCall,
        },
        removeExpired: refuseCall,
        close: refuseCall,
      },
      server: null,
      removeExpired: refuseCall,
      recordEvent: refuseCall,
    },
    dashboardSessions: { buildSession: refuseCall, readSessions: refuseCall },
  };
}

function refuseCall(): never {
  throw new Error('This test signs nobody in.');
}
