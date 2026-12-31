import { openSessionSocket, requireOutput } from './open-session-socket';
import type { SessionOutput } from './open-session-socket';
import { parseWholeNumber } from './parse-whole-number';
import { runInImp } from './run-imp';
import { runImpdScript } from './run-impd-script';
import { waitFor } from './wait-for';

export function parseTemplateKeys(listing: string): string[] {
  return listing
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

// A boot template is a `boot-template` artifact under a `boot` tag named by its key, so impd's
// own modules list the templates and their memory sizes, and take a tag off.
export function buildTemplateScript(memoryMib: number, action: 'read' | 'remove'): string {
  return [
    "const { readBootTemplates } = await load('vm/storage/artifacts/read-boot-templates');",
    "const { parseTemplateMeta } = await load('core/life/templates/template-meta');",
    `const found = (await readBootTemplates(db)).filter((template) => parseTemplateMeta(template.artifact.meta)?.memoryMib === ${String(memoryMib)});`,
    action === 'remove'
      ? [
          "const { withImpTransaction } = await load('platform/db/with-imp-transaction');",
          "const { removeHold } = await load('vm/storage/artifacts/remove-hold');",
          "const { buildTemplateTag } = await load('core/life/templates/build-template-tag');",
          'await withImpTransaction(db, async (trx) => {',
          '  for (const template of found) await removeHold(trx, template.artifact.id, { tag: buildTemplateTag(template.key) });',
          '});',
        ].join('\n')
      : '',
    String.raw`console.log(found.map((template) => template.key).join('\n'));`,
  ].join('\n');
}

export function checkNoShapeTemplate(memoryMib: number, keys: readonly string[]): void {
  if (keys.length > 0) {
    throw new Error(
      `a boot template of ${String(memoryMib)} MiB is already there (${keys.join(', ')}); a run with --keep leaves one, so remove it first`,
    );
  }
}

export async function readIsnSecret(name: string): Promise<number> {
  const stdout = await runInImp(name, 'isn-probe');

  return parseWholeNumber(stdout, `${name}'s isn-probe`);
}

export async function readMac(name: string): Promise<string> {
  const stdout = await runInImp(name, 'cat', '/sys/class/net/eth0/address');

  return stdout.trim();
}

export async function readSessionOutput(name: string): Promise<SessionOutput> {
  const opened = await openSessionSocket({
    type: 'start',
    name,
    session: 'boot',
    argv: ['sleep', 'infinity'],
    tty: true,
  });

  const output = requireOutput(opened);

  opened.close();

  return output;
}

export async function readShapeTemplateKeys(memoryMib: number): Promise<string[]> {
  const found = await runImpdScript(buildTemplateScript(memoryMib, 'read'));

  return parseTemplateKeys(found);
}

export async function checkShapeTemplateAbsent(memoryMib: number): Promise<void> {
  const keys = await readShapeTemplateKeys(memoryMib);

  checkNoShapeTemplate(memoryMib, keys);
}

export function waitForShapeTemplate(memoryMib: number): Promise<string> {
  return waitFor(
    `the boot template of ${String(memoryMib)} MiB`,
    async () => {
      const [key] = await readShapeTemplateKeys(memoryMib);

      if (key === undefined) {
        throw new Error('no template yet');
      }

      return key;
    },
    { timeoutMs: 120_000 },
  );
}

// Takes the tag off each template of the size, so impd's retention removes the files once no imp
// holds them.
export async function removeShapeTemplates(memoryMib: number): Promise<void> {
  await runImpdScript(buildTemplateScript(memoryMib, 'remove'));
}
