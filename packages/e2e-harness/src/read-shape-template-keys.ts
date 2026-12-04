import { runInContainer } from './instance';
import { openSessionSocket, requireOutput } from './open-session-socket';
import type { SessionOutput } from './open-session-socket';
import { parseWholeNumber } from './parse-whole-number';
import { runInImp } from './run-imp';
import { waitFor } from './wait-for';

export function parseTemplateKeys(listing: string): string[] {
  return listing
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

// A boot template is a `boot-template` artifact under a `boot` tag named by its key, so the
// database is the one place that lists the templates and their memory sizes.
export function buildTemplateScript(memoryMib: number, statement: 'SELECT' | 'DELETE'): string {
  const select = `SELECT t.name AS name FROM artifact_tags t JOIN artifacts a ON a.id = t.artifact_id WHERE t.scope = 'boot' AND json_extract(a.meta, '$.memoryMib') = ${String(memoryMib)}`;

  return [
    "const { Database } = require('bun:sqlite');",
    "const db = new Database('/var/lib/imp/db/imp.sqlite');",
    "db.exec('PRAGMA busy_timeout = 10000');",
    `const names = db.query(${JSON.stringify(select)}).all().map((row) => row.name);`,
    statement === 'DELETE'
      ? 'for (const name of names) db.query("DELETE FROM artifact_tags WHERE scope = \'boot\' AND name = ?").run(name);'
      : '',
    String.raw`console.log(names.join('\n'));`,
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
  const found = await runInContainer(['bun', '-e', buildTemplateScript(memoryMib, 'SELECT')]);

  return parseTemplateKeys(found.stdout);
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
  await runInContainer(['bun', '-e', buildTemplateScript(memoryMib, 'DELETE')]);
}
