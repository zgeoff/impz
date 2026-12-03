import { expect, test } from 'bun:test';
import { collectChangedCLIDigests } from './collect-changed-cli-digests.ts';

interface CLIDigestCase {
  readonly name: string;
  readonly attached: string;
  readonly rebuilt: string;
  readonly changed: string[];
}

test.each<CLIDigestCase>([
  {
    name: 'names a binary whose digest differs',
    attached: 'aaa  impz-linux-x64\nbbb  impz-darwin-arm64\n',
    rebuilt: 'aaa  impz-linux-x64\nccc  impz-darwin-arm64\nddd  vmlinux\n',
    changed: ['impz-darwin-arm64'],
  },
  {
    name: 'names nothing when every shared binary matches',
    attached: 'aaa  impz-linux-x64\n',
    rebuilt: 'aaa  impz-linux-x64\neee  imp-system.squashfs\n',
    changed: [],
  },
  {
    name: 'ignores a file that is no CLI binary',
    attached: 'aaa  vmlinux\n',
    rebuilt: 'bbb  vmlinux\n',
    changed: [],
  },
  {
    name: 'ignores a binary that the attached sums lack',
    attached: '',
    rebuilt: 'aaa  impz-linux-x64\n',
    changed: [],
  },
  {
    name: 'names the imp binary of a tag from before the rename',
    attached: 'aaa  imp-linux-arm64\n',
    rebuilt: 'bbb  imp-linux-arm64\n',
    changed: ['imp-linux-arm64'],
  },
])('#collectChangedCLIDigests $name', (row) => {
  expect(collectChangedCLIDigests(row.attached, row.rebuilt)).toStrictEqual(row.changed);
});
