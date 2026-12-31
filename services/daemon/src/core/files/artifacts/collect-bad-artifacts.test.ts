import { expect, test } from 'bun:test';
import { collectBadArtifacts } from './collect-bad-artifacts';
import type { BadCandidate, CheckedArtifact } from './collect-bad-artifacts';

interface Row {
  readonly title: string;
  readonly checked: readonly CheckedArtifact[];
  readonly bad: readonly BadCandidate[];
  readonly badCount: number;
}

test.each<Row>([
  {
    title: 'a row that lists no disk',
    checked: [{ id: 'img-1', kind: 'image', origin: null, disk: null }],
    bad: [],
    badCount: 0,
  },
  {
    title: 'a disk that is present',
    checked: [{ id: 'img-1', kind: 'image', origin: null, disk: 'present' }],
    bad: [],
    badCount: 0,
  },
  {
    title: 'a disk that is missing',
    checked: [{ id: 'img-1', kind: 'image', origin: null, disk: 'missing' }],
    bad: [{ id: 'img-1', kind: 'image', origin: null, problem: 'missing' }],
    badCount: 1,
  },
  {
    title: 'a disk that is unreadable',
    checked: [{ id: 'img-1', kind: 'image', origin: null, disk: 'unreadable' }],
    bad: [{ id: 'img-1', kind: 'image', origin: null, problem: 'unreadable' }],
    badCount: 1,
  },
  {
    title: 'a checkpoint, whose origin it keeps',
    checked: [{ id: 'cp-1', kind: 'checkpoint', origin: { impId: 'imp-a' }, disk: 'missing' }],
    bad: [{ id: 'cp-1', kind: 'checkpoint', origin: { impId: 'imp-a' }, problem: 'missing' }],
    badCount: 1,
  },
  {
    title: 'a good artifact between two bad ones, which keep their order',
    checked: [
      { id: 'img-1', kind: 'image', origin: null, disk: 'missing' },
      { id: 'img-2', kind: 'image', origin: null, disk: 'present' },
      { id: 'img-3', kind: 'image', origin: null, disk: 'unreadable' },
    ],
    bad: [
      { id: 'img-1', kind: 'image', origin: null, problem: 'missing' },
      { id: 'img-3', kind: 'image', origin: null, problem: 'unreadable' },
    ],
    badCount: 2,
  },
  {
    title: 'missing private capture files counted with a public detail',
    checked: [
      { id: 'bk-1', kind: 'backup', origin: null, disk: 'missing' },
      { id: 'wd-1', kind: 'watchdog', origin: null, disk: 'unreadable' },
      { id: 'img-1', kind: 'image', origin: null, disk: 'missing' },
    ],
    bad: [{ id: 'img-1', kind: 'image', origin: null, problem: 'missing' }],
    badCount: 3,
  },
])('it collects $badCount bad artifacts for $title', (row) => {
  const outcome = collectBadArtifacts(row.checked);

  expect(outcome).toStrictEqual({ bad: row.bad, badCount: row.badCount });
});

test('it keeps the first 50 of 51 missing artifacts and counts all 51', () => {
  const checked: CheckedArtifact[] = Array.from({ length: 51 }, (_, index) => ({
    id: `img-${String(index).padStart(3, '0')}`,
    kind: 'image',
    origin: null,
    disk: 'missing',
  }));

  const outcome = collectBadArtifacts(checked);

  expect(outcome).toStrictEqual({
    bad: checked.slice(0, 50).map((artifact) => ({
      id: artifact.id,
      kind: 'image',
      origin: null,
      problem: 'missing',
    })),
    badCount: 51,
  });
});
