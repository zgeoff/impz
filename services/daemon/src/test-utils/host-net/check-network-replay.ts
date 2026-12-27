import { expect, onTestFinished } from 'bun:test';
import { mkdtempSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildUnshare } from './build-unshare';

export async function checkNetworkReplay(backend: 'stub' | 'linux', moment: 'before' | 'after') {
  const root = mkdtempSync(join(tmpdir(), 'device-replay-'));

  onTestFinished(() => {
    rmSync(root, { force: true, recursive: true });
  });

  const namespace = backend === 'linux' ? readlinkSync('/proc/self/ns/net') : '';

  const prefix =
    backend === 'linux'
      ? [
          ...buildUnshare({ mount: true, uid: process.getuid?.() }),
          'bash',
          '-euo',
          'pipefail',
          '-c',
          'mount -t sysfs sysfs /sys && mount -t tmpfs tmpfs /run && mkdir -p /run/netns && ip link set lo up && exec "$@"',
          'replay',
        ]
      : [];

  const child = Bun.spawn(
    [
      ...prefix,
      process.execPath,
      join(import.meta.dir, 'run-network-replay.ts'),
      root,
      backend,
      moment,
      namespace,
    ],
    { stdout: 'pipe', stderr: 'inherit' },
  );

  const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);

  expect(status).toBe(0);

  const result: unknown = JSON.parse(output);

  expect(result).toStrictEqual({
    address: '10.66.0.6',
    gateway: '10.0.0.1',
    directOpen: true,
    refused: false,
    up: true,
    down: false,
    owner: [900_000, 900_000],
    replacementOwner: [900_001, 900_001],
    setupCut: moment === 'after',
    setupTraffic: moment === 'after' ? false : null,
    firstSetup: false,
    repeatSetup: false,
    shut: false,
    opening: moment === 'after',
    restoreCut: false,
    restoredOpen: false,
    repeatedOpen: false,
    open: true,
    shutting: moment === 'before',
    restoredShut: false,
    repeatedShut: false,
    leaving: moment === 'before',
    gone: false,
    successor: true,
  });
}
