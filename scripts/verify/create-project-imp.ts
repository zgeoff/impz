import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import type { Endpoints } from '@wringer/core';
import { IMAGE_NAME } from './constants.ts';
import { createRunClient } from './create-run-client.ts';

// Creates the imp from the run's `tiny` image in a project with one label, as an operator with the
// root token.
interface ProjectImpInput {
  readonly name: string;
  readonly project: string;
  readonly label: string;
}

export async function createProjectImp(
  endpoints: Endpoints,
  imp: ProjectImpInput,
): Promise<{ readonly name: string; readonly state: string }> {
  const [key = '', value = ''] = imp.label.split('=');

  const client = await createRunClient(endpoints);

  const created = await createReadyImp(client, {
    name: imp.name,
    project: imp.project,
    labels: { [key]: value },
    image: IMAGE_NAME,
  });

  return { name: created.name, state: created.state };
}
