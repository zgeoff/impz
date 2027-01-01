import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { instance, runChecked, runDevScript } from '@impz/e2e-harness/instance';
import { probeTailscaleE2EKey } from '@impz/e2e-harness/read-tailscale-e2e-auth-key';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  assertState,
  createInstanceClient,
  readImpUrls,
  readInfo,
  runImp,
  runShellInImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix, readSuiteSettings } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import {
  isTailnetReady,
  readHarnessMemberStatus,
  readMemberBody,
  readTailnetMember,
  waitForTailnetIp,
} from '@impz/e2e-harness/wait-for-tailnet-ip';
import { parseServeStatus } from '../src/features/tailnet-names/read-serve-ports';

// One stack for every release, so the reboot back to the suite's settings
// runs once the imp is gone.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('tailnet-names'), stack, client };
}

// collection-time gate: Bun's skipIf takes a boolean and has no in-body skip
const memberStatus = await readHarnessMemberStatus({ runChecked });

// Per-imp names need Tailscale itself, so the suite runs only on the test
// tailnet that IMP_E2E_TAILNET_NAMES=1 joins.
const tailnetNamesMissing =
  !isTailnetReady(memberStatus, probeTailscaleE2EKey()) ||
  process.env['IMP_E2E_TAILNET_NAMES'] !== '1';

test.skipIf(tailnetNamesMissing)(
  'it answers at its own tailnet name, which wakes it and goes with it',
  async () => {
    const ctx = await setupTest();

    const named = `${ctx.prefix}n`;
    const member = readTailnetMember();

    // The suite's settings both ways, so the journeys after this one still run on
    // them.
    const settings = readSuiteSettings('tailnet-names', instance);

    ctx.stack.defer(() => runDevScript('reboot', instance, { ...settings }));

    // A prefix of its own, so no device or real service shares the name.
    await runDevScript('reboot', instance, {
      ...settings,
      IMP_TAILNET_NAMES: '1',
      IMP_TAILNET_NAME_PREFIX: 'e2e-',
    });

    await waitForTailnetIp();

    await runImp(
      'create',
      named,
      '--image',
      resolveImageName('e2e-tiny'),
      '--memory',
      '512',
      '--human',
    );

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, named));

    await waitForExec(named);

    const live = await waitFor(
      `${named}'s tailnet name`,
      async () => {
        const urls = await readImpUrls(named);

        if (urls.service === null) {
          throw new Error(`${named} has no tailnet name yet`);
        }

        return urls.service;
      },
      { timeoutMs: 120_000 },
    );

    const plain = live.replace(/^https:/v, 'http:');

    // The first HTTPS request waits for the name's certificate.
    const byHttp = await waitFor(`${plain} over the tailnet`, () => readMemberBody(member, plain), {
      timeoutMs: 120_000,
    });

    const byHttps = await waitFor(`${live} over the tailnet`, () => readMemberBody(member, live), {
      timeoutMs: 120_000,
    });

    expect(live).toStartWith(`https://e2e-${named}.`);
    expect(byHttp).toBe('e2e-tiny-ok');
    expect(byHttps).toBe('e2e-tiny-ok');

    // busybox httpd runs a script under cgi-bin and gives it the request's Host as HTTP_HOST
    await runShellInImp(
      named,
      String.raw`mkdir -p /srv/www/cgi-bin && printf '#!/bin/sh\necho Content-Type: text/plain\necho\necho "$HTTP_HOST"\n' > /srv/www/cgi-bin/host && chmod +x /srv/www/cgi-bin/host`,
    );

    const guestHost = await readMemberBody(member, `${live}/cgi-bin/host`);

    const status = await runChecked([
      'docker',
      'exec',
      instance.container,
      'tailscale',
      'serve',
      'status',
      '--json',
    ]);

    const served = parseServeStatus(status).services.get(`svc:e2e-${named}`);

    expect(guestHost).toBe(new URL(live).host);
    expect(served).toBeArrayOfSize(2);

    expect(served).toSatisfyAll((entry: string) =>
      /^(?:80|443) unix:\/.+\/tailnet-names\/sockets\/[0-9a-f]{32}\.sock$/v.test(entry),
    );

    await runImp('sleep', named, '--human');
    await waitFor(`${named} to sleep`, () => assertState(named, 'sleeping'));

    const woken = await readMemberBody(member, live);

    expect(woken).toBe('e2e-tiny-ok');

    await runImp('remove', named, '--human');

    const names = await waitFor(`${named}'s name to go`, async () => {
      const info = await readInfo();

      if (info.tailnetNames?.live !== 0) {
        throw new Error(`live names: ${JSON.stringify(info.tailnetNames)}`);
      }

      return info.tailnetNames;
    });

    expect(names).toStrictEqual({ live: 0, failed: [] });
  },
);
