import { expect, test } from 'bun:test';
import { pickArm64AssetsPlan } from './pick-arm64-assets-plan';

test('#pickArm64AssetsPlan builds the arm64 assets of a tree that holds the arm64 guest', () => {
  expect(pickArm64AssetsPlan(true)).toStrictEqual({ isBuilt: true, notice: null });
});

test('#pickArm64AssetsPlan skips a tree from before the arm64 guest, with a notice', () => {
  expect(pickArm64AssetsPlan(false)).toStrictEqual({
    isBuilt: false,
    notice: 'this tree predates the arm64 guest, so the release has no arm64 assets',
  });
});
