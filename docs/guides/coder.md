# Run Claude Code in a coding imp

Use the `coder` example image to work on a GitHub repository with Claude Code. Keep your credentials
on the host with the [credential broker](../architecture/network/guest-credentials.md).
[Scan any Docker image](./images.md#build-and-scan-the-example-coding-image) you build from this
example before sharing it.

## Build the image and grant access

1. Use an impz token with host-wide `manage` access to
   [build the `coder` image](./images.md#build-and-scan-the-example-coding-image) and add secrets.

2. [Add your Claude subscription token or API key](./connectors.md#add-a-claude-credential) as
   `claude`. [Add a GitHub token](./connectors.md#secrets-and-grants) as `gh` with the repository
   access and write permissions you need.

3. Boot the imp and grant access to Claude and GitHub.

   ```bash
   impz new box --image coder
   impz grant box claude
   impz grant box gh
   impz exec box --require broker -- gh api user --jq .login
   ```

   Check that the last command prints your GitHub login. If the command fails, follow the
   [broker checks](./connectors.md#requiring-the-broker).

4. Open a fresh shell to get the proxy settings and credential placeholders.

   ```bash
   impz exec -t box --require broker -- bash
   ```

5. In the fresh shell, clone the repository over HTTPS and start Claude Code. Replace `<owner>` and
   `<repo>` with the repository owner and name.

   ```bash
   git clone 'https://github.com/<owner>/<repo>.git' "/root/<repo>"
   cd "/root/<repo>"
   git config user.name '<your name>'
   git config user.email '<your email>'
   claude
   ```

   If Claude Code asks to use the API key, approve the request. Send a prompt and check that Claude
   replies. If Claude Code asks you to sign in, check the Claude grant and start a fresh shell.
   If you cannot push or create a pull request after cloning the repository, check the GitHub
   token's write permissions.
