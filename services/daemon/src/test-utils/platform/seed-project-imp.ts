import { faker } from '@faker-js/faker';
import invariant from 'tiny-invariant';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { createImage } from '../../services/images/storage/create-image';
import type { ImageRecord } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { seedNetworkPolicy } from '../network/seed-network-policy';
import { createImp } from './create-imp';
import type { SeedDeps } from './types';

const FIRST_SLOT = 4000;

interface BootedImpInput {
  readonly name: string;
  readonly image: ImageRecord;
  readonly project: string | null;
}

// A test impd, which boots an imp it creates
interface BootDeps {
  readonly impd: {
    readonly imps: {
      readonly createImp: (input: BootedImpInput) => Promise<{ readonly id: string }>;
    };
  };
  readonly createTestImage: (name: string) => Promise<ImageRecord>;
}

interface ProjectImpInput {
  readonly name: string;

  // left out, the imp has no project
  readonly project?: string;

  // a network the imp joins, made when the host lacks it
  readonly network?: string;

  // set, impd creates and boots the imp, so it can sleep or fork; left out, the imp is a row that
  // stays creating
  readonly isRunning?: boolean;
}

// An imp in a project, or with none, which shares its name with the imp of that name that has no
// project. A row takes a slot and an address far from those that the API gives the imps it creates,
// and each seeded row takes the next ones.
export async function seedProjectImp(
  deps: SeedDeps & Partial<BootDeps>,
  input: Readonly<ProjectImpInput>,
): Promise<ImpRecord> {
  // a name that the API shows, which never starts with a digit
  const imageName = faker.string.alpha({ length: 12, casing: 'lower' });

  if (input.isRunning === true) {
    invariant(input.network === undefined, 'a running seeded imp joins no network');
    invariant(deps.impd !== undefined && deps.createTestImage !== undefined, 'no impd to boot');

    const image = await deps.createTestImage(imageName);

    const made = await deps.impd.imps.createImp({
      name: input.name,
      image,
      project: input.project ?? null,
    });

    const record = await readImpById(deps.db, made.id);

    invariant(record !== undefined, 'the created imp has no row');

    return record;
  }

  const image = await createImage(deps.db, buildMockNewImage({ name: imageName }));

  const seeded = await deps.db
    .selectFrom('imps')
    .select('id')
    .where('slot', '>=', FIRST_SLOT)
    .execute();

  const row = await createImp(
    deps.db,
    buildMockNewImp({
      name: input.name,
      project: input.project ?? null,
      imageName: image.name,
      imageArtifactId: image.id,
      slot: FIRST_SLOT + seeded.length,
      ip: `10.66.250.${String(2 + seeded.length)}`,
    }),
  );

  await seedNetworkPolicy(deps.db, row.id, {
    networks: input.network === undefined ? [] : [input.network],
  });

  return row;
}
