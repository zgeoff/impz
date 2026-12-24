import { expect, test } from 'bun:test';
import packageJson from '../../package.json' with { type: 'json' };
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

test('#defineGroup prints its usage and fails as a usage error when run without a command', async () => {
  const result = await runCLIInProcess({ args: ['system', '--human'] });

  expect(result).toStrictEqual({
    stdout: [
      `Look after impd itself: its disk and its database (impz system v${packageJson.version})`,
      '',
      'USAGE impz system gc|copy-database',
      '',
      'COMMANDS',
      '',
      '             gc    Remove what a crash left that nothing names, and list the orphans it keeps',
      "  copy-database    Copy impd's database, consistently and while it runs, under its data directory",
      '',
      'Use impz system <command> --help for more information about a command.',
      '',
      '',
    ].join('\n'),
    stderr: 'impz: no command specified\n',
    code: 2,
  });
});

test('#defineGroup fails with one JSON line on stderr by default', async () => {
  const result = await runCLIInProcess({ args: ['system'] });

  expect({ stderr: result.stderr, code: result.code }).toStrictEqual({
    stderr: '{"error":{"kind":"usage","message":"no command specified"}}\n',
    code: 2,
  });
});
