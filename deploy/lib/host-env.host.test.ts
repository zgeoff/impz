import { expect, test } from 'bun:test';
import { probeUnshare, runInNetns } from '@impz/daemon/test-utils';
import { runSourcedFunction } from '@impz/scripts/test-utils/run-sourced-function';

test.skipIf(!probeUnshare(['nft', '-c', 'list ruleset']))(
  '#render_firewall renders a ruleset nft accepts',
  () => {
    const script = new URL('host-env.sh', import.meta.url).pathname;

    const rendered = runSourcedFunction({ script, fn: 'render_firewall', args: ['22'] });

    const checked = runInNetns({
      script: 'printf "%s" "$RULES" | nft -c -f -',
      env: { RULES: rendered.stdout },
      mount: false,
    });

    expect(rendered).toStrictEqual({
      exitCode: 0,
      stdout: expect.stringContaining('table inet imp_host'),
      stderr: '',
    });

    expect(checked).toStrictEqual({ exitCode: 0, stdout: '', stderr: '' });
  },
);
