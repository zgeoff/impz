import { expect, test } from 'bun:test';
import packageJson from '../../package.json' with { type: 'json' };
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

test('#defineGroup prints its usage and fails as a usage error when run without a command', async () => {
  const result = await runCLIInProcess({ args: ['host'] });

  expect(result).toStrictEqual({
    stdout: [
      `Manage saved impd hosts (see also impz login) (impz host v${packageJson.version})`,
      '',
      'USAGE impz host ls|use|rm|key|trust|untrust|trusted',
      '',
      'COMMANDS',
      '',
      '       ls    List saved hosts; * marks the current one',
      '      use    Make a saved host the current one',
      '       rm    Forget a saved host and its token',
      "      key    Print this host's public key document, for another host to trust (impz host trust)",
      '    trust    Trust a host by its key document; compare the thumbprint it prints with the one on that host',
      '  untrust    Stop trusting a host',
      '  trusted    List the hosts this host trusts, with the thumbprint of each key',
      '',
      'Use impz host <command> --help for more information about a command.',
      '',
      '',
    ].join('\n'),
    stderr: 'impz: no command specified\n',
    code: 2,
  });
});
