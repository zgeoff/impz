import { expect, test } from 'bun:test';
import type { AccessGrant } from './access-grant-schema';
import type { ImpAttributes } from './imp-attributes-schema';
import { isGrantMatching } from './is-grant-matching';

function setupTest() {
  const shop: ImpAttributes = {
    id: 'f0f0f0f0-0000-4000-8000-000000000001',
    name: 'pr-142',
    project: 'shop',
    owner: { iss: 'host:a', sub: 'token:one' },
    labels: { team: 'web', tier: 'dev' },
  };

  return { imps: { shop, bare: { ...shop, project: null, owner: null, labels: {} } } };
}

test.each<{
  title: string;
  on: AccessGrant['on'];
  imp: 'shop' | 'bare';
  matched: boolean;
}>([
  { title: 'all reaches an imp in a project', on: 'all', imp: 'shop', matched: true },
  { title: 'all reaches an imp with no project', on: 'all', imp: 'bare', matched: true },
  { title: 'self reaches nothing on its own', on: 'self', imp: 'shop', matched: false },
  { title: 'an empty selector reaches every imp', on: {}, imp: 'shop', matched: true },
  {
    title: 'a project list reaches an imp in the project',
    on: { projects: ['shop'] },
    imp: 'shop',
    matched: true,
  },
  {
    title: 'a project list misses an imp in another project',
    on: { projects: ['blog'] },
    imp: 'shop',
    matched: false,
  },
  {
    title: 'a project list misses an imp with no project',
    on: { projects: ['shop'] },
    imp: 'bare',
    matched: false,
  },
  {
    title: 'a dash reaches an imp with no project',
    on: { projects: ['-'] },
    imp: 'bare',
    matched: true,
  },
  {
    title: 'a dash misses an imp in a project',
    on: { projects: ['-'] },
    imp: 'shop',
    matched: false,
  },
  {
    title: 'names alone reach an imp with no project',
    on: { names: ['pr-*'] },
    imp: 'bare',
    matched: true,
  },
  {
    title: 'names alone miss an imp in a project',
    on: { names: ['pr-*'] },
    imp: 'shop',
    matched: false,
  },
  {
    title: 'names with its project reach the imp',
    on: { projects: ['shop'], names: ['pr-*'] },
    imp: 'shop',
    matched: true,
  },
  {
    title: 'names with its project miss another name',
    on: { projects: ['shop'], names: ['ci-*'] },
    imp: 'shop',
    matched: false,
  },
  {
    title: 'an owner list reaches the imp of that owner',
    on: { owners: [{ iss: 'host:a', sub: 'token:one' }] },
    imp: 'shop',
    matched: true,
  },
  {
    title: 'an owner list misses another owner',
    on: { owners: [{ iss: 'host:a', sub: 'token:two' }] },
    imp: 'shop',
    matched: false,
  },
  {
    title: 'an owner list misses an imp with no owner',
    on: { owners: [{ iss: 'host:a', sub: 'token:one' }] },
    imp: 'bare',
    matched: false,
  },
  {
    title: 'a label pair on the imp matches',
    on: { labels: { team: 'web' } },
    imp: 'shop',
    matched: true,
  },
  {
    title: 'a label pair with another value misses',
    on: { labels: { team: 'api' } },
    imp: 'shop',
    matched: false,
  },
  {
    title: 'a label pair the imp lacks misses',
    on: { labels: { team: 'web' } },
    imp: 'bare',
    matched: false,
  },
  {
    title: 'every dimension must match',
    on: {
      projects: ['shop'],
      owners: [{ iss: 'host:a', sub: 'token:one' }],
      labels: { tier: 'dev' },
      names: ['pr-*'],
    },
    imp: 'shop',
    matched: true,
  },
  {
    title: 'one failing dimension refuses',
    on: {
      projects: ['shop'],
      owners: [{ iss: 'host:a', sub: 'token:one' }],
      labels: { tier: 'prod' },
      names: ['pr-*'],
    },
    imp: 'shop',
    matched: false,
  },
])('#isGrantMatching $title', (row) => {
  const ctx = setupTest();

  expect(isGrantMatching({ scope: 'read', on: row.on }, ctx.imps[row.imp])).toBe(row.matched);
});
