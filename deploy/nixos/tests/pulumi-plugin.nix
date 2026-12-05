# Builds the released v8.16.1 plugin with lib.mkPulumiPlugin and starts it in
# the build sandbox, which has no /lib64 loader: it starts only if the
# interpreter is the store's. A plugin prints its port on its first line.
# `nix flake check` builds this as checks.pulumi-plugin; it needs no KVM.
{ pkgs, mkPulumiPlugin }:

let
  plugin = mkPulumiPlugin {
    inherit pkgs;
    version = "8.16.1";
    hash = "sha256-w0I2Cr2isCYJqnQf8/ddN2jyDnDTkNQ/RYucSo1bSck=";
  };
in
pkgs.runCommand "pulumi-plugin-check" { nativeBuildInputs = [ plugin ]; } ''
  # the plugin serves until its stdin closes or the timeout stops it
  timeout 10 pulumi-resource-impz < /dev/null > port || true
  head -n 1 port
  if ! head -n 1 port | grep -Eq '^[0-9]+$'; then
    echo "the plugin's first line is not a port number" >&2
    exit 1
  fi
  touch $out
''
