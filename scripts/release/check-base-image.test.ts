import { expect, onTestFinished, test } from 'bun:test';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

function setupTest() {
  const dockerfile = join(import.meta.dir, '..', '..', 'images', 'base', 'Dockerfile');
  const notices = join(import.meta.dir, '..', '..', 'images', 'base', 'notices');

  // Make this docker answer as a clean base image would, except for what MISSING_FILE, NO_HTTPD,
  // CHANGED_NOTICE and NOTICE_MODE take away.
  const fakeDocker = `#!/bin/sh
  if [ "$1" = image ]; then
    echo linux/amd64
    exit 0
  fi
  for last; do :; done
  case "$last" in
    "test -f $MISSING_FILE") exit 1 ;;
    "busybox --list"*) [ -z "$NO_HTTPD" ] || exit 1 ;;
    "cat /usr/share/doc/"*)
      notice=\${last#cat /usr/share/doc/}
      if [ "$notice" = "$CHANGED_NOTICE" ]; then echo changed; exit 0; fi
      cat "${notices}/\${notice%%/*}"/*/"\${notice#*/}"
      ;;
    "stat -c %a "*) echo "\${NOTICE_MODE:-644}" ;;
    "dpkg-query"*)
      for package in docker-ce-cli docker-ce containerd.io docker-buildx-plugin; do
        case "$last" in *" $package") ;; *) continue ;; esac
        case "$package" in
          docker-ce) arg=DOCKER_CE_VERSION ;;
          docker-ce-cli) arg=DOCKER_CE_CLI_VERSION ;;
          containerd.io) arg=CONTAINERD_VERSION ;;
          *) arg=BUILDX_VERSION ;;
        esac
        sed -n "s/^ARG $arg=//p" "${dockerfile}"
        break
      done
      ;;
    "find /etc/imp"*) echo /etc/imp/services.d/docker.json ;;
  esac
  `;

  const created = mkdtempSync(join(tmpdir(), 'imp-check-base-image-'));
  const bin = realpathSync(created);

  onTestFinished(() => {
    rmSync(bin, { recursive: true, force: true });
  });

  const dockerPath = join(bin, 'docker');

  writeFileSync(dockerPath, fakeDocker);
  chmodSync(dockerPath, 0o755);

  return {
    runCheck: async (env: Record<string, string>) => {
      const script = join(import.meta.dir, 'check-base-image.sh');
      const path = `${bin}:${process.env['PATH'] ?? ''}`;

      const result = await $`${script} example/imp-base:1`
        .env({
          ...process.env,
          PATH: path,
          MISSING_FILE: '',
          NO_HTTPD: '',
          CHANGED_NOTICE: '',
          NOTICE_MODE: '',
          ...env,
        })
        .nothrow()
        .quiet();

      return { exitCode: result.exitCode, stderr: result.stderr.toString() };
    },
  };
}

test('it passes an image that has the busybox licence file and its httpd applet', async () => {
  const ctx = setupTest();

  const result = await ctx.runCheck({});

  expect(result).toStrictEqual({ exitCode: 0, stderr: '' });
});

test('it fails an image that lacks the busybox-static copyright file', async () => {
  const ctx = setupTest();

  const result = await ctx.runCheck({
    MISSING_FILE: '/usr/share/doc/busybox-static/copyright',
  });

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr: 'check-base-image: /usr/share/doc/busybox-static/copyright is missing\n',
  });
});

test('it fails an image whose busybox has no httpd applet', async () => {
  const ctx = setupTest();

  const result = await ctx.runCheck({ NO_HTTPD: '1' });

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr: 'check-base-image: busybox has no httpd applet\n',
  });
});

test('it fails an image whose licence notice differs from the repo copy', async () => {
  const ctx = setupTest();

  const result = await ctx.runCheck({ CHANGED_NOTICE: 'docker-ce/NOTICE' });

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr: expect.stringMatching(
      /^check-base-image: \/usr\/share\/doc\/docker-ce\/NOTICE differs from images\/base\/notices\/docker-ce\/[^\/]+\/NOTICE\n$/v,
    ),
  });
});

test('it fails an image whose licence notices only root can read', async () => {
  const ctx = setupTest();

  const result = await ctx.runCheck({ NOTICE_MODE: '600' });

  expect(result.exitCode).toBe(1);

  expect(result.stderr).toContain(
    'check-base-image: /usr/share/doc/docker-buildx-plugin/LICENSE has mode 600, want 644\n',
  );
});
