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

  return {
    // busybox nc stops at the end of its stdin, so this one answers only while its stdin is open
    stubProxy: (target: string, statusLine: string) => {
      createStubBin(directory, 'nc', {
        script: [
          '#!/bin/bash',
          'IFS= read -r request; IFS= read -r host; IFS= read -r end',
          'if IFS= read -r -t 0.1 more; then exit 1; elif [ $? -le 128 ]; then exit 1; fi',
          String.raw`[ "$request" = $'CONNECT ${target} HTTP/1.1\r' ] || exit 1`,
          String.raw`[ "$host" = $'Host: ${target}\r' ] || exit 1`,
          String.raw`[ "$end" = $'\r' ] || exit 1`,
          String.raw`printf '${statusLine}\r\n\r\n'`,
          '',
        ].join('\n'),
      });
    },
    runBash: (script: string, variables: Readonly<Record<string, string>>) => {
      const result = Bun.spawnSync(['bash', '-c', script], {
        env: { ...variables, PATH: `${directory}:${process.env['PATH'] ?? ''}`, TMPDIR: directory },
      });

      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    },
  };
}

test('it prints the status of the answer to a CONNECT for the target, with nc still reading its stdin', () => {
  const ctx = setupTest();

  ctx.stubProxy('api.example.com:443', 'HTTP/1.1 403 Forbidden');

  const probe = buildConnectProbe({ proxyHost: '$gw', target: '$goal' });

  expect(ctx.runBash(probe, { gw: '10.0.0.1', goal: 'api.example.com:443' })).toStrictEqual({
    exitCode: 0,
    stdout: '403\n',
    stderr: '',
  });
});

test('it prints the status when the probe starts a command substitution', () => {
  const ctx = setupTest();

  ctx.stubProxy('api.example.com:443', 'HTTP/1.1 403 Forbidden');

  const probe = buildConnectProbe({ proxyHost: '$gw', target: '$goal' });

  // a probe that began with `(` would make `$((`, which bash, like busybox ash, reads as arithmetic
  expect(
    ctx.runBash(`reply=$(${probe}); echo "$reply"`, {
      gw: '10.0.0.1',
      goal: 'api.example.com:443',
    }),
  ).toStrictEqual({ exitCode: 0, stdout: '403\n', stderr: '' });
});

test("it leaves the calling script's fd 3 as it was", () => {
  const ctx = setupTest();

  ctx.stubProxy('api.example.com:443', 'HTTP/1.1 403 Forbidden');

  const probe = buildConnectProbe({ proxyHost: '$gw', target: '$goal' });
  const script = `exec 3> "$TMPDIR/log"; ${probe} > "$TMPDIR/reply"; echo kept >&3; cat "$TMPDIR/reply" "$TMPDIR/log"`;

  expect(ctx.runBash(script, { gw: '10.0.0.1', goal: 'api.example.com:443' })).toStrictEqual({
    exitCode: 0,
    stdout: '403\nkept\n',
    stderr: '',
  });
});
