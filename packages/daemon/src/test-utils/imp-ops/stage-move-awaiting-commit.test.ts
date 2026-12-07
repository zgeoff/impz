import { expect, test } from 'bun:test';
import { readImpByName } from '../../platform/db/list-imps';
import { setupMoveHosts } from './create-move-hosts';
import { makeStubDroppedCommit } from './make-stub-dropped-commit';
import { stageMoveAwaitingCommit } from './stage-move-awaiting-commit';

test('#stageMoveAwaitingCommit leaves the target with a staged copy and the ticket that commits it', async () => {
  const hosts = await setupMoveHosts({ hook: makeStubDroppedCommit() });
  const staged = await stageMoveAwaitingCommit(hosts);
  const onTarget = await readImpByName(hosts.target.db, 'dev');

  expect(staged.ticket).toMatch(/^[^.]+\.[^.]+$/u);
  expect(onTarget).toMatchObject({ id: staged.impId, moveState: 'receiving' });
});
