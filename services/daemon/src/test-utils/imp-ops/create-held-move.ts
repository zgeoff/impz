import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { createMoveHosts, createUbuntuImage } from './create-move-hosts';

// Two hosts with a move of the stopped imp `name` that stays open: the target has every file and
// asks for the imp, and the source never answers.
export async function createHeldMove(stack: Readonly<AsyncDisposableStack>, name: string) {
  const asked = Promise.withResolvers<void>();

  const hosts = await createMoveHosts(stack, {
    targetHook: (request, forward) => {
      if (new URL(request.url).pathname === '/move/accept') {
        asked.resolve();

        return new Promise<Response>(() => {});
      }

      return forward(request);
    },
  });

  await createUbuntuImage(hosts.source);
  await createReadyImp(hosts.source.client, { name, image: 'ubuntu' });

  await hosts.source.client.imps.stop({ name });

  const sent = await hosts.source.client.moves.send({ name, to: 'target' });

  await asked.promise;

  return { ...hosts, ticket: sent.ticket };
}
