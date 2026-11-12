{
  description = "Minecraft agent checks and sandbox images";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/e513db7b0a65def6f6e17bb55195dfe510871944";

  outputs =
    { nixpkgs, ... }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      devShells = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
        in
        {
          default =
            assert pkgs.lib.assertMsg (pkgs.podman.version == "5.8.9") "Recheck sandbox isolation before changing Podman";
            pkgs.mkShell {
            packages = [
              pkgs.bun
              pkgs.ktfmt
              pkgs.shellcheck
            ];
            env = pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
              LD_LIBRARY_PATH = pkgs.lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib ];
              LAMO_SANDBOX_PODMAN = "${pkgs.podman}/bin/podman";
            };
          };
        }
      );

      packages = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ] (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          images = import ./sandbox/image.nix { inherit pkgs; };
        in
        {
          sandbox-image = images.runtime;
          sandbox-probe-image = images.probe;
          default = images.runtime;
        }
      );
    };
}
