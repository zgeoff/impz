import { expect, test } from 'bun:test';
import { COMMAND_SECTIONS } from './command-sections';
import { subCommands } from './main-command';

test('it names the first word of every command once', () => {
  const names = COMMAND_SECTIONS.flatMap((section) => section.names);

  expect(names.toSorted()).toStrictEqual(Object.keys(subCommands).toSorted());
});
