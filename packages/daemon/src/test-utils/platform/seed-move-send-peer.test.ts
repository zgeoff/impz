import { expect, test } from 'bun:test';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { readMoveSend, writeMoveSend } from '../../platform/db/read-move-send';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from './create-test-database';
import { seedMoveSendPeer } from './seed-move-send-peer';

test('it sets the peer and the ticket of the move send', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await writeMoveSend(ctx.db, {
    imp_id: imp.id,
    created_at: 0,
    total_bytes: 1,
    error: null,
    peer_url: null,
    receipt: null,
    ticket: null,
  });

  await seedMoveSendPeer(ctx, imp.id, {
    peerUrl: 'http://127.0.0.1:1',
    ticket: 'ticket',
    issuer: `host:${'c'.repeat(32)}`,
  });

  const send = await readMoveSend(ctx.db, imp.id);

  expect(send).toMatchObject({
    peer_url: 'http://127.0.0.1:1',
    ticket: 'ticket',
    peer_issuer: `host:${'c'.repeat(32)}`,
  });
});
