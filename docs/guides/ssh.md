# Connect to an imp over SSH

Use a key with access to the imp to open a shell, connect an editor, or transfer files over SSH. Use
the imp's name as the SSH user and verify the gateway's host key on your first connection. Use a
remote forward when a program in the imp needs to reach a service on your machine.

## Set up

1. If your key already has access, skip to step 2. To grant SSH access to imps outside projects with
   names matching `dev-*`, run the command below with host-wide `manage` access. If you lack that
   access, ask the host owner to bind your key. For an imp in a project,
   [grant access to that project](./tokens.md).

   ```sh
   impz tokens create workshop --scope exec --imps 'dev-*' --ssh-key ~/.ssh/id_ed25519.pub
   ```

   If you already have a token with the right access, use
   `impz tokens add-key workshop ~/.ssh/id_ed25519.pub`. Use an Ed25519, ECDSA, or RSA public key
   with the key type first. If your key is in `authorized_keys` on the host, follow
   [the migration steps](#keys-bound-to-tokens). The CLI prints the token secret once when you
   create the token. Use your SSH key to log in.

2. Connect to an imp your key can access. Here, `imp` is the host's tailnet name. For an imp in a
   project, use `project/name` as the SSH user. You can also use the imp's ID.

   ```sh
   ssh -i ~/.ssh/id_ed25519 dev-workshop@imp
   ```

   On the first connection, compare the fingerprint in the SSH prompt with the `SHA256:` fingerprint
   in the host's impd startup log. Accept the key only if the fingerprints match. For a local dev
   instance, connect to `127.0.0.1` on port `2222` plus the value of `IMP_DEV_PORT_OFFSET`. If you
   cannot reach the gateway, check the host's SSH port and network settings.

3. Check that you get a shell as the image's user. A successful login wakes a sleeping imp. If you
   get `Permission denied (publickey)`, check the imp name, the key your client offers, and whether
   the token grants `exec` on that imp. If login succeeds but the shell fails to start, check stderr
   for a wake error.

Close the SSH connection when you want the imp to sleep on its idle timeout. The connection keeps
the imp awake even after the last command ends. If you see a
[post-quantum key exchange warning](https://www.openssh.org/pq.html), the gateway does not offer a
post-quantum exchange. See
[how the gateway starts an imp](../architecture/overview.md#host-and-guest-processes).

### Open the imp in an editor

1. Add a host alias to `~/.ssh/config`. Use the same host, imp name, and key that worked in your
   shell.

   ```sshconfig
   Host dev-workshop.imp
     HostName imp
     User dev-workshop
     IdentityFile ~/.ssh/id_ed25519
   ```

2. Choose `dev-workshop.imp` in the editor's SSH connection picker and open a folder in the imp. If
   the connection fails, run `ssh dev-workshop.imp` to check the alias and see the SSH error.

## Keys bound to tokens

If you own the host and intend to grant access to every imp, put an unbound public key on its own
line in `<data>/ssh/authorized_keys`. On a standard server, the data directory is `/var/lib/imp`.
Allow only the owner to write to the SSH directory and key file. The gateway picks up valid file
changes on the next login. Check the impd log for skipped lines if you used options such as `from=`
or `restrict`.

Follow these steps to move a key from the file to a token.

1. Remove the public key's line from `authorized_keys`. New logins with that unbound key stop until
   you bind it. The gateway refuses to bind a listed key even when file logins are disabled.
2. Bind the key using [the setup steps](#set-up). Open a fresh connection to an imp the token
   covers. You now log in with that token's access.
3. Once you have moved every key that still needs access, set `IMP_SSH_AUTHORIZED_KEYS=false` on the
   host and restart impd. Only token-bound keys can open new SSH connections.

If someone later adds a bound key to the file, the gateway still uses its token. Remove the file
entry before unbinding the key or deleting the token. When you revoke a bound key or its token, impd
closes the affected SSH connections. Existing sessions opened with a file key keep their access
until they close.

When someone changes an imp's project or labels so that a token no longer covers the imp, impd
refuses new commands, file transfers and forwards on that imp from SSH connections open with the
token. Those already running continue, but impd closes each new connection to an open `ssh -R`
listener. See [authorization](../architecture/access/authorization.md) and
[restarting the host](./operations.md#restart-the-host).

## File transfers

1. Use `scp` with SFTP or open `sftp` when the image's user has access to the files. Use `impz cp`
   when you need to copy as root or set the owner of an upload. For uploads and downloads with
   `impz cp`, use a token with [`manage` access](./tokens.md#scopes) on the imp.

   ```sh
   scp notes.txt dev-workshop@imp:/tmp/
   sftp dev-workshop@imp
   ```

   If you use legacy `scp -O` or `rsync` over SSH, install the matching command in the image.

2. For `impz cp`, check the destination before you copy. If you copy into an existing directory, the
   source keeps its name. Otherwise the copy takes the destination's name. For a relative path
   inside the imp, start from the image user's home directory. Prefix a local path with `./` if it
   could look like an imp name followed by a colon.

   ```sh
   impz cp ./site dev-workshop:/srv
   impz cp --owner www-data ./site dev-workshop:/srv/preview
   impz cp dev-workshop:/var/log/app.log .
   ```

   If `/srv` exists as a directory and `/srv/preview` is absent, the uploads create `/srv/site` and
   `/srv/preview`. The download creates `./app.log`. By default, new files and directories in the
   imp take the owner and group of the directory where you copy them. With `--owner`, select a user
   or ID and an optional group or group ID. Existing directories keep their owner and mode. You
   create local copies as your local user.

3. Check the result before relying on the copy. Files and newly created directories keep their
   permission bits and modification times. The copy clears setuid and setgid and preserves the
   sticky bit. Symlinks stay symlinks. Hard links become separate files. Uploads turn all-zero
   blocks into holes. Downloads write the zeros. Check warnings for skipped sockets, devices, and
   FIFOs even if the command succeeds. If extraction refuses an entry, check which entries reached
   the destination. Check any destination symlink before copying. You can copy to a directory
   through a symlink in the destination path. Extraction refuses to write through symlinks inside
   the copy tree.

For a large tree of text over a slow link, run a compressed transfer from a shell with pipeline
failure reporting enabled. Run this from the local directory where you want the `site` tree. You
need `tar` with gzip support on both sides and read access as the image's user.

```sh
set -o pipefail
impz exec dev-workshop -- tar czf - -C /srv site | tar xzf -
```

If an older guest agent reports `AGENT_OUTDATED`,
[stop and start the imp to update it](./operations.md#upgrade).

## Reach a service in the imp

Run `ssh -N -L 8080:localhost:8080 dev-workshop@imp` to reach the imp's loopback port `8080` at
`localhost:8080` on your machine. If SSH refuses the target, check that you named the imp's loopback
address or a Unix socket the image's user can open. The gateway resolves relative socket targets
from the imp's root. Choose a socket outside `/run/imp/`.

## Forward your SSH agent

1. Forward your agent only if you trust the image's user and root in the imp. They can ask your
   agent to sign while you are connected. Use `ssh-add -c` on your machine if you want to confirm
   each use of a key.
2. Open a shell with `ssh -A dev-workshop@imp`. Run `ssh-add -l` in the imp to check that you can
   see your local agent's keys. If the check fails, confirm that your local agent is running and has
   the key. If the guest reports that forwarding is unavailable, update its agent. Close the SSH
   connection when you finish.

## Remote forwards

1. Use a Unix socket to forward a service that acts with your credentials. Only the image's user and
   root can connect to the socket, which has mode `0600`. Pick an absolute guest path in an existing
   directory writable by the image's user, outside `/run/imp/`. Use a path reserved for this forward
   because the agent can replace an existing socket. If you use a TCP forward, every user in the imp
   can connect to it on `127.0.0.1`.

2. Start the forward from your machine. Run one command for the endpoint you chose. Use the SSH key
   from setup, or use `impz proxy --reverse` with a token that grants `exec` on the imp.

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -R 9000:localhost:8080 dev-workshop@imp
   ssh -N -o ExitOnForwardFailure=yes -R /tmp/preview.sock:/tmp/workshop.sock dev-workshop@imp
   impz proxy dev-workshop --reverse 9000:8080
   impz proxy dev-workshop --reverse /tmp/preview.sock:/tmp/workshop.sock
   ```

   Starting the forward wakes the imp. For the TCP examples, connect from the imp to
   `127.0.0.1:9000` to reach port `8080` on your machine. For the socket examples, connect to
   `/tmp/preview.sock` to reach your local `/tmp/workshop.sock`. With `impz proxy`, you can use
   guest port `0` or leave the guest socket path empty. Read the assigned address from the CLI
   output. If the listener starts but a connection fails, check that the local service is listening
   at the requested address. If SSH refuses the forward at startup, check the impd log for the
   reason.

3. Keep the command open while you need the forward. An SSH connection keeps the imp awake. If you
   force the imp to sleep, start the SSH forward again. With `impz proxy`, forwarded connections
   keep the imp awake, and the imp can sleep with an idle listener. Sleep closes the listener. The
   CLI waits for another request to wake the imp and then listens again. It also retries after
   losing the listener while the imp is awake or losing contact with impd. Check the new address if
   you asked impz to pick one. Stop the command with Ctrl-C when you finish.

If you use `openReverseForward` from `@impz/client`, accept each connection reported through
`onConnection` and relay it to your service. When `ended` resolves with `kind: 'lost'`, check the
imp's state. Open a fresh listener if the imp stays running. If the imp sleeps, wait for a separate
request to wake it before reopening.
