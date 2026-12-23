<div align="center">
  <h1>@impz/testing</h1>

  <p>
    <a href="https://www.npmjs.com/package/@impz/testing"><img src="https://img.shields.io/npm/v/@impz/testing" alt="npm version"></a>
    <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  </p>

  <p>
    <a href="../../docs/README.md">Documentation</a>
  </p>
</div>

**@impz/testing** runs impd, the imp host daemon, in your Bun test process with stand-ins for VMs
and host services so you can test calls to impd without a KVM host.

## Install

Use Bun 1.5.0 or later and run the test daemon on Linux. Bun installs the matching version of
`@impz/client` with the package.

```sh
bun add --dev @impz/testing
```

## Usage

### Create an imp

Save this as `imp.test.ts` and run it with `bun test imp.test.ts`.

```ts
import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp, startTestImpd } from '@impz/testing';

test('it creates an imp from a test image', async () => {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  await impd.seedImage('alpine');
  await createReadyImp(impd.client, { name: 'worker', image: 'alpine' });

  const imp = await impd.client.imps.get({ name: 'worker' });

  expect(imp.name).toBe('worker');
});
```

Register `impd.stop` with `onTestFinished` to stop impd and remove its temporary data even if the
test fails. For more examples, see the [testing guide](../../docs/guides/testing.md).

## Features

- **[Daemon tests](../../docs/guides/testing.md#control-the-test-daemon):** Test the impd API and
  imp lifecycle in a Bun process.
- **[Commands](../../docs/guides/testing.md#run-commands):** Answer the commands your client runs in
  an imp with a handler.
- **[Image adds](../../docs/guides/testing.md#add-images):** Add an image from a stubbed reference,
  with no registry.
- **[Fault injection](../../docs/guides/testing.md#inject-faults):** Test how your client handles
  failed requests and broken connections.
- **[Test identity tokens](../../docs/guides/testing.md#sign-an-identity-token):** Test your
  verifier without starting impd.
- **[Servers in an imp](../../docs/guides/testing.md#play-a-server-in-the-imp):** Use a handler to
  answer the connections your client opens to an imp.
- **[Reverse forwards](../../docs/guides/testing.md#connect-to-a-reverse-forward):** Connect to a
  forward from a stand-in guest, by port or by Unix socket.

## Configuration

Pass daemon settings to `startTestImpd` in `env`. See
[how to configure the test daemon](../../docs/guides/testing.md#configuration).

## Documentation

See the [impz docs](../../docs/README.md) and the
[architecture overview](../../docs/architecture/overview.md).
