import { expect, onTestFinished, test } from 'bun:test';
import { X509Certificate } from 'node:crypto';
import { readInContainer, readWakeMs } from '@impz/e2e-harness/build-container-curl-argv';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import {
  instance,
  readImpdLogSince,
  readImpdLoggedMs,
  runDevScript,
  runInContainer,
} from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { assertState, createInstanceClient, runImp } from '@impz/e2e-harness/run-imp';
import {
  PEBBLE_DOMAIN,
  PUBLIC_HTTPS_PORT,
  buildPebbleEnv,
  probePebbleRunning,
  writePebbleRoot,
} from '@impz/e2e-harness/start-pebble';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { writeMetric } from '@impz/e2e-harness/write-metric';
import * as z from 'zod';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('https'), stack, client };
}

test.skipIf(!probePebbleRunning())(
  'it gets a wildcard certificate from Pebble, serves and wakes imps at https://<name>.<domain>, and redirects plain http there',
  async () => {
    const ctx = await setupTest();

    const name = `${ctx.prefix}a`;
    const host = `${name}.${PEBBLE_DOMAIN}`;

    // Pebble forgets every account on each start.
    await runInContainer([
      'rm',
      '-f',
      '/var/lib/imp/tls/certificate.pem',
      '/var/lib/imp/tls/attempts.json',
      '/var/lib/imp/tls/account.json',
    ]);

    // In-test, not suite settings: impd must start with the files above gone.
    await runDevScript('reboot', instance, buildPebbleEnv());

    ctx.stack.defer(() => runDevScript('reboot'));

    await writePebbleRoot();

    const health = await waitFor(
      `https://${PEBBLE_DOMAIN}/health`,
      async () => {
        const response = await readInContainer(`https://${PEBBLE_DOMAIN}/health`);

        if (response.status !== 200) {
          throw new Error(`status ${String(response.status)}`);
        }

        return response;
      },
      { timeoutMs: 120_000, intervalMs: 1000 },
    );

    const issueMs = await readImpdLoggedMs(`got a certificate for ${PEBBLE_DOMAIN}`);

    writeMetric('https_issue_ms', issueMs);

    // The key in the same file never leaves this process.
    const pem = await runInContainer(['cat', '/var/lib/imp/tls/certificate.pem']);
    const mode = await runInContainer(['stat', '-c', '%a', '/var/lib/imp/tls/certificate.pem']);

    const leafPem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/v.exec(
      pem.stdout,
    );

    const leaf = new X509Certificate(leafPem?.[0] ?? '');

    expect(health.body).toContain('"status":"ok"');
    expect(leaf.subjectAltName).toContain(`DNS:${PEBBLE_DOMAIN}`);
    expect(leaf.subjectAltName).toContain(`DNS:*.${PEBBLE_DOMAIN}`);
    expect(mode.stdout.trim()).toBe('600');

    await runImp(
      'create',
      name,
      '--image',
      resolveImageName('e2e-tiny'),
      '--memory',
      '512',
      '--human',
    );

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

    await waitForExec(name);
    await holdImp(name);

    const urls = await runImp('url', name, '--human');

    const served = await waitFor(`https://${host}/`, async () => {
      const response = await readInContainer(`https://${host}/`);

      if (response.status !== 200) {
        throw new Error(`status ${String(response.status)}`);
      }

      return response;
    });

    expect(urls.split('\n')[0]).toBe(`https://${host}`);
    expect(served.body).toBe('e2e-tiny-ok');

    await runImp('hold', name, '0', '--human');
    await runImp('sleep', name, '--human');
    await waitFor(`${name} to sleep`, () => assertState(name, 'sleeping'));

    const wokenHttps = await readInContainer(`https://${host}/`);

    const httpsWakeMs = readWakeMs(wokenHttps.headers);

    await runImp('sleep', name, '--human');
    await waitFor(`${name} to sleep again`, () => assertState(name, 'sleeping'));

    const wokenHttp = await readInContainer(`http://${name}.imp.localhost:7080/`);

    const httpWakeMs = readWakeMs(wokenHttp.headers);

    writeMetric('https_wake_ms', { impd: httpsWakeMs, client: wokenHttps.totalMs });
    writeMetric('http_wake_ms', { impd: httpWakeMs, client: wokenHttp.totalMs });

    expect(wokenHttps.body).toBe('e2e-tiny-ok');
    expect(httpsWakeMs).toBeGreaterThan(0);
    expect(wokenHttp.body).toBe('e2e-tiny-ok');
    expect(httpWakeMs).toBeGreaterThan(0);

    // Only one label names an imp, and the certificate does not cover a.<host>
    // either, so the Host header carries it.
    const nested = await readInContainer(`https://${host}/`, { host: `a.${host}` });
    const redirect = await readInContainer(`http://${host}/path?q=1`);

    expect(nested.status).toBe(404);
    expect(redirect.status).toBe(308);
    expect(redirect.headers.toLowerCase()).toContain(`location: https://${host}/path?q=1`);
  },
);

test.skipIf(!probePebbleRunning())(
  'it serves a public imp on the public listener behind its token, wakes it only with the token, and no other imp there',
  async () => {
    const ctx = await setupTest();

    const name = `${ctx.prefix}p`;
    const publicUrl = `https://${name}.${PEBBLE_DOMAIN}:${String(PUBLIC_HTTPS_PORT)}/`;

    await runInContainer([
      'rm',
      '-f',
      '/var/lib/imp/tls/certificate.pem',
      '/var/lib/imp/tls/attempts.json',
      '/var/lib/imp/tls/account.json',
    ]);

    // In-test, not suite settings: impd must start with the files above gone.
    await runDevScript('reboot', instance, buildPebbleEnv());

    ctx.stack.defer(() => runDevScript('reboot'));

    await writePebbleRoot();

    await waitFor(
      'the certificate',
      async () => {
        const response = await readInContainer(`https://${PEBBLE_DOMAIN}/health`);

        if (response.status !== 200) {
          throw new Error(`status ${String(response.status)}`);
        }
      },
      { timeoutMs: 120_000, intervalMs: 1000 },
    );

    await runImp(
      'create',
      name,
      '--image',
      resolveImageName('e2e-tiny'),
      '--memory',
      '512',
      '--human',
    );

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

    await waitForExec(name);

    const hidden = await readInContainer(publicUrl);
    const apex = await readInContainer(publicUrl, { host: PEBBLE_DOMAIN });

    expect(hidden.status).toBe(404);
    expect(apex.status).toBe(404);

    const exposeStarted = new Date();

    const exposedJson = await runImp('expose', name, '--auth', 'token');

    const exposed = z
      .object({ url: z.string(), auth: z.string(), credential: z.string() })
      .parse(JSON.parse(exposedJson));

    expect(exposed).toMatchObject({ url: `https://${name}.${PEBBLE_DOMAIN}`, auth: 'token' });

    await waitFor('the public record', async () => {
      const log = await readImpdLogSince(exposeStarted);

      if (!log.includes(`${name}.${PEBBLE_DOMAIN} points at 203.0.113.7 (public)`)) {
        throw new Error('no public record logged yet');
      }
    });

    await runImp('sleep', name, '--human');
    await waitFor(`${name} to sleep`, () => assertState(name, 'sleeping'));

    const refused = await readInContainer(publicUrl);

    expect(refused.status).toBe(401);

    await assertState(name, 'sleeping');

    const served = await readInContainer(publicUrl, {
      authorization: `Bearer ${exposed.credential}`,
    });

    const ls = await runImp('list', '--human');

    expect(served).toMatchObject({ status: 200, body: 'e2e-tiny-ok' });
    expect(ls).toContain('public (token)');

    const unexposeStarted = new Date();

    await runImp('unexpose', name, '--human');

    const after = await readInContainer(publicUrl, {
      authorization: `Bearer ${exposed.credential}`,
    });

    expect(after.status).toBe(404);

    await waitFor('the public record to go', async () => {
      const log = await readImpdLogSince(unexposeStarted);

      if (!log.includes(`removed ${name}.${PEBBLE_DOMAIN} (no longer public)`)) {
        throw new Error('no removal logged yet');
      }
    });
  },
);
