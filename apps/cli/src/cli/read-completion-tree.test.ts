import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { define, lazy } from 'gunshi';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { mainCommand } from './main-command';
import { readCompletionTree, renderCompletion } from './read-completion-tree';
import type { CompletionNode } from './read-completion-tree';

test('#renderCompletion renders the bash script of a tree', () => {
  const tree = {
    path: 'impz',
    subcommands: ['ls', 'image'],
    flags: ['--host', '--help'],
    children: [
      { path: 'impz ls', subcommands: [], flags: ['--json', '--help'], children: [] },
      {
        path: 'impz image',
        subcommands: ['add'],
        flags: ['--help'],
        children: [
          { path: 'impz image add', subcommands: [], flags: ['--name', '--help'], children: [] },
        ],
      },
    ],
  };

  expect(renderCompletion('bash', tree)).toMatchInlineSnapshot(`
    "# bash completion for impz: eval "$(impz completion bash)"
    _impz_subcommands() {
      case "$1" in
        'impz') echo 'ls image' ;;
        'impz ls') echo '' ;;
        'impz image') echo 'add' ;;
        'impz image add') echo '' ;;
      esac
    }

    _impz_flags() {
      case "$1" in
        'impz') echo '--host --help' ;;
        'impz ls') echo '--json --help' ;;
        'impz image') echo '--help' ;;
        'impz image add') echo '--name --help' ;;
      esac
    }

    _impz() {
      local cur=\${COMP_WORDS[COMP_CWORD]} cmd=impz i
      for ((i = 1; i < COMP_CWORD; i++)); do
        case " $(_impz_subcommands "$cmd") " in
          *" \${COMP_WORDS[i]} "*) cmd="$cmd \${COMP_WORDS[i]}" ;;
        esac
      done
      local words
      if [[ $cur == -* ]]; then
        words=$(_impz_flags "$cmd")
      else
        words=$(_impz_subcommands "$cmd")
      fi
      # command and flag names hold no spaces or glob characters, so splitting
      # is safe; bash 3.2 on macOS has no mapfile
      # shellcheck disable=SC2207
      COMPREPLY=($(compgen -W "$words" -- "$cur"))
    }

    complete -F _impz impz
    "
  `);
});

test('#renderCompletion renders the zsh script of a tree', () => {
  const tree = {
    path: 'impz',
    subcommands: ['ls', 'image'],
    flags: ['--host', '--help'],
    children: [
      { path: 'impz ls', subcommands: [], flags: ['--json', '--help'], children: [] },
      {
        path: 'impz image',
        subcommands: ['add'],
        flags: ['--help'],
        children: [
          { path: 'impz image add', subcommands: [], flags: ['--name', '--help'], children: [] },
        ],
      },
    ],
  };

  expect(renderCompletion('zsh', tree)).toMatchInlineSnapshot(`
    "#compdef impz
    # zsh completion for impz: put it on $fpath as _impz, or eval "$(impz completion zsh)"
    _impz_subcommands() {
      case "$1" in
        'impz') echo 'ls image' ;;
        'impz ls') echo '' ;;
        'impz image') echo 'add' ;;
        'impz image add') echo '' ;;
      esac
    }

    _impz_flags() {
      case "$1" in
        'impz') echo '--host --help' ;;
        'impz ls') echo '--json --help' ;;
        'impz image') echo '--help' ;;
        'impz image add') echo '--name --help' ;;
      esac
    }

    _impz() {
      local cmd=impz i
      for ((i = 2; i < CURRENT; i++)); do
        if [[ " $(_impz_subcommands "$cmd") " == *" \${words[i]} "* ]]; then
          cmd="$cmd \${words[i]}"
        fi
      done
      if [[ \${words[CURRENT]} == -* ]]; then
        compadd -- \${=$(_impz_flags "$cmd")}
      else
        compadd -- \${=$(_impz_subcommands "$cmd")}
      fi
    }

    if [[ \${zsh_eval_context[-1]} == loadautofunc ]]; then
      _impz "$@"
    else
      compdef _impz impz
    fi
    "
  `);
});

test('#renderCompletion renders the fish script of a tree', () => {
  const tree = {
    path: 'impz',
    subcommands: ['ls', 'image'],
    flags: ['--host', '--help'],
    children: [
      { path: 'impz ls', subcommands: [], flags: ['--json', '--help'], children: [] },
      {
        path: 'impz image',
        subcommands: ['add'],
        flags: ['--help'],
        children: [
          { path: 'impz image add', subcommands: [], flags: ['--name', '--help'], children: [] },
        ],
      },
    ],
  };

  expect(renderCompletion('fish', tree)).toMatchInlineSnapshot(`
    "# fish completion for impz: impz completion fish | source
    function __impz_subcommands
      switch $argv[1]
        case 'impz'
          echo ls image
        case 'impz ls'
          echo 
        case 'impz image'
          echo add
        case 'impz image add'
          echo 
      end
    end

    function __impz_flags
      switch $argv[1]
        case 'impz'
          echo --host --help
        case 'impz ls'
          echo --json --help
        case 'impz image'
          echo --help
        case 'impz image add'
          echo --name --help
      end
    end

    function __impz_command
      set -l cmd impz
      for word in (commandline -opc)[2..-1]
        if contains -- $word (string split ' ' -- (__impz_subcommands "$cmd"))
          set cmd "$cmd $word"
        end
      end
      echo $cmd
    end

    complete -c impz -n 'not string match -q -- "-*" (commandline -ct)' -a '(string split " " -- (__impz_subcommands (__impz_command)))'
    complete -c impz -n 'string match -q -- "-*" (commandline -ct)' -f -a '(string split " " -- (__impz_flags (__impz_command)))'
    "
  `);
});

test.each(['bash', 'zsh', 'fish'] as const)(
  '#renderCompletion renders the same %p script for the same tree',
  async (shell) => {
    const tree = await readCompletionTree(mainCommand);

    expect(renderCompletion(shell, tree)).toBe(renderCompletion(shell, tree));
  },
);

test('#readCompletionTree lists the subcommands, flags, short names and negations of a command', async () => {
  const command = define({
    name: 'impz',
    args: {
      name: { type: 'positional' },
      verbose: { type: 'boolean', short: 'v' },
      color: { type: 'boolean', negatable: true, default: true },
      output: { type: 'string', short: 'o' },
      legacy: { type: 'string', hidden: true },
    },
    subCommands: {
      ls: lazy(() => define({ name: 'ls', args: { json: { type: 'boolean' } } }), { name: 'ls' }),
    },
  });

  const tree = await readCompletionTree(command);

  expect(tree).toStrictEqual({
    path: 'impz',
    subcommands: ['ls'],
    flags: [
      '--host',
      '--human',
      '--version',
      '--help',
      '--verbose',
      '-v',
      '--color',
      '--no-color',
      '--output',
      '-o',
    ],
    children: [{ path: 'impz ls', subcommands: [], flags: ['--json', '--help'], children: [] }],
  });
});

test('#completionCommand prints the bash script for the whole CLI', async () => {
  const tree = await readCompletionTree(mainCommand);
  const result = await runCLIInProcess({ args: ['completion', 'bash'] });

  expect(result).toStrictEqual({ stdout: renderCompletion('bash', tree), stderr: '', code: 0 });
});

test('#completionCommand refuses a shell it has no script for', async () => {
  const result = await runCLIInProcess({ args: ['completion', 'tcsh'] });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: '{"error":{"kind":"usage","message":"shell must be one of bash, zsh, fish"}}\n',
    code: 2,
  });
});

test('#readCompletionTree gives impz login its own flags', async () => {
  const tree = await readCompletionTree(mainCommand);

  expect(tree.children).toPartiallyContain({
    path: 'impz login',
    flags: expect.arrayContaining(['--no-verify']),
  });
});

test('#readCompletionTree holds impz completion itself, with no subcommands', async () => {
  const tree = await readCompletionTree(mainCommand);

  expect(tree.children).toPartiallyContain({ path: 'impz completion', subcommands: [] });
});

test('#readCompletionTree reaches the nested commands of the CLI', async () => {
  const tree = await readCompletionTree(mainCommand);

  expect(
    tree.children.flatMap((node) => node.children.map((child) => child.path)),
  ).toIncludeAllMembers([
    'impz images build',
    'impz hosts use',
    'impz hosts read-key',
    'impz hosts trust',
    'impz hosts untrust',
    'impz hosts list-trusted',
  ]);
});

test('#readCompletionTree gives impz hosts trust its --key flag', async () => {
  const tree = await readCompletionTree(mainCommand);

  const hosts = tree.children.find((node) => node.path === 'impz hosts');
  const trust = hosts?.children.find((node) => node.path === 'impz hosts trust');

  expect(trust?.flags).toIncludeAllMembers(['--key', '--help']);
});

test('#readCompletionTree gives the CLI the flags main handles itself', async () => {
  const tree = await readCompletionTree(mainCommand);

  expect(tree.flags).toIncludeAllMembers(['--host', '--human', '--version', '--help']);
});

test.each(['bash', 'zsh', 'fish'] as const)(
  '#renderCompletion names every command path of the CLI in the %p script',
  async (shell) => {
    const tree = await readCompletionTree(mainCommand);

    const nodes: CompletionNode[] = [tree];

    for (const node of nodes) {
      nodes.push(...node.children);
    }

    const paths = nodes.map((node) => node.path);
    const script = renderCompletion(shell, tree);

    expect(paths).toSatisfyAll((path: string) => script.includes(`'${path}'`));
  },
);

test.each([
  ['impz st', ['start', 'stop']],
  [
    'impz --host work images ',
    ['add', 'alias', 'build', 'builds', 'list', 'pin', 'remove', 'unalias', 'unpin'],
  ],
  ['impz login https://x --no', ['--no-verify']],
])('#renderCompletion completes %p in bash to %p', async (line, words) => {
  const tree = await readCompletionTree(mainCommand);

  const typed = line.split(' ');

  const script = `${renderCompletion('bash', tree)}
COMP_WORDS=(${typed.map((word) => `'${word}'`).join(' ')})
COMP_CWORD=${String(typed.length - 1)}
_impz
printf '%s\\n' "\${COMPREPLY[@]}"`;

  const child = Bun.spawn(['bash', '-c', script], { stdout: 'pipe', stderr: 'pipe' });

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  expect({ stdout, stderr, code }).toStrictEqual({
    stdout: words.map((word) => `${word}\n`).join(''),
    stderr: '',
    code: 0,
  });
});

test.skipIf(process.env['CI'] !== 'true' && Bun.which('zsh') === null)(
  '#renderCompletion writes a zsh script zsh parses',
  async () => {
    const tree = await readCompletionTree(mainCommand);

    const child = Bun.spawn(['zsh', '-n'], {
      stdin: new TextEncoder().encode(renderCompletion('zsh', tree)),
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);

    expect({ stderr, code }).toStrictEqual({ stderr: '', code: 0 });
  },
);

test.skipIf(process.env['CI'] !== 'true' && Bun.which('fish') === null).each([
  ['impz st', ['start', 'stop']],
  [
    'impz --host work images ',
    ['add', 'alias', 'build', 'builds', 'list', 'pin', 'remove', 'unalias', 'unpin'],
  ],
  ['impz login https://x --no', ['--no-verify']],
])('#renderCompletion completes %p in fish to %p', async (line, words) => {
  // fish offers file names beside the commands, so it runs in an empty dir
  const directory = await mkdtemp(join(tmpdir(), 'imp-fish-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const tree = await readCompletionTree(mainCommand);

  const script = `${renderCompletion('fish', tree)}\ncomplete -C '${line}'\n`;

  const child = Bun.spawn(['fish', '--no-config', '-c', script], {
    cwd: directory,
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  expect({ stdout, stderr, code }).toStrictEqual({
    stdout: words.map((word) => `${word}\n`).join(''),
    stderr: '',
    code: 0,
  });
});
