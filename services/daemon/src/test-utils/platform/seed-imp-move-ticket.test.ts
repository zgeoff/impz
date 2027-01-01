import { expect, test } from 'bun:test';
import { createImp, readImpById } from '../../platform/db/list-imps';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from './create-test-database';
import { seedImpMoveTicket } from './seed-imp-move-ticket';

test('it hands a receiving imp to the ticket given', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, moveState: 'receiving' }),
  );

  await seedImpMoveTicket(ctx, imp.id, 'the-other-ticket');

  const seeded = await readImpById(ctx.db, imp.id);

  expect(seeded?.moveTicketId).toBe('the-other-ticket');
});

test('it leaves an imp that is not receiving on no ticket', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpMoveTicket(ctx, imp.id, 'the-other-ticket');

  const seeded = await readImpById(ctx.db, imp.id);

  expect(seeded?.moveTicketId).toBeNull();
});
