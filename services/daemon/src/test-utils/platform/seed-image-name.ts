import type { SeedDeps } from './types';

interface ImageNameInput {
  readonly to: string;
  readonly from?: string;
}

// An image under a name that the code never gives it, so a restore meets a name that is taken.
export async function seedImageName(
  deps: SeedDeps,
  input: Readonly<ImageNameInput>,
): Promise<void> {
  const names = deps.db.updateTable('image_names').set({ name: input.to });

  const holds = deps.db
    .updateTable('file_holds')
    .set({ label: input.to })
    .where('holder', '=', 'images');

  if (input.from === undefined) {
    await names.execute();
    await holds.execute();

    return;
  }

  await names.where('name', '=', input.from).execute();
  await holds.where('label', '=', input.from).execute();
}
