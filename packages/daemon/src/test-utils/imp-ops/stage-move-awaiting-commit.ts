import invariant from 'tiny-invariant';
import { readImpByName } from '../../platform/db/list-imps';
import { readMoveSend } from '../../platform/db/read-move-send';
import { createUbuntuImage } from './create-move-hosts';
import type { createMoveHosts } from './create-move-hosts';

type MoveHosts = Awaited<ReturnType<typeof createMoveHosts>>;

interface StagedMove {
  // the ticket the source sent with, as `id.secret`
  readonly ticket: string;

  // the staged copy's ID on the target
  readonly impId: string;
}

// Moves the stopped imp `dev` until the target holds its whole copy and the commit is the one
// step left. The hosts' hook must drop the commit, as `makeStubDroppedCommit` does.
export async function stageMoveAwaitingCommit(hosts: Readonly<MoveHosts>): Promise<StagedMove> {
  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  const created = await hosts.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await hosts.sourceApp.client.imps.stop({ name: 'dev' });
  await hosts.runMove('dev');

  const send = await readMoveSend(hosts.source.db, created.id);
  const staged = await readImpByName(hosts.target.db, 'dev');

  invariant(
    send?.ticket !== undefined && send.ticket !== null,
    'the source kept the ticket of the move',
  );

  invariant(staged !== undefined, 'the target holds the staged copy');

  return { ticket: send.ticket, impId: staged.id };
}
