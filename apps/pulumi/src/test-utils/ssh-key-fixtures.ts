// two SSH public keys made for these tests, each with the fingerprint that ssh-keygen prints
export const SSH_KEY_FIXTURES = {
  relay: {
    key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTUFcJFCJD3elPSR+vBHALqhQFUFrF/fAV+i/gkHAT5 relay@example',
    fingerprint: 'SHA256:u38hoyIR5f+Qm2+NOgXUdr5Ov2gsNCHmrugiUAr0k0M',
  },
  ci: {
    key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICCsrYCl9Lb+OSDdaUbUh5CIB6vOC44VsJSMPImUW22f ci@example',
    fingerprint: 'SHA256:7jEjPaXkcKQGLEE5tNufhYcYarw4FyDGndf2xeb5hKw',
  },
} as const;
