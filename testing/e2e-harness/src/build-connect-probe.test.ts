import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin } from '@zgeoff/testing/bin';
import { buildConnectProbe } from './build-connect-probe';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-connect-probe-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { directory };
}

test('it prints the status of the answer to a CONNECT for the target, with nc still reading its stdin', () => {
  const ctx = setupTest();

  // busybox nc stops at the end of its stdin, so this one answers only while its stdin is open
  createStubBin(ctx.directory, 'nc', {
    script: [
      '#!/bin/bash',
      'IFS= read -r request; IFS= read -r host; IFS= read -r end',
      'if IFS= read -r -t 0.1 more; then exit 1; elif [ $? -le 128 ]; then exit 1; fi',
      String.raw`[ "$request" = $'CONNECT api.example.com:443 HTTP/1.1\r' ] || exit 1`,
      String.raw`[ "$host" = $'Host: api.example.com:443\r' ] || exit 1`,
      String.raw`[ "$end" = $'\r' ] || exit 1`,
      String.raw`printf 'HTTP/1.1 403 Forbidden\r\n\r\n'`,
      '',
    ].join('\n'),
  });

  const probe = buildConnectProbe({ proxyHost: '$gw', target: '$goal' });

  const result = Bun.spawnSync(['bash', '-c', probe], {
    env: {
      PATH: `${ctx.directory}:${process.env['PATH'] ?? ''}`,
      TMPDIR: ctx.directory,
      gw: '10.0.0.1',
      goal: 'api.example.com:443',
    },
  });

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 0,
    stdout: '403\n',
  });
});
