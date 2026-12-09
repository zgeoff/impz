# Features

## Imps

- [imp-lifecycle](feature-imp-lifecycle.md): Create, list, sleep, wake, stop and destroy an imp, in
  a project with labels, and follow it in `impz events`
- [images-and-templates](feature-images-and-templates.md): List the images and the guest
  architecture, and make a template from an imp
- [dashboard](feature-dashboard.md): Manage imps in the browser at /ui/ (can't be driven: no browser
  driver, and no run builds the dashboard)
- [moves-and-backups](feature-moves-and-backups.md): Move an imp to another host, and back imps up
  off the host (can't be driven: a run starts one host and sets no backup repository)

## Access

- [tokens-and-grants](feature-tokens-and-grants.md): Make a token whose grants limit the imps it
  sees, and delete it
- [host-trust](feature-host-trust.md): Read this host's key, and trust and untrust another host's
  key
- [secrets-and-broker](feature-secrets-and-broker.md): Store a secret on the host and grant it to an
  imp, whose requests the broker signs, on a real VM

## MCP

- [mcp-service-client](feature-mcp-service-client.md): As a service client on the public MCP route,
  list the tools, read and create imps in its scope, and be refused the rest

## Inside an imp

- [exec-and-files](feature-exec-and-files.md): Run commands in an imp, copy files in and out, and
  keep services running, on a real VM
- [sleep-wake](feature-sleep-wake.md): Sleep an imp and wake it with its files and processes as they
  were, on a real VM
- [network-policy](feature-network-policy.md): Set what an imp may reach, and see the guest reach it
  or be refused, on a real VM

## Checkpoints and forks

- [checkpoints-and-forks](feature-checkpoints-and-forks.md): Checkpoint an imp, roll it back, fork
  it from a checkpoint or with its memory, and keep a pinned checkpoint after the imp, on a real VM
