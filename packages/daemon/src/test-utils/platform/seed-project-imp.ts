import { faker } from '@faker-js/faker';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import type { SeedDeps } from './types';

const FIRST_SLOT = 4000;

interface ProjectImpInput {
  readonly name: string;

  // left out, the imp has no project
  readonly project?: string;

  // a network the imp joins, which must exist
  readonly network?: string;
}

// An imp in a project, or with none, which shares its name with the imp of that name that has no project. It
// takes a slot and an address far from those that the API gives the imps it creates, and each
// seeded imp takes the next ones.
export async function seedProjectImp(
  deps: SeedDeps,
  input: Readonly<ProjectImpInput>,
): Promise<ImpRecord> {
  // a name that the API shows, which never starts with a digit
  const image = await createImage(
    deps.db,
    buildMockNewImage({ name: faker.string.alpha({ length: 12, casing: 'lower' }) }),
  );

  const networks =
    input.network === undefined
      ? []
      : await deps.db
          .selectFrom('networks')
          .select('id')
          .where('name', '=', input.network)
          .execute();

  const seeded = await deps.db
    .selectFrom('imps')
    .select('id')
    .where('slot', '>=', FIRST_SLOT)
    .execute();

  return createImp(
    deps.db,
    buildMockNewImp({
      name: input.name,
      project: input.project ?? null,
      imageName: image.name,
      imageArtifactId: image.id,
      slot: FIRST_SLOT + seeded.length,
      ip: `10.66.250.${String(2 + seeded.length)}`,
      networkIds: networks.map((network) => network.id),
    }),
  );
}
