export const BINDING_FIXTURES = {
  staticRules: [{ host: 'api.example.com', header: 'authorization', scheme: 'bearer' }],
  otherRules: [{ host: 'api.example.net', header: 'x-api-key', scheme: 'raw' }],
  npmRules: [{ host: 'registry.npmjs.org', header: 'authorization', scheme: 'bearer' }],
  oauth: { tokenUrl: 'https://auth.example.com/token', clientId: 'relay-client' },
} as const;
