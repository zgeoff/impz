import { expect, test } from 'bun:test';
import { buildTrustCommands } from './build-trust-commands';

test.each([
  {
    row: '--host typed',
    typedHost: 'box',
    sourceName: 'box',
    sourceTrust: 'impz --host laptop host key | impz --host box host trust laptop --key -',
    targetTrust: 'impz --host box host key | impz --host laptop host trust box --key -',
  },
  {
    row: 'a saved current host and no flag',
    typedHost: null,
    sourceName: 'box',
    sourceTrust: 'impz --host laptop host key | impz host trust laptop --key -',
    targetTrust: 'impz host key | impz --host laptop host trust box --key -',
  },
  {
    row: 'a saved current host and IMP_TOKEN',
    typedHost: null,
    sourceName: 'box',
    sourceTrust: 'impz --host laptop host key | impz host trust laptop --key -',
    targetTrust: 'impz host key | impz --host laptop host trust box --key -',
  },
  {
    row: 'IMP_HOST',
    typedHost: null,
    sourceName: 'box',
    sourceTrust: 'impz --host laptop host key | impz host trust laptop --key -',
    targetTrust: 'impz host key | impz --host laptop host trust box --key -',
  },
  {
    row: 'IMP_URL',
    typedHost: null,
    sourceName: null,
    sourceTrust: 'impz --host laptop host key | impz host trust laptop --key -',
    targetTrust: 'impz host key | impz --host laptop host trust <a name for this host> --key -',
  },
])('it reaches the source as typed, for $row', (row) => {
  const commands = buildTrustCommands({
    typedHost: row.typedHost,
    sourceName: row.sourceName,
    targetName: 'laptop',
  });

  expect([commands.source.trust, commands.target.trust]).toStrictEqual([
    row.sourceTrust,
    row.targetTrust,
  ]);
});

test('it names the issuer each host drops when the source was reached with no saved name', () => {
  const commands = buildTrustCommands({ typedHost: null, sourceName: null, targetName: 'laptop' });

  expect([commands.source.untrust, commands.target.untrust]).toStrictEqual([
    "impz host untrust <the name that impz host trusted lists for laptop's issuer>",
    "impz --host laptop host untrust <the name that impz --host laptop host trusted lists for this host's issuer>",
  ]);
});
