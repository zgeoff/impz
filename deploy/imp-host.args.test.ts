import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parseHostArgs } from '@impz/scripts/render/render-imp-host';

test('it runs nothing --privileged', () => {
  const args = parseHostArgs(readFileSync(new URL('imp-host.args.json', import.meta.url), 'utf8'));
  const words = [...args.privileges, ...args.lines];

  expect(words.flat()).not.toContain('--privileged');
});

test('it runs the unit’s container with no process limit, where Podman sets one by default', () => {
  const unit = readFileSync(new URL('imp-host.service', import.meta.url), 'utf8');

  expect(unit.split(/\s+/v)).toContain('--pids-limit=-1');
});

test('it gives imp-host no Docker socket', () => {
  const args = parseHostArgs(readFileSync(new URL('imp-host.args.json', import.meta.url), 'utf8'));
  const hostWords = [...args.privileges, ...args.lines].flat();

  expect(hostWords.filter((word) => /docker/v.test(word))).toStrictEqual([]);
});

test('it adds neither the capability to write file capabilities nor the one that keeps setuid bits', () => {
  const args = parseHostArgs(readFileSync(new URL('imp-host.args.json', import.meta.url), 'utf8'));
  const unit = readFileSync(new URL('imp-host.service', import.meta.url), 'utf8');

  const added = new Set(args.privileges.flat());

  expect({
    setfcap: added.has('SETFCAP') || unit.includes('SETFCAP'),
    fsetid: added.has('FSETID') || unit.includes('FSETID'),
  }).toStrictEqual({ setfcap: false, fsetid: false });
});
