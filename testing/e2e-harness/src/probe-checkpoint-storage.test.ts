import { expect, test } from 'bun:test';
import { hasCheckpointDataset } from './probe-checkpoint-storage';

test('it finds the dataset of a checkpoint under the artifacts dataset', () => {
  const listing = 'tank/imp/artifacts/cp-2\t-\ntank/imp/artifacts/cp-1\t-\n';

  expect(hasCheckpointDataset(listing, 'cp-1')).toBeTrue();
});

test('it finds a checkpoint dataset by its physical storage key', () => {
  const listing = 'tank/imp/artifacts/saved-1\t-\n';

  expect(hasCheckpointDataset(listing, 'cp-1', 'saved-1')).toBeTrue();
});

test('it finds a snapshot of a legacy checkpoint not marked for destroy', () => {
  expect(hasCheckpointDataset('tank/imp/disks/a1@cp-1\toff\n', 'cp-1')).toBeTrue();
});

test('it passes over a snapshot marked for destroy', () => {
  expect(hasCheckpointDataset('tank/imp/disks/a1@cp-1\ton\n', 'cp-1')).toBeFalse();
});

test('it matches the whole checkpoint id, not its tail', () => {
  const listing = 'tank/imp/artifacts/xcp-1\t-\ntank/imp/disks/a1@xcp-1\toff\n';

  expect(hasCheckpointDataset(listing, 'cp-1')).toBeFalse();
});

test('it passes over the snapshot of a checkpoint dataset', () => {
  expect(hasCheckpointDataset('tank/imp/artifacts/cp-1@base\toff\n', 'cp-1')).toBeFalse();
});
