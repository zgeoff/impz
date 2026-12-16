import { buildSecretValue } from '../values';

// a static binding that the caller marked as a Pulumi secret
export function buildMarkedBinding(): unknown {
  return buildSecretValue({
    kind: 'static',
    rules: [{ host: 'api.example.com', header: 'authorization', scheme: 'bearer' }],
  });
}
