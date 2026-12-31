import { join } from 'node:path';
import * as z from 'zod';
import { createInstance, runChecked } from '../instance';
import { createInstanceClient } from '../run-imp';
import { sendHostRpc } from '../send-host-rpc';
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

// a move that the release has under way
const ReleaseStatusSchema = z.object({ set: z.object({ outcome: z.null() }) });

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
        // the release takes the name of an imp here, which this checkout's client no longer sends
        const answer = await sendHostRpc(sender, 'moves/status', { name });

        if (!ReleaseStatusSchema.safeParse(answer.body).success) {
          throw new Error('No open ticket');
        }
      },
      { intervalMs: 50, timeoutMs: 30_000 },
    ),
  ]);

  await runChecked(['docker', 'pause', receiver.container]);

  cutting = true;

  await runChecked(['docker', 'kill', sender.container]);
  await moving;
}

await main();
