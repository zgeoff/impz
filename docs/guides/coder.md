# Run Claude Code in a coding imp

Build the example image to work on a GitHub repository with Claude Code. Give the imp access to your
Claude and GitHub accounts through the
[credential broker](../architecture/network/guest-credentials.md). If you build a Docker image from
this example, scan its layers for saved logins and tokens before sharing it.

## Build the image and grant access

1. From the repo root, build the image for the x86-64 host where you plan to run the imp. Use an
   impz token with host-wide `manage` access to build the image and add secrets.

   ```bash
   impz image build images/examples/coder --name coder
   ```

   You can now boot `coder` on that host. If a download fails, check the build output for the
   failing URL or checksum.

2. For a Claude subscription, run `claude setup-token` on your own machine. Paste the resulting
   token at the prompt for this command.

   ```bash
   impz secret add claude --kind static --hosts api.anthropic.com --env CLAUDE_CODE_OAUTH_TOKEN
   ```

   For a Claude API key, use `impz secret add claude --preset anthropic` and paste the key at its
   prompt. Either command stores the credential on the impz host.

3. Run `impz secret add gh --preset github` and paste a GitHub token at the prompt. Choose a token
   with access to the repository and permission for the changes you plan to push.

4. Boot the imp and grant both secrets. Check that the last command prints the GitHub login you
   expect.

   ```bash
   impz new box --image coder
   impz grant box claude
   impz grant box gh
   impz exec box --require broker -- gh api user --jq .login
   ```

   If GitHub refuses the request, check the token and its access. Use `impz audit box` to see
   requests the broker sent with a credential and `impz audit box --kind refused` to see its
   refusals.

5. Open a fresh shell and clone over HTTPS. Replace `<owner>` and `<repo>` with the repository owner
   and name.

   ```bash
   impz exec -t box --require broker -- bash
   ```

   In that shell, run these commands.

   ```bash
   git clone 'https://github.com/<owner>/<repo>.git' "/root/<repo>"
   cd "/root/<repo>"
   git config user.name '<your name>'
   git config user.email '<your email>'
   claude
   ```

   If Claude Code asks to use the API key, accept it. Send a prompt and check that Claude replies.
   If Claude Code asks you to sign in, check the Claude grant and start a fresh shell. A shell
   started before the grants keeps its old environment.

   Use the HTTPS remote to push. If push or pull request creation fails after a successful clone,
   check the token's write permissions.

## Scan a Docker image before sharing it

1. From the repo root, build a separate local Docker image so you can scan its original layers. Run
   the scan where you have Docker and `jq`.

   ```bash
   docker build -t coder images/examples/coder
   ```

2. Scan the local image.

   ```bash
   images/examples/coder/check-no-secrets.sh coder
   ```

   Wait for `check-no-secrets: ok` and check separately for any other credentials before you share
   the image. The script looks for known login files, credential variables in image settings, and
   Anthropic and GitHub token patterns in text files, image settings and build history. If the
   script finds a credential, fix the build input that introduced it, rebuild and scan again.
   Removing a file in a later Docker layer leaves the earlier copy in the image.
