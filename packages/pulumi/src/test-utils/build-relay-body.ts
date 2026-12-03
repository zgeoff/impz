// The body of a program that declares a Secret named relay-key, a Grant of it to the imp worker
// and a Token that may grant it, for a program that buildImpzProgram wraps.
export function buildRelayBody(value: string, preset: string): string {
  return `
const relay = new impz.Secret('relay', {
  name: 'relay-key',
  value: ${JSON.stringify(value)},
  binding: { preset: ${JSON.stringify(preset)} },
}, opts);
new impz.Grant('worker-relay', { imp: 'worker', secret: relay.ref }, opts);
new impz.Token('dispatcher', {
  name: 'dispatcher',
  scope: 'manage',
  imps: ['disp-*'],
  grantable: [relay.ref],
}, opts);
`;
}
