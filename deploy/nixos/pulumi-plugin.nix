# pulumi-resource-impz from a GitHub release (docs/guides/nixos.md#the-pulumi-plugin).
# The release's executable is a `bun build --compile` binary linked against
# glibc, with /lib64/ld-linux-x86-64.so.2 as its ELF interpreter, which NixOS
# does not have. Only that interpreter changes, to the store's loader. A
# compiled Bun program reads its JavaScript from the end of its own file, so
# nothing else may be rewritten or stripped: no strip, no autoPatchelfHook.
{
  pkgs,
  version,
  hash,
}:

pkgs.stdenv.mkDerivation {
  pname = "pulumi-resource-impz";
  inherit version;

  src = pkgs.fetchurl {
    url = "https://github.com/zgeoff/impz/releases/download/v${version}/pulumi-resource-impz-v${version}-linux-amd64.tar.gz";
    inherit hash;
  };
  sourceRoot = ".";

  nativeBuildInputs = [ pkgs.patchelf ];

  dontConfigure = true;
  dontBuild = true;
  dontStrip = true;
  dontPatchELF = true;

  installPhase = ''
    runHook preInstall
    install -D -m 0755 pulumi-resource-impz $out/bin/pulumi-resource-impz
    patchelf --set-interpreter "$(cat $NIX_CC/nix-support/dynamic-linker)" \
      $out/bin/pulumi-resource-impz
    runHook postInstall
  '';

  meta = {
    description = "The impz Pulumi provider plugin, patched to start on NixOS";
    homepage = "https://github.com/zgeoff/impz";
    mainProgram = "pulumi-resource-impz";
    platforms = [ "x86_64-linux" ];
    sourceProvenance = [ pkgs.lib.sourceTypes.binaryNativeCode ];
  };
}
