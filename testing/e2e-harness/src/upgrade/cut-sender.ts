import { join } from 'node:path';
import * as z from 'zod';
import { createInstance, runChecked, runCommand } from '../instance';
import { createInstanceClient } from '../run-imp';
import { waitFor } from '../wait-for';
import { writeHostTrust } from '../write-host-trust';

const network = z
  .string()
  .regex(/^upgrade\.[a-zA-Z0-9]{8}$/u)
  .parse(process.env['UPGRADE_NETWORK']);

const root = z
  .string()
  .regex(/^\/var\/tmp\/upgrade\.[a-zA-Z0-9]{8}$/u)
  .parse(process.env['UPGRADE_ROOT']);

function createHost(suffix: string, ip: string) {
  const container = `${network}-${suffix}`;

  return createInstance({ network, container, ip, dataDir: join(root, container) });
}

async function main(): Promise<void> {
  const sender = createHost('a', '10.100.0.10');
  const receiver = createHost('b', '10.100.0.11');

  const source = await createInstanceClient(sender);
  const target = await createInstanceClient(receiver);
  const targetKey = await target.hosts.readKey();
  const sourceKey = await source.hosts.readKey();

  await writeHostTrust(source, 'b', targetKey.key, receiver.apiUrl);
  await writeHostTrust(target, 'a', sourceKey.key, sender.apiUrl);

  const name = 'halted';
  let cutting = false;

  const sendImp = async (): Promise<void> => {
    try {
      await source.moves.send({ name, to: 'b' });
    } catch (error) {
      if (cutting) {
        return;
      }

      throw error;
    }

    throw new Error('The move finished before the interruption');
  };

  const moving = sendImp();

  await Promise.race([
    moving,
    waitFor(
      'the old sender to issue a ticket',
      async () => {
        const status = await source.moves.status({ name });

        if (status.set?.outcome !== null) {
          throw new Error('No open ticket');
        }
      },
      { intervalMs: 50, timeoutMs: 30_000 },
    ),
  ]);

  await runChecked(['docker', 'pause', receiver.container]);
  await runChecked(['docker', 'exec', sender.container, 'touch', '/tmp/hold-boot']);

  const creating = runCommand(['docker', 'exec', sender.container, 'impz', 'create', 'pending']);

  await Promise.race([
    moving,
    waitFor(
      'the jailer to start during create',
      () => runChecked(['docker', 'exec', sender.container, 'test', '-f', '/tmp/boot-entered']),
      { intervalMs: 50, timeoutMs: 30_000 },
    ),
  ]);

  cutting = true;

  await runChecked(['docker', 'kill', sender.container]);

  await Promise.all([creating, moving]);
}

await main();
