import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import type { SeedDeps } from './types';

interface ProjectImpInput {
  readonly name: string;
  readonly project: string;

  // a network the imp joins, which must exist
  readonly network?: string;
}

// An imp in a project, which shares its name with the imp of that name that has no project. It
// takes a slot and an address far from those that the API gives the imps it creates.
export async function seedProjectImp(
  deps: SeedDeps,
  input: Readonly<ProjectImpInput>,
): Promise<ImpRecord> {
  const image = await createImage(deps.db, buildMockNewImage());

  const networks =
    input.network === undefined
      ? []
      : await deps.db
          .selectFrom('networks')
          .select('id')
          .where('name', '=', input.network)
          .execute();

  return createImp(
    deps.db,
    buildMockNewImp({
      name: input.name,
      project: input.project,
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 4000,
      ip: '10.66.250.2',
      networkIds: networks.map((network) => network.id),
    }),
  );
}
