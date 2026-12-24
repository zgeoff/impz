interface CommandSection {
  readonly title: string;
  readonly names: readonly string[];
}

// how `impz --help` groups the first word of each command
export const COMMAND_SECTIONS: readonly CommandSection[] = [
  {
    title: 'ONE IMP',
    names: [
      'create',
      'list',
      'get',
      'start',
      'stop',
      'sleep',
      'wake',
      'hold',
      'update',
      'fork',
      'move',
      'remove',
      'exec',
      'console',
      'cp',
      'proxy',
      'url',
      'expose',
      'unexpose',
      'policy',
      'set-policy',
      'explain',
      'top',
    ],
  },
  { title: 'WHAT AN IMP HAS', names: ['sessions', 'services', 'checkpoints', 'grants'] },
  { title: 'WHAT IMPS SHARE', names: ['images', 'templates', 'networks', 'secrets'] },
  { title: 'ACCESS', names: ['tokens', 'auth', 'identity', 'audit'] },
  {
    title: 'HOSTS',
    names: [
      'login',
      'hosts',
      'system',
      'backups',
      'operations',
      'info',
      'events',
      'bench',
      'mcp',
      'completion',
    ],
  },
];
