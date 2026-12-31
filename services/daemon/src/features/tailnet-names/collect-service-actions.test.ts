import { expect, test } from 'bun:test';
import { buildTailnetSocketPath } from './build-tailnet-socket-path';
import { collectServiceActions } from './collect-service-actions';
import type { ServiceAction, ServiceFacts } from './collect-service-actions';

interface Row {
  readonly served: (socket: string) => Readonly<Record<string, readonly string[]>>;
  readonly listed: ServiceFacts<{ readonly id: string }>['listed'];
  readonly kept?: readonly string[];
  readonly expected: ServiceAction<{ readonly id: string }>[];
}

test.each<[string, Row]>([
  [
    'publishes a new service that no one holds',
    {
      served: () => ({}),
      listed: { ok: true, services: [] },
      expected: [
        {
          kind: 'publish',
          service: 'svc:box',
          imp: { id: 'box' },
          isClaimed: false,
          stored: 'none',
        },
      ],
    },
  ],
  [
    'publishes a claimed service as current when it holds the two handlers to its socket',
    {
      served: (socket) => ({ 'svc:box': [`http:80 ${socket}`, `https:443 ${socket}`] }),
      listed: {
        ok: true,
        services: [{ name: 'svc:box', comment: 'mine', ports: ['tcp:80', 'tcp:443'] }],
      },
      expected: [
        {
          kind: 'publish',
          service: 'svc:box',
          imp: { id: 'box' },
          isClaimed: true,
          stored: 'current',
        },
      ],
    },
  ],
  [
    'rewrites a service that holds only its HTTP handler',
    {
      served: (socket) => ({ 'svc:box': [`http:80 ${socket}`] }),
      listed: {
        ok: true,
        services: [{ name: 'svc:box', comment: 'mine', ports: ['tcp:80', 'tcp:443'] }],
      },
      expected: [
        {
          kind: 'publish',
          service: 'svc:box',
          imp: { id: 'box' },
          isClaimed: true,
          stored: 'stale',
        },
      ],
    },
  ],
  [
    'rewrites a service that holds an extra mount beside its two handlers',
    {
      served: (socket) => ({
        'svc:box': [
          `http:80 ${socket}`,
          `https:443 ${socket}`,
          'https:443 /admin http://127.0.0.1:9',
        ],
      }),
      listed: {
        ok: true,
        services: [{ name: 'svc:box', comment: 'mine', ports: ['tcp:80', 'tcp:443'] }],
      },
      expected: [
        {
          kind: 'publish',
          service: 'svc:box',
          imp: { id: 'box' },
          isClaimed: true,
          stored: 'stale',
        },
      ],
    },
  ],
  [
    'moves the slot target of a service this host owns to the socket',
    {
      served: () => ({
        'svc:box': ['http:80 http://127.0.0.1:20000', 'https:443 http://127.0.0.1:20000'],
      }),
      listed: {
        ok: true,
        services: [{ name: 'svc:box', comment: 'mine', ports: ['tcp:80', 'tcp:443'] }],
      },
      expected: [
        {
          kind: 'publish',
          service: 'svc:box',
          imp: { id: 'box' },
          isClaimed: true,
          stored: 'stale',
        },
      ],
    },
  ],
  [
    'only clears a mixed config of an imp’s service that another host owns',
    {
      served: () => ({
        'svc:box': ['http:80 http://127.0.0.1:20000', 'https:443 http://127.0.0.1:9'],
      }),
      listed: { ok: true, services: [{ name: 'svc:box', comment: 'theirs' }] },
      expected: [
        {
          kind: 'refuse',
          imp: { id: 'box' },
          error:
            'svc:box exists and this host does not own it: remove that service from the tailnet, or give the imp another project',
        },
        { kind: 'clear', service: 'svc:box' },
      ],
    },
  ],
  [
    'only refuses an imp’s service that another host owns and this host does not serve',
    {
      served: () => ({}),
      listed: { ok: true, services: [{ name: 'svc:box', comment: 'theirs' }] },
      expected: [
        {
          kind: 'refuse',
          imp: { id: 'box' },
          error:
            'svc:box exists and this host does not own it: remove that service from the tailnet, or give the imp another project',
        },
      ],
    },
  ],
  [
    'only clears a slot target while the tailnet’s services cannot be read',
    {
      served: (socket) => ({
        'svc:box': ['http:80 http://127.0.0.1:20000', 'https:443 http://127.0.0.1:9'],
        'svc:gone': [`http:80 ${socket}`, `https:443 ${socket}`],
      }),
      listed: { ok: false, error: 'Tailscale GET /tailnet/-/services: 503 unavailable' },
      expected: [
        {
          kind: 'refuse',
          imp: { id: 'box' },
          error: 'Tailscale GET /tailnet/-/services: 503 unavailable',
        },
        { kind: 'clear', service: 'svc:box' },
      ],
    },
  ],
  [
    'removes an owned service that no imp wants, and clears one no one owns',
    {
      served: () => ({
        'svc:old': ['http:80 http://127.0.0.1:20000'],
        'svc:stray': ['http:80 http://127.0.0.1:20000'],
      }),
      listed: {
        ok: true,
        services: [
          { name: 'svc:box', comment: 'mine', ports: ['tcp:80', 'tcp:443'] },
          { name: 'svc:old', comment: 'mine' },
        ],
      },
      expected: [
        {
          kind: 'publish',
          service: 'svc:box',
          imp: { id: 'box' },
          isClaimed: true,
          stored: 'none',
        },
        { kind: 'remove', service: 'svc:old', isServed: true },
        { kind: 'clear', service: 'svc:stray' },
      ],
    },
  ],
  [
    'clears this host’s config for a service that another host owns and no imp wants',
    {
      served: () => ({ 'svc:moved': ['http:80 unix:/run/old.sock'] }),
      listed: { ok: true, services: [{ name: 'svc:moved', comment: 'theirs' }] },
      expected: [
        {
          kind: 'publish',
          service: 'svc:box',
          imp: { id: 'box' },
          isClaimed: false,
          stored: 'none',
        },
        { kind: 'clear', service: 'svc:moved' },
      ],
    },
  ],
  [
    'neither removes nor clears the services of claimed imps',
    {
      served: () => ({
        'svc:sent': ['http:80 unix:/run/sent.sock', 'https:443 unix:/run/sent.sock'],
        'svc:unlisted': ['http:80 http://127.0.0.1:20000'],
      }),
      listed: {
        ok: true,
        services: [
          { name: 'svc:box', comment: 'mine', ports: ['tcp:80', 'tcp:443'] },
          { name: 'svc:sent', comment: 'mine', ports: ['tcp:80', 'tcp:443'] },
        ],
      },
      kept: ['svc:sent', 'svc:unlisted'],
      expected: [
        {
          kind: 'publish',
          service: 'svc:box',
          imp: { id: 'box' },
          isClaimed: true,
          stored: 'none',
        },
      ],
    },
  ],
  [
    'clears the slot target of a claimed imp while the tailnet’s services cannot be read',
    {
      served: () => ({
        'svc:sent': ['http:80 http://127.0.0.1:20000'],
        'svc:kept': ['http:80 unix:/run/kept.sock'],
      }),
      listed: { ok: false, error: 'Tailscale GET /tailnet/-/services: 503 unavailable' },
      kept: ['svc:sent', 'svc:kept'],
      expected: [
        {
          kind: 'refuse',
          imp: { id: 'box' },
          error: 'Tailscale GET /tailnet/-/services: 503 unavailable',
        },
        { kind: 'clear', service: 'svc:sent' },
      ],
    },
  ],
])('#collectServiceActions %s', (_title, row) => {
  const socket = `unix:${buildTailnetSocketPath('/data', 'box', 'svc:box')}`;
  const served = row.served(socket);

  const actions = collectServiceActions({
    dataDir: '/data',
    served: new Map(Object.entries(served)),
    wanted: new Map([['svc:box', { id: 'box' }]]),
    kept: new Set(row.kept),
    listed: row.listed,
    isOwned: (service) => service.comment === 'mine',
    isClaimed: (service) => service.comment === 'mine' && service.ports?.length === 2,
    isSlotTarget: (target) => target === 'http://127.0.0.1:20000',
  });

  expect(actions).toStrictEqual(row.expected);
});
