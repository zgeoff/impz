{
  description = "impz: Firecracker microVMs on your tailnet";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs =
    { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      eval = import ./deploy/nixos/tests/eval.nix { inherit nixpkgs pkgs self; };
      mkPulumiPlugin = import ./deploy/nixos/pulumi-plugin.nix;
    in
    {
      # The imp host on NixOS (docs/guides/nixos.md).
      nixosModules.imp = ./deploy/nixos/module.nix;
      nixosModules.default = self.nixosModules.imp;

      # The Pulumi plugin of a release, patched to start on NixOS. A flake at a
      # commit can't pin the hash of the asset built from it, so this takes the
      # version and hash (docs/guides/nixos.md#the-pulumi-plugin).
      lib.mkPulumiPlugin = mkPulumiPlugin;

      # The module's nix-unit cases, which checks.eval runs.
      tests = eval.cases;

      checks.${system} = {
        eval = eval.check;
        pulumi-plugin = import ./deploy/nixos/tests/pulumi-plugin.nix { inherit pkgs mkPulumiPlugin; };
        vm = import ./deploy/nixos/tests/vm.nix { inherit pkgs self; };
      };

      formatter.${system} = pkgs.nixfmt;
    };
}
