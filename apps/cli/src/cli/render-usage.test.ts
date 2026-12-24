import { expect, test } from 'bun:test';
import packageJson from '../../package.json' with { type: 'json' };
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { mainCommand } from './main-command';
import { collectNodes, readCompletionTree } from './read-completion-tree';

test.each([
  ['impz'],
  ['impz create'],
  ['impz list'],
  ['impz get'],
  ['impz start'],
  ['impz stop'],
  ['impz sleep'],
  ['impz wake'],
  ['impz hold'],
  ['impz update'],
  ['impz fork'],
  ['impz move'],
  ['impz remove'],
  ['impz exec'],
  ['impz console'],
  ['impz cp'],
  ['impz proxy'],
  ['impz url'],
  ['impz expose'],
  ['impz unexpose'],
  ['impz policy'],
  ['impz set-policy'],
  ['impz explain'],
  ['impz top'],
  ['impz sessions'],
  ['impz sessions list'],
  ['impz sessions attach'],
  ['impz sessions kill'],
  ['impz sessions logs'],
  ['impz sessions read-log'],
  ['impz sessions remove-log'],
  ['impz services'],
  ['impz services list'],
  ['impz services add'],
  ['impz services restart'],
  ['impz services logs'],
  ['impz services remove'],
  ['impz checkpoints'],
  ['impz checkpoints list'],
  ['impz checkpoints create'],
  ['impz checkpoints restore'],
  ['impz checkpoints pin'],
  ['impz checkpoints unpin'],
  ['impz checkpoints remove'],
  ['impz grants'],
  ['impz grants list'],
  ['impz grants add'],
  ['impz grants remove'],
  ['impz images'],
  ['impz images add'],
  ['impz images alias'],
  ['impz images build'],
  ['impz images builds'],
  ['impz images list'],
  ['impz images pin'],
  ['impz images remove'],
  ['impz images unalias'],
  ['impz images unpin'],
  ['impz templates'],
  ['impz templates list'],
  ['impz templates create'],
  ['impz templates remove'],
  ['impz networks'],
  ['impz networks create'],
  ['impz networks list'],
  ['impz networks remove'],
  ['impz networks join'],
  ['impz networks leave'],
  ['impz secrets'],
  ['impz secrets list'],
  ['impz secrets add'],
  ['impz secrets refresh'],
  ['impz secrets remove'],
  ['impz tokens'],
  ['impz tokens list'],
  ['impz tokens create'],
  ['impz tokens update'],
  ['impz tokens whoami'],
  ['impz tokens remove'],
  ['impz tokens add-key'],
  ['impz tokens list-keys'],
  ['impz tokens remove-key'],
  ['impz auth'],
  ['impz auth client'],
  ['impz auth client add'],
  ['impz auth client update'],
  ['impz auth client list'],
  ['impz auth client remove'],
  ['impz auth grant'],
  ['impz auth grant list'],
  ['impz auth grant remove'],
  ['impz auth passkey'],
  ['impz auth passkey enroll'],
  ['impz auth passkey list'],
  ['impz auth passkey remove'],
  ['impz auth passkey reset'],
  ['impz identity'],
  ['impz identity jwks'],
  ['impz identity stage-key'],
  ['impz audit'],
  ['impz login'],
  ['impz hosts'],
  ['impz hosts list'],
  ['impz hosts use'],
  ['impz hosts remove'],
  ['impz hosts read-key'],
  ['impz hosts trust'],
  ['impz hosts untrust'],
  ['impz hosts list-trusted'],
  ['impz system'],
  ['impz system gc'],
  ['impz system copy-database'],
  ['impz backups'],
  ['impz backups list'],
  ['impz backups run'],
  ['impz backups restore'],
  ['impz backups check'],
  ['impz operations'],
  ['impz operations list'],
  ['impz operations get'],
  ['impz operations wait'],
  ['impz operations cancel'],
  ['impz info'],
  ['impz events'],
  ['impz bench'],
  ['impz mcp'],
  ['impz completion'],
])('it prints a usage line and no trailing spaces in the help of %s', async (path) => {
  const result = await runCLIInProcess({ args: [...path.split(' ').slice(1), '--help'] });

  expect(result.code).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.stdout).toInclude('\n\nUSAGE ');
  expect(result.stdout.split('\n')).toSatisfyAll((line: string) => line === line.trimEnd());
});

test('it prints the help of the root with every command and the global flags', async () => {
  const result = await runCLIInProcess({ args: ['--help'] });

  expect(result.stdout.replace(`(impz v${packageJson.version})`, '(impz v<version>)'))
    .toMatchInlineSnapshot(`
"Persistent Linux microVMs that sleep when idle and wake on request (impz v<version>)

USAGE impz [OPTIONS] <COMMAND>

OPTIONS

  --host=<host>    saved host to call (see impz hosts list)
        --human    print readable text in place of JSON

ONE IMP

      create    Create an imp and boot it
        list    List imps
         get    Show one imp with its container
       start    Boot a stopped imp
        stop    Shut an imp down (its disk stays, its memory and leases do not)
       sleep    Snapshot an imp to disk and free its RAM, ending its leases
        wake    Resume a sleeping or stopped imp
        hold    Keep an imp awake for a while (0 releases)
      update    Change an imp's CPU limit or weight (at once when running), its vCPUs (stopped only), its HTTP port, its project, its labels or its disk size
        fork    Create an imp from another imp's disk or checkpoint, or its running memory (--memory)
        move    Move an imp to another saved host: a running or stopped one cold, a sleeping one with its memory (see docs/guides/hosts.md)
      remove    Destroy an imp and its disk and checkpoints
        exec    Run a command in an imp (impz exec [-t] <name> -- cmd args)
     console    Open a shell in an imp, in a session that outlives the terminal (ctrl-] detaches)
          cp    Copy a file or directory into or out of an imp (impz cp ./dir box:/srv/dir, impz cp box:/var/log/x .)
       proxy    Forward local ports to ports in an imp, waking it on connect (impz proxy <name> 5432 3001:3000), or with --reverse, a socket or port in the imp to this machine
         url    Print an imp's URLs: https first when HTTPS is on, then its tailnet name, local and tailnet, then one per service that has a port
      expose    Serve an imp to the internet at https://<name>.<domain>, with optional auth
    unexpose    Take an imp off the internet: tailnet only again
      policy    Show what an imp may reach: its egress policy
  set-policy    Set an imp's egress policy: open, public, box with --allow, or none
     explain    Show how an imp's last boot went: restored from memory, or cold and why
         top    Show every imp's CPU, memory and traffic; with --human, a screen that keeps itself current

WHAT AN IMP HAS

     sessions    An imp's sessions and their logs
     services    An imp's services: programs that start with it and stay up
  checkpoints    Copies of an imp's disk to roll it back to
       grants    Which secrets an imp may use

WHAT IMPS SHARE

     images    Manage images
  templates    Manage templates: images made from an imp's disk
   networks    Manage private networks between imps
    secrets    The secrets that the credential broker adds to requests

ACCESS

    tokens    API tokens, their scopes and their SSH keys (needs manage)
      auth    Manage sign-ins to the public MCP route: clients, grants and passkeys
  identity    The keys that sign the Imp-Identity token of the credential broker
     audit    Show requests the broker sent with a credential or refused, or calls to impd, newest first

HOSTS

       login    Save an impd and its token, and make it the current host
       hosts    The impd hosts you saved, and the hosts that a host trusts (see also impz login)
      system    Look after impd itself: its disk and its database
     backups    Off-host backups of every imp (restic)
  operations    Follow the work that impd does after a command returns
        info    Show impd: its version, RAM budget, storage and counts
      events    Follow impd: every imp, then each change, as one JSON object a line, or with --human one line of text
       bench    Time creates, wakes and restores on this host at rising concurrency
         mcp    Serve imps to a coding agent as MCP tools over stdio. The guard limits which imps the tools touch; it stops mistakes. For a real limit, run it with a scoped token (impz tokens create).
  completion    Print the shell completion script (bash, zsh or fish)

Use impz <command> --help for more information about a command.

"
`);
});

test('it prints the help of a nested command with its arguments', async () => {
  const result = await runCLIInProcess({ args: ['tokens', 'add-key', '--help'] });

  expect(result.stdout).toMatchInlineSnapshot(`
"Bind the keys in a public key file to a token: an ssh login with one runs as it (impz tokens add-key)

USAGE impz tokens add-key [OPTIONS] <NAME> <FILE>

ARGUMENTS

  NAME    token name (Required)
  FILE    public key file, such as ~/.ssh/id_ed25519.pub (Required)


"
`);
});

test('it prints the help of a command with options and their value hints', async () => {
  const result = await runCLIInProcess({ args: ['services', 'add', '--help'] });

  expect(result.stdout).toMatchInlineSnapshot(`
"Add a service to an imp and start it (impz services add <name> <service> --cmd "…" or -- argv) (impz services add)

USAGE impz services add [OPTIONS] <NAME> <SERVICE>

ARGUMENTS

     NAME    imp: its ID, name or project/name (Required)
  SERVICE    service name (Required)

OPTIONS

              --cmd=<cmd>    the command, run by /bin/sh
              --env=<env>    KEY=VALUE; give it once per variable
              --cwd=<cwd>    working directory (default /)
            --user=<user>    user to run as (default the image's)
      --restart=<restart>    always (default), on-failure or never
                --replace    replace a service by that name
            --port=<port>    the port it listens on, which gives it a URL of its own, <service>--<name> (needs manage; impz url prints it)
  --http-port=<http_port>    then point the imp's URL at this port (impz update; needs manage)


"
`);
});

test('it pins the help of every command in the tree', async () => {
  const tree = await readCompletionTree(mainCommand);

  expect(collectNodes(tree).map((node) => node.path)).toStrictEqual([
    'impz',
    'impz create',
    'impz list',
    'impz get',
    'impz start',
    'impz stop',
    'impz sleep',
    'impz wake',
    'impz hold',
    'impz update',
    'impz fork',
    'impz move',
    'impz remove',
    'impz exec',
    'impz console',
    'impz cp',
    'impz proxy',
    'impz url',
    'impz expose',
    'impz unexpose',
    'impz policy',
    'impz set-policy',
    'impz explain',
    'impz top',
    'impz sessions',
    'impz sessions list',
    'impz sessions attach',
    'impz sessions kill',
    'impz sessions logs',
    'impz sessions read-log',
    'impz sessions remove-log',
    'impz services',
    'impz services list',
    'impz services add',
    'impz services restart',
    'impz services logs',
    'impz services remove',
    'impz checkpoints',
    'impz checkpoints list',
    'impz checkpoints create',
    'impz checkpoints restore',
    'impz checkpoints pin',
    'impz checkpoints unpin',
    'impz checkpoints remove',
    'impz grants',
    'impz grants list',
    'impz grants add',
    'impz grants remove',
    'impz images',
    'impz images add',
    'impz images alias',
    'impz images build',
    'impz images builds',
    'impz images list',
    'impz images pin',
    'impz images remove',
    'impz images unalias',
    'impz images unpin',
    'impz templates',
    'impz templates list',
    'impz templates create',
    'impz templates remove',
    'impz networks',
    'impz networks create',
    'impz networks list',
    'impz networks remove',
    'impz networks join',
    'impz networks leave',
    'impz secrets',
    'impz secrets list',
    'impz secrets add',
    'impz secrets refresh',
    'impz secrets remove',
    'impz tokens',
    'impz tokens list',
    'impz tokens create',
    'impz tokens update',
    'impz tokens whoami',
    'impz tokens remove',
    'impz tokens add-key',
    'impz tokens list-keys',
    'impz tokens remove-key',
    'impz auth',
    'impz auth client',
    'impz auth client add',
    'impz auth client update',
    'impz auth client list',
    'impz auth client remove',
    'impz auth grant',
    'impz auth grant list',
    'impz auth grant remove',
    'impz auth passkey',
    'impz auth passkey enroll',
    'impz auth passkey list',
    'impz auth passkey remove',
    'impz auth passkey reset',
    'impz identity',
    'impz identity jwks',
    'impz identity stage-key',
    'impz audit',
    'impz login',
    'impz hosts',
    'impz hosts list',
    'impz hosts use',
    'impz hosts remove',
    'impz hosts read-key',
    'impz hosts trust',
    'impz hosts untrust',
    'impz hosts list-trusted',
    'impz system',
    'impz system gc',
    'impz system copy-database',
    'impz backups',
    'impz backups list',
    'impz backups run',
    'impz backups restore',
    'impz backups check',
    'impz operations',
    'impz operations list',
    'impz operations get',
    'impz operations wait',
    'impz operations cancel',
    'impz info',
    'impz events',
    'impz bench',
    'impz mcp',
    'impz completion',
  ]);
});
