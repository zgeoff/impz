import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUnmigratedDatabase } from '@impz/daemon/test-utils/platform/create-unmigrated-database';
import { runReleasedMigrations } from '@impz/daemon/test-utils/platform/run-released-migrations';
import { runSql } from '@impz/daemon/test-utils/platform/run-sql';
import { buildStubFailingSystemctl } from '@impz/scripts/test-utils/build-stub-failing-systemctl';
import { buildStubHostDocker } from '@impz/scripts/test-utils/build-stub-host-docker';
import { buildStubHostPodman } from '@impz/scripts/test-utils/build-stub-host-podman';
import { buildStubUnitSystemctl } from '@impz/scripts/test-utils/build-stub-unit-systemctl';
import { createStubZfsMount } from '@impz/scripts/test-utils/create-stub-zfs-mount';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import * as z from 'zod';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-upgrade-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  // upgrade.sh restarts the units through systemctl
  createStubBin(directory, 'systemctl');

  return {
    directoryPath: directory,
    restoreCommand: `IMP_HOST_ENV_FILE=${join(directory, 'imp-host.env')} bash ${new URL('restore-db.sh', import.meta.url).pathname} /var/lib/imp/db-copies/imp-1.sqlite`,
  };
}

test('it installs the unit and restarts imp-host, and tells how to roll back, on a Podman host', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
  );

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.seccomp.json'), 'utf8')).toBe('{}\n');
  expect(calls).toInclude('systemctl daemon-reload\nsystemctl stop imp-host\n');
  expect(calls).toInclude('systemctl restart imp-host\n');
  expect(calls).not.toInclude('docker');

  expect(result.stdout.toString()).toInclude(
    'upgrade: done. To roll back: podman tag old ghcr.io/zgeoff/imp-host:next, ' +
      `then ${ctx.restoreCommand}, which puts the copy of the database back and starts imp-host.\n`,
  );
});

test('it keeps the unit it replaces as a .bak, and names it', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const backups = readdirSync(ctx.directoryPath).filter((file) =>
    /^imp-host\.service\.bak-\d{8}-\d{6}$/v.test(file),
  );

  expect(result.exitCode).toBe(0);

  expect(backups.map((file) => readFileSync(join(ctx.directoryPath, file), 'utf8'))).toStrictEqual([
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  ]);

  expect(result.stdout.toString()).toInclude(
    `upgrade: installed ${join(ctx.directoryPath, 'imp-host.service')} from ghcr.io/zgeoff/imp-host:next (the unit before: ${join(ctx.directoryPath, backups.join(''))})\n`,
  );
});

test('it keeps no .bak and reloads no units when the unit is unchanged', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);
  expect(readdirSync(ctx.directoryPath).filter((file) => file.includes('.bak-'))).toBeEmpty();
  expect(calls).not.toInclude('daemon-reload');
  expect(calls).toInclude('systemctl restart imp-host\n');
});

test.each([
  ['socket-proxy', 'socket-proxy'],
  ['unprivileged', 'unprivileged'],
  ['no label', ''],
])(
  'it refuses an image with %s for its host contract, which needs a Docker socket, before anything changes',
  (_, label) => {
    const ctx = setupTest();

    createStubBin(ctx.directoryPath, 'podman', {
      script: buildStubHostPodman({
        image: 'ghcr.io/zgeoff/imp-host:old',
        pulledLabel: label,
        pulledUnit: 'ExecStart=/usr/bin/docker run --cap-drop ALL imp-host\n',
        awakeImps: ['web'],
      }),
    });

    createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

    writeFileSync(
      join(ctx.directoryPath, 'imp-host.service'),
      'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
    );

    const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
      env: {
        PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
        IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:old',
        IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
        IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
        IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
        IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
      },
    });

    const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

    expect(result.exitCode).toBe(1);

    expect(result.stderr.toString()).toInclude(
      'upgrade: ghcr.io/zgeoff/imp-host:old needs a Docker socket',
    );

    expect(result.stderr.toString()).toInclude(
      'put back the imp-host.service.bak-<time> (and imp-docker-proxy.service.bak-<time>) units ' +
        'that the upgrade from it kept, or run systemctl stop imp-host, ' +
        'then podman network rm imp-host if that network exists, ' +
        'then deploy/bootstrap.sh of its release.\n',
    );

    expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
      'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
    );

    expect(existsSync(join(ctx.directoryPath, 'imp-host.seccomp.json'))).toBeFalse();
    expect(calls).not.toInclude('systemctl');
    expect(calls).not.toInclude('impz');
  },
);

test('it refuses --compose, saying the systemd unit replaces the Compose recipe', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman');

  const result = Bun.spawnSync(
    ['bash', new URL('upgrade.sh', import.meta.url).pathname, '--compose', 'compose.yaml'],
    {
      env: {
        PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
        IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
        IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
        IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
        IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
      },
    },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr:
      "upgrade: the Compose recipe is gone, and a systemd unit replaces it: with XFS storage, mount imp's data at /var/lib/imp if it is elsewhere; take imp-host down with docker compose, then run deploy/bootstrap.sh, which installs the unit. Nothing changed.\n",
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('');
});

test('it refuses any argument with its usage', () => {
  const ctx = setupTest();

  const result = Bun.spawnSync(
    ['bash', new URL('upgrade.sh', import.meta.url).pathname, '--check'],
    {
      env: {
        PATH: `${join(ctx.directoryPath, 'bin')}:${process.env['PATH'] ?? ''}`,
        IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
        IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
        IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
        IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
      },
    },
  );

  expect(result.exitCode).toBe(2);
  expect(result.stderr.toString()).toStartWith('usage: ');
  expect(result.stderr.toString()).toEndWith('upgrade.sh\n');
});

test('it refuses to run on a host without podman, saying how to install it', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'curl');
  createStubBin(ctx.directoryPath, 'jq');

  const result = Bun.spawnSync(
    [Bun.which('bash') ?? 'bash', new URL('upgrade.sh', import.meta.url).pathname],
    {
      env: {
        PATH: ctx.directoryPath,
        IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
        IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
        IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
        IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
      },
    },
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    "upgrade: podman is not installed; install it (apt-get install podman catatonit netavark aardvark-dns iptables), or run this release's deploy/bootstrap.sh\n",
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('');
});

test('it refuses to run on a host without jq', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman');
  createStubBin(ctx.directoryPath, 'curl');

  const result = Bun.spawnSync(
    [Bun.which('bash') ?? 'bash', new URL('upgrade.sh', import.meta.url).pathname],
    {
      env: {
        PATH: ctx.directoryPath,
        IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
        IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
        IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
        IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
      },
    },
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toBe('upgrade: jq is not installed\n');
  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('');
});

// the command of the releases before deploy/lib/host-env.sh took upgrade.sh alone
test('it refuses to run without lib/host-env.sh beside it, saying how to take both from the image', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman');

  writeFileSync(
    join(ctx.directoryPath, 'upgrade.sh'),
    readFileSync(new URL('upgrade.sh', import.meta.url), 'utf8'),
  );

  const result = Bun.spawnSync(['bash', 'upgrade.sh'], {
    cwd: ctx.directoryPath,
    env: { PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}` },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'upgrade: no ./lib/host-env.sh beside this script; take both from the new image: ' +
      'podman run --rm <new image> tar -cf - -C /usr/local/share/imp deploy | tar -xf -, ' +
      'then run deploy/upgrade.sh\n',
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('');
});

test('it refuses a host with no imp-host container under Podman or Docker, before any pull', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', { script: '#!/bin/bash\nexit 1' });
  createStubBin(ctx.directoryPath, 'docker', { script: '#!/bin/bash\nexit 1' });

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'upgrade: no imp-host container; start the host first with systemctl start imp-host, or install it with deploy/bootstrap.sh\n',
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    'podman container exists imp-host\ndocker container inspect imp-host\n',
  );
});

test('it moves a Docker host with IPv6 and the proxy to Podman: stop on the old unit, then the container, the proxy and the network, then the new unit and a start', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubHostDocker({
      runningCLI: 'impz-old-names',
      awakeImps: ['web'],
      hostNetwork: ['imp-host'],
    }),
  });

  const unit = createStubBin(ctx.directoryPath, 'unit');

  createStubBin(ctx.directoryPath, 'systemctl', {
    script: buildStubUnitSystemctl(join(ctx.directoryPath, 'imp-host.service'), unit.path),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-docker-proxy.service'),
    'ExecStart=/usr/bin/docker run --name imp-docker-proxy imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'IMP_HOST_NETWORK=--network imp-host\nIMP_HOST_SUBNET6=fd00:7a::/64\n',
    { mode: 0o600 },
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(0);

  expect(
    formatStubCalls(readStubCalls(ctx.directoryPath)).replace(
      /(?<command>bash -s -- .*sqlite) \d+/v,
      '$<command> <start>',
    ),
  ).toBe(
    [
      'podman container exists imp-host',
      'docker container inspect imp-host',
      'podman pull -q ghcr.io/zgeoff/imp-host:next',
      'docker inspect -f {{.Image}} imp-host',
      'podman image inspect -f {{.Id}} ghcr.io/zgeoff/imp-host:next',
      'podman image inspect -f {{index .Config.Labels "imp.host-contract"}} ghcr.io/zgeoff/imp-host:next',
      'docker network inspect -f {{range .Containers}}{{.Name}} {{end}} imp-host',
      'podman run --rm ghcr.io/zgeoff/imp-host:next cat /usr/local/share/imp/deploy/imp-host.seccomp.json',
      'podman run --rm ghcr.io/zgeoff/imp-host:next cat /usr/local/share/imp/deploy/imp-host.service',
      'docker exec imp-host impz --version',
      'docker exec imp-host impz ls --help',
      'docker exec imp-host impz ls --json',
      'docker exec imp-host impz sleep web',
      'docker exec imp-host impz db copy --json',
      'systemctl stop imp-host',
      'unit ExecStart=/usr/bin/docker run --name imp-host imp-host',
      'podman run --rm -i --network none --pull=never -v /var/lib/imp:/var/lib/imp new bash -s -- /var/lib/imp/db-copies/imp-1.sqlite <start> new',
      'docker rm -f imp-host',
      'systemctl disable -q --now imp-docker-proxy',
      'unit ExecStart=/usr/bin/docker run --name imp-host imp-host',
      'systemctl daemon-reload',
      'unit ExecStart=/usr/bin/docker run --name imp-host imp-host',
      'docker network rm imp-host',
      'systemctl daemon-reload',
      'unit ExecStart=/usr/bin/podman run --name imp-host imp-host',
      'systemctl start imp-host',
      'unit ExecStart=/usr/bin/podman run --name imp-host imp-host',
      'curl -fsS http://127.0.0.1:7070/health',
      'podman exec imp-host impz --version',
      'podman exec imp-host impz ls --help',
      'podman exec imp-host impz info',
      'podman exec imp-host impz list --human',
      '',
    ].join('\n'),
  );
});

test('it keeps the units of a Docker host as .baks, and names them in the rollback, on a move to Podman', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubHostDocker({ hostNetwork: ['imp-host'] }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-docker-proxy.service'),
    'ExecStart=/usr/bin/docker run --name imp-docker-proxy imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const unitBackup = join(
    ctx.directoryPath,
    readdirSync(ctx.directoryPath)
      .filter((file) => file.startsWith('imp-host.service.bak-'))
      .join(''),
  );

  const proxyBackup = join(
    ctx.directoryPath,
    readdirSync(ctx.directoryPath)
      .filter((file) => file.startsWith('imp-docker-proxy.service.bak-'))
      .join(''),
  );

  expect(result.exitCode).toBe(0);

  expect(readFileSync(unitBackup, 'utf8')).toBe(
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  expect(readFileSync(proxyBackup, 'utf8')).toBe(
    'ExecStart=/usr/bin/docker run --name imp-docker-proxy imp-host\n',
  );

  expect(existsSync(join(ctx.directoryPath, 'imp-docker-proxy.service'))).toBeFalse();

  expect(result.stdout.toString()).toInclude(
    'upgrade: done, on Podman. To roll back to Docker: systemctl stop imp-host, ' +
      'then podman network rm imp-host, ' +
      `then mv ${unitBackup} ${join(ctx.directoryPath, 'imp-host.service')}, ` +
      `then mv ${proxyBackup} ${join(ctx.directoryPath, 'imp-docker-proxy.service')}, ` +
      'then systemctl daemon-reload, then systemctl enable --now imp-docker-proxy, ' +
      `then ${ctx.restoreCommand}, which puts the copy of the database back and starts imp-host.\n` +
      'upgrade: imp no longer needs Docker. Once you no longer need to roll back, ' +
      'run docker image rm old, and remove Docker if nothing else uses it.\n',
  );
});

test("it starts the image's own unit on the Docker host's /var/lib/imp and network, and leaves the env file as it is, on a move to Podman", () => {
  const ctx = setupTest();
  const imageUnit = readFileSync(new URL('imp-host.service', import.meta.url), 'utf8');

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: imageUnit,
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubHostDocker({ hostNetwork: ['imp-host'] }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  const unit = createStubBin(ctx.directoryPath, 'unit');

  createStubBin(ctx.directoryPath, 'systemctl', {
    script: buildStubUnitSystemctl(
      join(ctx.directoryPath, 'imp-host.service'),
      unit.path,
      join(ctx.directoryPath, 'imp-host.env'),
    ),
  });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --rm --name imp-host \\\n' +
      `  $IMP_HOST_NETWORK -v /var/lib/imp:/var/lib/imp \${IMP_HOST_IMAGE}\n`,
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:next\nIMP_HOST_NETWORK=--network imp-host\n' +
      'IMP_HOST_SUBNET6=fd00:7a::/64\n',
    { mode: 0o600 },
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const starts = formatStubCalls(readStubCalls(ctx.directoryPath))
    .split('\n')
    .filter((call) => call.startsWith('podman run --rm --name imp-host '));

  expect(result.exitCode).toBe(0);

  expect(starts).toStrictEqual([
    expect.toInclude(' --network imp-host -v /var/lib/imp:/var/lib/imp '),
  ]);

  expect(starts).toStrictEqual([expect.toEndWith(' ghcr.io/zgeoff/imp-host:next')]);

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.env'), 'utf8')).toBe(
    'IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:next\nIMP_HOST_NETWORK=--network imp-host\n' +
      'IMP_HOST_SUBNET6=fd00:7a::/64\n',
  );

  expect(
    readdirSync(ctx.directoryPath).filter((file) => file.startsWith('imp-host.env.')),
  ).toBeEmpty();
});

test('it keeps the networks of a Docker host without IPv6, and rolls back without a proxy it never had', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', { script: buildStubHostDocker({}) });
  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  const unitBackup = join(
    ctx.directoryPath,
    readdirSync(ctx.directoryPath)
      .filter((file) => file.startsWith('imp-host.service.bak-'))
      .join(''),
  );

  expect(result.exitCode).toBe(0);
  expect(calls).not.toInclude('network rm');
  expect(calls).not.toInclude('imp-docker-proxy');
  expect(calls).toInclude('systemctl stop imp-host\npodman run --rm -i');
  expect(calls).toInclude('docker rm -f imp-host\n');

  expect(result.stdout.toString()).toInclude(
    'upgrade: done, on Podman. To roll back to Docker: systemctl stop imp-host, ' +
      `then mv ${unitBackup} ${join(ctx.directoryPath, 'imp-host.service')}, ` +
      'then systemctl daemon-reload, ' +
      `then ${ctx.restoreCommand}, which puts the copy of the database back and starts imp-host.\n`,
  );
});

test.each([
  ['host', 'podman inspect -f {{.Image}} imp-host'],
  ['pulled', 'podman image inspect -f {{.Id}} ghcr.io/zgeoff/imp-host:next'],
] as const)(
  'it stops before anything changes when the %s image id cannot be read',
  (failedInspect, lastCall) => {
    const ctx = setupTest();

    createStubBin(ctx.directoryPath, 'podman', {
      script: buildStubHostPodman({
        image: 'ghcr.io/zgeoff/imp-host:next',
        pulledLabel: 'no-docker',
        pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
        failedInspect,
      }),
    });

    createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

    writeFileSync(
      join(ctx.directoryPath, 'imp-host.service'),
      'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
    );

    const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
      env: {
        PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
        IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
        IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
        IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
        IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
        IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
      },
    });

    expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
      exitCode: 125,
      stderr: 'Error: no such object\n',
    });

    expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toEndWith(`${lastCall}\n`);

    expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
      'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
    );
  },
);

test("it stops with the rollback to Docker, and starts nothing, when Docker's network cannot be removed after the host stops", () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubHostDocker({ hostNetwork: ['imp-host'], networkInUse: true }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-docker-proxy.service'),
    'ExecStart=/usr/bin/docker run --name imp-docker-proxy imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  const proxyBackup = join(
    ctx.directoryPath,
    readdirSync(ctx.directoryPath)
      .filter((file) => file.startsWith('imp-docker-proxy.service.bak-'))
      .join(''),
  );

  expect(result.exitCode).toBe(1);

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  expect(
    readdirSync(ctx.directoryPath).filter((file) => file.startsWith('imp-host.service.')),
  ).toBeEmpty();

  expect(calls).toEndWith('docker network rm imp-host\n');

  expect(result.stderr.toString()).toBe(
    'Error response from daemon: error while removing network: network imp-host has active endpoints\n' +
      "upgrade: cannot remove Docker's imp-host network, whose bridge Podman needs; " +
      'imp-host is stopped; to roll back to Docker: systemctl stop imp-host, ' +
      `then mv ${proxyBackup} ${join(ctx.directoryPath, 'imp-docker-proxy.service')}, ` +
      'then systemctl daemon-reload, then systemctl enable --now imp-docker-proxy, ' +
      'then systemctl start imp-host\n',
  );
});

test('it tags the old image before it starts the proxy in the rollback to Docker, when the env file pins the new image', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubHostDocker({ hostNetwork: ['imp-host'], networkInUse: true }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-docker-proxy.service'),
    'ExecStart=/usr/bin/docker run --name imp-docker-proxy imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'IMP_PORT=7070\nIMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:next\n',
    { mode: 0o600 },
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: '',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const proxyBackup = join(
    ctx.directoryPath,
    readdirSync(ctx.directoryPath)
      .filter((file) => file.startsWith('imp-docker-proxy.service.bak-'))
      .join(''),
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'Error response from daemon: error while removing network: network imp-host has active endpoints\n' +
      "upgrade: cannot remove Docker's imp-host network, whose bridge Podman needs; " +
      'imp-host is stopped; to roll back to Docker: systemctl stop imp-host, ' +
      `then mv ${proxyBackup} ${join(ctx.directoryPath, 'imp-docker-proxy.service')}, ` +
      'then systemctl daemon-reload, then docker tag old ghcr.io/zgeoff/imp-host:next, ' +
      'then systemctl enable --now imp-docker-proxy, then systemctl start imp-host\n',
  );
});

test('it stops with the rollback to Docker, keeps the proxy unit, and starts nothing, when the proxy cannot be stopped after the host stops', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', { script: buildStubHostDocker({}) });
  createStubBin(ctx.directoryPath, 'systemctl', { script: buildStubFailingSystemctl('disable') });
  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-docker-proxy.service'),
    'ExecStart=/usr/bin/docker run --name imp-docker-proxy imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'Job for imp-docker-proxy.service failed because the control process exited with error code.\n' +
      'upgrade: cannot stop imp-docker-proxy, whose unit stays for the next run; ' +
      'imp-host is stopped; to roll back to Docker: systemctl stop imp-host, ' +
      'then systemctl daemon-reload, then systemctl start imp-host\n',
  );

  expect(readFileSync(join(ctx.directoryPath, 'imp-docker-proxy.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/docker run --name imp-docker-proxy imp-host\n',
  );

  expect(
    readdirSync(ctx.directoryPath).filter((file) => file.startsWith('imp-docker-proxy.service.')),
  ).toBeEmpty();

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  expect(
    readdirSync(ctx.directoryPath).filter((file) => file.startsWith('imp-host.service.')),
  ).toBeEmpty();

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toEndWith(
    'docker rm -f imp-host\nsystemctl disable -q --now imp-docker-proxy\n',
  );
});

test('it stops with the rollback to Docker, and keeps the old unit, when it cannot keep the unit as a .bak after the host stops', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', { script: buildStubHostDocker({}) });
  createStubBin(ctx.directoryPath, 'date', { script: '#!/bin/bash\necho 20261025-120000' });
  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  symlinkSync(
    join(ctx.directoryPath, 'missing'),
    join(ctx.directoryPath, 'imp-host.service.bak-20261025-120000'),
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toEndWith(
    `upgrade: cannot keep ${join(ctx.directoryPath, 'imp-host.service')} as a .bak; ` +
      'imp-host is stopped; to roll back to Docker: systemctl stop imp-host, ' +
      'then systemctl daemon-reload, then systemctl start imp-host\n',
  );

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).not.toInclude('systemctl start');
});

test('it moves a Docker host to Podman when the pulled image is the one Docker runs', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      pulledIsRunning: true,
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', { script: buildStubHostDocker({}) });
  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).not.toInclude('already runs');
  expect(calls).toInclude('systemctl start imp-host\n');
});

test('it refuses, before any imp sleeps, a Docker host whose imp-host network holds other containers', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubHostDocker({ awakeImps: ['web'], hostNetwork: ['imp-host', 'sidecar'] }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toInclude(
    "upgrade: Docker's imp-host network also holds sidecar",
  );

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  expect(calls).not.toInclude('impz sleep');
  expect(calls).not.toInclude('systemctl');
});

test('it stops before any imp sleeps when the image cannot give its unit', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      unreadableFile: '.service',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const output = result.stdout.toString() + result.stderr.toString();
  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(1);
  expect(output).toInclude('cannot read');

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  expect(existsSync(join(ctx.directoryPath, 'imp-host.seccomp.json'))).toBeFalse();
  expect(readdirSync(ctx.directoryPath).filter((file) => file.endsWith('.new'))).toBeEmpty();
  expect(calls).not.toInclude('impz ls');
  expect(calls).not.toInclude('systemctl');
});

test('it refuses, before any imp sleeps, an image whose unit runs Docker', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:older',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:older',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toInclude(
    'upgrade: the imp-host.service in ghcr.io/zgeoff/imp-host:older does not run Podman',
  );

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  expect(readdirSync(ctx.directoryPath).filter((file) => file.endsWith('.new'))).toBeEmpty();
  expect(calls).not.toInclude('impz ls');
  expect(calls).not.toInclude('systemctl');
});

test('it stops before the restart when a unit cannot be installed', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  createStubBin(ctx.directoryPath, 'mv', {
    script: `#!/bin/bash\necho 'mv: cannot move' >&2; exit 1`,
  });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const output = result.stdout.toString() + result.stderr.toString();
  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(1);
  expect(output).toInclude('cannot install');
  expect(output).toInclude('nothing restarted, the host still runs old');
  expect(output).not.toInclude('installed');

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  expect(readdirSync(ctx.directoryPath).filter((file) => file.endsWith('.new'))).toBeEmpty();
  expect(calls).not.toInclude('systemctl');
});

test('it moves to its own release when no image is named', () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const release = `ghcr.io/zgeoff/imp-host:${z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version}`;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: release,
      pulledLabel: 'no-docker',
      pulledUnit: `Environment=IMP_HOST_IMAGE=${release}\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: '',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);
  expect(calls).toInclude(`podman pull -q ${release}\n`);
  expect(existsSync(join(ctx.directoryPath, 'imp-host.env'))).toBeFalse();
});

test("it moves to the env file's pin over its own release", () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const release = `ghcr.io/zgeoff/imp-host:${z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version}`;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'imp-host:pinned',
      pulledLabel: 'no-docker',
      pulledUnit: `Environment=IMP_HOST_IMAGE=${release}\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'IMP_PORT=7070\nIMP_HOST_IMAGE=imp-host:pinned\n',
    {
      mode: 0o600,
    },
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: '',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);
  expect(calls).toInclude('podman pull -q imp-host:pinned\n');

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.env'), 'utf8')).toBe(
    'IMP_PORT=7070\nIMP_HOST_IMAGE=imp-host:pinned\n',
  );

  expect(
    readdirSync(ctx.directoryPath).filter((file) => /^imp-host\.env\.bak-\d{8}-\d{6}$/v.test(file)),
  ).toBeEmpty();
});

test('it comments out the old template line, which is no pin, with a .bak of the file', () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const release = `ghcr.io/zgeoff/imp-host:${z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version}`;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: release,
      pulledLabel: 'no-docker',
      pulledUnit: `Environment=IMP_HOST_IMAGE=${release}\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'TAILSCALE_AUTHKEY=fake-key-for-tests\nIMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest\nIMP_PORT=7070\n',
    { mode: 0o600 },
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: '',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const output = result.stdout.toString() + result.stderr.toString();
  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  const backups = readdirSync(ctx.directoryPath).filter((file) =>
    /^imp-host\.env\.bak-\d{8}-\d{6}$/v.test(file),
  );

  expect(result.exitCode).toBe(0);
  expect(calls).toInclude(`podman pull -q ${release}\n`);

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.env'), 'utf8')).toBe(
    `TAILSCALE_AUTHKEY=fake-key-for-tests\n# IMP_HOST_IMAGE=${release}\nIMP_PORT=7070\n`,
  );

  expect(backups.map((file) => readFileSync(join(ctx.directoryPath, file), 'utf8'))).toStrictEqual([
    'TAILSCALE_AUTHKEY=fake-key-for-tests\nIMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest\nIMP_PORT=7070\n',
  ]);

  expect(statSync(join(ctx.directoryPath, 'imp-host.env')).mode & 0o777).toBe(0o600);

  expect(backups.map((file) => statSync(join(ctx.directoryPath, file)).mode & 0o777)).toStrictEqual(
    [0o600],
  );

  expect(output).toInclude('was the old template');
  expect(readdirSync(ctx.directoryPath).filter((file) => file.endsWith('.new'))).toBeEmpty();
});

test('it refuses an image from the environment that the unit would not run, before any imp sleeps', () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const release = `ghcr.io/zgeoff/imp-host:${z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version}`;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: `Environment=IMP_HOST_IMAGE=${release}\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest\n',
    {
      mode: 0o600,
    },
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const output = result.stdout.toString() + result.stderr.toString();
  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(1);

  expect(output).toInclude(
    `imp-host.service would run ${release}, not ghcr.io/zgeoff/imp-host:next`,
  );

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.env'), 'utf8')).toBe(
    'IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest\n',
  );

  expect(readdirSync(ctx.directoryPath).filter((file) => file.endsWith('.new'))).toBeEmpty();
  expect(calls).not.toInclude('impz ls');
  expect(calls).not.toInclude('systemctl');
});

test("it counts a drop-in's image as its unit's own", () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const release = `ghcr.io/zgeoff/imp-host:${z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version}`;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: `Environment=IMP_HOST_IMAGE=${release}\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  mkdirSync(join(ctx.directoryPath, 'imp-host.service.d'));

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service.d', 'image.conf'),
    '[Service]\nEnvironment=IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:next\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);
  expect(calls).toInclude('systemctl restart imp-host\n');
});

test('it reads the unit image from a quoted Environment= line that sets several variables', () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const release = `ghcr.io/zgeoff/imp-host:${z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version}`;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: `Environment="IMP_X=1" "IMP_HOST_IMAGE=${release}"\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const output = result.stdout.toString() + result.stderr.toString();

  expect(result.exitCode).toBe(1);

  expect(output).toInclude(
    `imp-host.service would run ${release}, not ghcr.io/zgeoff/imp-host:next`,
  );
});

test('it takes the release-please marker lines out of the unit it installs', () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const release = `ghcr.io/zgeoff/imp-host:${z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version}`;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: release,
      pulledLabel: 'no-docker',
      pulledUnit: `# x-release-please-start-version\nEnvironment=IMP_HOST_IMAGE=${release}\nExecStart=/usr/bin/podman run --name imp-host imp-host\n# x-release-please-end\n`,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: '',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(0);

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    `Environment=IMP_HOST_IMAGE=${release}\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
  );
});

test('it migrates the old template line with a CR and blanks around it', () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const release = `ghcr.io/zgeoff/imp-host:${z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version}`;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: release,
      pulledLabel: 'no-docker',
      pulledUnit: `Environment=IMP_HOST_IMAGE=${release}\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'IMP_PORT=7070\r\n  IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest \r\n',
    { mode: 0o600 },
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: '',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);
  expect(calls).toInclude(`podman pull -q ${release}\n`);

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.env'), 'utf8')).toBe(
    `IMP_PORT=7070\r\n# IMP_HOST_IMAGE=${release}\n`,
  );
});

test('it migrates a quoted old template line too', () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const release = `ghcr.io/zgeoff/imp-host:${z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version}`;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: release,
      pulledLabel: 'no-docker',
      pulledUnit: `Environment=IMP_HOST_IMAGE=${release}\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'IMP_PORT=7070\nIMP_HOST_IMAGE="ghcr.io/zgeoff/imp-host:latest"\n',
    { mode: 0o600 },
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: '',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);
  expect(calls).toInclude(`podman pull -q ${release}\n`);

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.env'), 'utf8')).toBe(
    `IMP_PORT=7070\n# IMP_HOST_IMAGE=${release}\n`,
  );
});

test('it still writes the image lines and unit, without a restart, on a Podman host that runs the image already', () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const release = `ghcr.io/zgeoff/imp-host:${z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version}`;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: release,
      pulledLabel: 'no-docker',
      pulledUnit: `Environment=IMP_HOST_IMAGE=${release}\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
      pulledIsRunning: true,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    `Environment=IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest\n',
    {
      mode: 0o600,
    },
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: '',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const output = result.stdout.toString() + result.stderr.toString();
  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);
  expect(output).toInclude('imp-host already runs old');

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.env'), 'utf8')).toBe(
    `# IMP_HOST_IMAGE=${release}\n`,
  );

  expect(
    readdirSync(ctx.directoryPath)
      .filter((file) => /^imp-host\.env\.bak-\d{8}-\d{6}$/v.test(file))
      .map((file) => readFileSync(join(ctx.directoryPath, file), 'utf8')),
  ).toStrictEqual(['IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest\n']);

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    `Environment=IMP_HOST_IMAGE=${release}\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
  );

  expect(calls).toInclude('systemctl daemon-reload\n');
  expect(calls).not.toInclude('restart');
  expect(calls).not.toInclude('impz ls');
});

test('it stops and disables the proxy, and keeps its unit as a .bak, on a Podman host that runs the image already', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      pulledIsRunning: true,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-docker-proxy.service'),
    'ExecStart=/usr/bin/docker run --name imp-docker-proxy imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  const backups = readdirSync(ctx.directoryPath)
    .filter((name) => name.startsWith('imp-docker-proxy.service.bak-'))
    .map((name) => readFileSync(join(ctx.directoryPath, name), 'utf8'));

  expect(result.exitCode).toBe(0);
  expect(calls).toEndWith('systemctl disable -q --now imp-docker-proxy\nsystemctl daemon-reload\n');
  expect(existsSync(join(ctx.directoryPath, 'imp-docker-proxy.service'))).toBeFalse();

  expect(backups).toStrictEqual([
    'ExecStart=/usr/bin/docker run --name imp-docker-proxy imp-host\n',
  ]);

  expect(result.stdout.toString()).toMatch(
    /upgrade: stopped and disabled imp-docker-proxy, which this image does not call \(the unit before: \S+\)\nupgrade: imp-host already runs old\n$/v,
  );
});

test('it fails, and keeps the proxy unit for the next run, when systemd cannot stop the proxy on a Podman host that runs the image already', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      pulledIsRunning: true,
    }),
  });

  createStubBin(ctx.directoryPath, 'systemctl', { script: buildStubFailingSystemctl('disable') });
  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-docker-proxy.service'),
    'ExecStart=/usr/bin/docker run --name imp-docker-proxy imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'Job for imp-docker-proxy.service failed because the control process exited with error code.\n' +
      'upgrade: cannot stop imp-docker-proxy, whose unit stays for the next run; ' +
      'nothing restarted, the host still runs old\n',
  );

  expect(readFileSync(join(ctx.directoryPath, 'imp-docker-proxy.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/docker run --name imp-docker-proxy imp-host\n',
  );
});

test('it stops and disables the proxy before it restarts imp-host on a Podman host that still has the proxy unit', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-docker-proxy.service'),
    'ExecStart=/usr/bin/docker run --name imp-docker-proxy imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);

  expect(calls).toInclude(
    'systemctl disable -q --now imp-docker-proxy\nsystemctl daemon-reload\n' +
      'systemctl stop imp-host\n',
  );

  expect(existsSync(join(ctx.directoryPath, 'imp-docker-proxy.service'))).toBeFalse();
});

test('it refuses an env file that sets IMP_HOST_IMAGE empty before anything changes', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  writeFileSync(join(ctx.directoryPath, 'imp-host.env'), 'IMP_PORT=7070\nIMP_HOST_IMAGE=\n', {
    mode: 0o600,
  });

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: '',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const output = result.stdout.toString() + result.stderr.toString();
  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(1);
  expect(output).toInclude('imp-host.env sets IMP_HOST_IMAGE= empty');

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.env'), 'utf8')).toBe(
    'IMP_PORT=7070\nIMP_HOST_IMAGE=\n',
  );

  expect(calls.split('\n').filter((call) => call.startsWith('podman pull '))).toBeEmpty();
  expect(calls).not.toInclude('systemctl');
});

test('it refuses a host that runs the image already when its unit would run another', () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const release = `ghcr.io/zgeoff/imp-host:${z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version}`;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: `Environment=IMP_HOST_IMAGE=${release}\nExecStart=/usr/bin/podman run --name imp-host imp-host\n`,
      pulledIsRunning: true,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest\n',
    {
      mode: 0o600,
    },
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const output = result.stdout.toString() + result.stderr.toString();
  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(1);

  expect(output).toInclude(
    `imp-host.service would run ${release}, not ghcr.io/zgeoff/imp-host:next`,
  );

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.env'), 'utf8')).toBe(
    'IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest\n',
  );

  expect(calls).not.toInclude('systemctl');
});

test('it sleeps each awake imp before the restart', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      awakeImps: ['web', 'db'],
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toInclude('upgrade: web asleep\nupgrade: db asleep\n');

  expect(
    calls
      .split('\n')
      .filter((call) => /^(?:podman exec imp-host impz sleep|systemctl restart) /v.test(call)),
  ).toStrictEqual([
    'podman exec imp-host impz sleep web',
    'podman exec imp-host impz sleep db',
    'systemctl restart imp-host',
  ]);
});

test('it sleeps each awake imp with imp in a host image from before the CLI was impz, and asks again after the restart', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      awakeImps: ['web', 'db'],
      runningCLI: 'imp',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toInclude('upgrade: web asleep\nupgrade: db asleep\n');

  expect(
    calls.split('\n').filter((call) => /^(?:podman exec imp-host |systemctl restart )/v.test(call)),
  ).toStrictEqual([
    'podman exec imp-host impz --version',
    'podman exec imp-host imp ls --help',
    'podman exec imp-host imp ls --json',
    'podman exec imp-host imp sleep web',
    'podman exec imp-host imp sleep db',
    'podman exec imp-host imp db copy --json',
    'systemctl restart imp-host',
    'podman exec imp-host impz --version',
    'podman exec imp-host imp ls --help',
    'podman exec imp-host imp info --json',
    'podman exec imp-host imp ls',
  ]);
});

test('it copies the database once the imps sleep and before the restart, and tells what a rollback to the copy loses', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      awakeImps: ['web'],
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);

  expect(
    calls.split('\n').filter((call) => /impz sleep|impz system|^systemctl restart/v.test(call)),
  ).toStrictEqual([
    'podman exec imp-host impz sleep web',
    'podman exec imp-host impz system copy-database',
    'systemctl restart imp-host',
  ]);

  expect(result.stdout.toString()).toInclude(
    'upgrade: copied the database to /var/lib/imp/db-copies/imp-1.sqlite\n' +
      'upgrade: an older impd refuses a database that a newer one migrated, so a rollback puts this copy back. That loses every change to imps and access since. What was removed since stays removed, even where the copy still lists it\n' +
      'upgrade: the copy is no way back once an imp in it has moved to another host, and may be none after 7 days\n',
  );
});

test('it prints a rollback that works from any folder when the env file path is relative', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      awakeImps: [],
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    cwd: ctx.directoryPath,
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: 'imp-host.env',
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.stdout.toString()).toInclude(
    `then ${ctx.restoreCommand}, which puts the copy of the database back and starts imp-host.`,
  );
});

test.each([
  { copy: 'fails', databaseCopy: null, error: 'cannot copy the database' },
  {
    copy: 'has no receipt',
    databaseCopy: '{"path":"/unexpected/path","integrity":"ok"}',
    error: 'cannot record the upgrade copy for rollback',
  },
  {
    copy: 'is damaged',
    error: 'cannot copy the database',
    databaseCopy: '{"path":"/var/lib/imp/db-copies/imp-1.sqlite","integrity":"row 3 missing"}',
  },
])('it stops before anything restarts when the database copy $copy', (row) => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      databaseCopy: row.databaseCopy,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toInclude(`upgrade: ${row.error}; the host still runs old`);
  expect(calls).not.toInclude('systemctl');

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );
});

test('it upgrades with no database copy when IMP_SKIP_DB_COPY is 1', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      databaseCopy: null,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_SKIP_DB_COPY: '1',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(0);
  expect(calls).not.toInclude('copy-database');
  expect(calls).toInclude('systemctl restart imp-host\n');

  expect(result.stdout.toString()).toInclude(
    'upgrade: done. To roll back: podman tag old ghcr.io/zgeoff/imp-host:next, ' +
      'then systemctl restart imp-host, which works only if the upgrade migrated nothing: it made no copy of the database.\n',
  );
});

test('it refuses, before any imp sleeps, a host with open work that the image cannot finish', () => {
  const ctx = setupTest();

  const droppedWork = readFileSync(
    new URL('../services/daemon/src/impd/dropped-work.json', import.meta.url),
    'utf8',
  );

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      impList: JSON.stringify([
        { id: 'i_web', name: 'web', state: 'running' },
        { id: 'i_oak', name: 'oak', state: 'creating' },
        { id: 'i_elm', name: 'elm', state: 'creating' },
        { id: 'i_fir', name: 'fir', state: 'creating' },
      ]),
      operationList: JSON.stringify([
        {
          id: 'op_oak',
          kind: 'imp.create',
          impId: 'i_oak',
          endedAt: null,
          steps: [{ name: 'network' }, { name: 'disk' }, { name: 'boot' }],
        },
        {
          id: 'op_fir',
          kind: 'vm.fork-memory',
          impID: 'i_fir',
          endedAt: null,
          steps: [{ name: 'pause' }, { name: 'copy' }],
        },
        {
          id: 'op_elm',
          kind: 'imp.create',
          impId: 'i_elm',
          endedAt: null,
          steps: [{ name: 'disk' }, { name: 'boot' }, { name: 'finish' }],
        },
        {
          id: 'op_web',
          kind: 'imp.create',
          impId: 'i_web',
          endedAt: '2026-12-30T10:00:00.000Z',
          steps: [{ name: 'network' }, { name: 'disk' }, { name: 'boot' }],
        },
      ]),
      droppedWork,
    }),
  });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect({
    code: result.exitCode,
    stderr: result.stderr.toString(),
    changes: calls.split('\n').filter((call) => /systemctl|impz sleep|copy-database/v.test(call)),
    unit: readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8'),
  }).toStrictEqual({
    code: 1,
    stderr:
      'upgrade: this host has work that ghcr.io/zgeoff/imp-host:next cannot finish. Settle each of these and run again. Nothing changed, the host still runs old.\n' +
      'imp oak (i_oak) has the open imp.create op_oak: let it finish, or remove the imp when it is parked\n' +
      'imp fir (i_fir) has the open vm.fork-memory op_fir: let it finish, or remove the imp when it is parked\n',
    changes: [],
    unit: 'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  });
});

test('it refuses an upgrade while a move is open, names the move and changes nothing', async () => {
  const ctx = setupTest();
  const databasePath = join(ctx.directoryPath, 'imp.sqlite');

  // open for the whole run, as the running impd has it
  const db = createUnmigratedDatabase(databasePath);

  await runReleasedMigrations(db);

  await runSql(
    db,
    `INSERT INTO imps (id, name, project, state, kind, move_state, slot, ip, vcpus, memory_mib,
       created_at, last_active_at)
     VALUES ('i_web', 'web', 'shop', 'stopped', 'user', 'sending', 1, '10.66.0.2', 1, 256, 1, 1)`,
  );

  await runSql(
    db,
    `INSERT INTO move_send_tickets (id, secret_sha256, imp_id, imp_name, peer_issuer, set_name,
       phase, issued_at, expires_at)
     VALUES ('t_oak', 'hash', 'i_oak', 'oak', 'host:b', 'move/oak', 'open', 1, 2)`,
  );

  await runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by, stream_used_at, kind)
     VALUES ('t_fir', 'hash', 'fir', 1, 1, 2, 1, 'set')`,
  );

  const before = {
    imps: await runSql(db, 'SELECT * FROM imps'),
    sent: await runSql(db, 'SELECT * FROM move_send_tickets'),
    received: await runSql(db, 'SELECT * FROM move_tickets'),
  };

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      impList: JSON.stringify([{ id: 'i_elm', name: 'elm', state: 'running' }]),
      openMoves: {
        queryPath: new URL(
          '../services/daemon/src/platform/db/migrations/open-moves.sql',
          import.meta.url,
        ).pathname,
        databasePath,
      },
    }),
  });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  const after = {
    imps: await runSql(db, 'SELECT * FROM imps'),
    sent: await runSql(db, 'SELECT * FROM move_send_tickets'),
    received: await runSql(db, 'SELECT * FROM move_tickets'),
  };

  expect({
    code: result.exitCode,
    stderr: result.stderr.toString(),
    changes: calls.split('\n').filter((call) => /systemctl|impz sleep|copy-database/v.test(call)),
    unit: readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8'),
    otherFiles: readdirSync(ctx.directoryPath).filter((name) =>
      /^imp-.*\.(?:env|json|new)$/v.test(name),
    ),
    rows: after,
  }).toStrictEqual({
    code: 1,
    stderr:
      'upgrade: this host has work that ghcr.io/zgeoff/imp-host:next cannot finish. Settle each of these and run again. Nothing changed, the host still runs old.\n' +
      'imp shop/web (i_web) is moving to another host: wait until it has moved, or run impz move shop/web <host> --abort\n' +
      'ticket t_oak still offers imp oak (i_oak) to another host: wait up to a day for the offer to end\n' +
      'ticket t_fir waits for imp fir from another host: wait until it arrives or the ticket ends\n',
    changes: [],
    unit: 'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
    otherFiles: [],
    rows: before,
  });
});

test('it refuses an upgrade while impd lists an open move, one that another host took too', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      awakeImps: ['elm'],
      moveTickets: {
        status: 200,
        body: JSON.stringify({
          json: [
            {
              ticket: 't_web',
              side: 'source',
              peer: 'b',
              imp: { id: 'i_web', name: 'web', project: 'shop' },
              phase: 'offered',
            },
            {
              ticket: 't_oak',
              side: 'source',
              peer: 'b',
              imp: { id: 'i_oak', name: 'oak', project: null },
              phase: 'moved',
            },
            {
              ticket: 't_ash',
              side: 'target',
              peer: 'c',
              imp: { id: 'i_ash', name: 'ash', project: null },
              phase: 'fetching',
            },
          ],
        }),
      },
    }),
  });

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect({
    code: result.exitCode,
    stderr: result.stderr.toString(),
    changes: calls.split('\n').filter((call) => /systemctl|impz sleep|copy-database/v.test(call)),
  }).toStrictEqual({
    code: 1,
    stderr:
      'upgrade: this host has work that ghcr.io/zgeoff/imp-host:next cannot finish. Settle each of these and run again. Nothing changed, the host still runs old.\n' +
      'imp shop/web (i_web) is moving to b (ticket t_web): wait until it has moved, or run impz move shop/web <host> --abort\n' +
      'imp oak (i_oak) has moved to b, and its copy here is not gone yet (ticket t_oak): keep both hosts up until it is\n' +
      'imp ash (i_ash) is arriving from c (ticket t_ash): wait until it arrives or is removed\n',
    changes: [],
  });
});

test('it stops before any imp sleeps when impd fails to list its open moves', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      awakeImps: ['web'],
      moveTickets: { status: 500, body: '{"json":{"code":"INTERNAL_SERVER_ERROR"}}' },
    }),
  });

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect({
    code: result.exitCode,
    stderr: result.stderr.toString(),
    changes: calls.split('\n').filter((call) => /systemctl|impz sleep|copy-database/v.test(call)),
  }).toStrictEqual({
    code: 1,
    stderr: 'upgrade: cannot check for an open move; nothing changed, the host still runs old\n',
    changes: [],
  });
});

test('it leaves the check for open moves to the new impd when the old image has no sqlite3', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      openMoves: null,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    code: 0,
    stderr:
      'upgrade: old has no sqlite3 to look for an open move with; impd looks when it starts on ghcr.io/zgeoff/imp-host:next\n',
  });
});

test('it stops before any imp sleeps when it cannot read the query for open moves', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      awakeImps: ['web'],
      unreadableFile: 'open-moves.sql',
    }),
  });

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    changes: calls.split('\n').filter((call) => /systemctl|impz sleep|copy-database/v.test(call)),
  }).toStrictEqual({
    exitCode: 1,
    stdout: 'upgrade: pulling ghcr.io/zgeoff/imp-host:next\nupgrade: old -> new\n',
    stderr: 'upgrade: cannot check for an open move; nothing changed, the host still runs old\n',
    changes: [],
  });
});

test('it stops before any imp sleeps when it cannot look for sqlite3 in the old container', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      awakeImps: ['web'],
      failsShell: true,
    }),
  });

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    changes: calls.split('\n').filter((call) => /systemctl|impz sleep|copy-database/v.test(call)),
  }).toStrictEqual({
    exitCode: 1,
    stdout: 'upgrade: pulling ghcr.io/zgeoff/imp-host:next\nupgrade: old -> new\n',
    stderr: 'upgrade: cannot check for an open move; nothing changed, the host still runs old\n',
    changes: [],
  });
});

test('it stops before any imp sleeps when it cannot read which work the image dropped', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      awakeImps: ['web'],
      unreadableFile: 'dropped-work.json',
    }),
  });

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr:
      'upgrade: cannot check for work that ghcr.io/zgeoff/imp-host:next cannot finish; nothing changed, the host still runs old\n',
  });

  expect(calls).not.toMatch(/systemctl|impz sleep/v);
});

test('it stops before anything restarts when an imp does not sleep', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      awakeImps: ['web', 'db'],
      sleeplessImp: 'db',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toInclude(
    'upgrade: db did not sleep; the host still runs old\n',
  );

  expect(calls).not.toInclude('systemctl');

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );
});

test('it stops a Docker host before anything changes when an imp does not sleep', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubHostDocker({
      awakeImps: ['web', 'db'],
      sleeplessImp: 'db',
      hostNetwork: ['imp-host'],
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toInclude(
    'upgrade: db did not sleep; the host still runs old\n',
  );

  expect(calls).not.toInclude('systemctl');
  expect(calls).not.toInclude('docker rm');
  expect(calls).not.toInclude('network rm');
});

test('it fails the upgrade, with the rollback, when impd is not ready in time after the restart', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":false}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
      IMP_READY_TIMEOUT_S: '0',
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'upgrade: impd is not ready after 0 s; see: podman logs imp-host. ' +
      'To roll back: podman tag old ghcr.io/zgeoff/imp-host:next, then systemctl restart imp-host, ' +
      `and if the older impd refuses the database, ${ctx.restoreCommand}, which puts the copy back and starts imp-host.\n`,
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toInclude(
    'systemctl restart imp-host\n',
  );
});

test('it fails the move from Docker, with the rollback to Docker, when impd is not ready in time after the start', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubHostDocker({ hostNetwork: ['imp-host'] }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":false}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
      IMP_READY_TIMEOUT_S: '0',
    },
  });

  const unitBackup = join(
    ctx.directoryPath,
    readdirSync(ctx.directoryPath)
      .filter((file) => file.startsWith('imp-host.service.bak-'))
      .join(''),
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'upgrade: impd is not ready after 0 s; see: podman logs imp-host. ' +
      'To roll back to Docker: systemctl stop imp-host, then podman network rm imp-host, ' +
      `then mv ${unitBackup} ${join(ctx.directoryPath, 'imp-host.service')}, ` +
      'then systemctl daemon-reload, then systemctl start imp-host, ' +
      `and if the older impd refuses the database, ${ctx.restoreCommand}, which puts the copy back and starts imp-host.\n`,
  );
});

test('it fails the move from Docker, with the rollback to Docker, when the start of the new unit fails', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubHostDocker({ hostNetwork: ['imp-host'] }),
  });

  createStubBin(ctx.directoryPath, 'systemctl', { script: buildStubFailingSystemctl('start') });
  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const unitBackup = join(
    ctx.directoryPath,
    readdirSync(ctx.directoryPath)
      .filter((file) => file.startsWith('imp-host.service.bak-'))
      .join(''),
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'Job for imp-host.service failed because the control process exited with error code.\n' +
      'upgrade: imp-host did not start; see: journalctl -u imp-host. ' +
      'To roll back to Docker: systemctl stop imp-host, then podman network rm imp-host, ' +
      `then mv ${unitBackup} ${join(ctx.directoryPath, 'imp-host.service')}, ` +
      'then systemctl daemon-reload, then systemctl start imp-host, ' +
      `and if the older impd refuses the database, ${ctx.restoreCommand}, which puts the copy back and starts imp-host.\n`,
  );
});

test('it names the failed step, with the rollback to Docker, when the reload of the new unit fails after a Docker host stops', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', { script: buildStubHostDocker({}) });

  createStubBin(ctx.directoryPath, 'systemctl', {
    script: buildStubFailingSystemctl('daemon-reload'),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const unitBackup = join(
    ctx.directoryPath,
    readdirSync(ctx.directoryPath)
      .filter((file) => file.startsWith('imp-host.service.bak-'))
      .join(''),
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toEndWith(
    'upgrade: systemctl daemon-reload failed; imp-host is stopped; to roll back to Docker: ' +
      `systemctl stop imp-host, then mv ${unitBackup} ${join(ctx.directoryPath, 'imp-host.service')}, ` +
      'then systemctl daemon-reload, then systemctl start imp-host\n',
  );
});

test('it fails the upgrade, with the rollback, when the restart of a Podman host fails', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
    }),
  });

  createStubBin(ctx.directoryPath, 'systemctl', { script: buildStubFailingSystemctl('restart') });
  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'Job for imp-host.service failed because the control process exited with error code.\n' +
      'upgrade: imp-host did not start; see: journalctl -u imp-host. ' +
      'To roll back: podman tag old ghcr.io/zgeoff/imp-host:next, then systemctl restart imp-host, ' +
      `and if the older impd refuses the database, ${ctx.restoreCommand}, which puts the copy back and starts imp-host.\n`,
  );
});

test("it tags the old image as the env file's pin in the rollback to Docker, so the restored unit runs the old image", () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', { script: buildStubHostDocker({}) });
  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":false}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'Environment=IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:old\nExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'IMP_PORT=7070\nIMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:next\n',
    { mode: 0o600 },
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: '',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
      IMP_READY_TIMEOUT_S: '0',
    },
  });

  const unitBackup = join(
    ctx.directoryPath,
    readdirSync(ctx.directoryPath)
      .filter((file) => file.startsWith('imp-host.service.bak-'))
      .join(''),
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    'upgrade: impd is not ready after 0 s; see: podman logs imp-host. ' +
      'To roll back to Docker: systemctl stop imp-host, ' +
      `then mv ${unitBackup} ${join(ctx.directoryPath, 'imp-host.service')}, ` +
      'then systemctl daemon-reload, then docker tag old ghcr.io/zgeoff/imp-host:next, ' +
      'then systemctl start imp-host, ' +
      `and if the older impd refuses the database, ${ctx.restoreCommand}, which puts the copy back and starts imp-host.\n`,
  );
});

test("it tags the old image as the restored unit's own default in the rollback to Docker", () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', { script: buildStubHostDocker({}) });
  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":false}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'Environment=IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:old\nExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
      IMP_READY_TIMEOUT_S: '0',
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toInclude(
    'then systemctl daemon-reload, then docker tag old ghcr.io/zgeoff/imp-host:old, ' +
      'then systemctl start imp-host, ' +
      `and if the older impd refuses the database, ${ctx.restoreCommand}, which puts the copy back and starts imp-host.\n`,
  );
});

test('it stops before anything restarts when it cannot rewrite the env file', () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const version = z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: `ghcr.io/zgeoff/imp-host:${version}`,
      pulledLabel: 'no-docker',
      pulledUnit:
        `Environment=IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:${version}\n` +
        'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest\n',
    {
      mode: 0o600,
    },
  );

  // a dangling symlink where the rewrite writes the new file, which cp will not write through
  symlinkSync(
    join(ctx.directoryPath, 'missing', 'imp-host.env'),
    join(ctx.directoryPath, 'imp-host.env.new'),
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: '',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toInclude(
    `upgrade: cannot rewrite ${join(ctx.directoryPath, 'imp-host.env')}; nothing restarted, the host still runs old\n`,
  );

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.env'), 'utf8')).toBe(
    'IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest\n',
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).not.toInclude('systemctl');
});

test('it gives the rollback to Docker when it cannot rewrite the env file after a Docker host stops', () => {
  const ctx = setupTest();
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const version = z.object({ version: z.string() }).parse(JSON.parse(pkgText)).version;

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: `ghcr.io/zgeoff/imp-host:${version}`,
      pulledLabel: 'no-docker',
      pulledUnit:
        `Environment=IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:${version}\n` +
        'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      runsHost: false,
    }),
  });

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubHostDocker({ hostNetwork: ['imp-host'] }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.env'),
    'IMP_HOST_IMAGE=ghcr.io/zgeoff/imp-host:latest\n',
    {
      mode: 0o600,
    },
  );

  // a dangling symlink where the rewrite writes the new file, which cp will not write through
  symlinkSync(
    join(ctx.directoryPath, 'missing', 'imp-host.env'),
    join(ctx.directoryPath, 'imp-host.env.new'),
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: '',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toInclude(
    `upgrade: cannot rewrite ${join(ctx.directoryPath, 'imp-host.env')}; imp-host is stopped; to roll back to Docker: ` +
      'systemctl stop imp-host, then systemctl daemon-reload, ' +
      'then docker tag old ghcr.io/zgeoff/imp-host:latest, then systemctl start imp-host\n',
  );

  expect(readFileSync(join(ctx.directoryPath, 'imp-host.service'), 'utf8')).toBe(
    'ExecStart=/usr/bin/docker run --name imp-host imp-host\n',
  );
});

test('it warns, and still upgrades, when impz info fails', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      impInfo: null,
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(0);

  expect(result.stderr.toString()).toInclude(
    'upgrade: impz info failed; see the NOTE column below\n',
  );
});

test('it warns, and still upgrades, when it cannot read impz info', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      impInfo: 'not json',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(0);

  expect(result.stderr.toString()).toInclude(
    'upgrade: could not read impz info; see the NOTE column below\n',
  );
});

test('it says when impd does not count cold boots', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      impInfo: '{}',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(0);

  expect(result.stdout.toString()).toInclude(
    'upgrade: this impd does not count cold boots; see the NOTE column below\n',
  );
});

test('it reports the cold boots and the outdated parts that impd counts', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      impInfo: '{"bootStatus":{"coldBoots":3,"outdated":{"kernel":2,"agent":0,"rootfs":1}}}',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(0);

  expect(result.stdout.toString()).toInclude(
    'upgrade: 3 imps will boot cold; outdated: 2 kernel, 1 rootfs\n',
  );
});

test('it reports no outdated parts when impd counts none', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
      impInfo: '{"bootStatus":{"coldBoots":0,"outdated":{"kernel":0}}}',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  writeFileSync(
    join(ctx.directoryPath, 'imp-host.service'),
    'ExecStart=/usr/bin/podman run --cap-drop ALL imp-host\n',
  );

  const result = Bun.spawnSync(['bash', new URL('upgrade.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: join(ctx.directoryPath, 'imp-host.env'),
      IMP_HOST_UNIT_FILE: join(ctx.directoryPath, 'imp-host.service'),
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toInclude('upgrade: 0 imps will boot cold; outdated: none\n');
});

test('it records the upgrade copy on the ZFS dataset between stop and restart', () => {
  const ctx = setupTest();
  const mounts = join(ctx.directoryPath, 'mounts');

  mkdirSync(mounts);
  createStubZfsMount(ctx.directoryPath, { dataset: 'tank/imp', directoryPath: ctx.directoryPath });

  createStubBin(ctx.directoryPath, 'podman', {
    script: buildStubHostPodman({
      image: 'ghcr.io/zgeoff/imp-host:next',
      pulledLabel: 'no-docker',
      pulledUnit: 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n',
    }),
  });

  createStubBin(ctx.directoryPath, 'curl', { script: `#!/bin/bash\necho '{"ready":true}'` });

  const unit = join(ctx.directoryPath, 'imp-host.service');
  const settings = join(ctx.directoryPath, 'imp-host.env');

  writeFileSync(unit, 'ExecStart=/usr/bin/podman run --name imp-host imp-host\n');
  writeFileSync(settings, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');

  const result = Bun.spawnSync(['bash', join(import.meta.dir, 'upgrade.sh')], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      TMPDIR: mounts,
      IMP_HOST_IMAGE: 'ghcr.io/zgeoff/imp-host:next',
      IMP_HOST_ENV_FILE: settings,
      IMP_HOST_UNIT_FILE: unit,
      IMP_DOCKER_PROXY_UNIT_FILE: join(ctx.directoryPath, 'imp-docker-proxy.service'),
      IMP_HOST_SECCOMP_FILE: join(ctx.directoryPath, 'imp-host.seccomp.json'),
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath))
    .split('\n')
    .filter((call) =>
      /^(?:systemctl stop|systemctl restart|mount |umount |podman run --rm -i )/v.test(call),
    );

  expect({
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    mounts: readdirSync(mounts),
    calls,
  }).toStrictEqual({
    exitCode: 0,
    stderr: '',
    mounts: [],
    calls: [
      'systemctl stop imp-host',
      expect.toStartWith('mount -t zfs tank/imp '),
      expect.toInclude(`-v ${mounts}/`),
      expect.toStartWith('umount '),
      'systemctl restart imp-host',
    ],
  });
});
