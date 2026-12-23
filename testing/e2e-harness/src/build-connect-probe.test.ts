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

  // busybox nc stops at the end of its stdin, so this one answers only while its stdin is open
  createStubBin(directory, 'nc', {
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

  return {
    probe,
    runShell: (shell: string, script: string) => {
      const result = Bun.spawnSync([shell, '-c', script], {
        env: {
          PATH: `${directory}:${process.env['PATH'] ?? ''}`,
          TMPDIR: directory,
          gw: '10.0.0.1',
          goal: 'api.example.com:443',
        },
      });

      return { exitCode: result.exitCode, stdout: result.stdout.toString() };
    },
  };
}

test('it prints the status of the answer to a CONNECT for the target, with nc still reading its stdin', () => {
  const ctx = setupTest();

  expect(ctx.runShell('bash', ctx.probe)).toStrictEqual({ exitCode: 0, stdout: '403\n' });
});

test('it prints the status when a POSIX sh script embeds it straight after a command substitution', () => {
  const ctx = setupTest();

  // dash, like busybox ash, reads a `$((` as arithmetic, where bash backs off to a subshell
  expect(ctx.runShell('dash', `reply=$(${ctx.probe}); echo "$reply"`)).toStrictEqual({
    exitCode: 0,
    stdout: '403\n',
  });
});
