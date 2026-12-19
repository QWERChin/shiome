{
  description = "Shiome (潮目) — personal resource subscription center";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    {
      self,
      nixpkgs,
    }:
    let
      supportedSystems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems =
        f:
        nixpkgs.lib.genAttrs supportedSystems (
          system:
          f {
            inherit system;
            pkgs = import nixpkgs { inherit system; };
          }
        );
    in
    {
      packages = forAllSystems (
        { pkgs, ... }:
        let
          shiome = pkgs.callPackage ./nix/package.nix {
            nodejs = pkgs.nodejs_24;
          };
        in
        {
          inherit shiome;
          default = shiome;
        }
      );

      apps = forAllSystems (
        { system, pkgs, ... }:
        {
          default = {
            type = "app";
            program = pkgs.lib.getExe self.packages.${system}.default;
            meta = {
              description = "Run Shiome (潮目) server and Web UI";
            };
          };
        }
      );

      devShells = forAllSystems (
        { pkgs, ... }:
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_24
              pkgs.pnpm
              pkgs.sqlite
            ];

            shellHook = ''
              echo "Shiome (潮目) dev shell ready:"
              echo "  node:   $(node --version)"
              echo "  pnpm:   $(pnpm --version)"
              echo "  sqlite: $(sqlite3 --version | awk '{print $1}')"
              echo "  cmds:   pnpm build | pnpm typecheck | pnpm test | ./scripts/demo.sh"
              echo "  note:   keep SHIOME_DATA_DIR outside the repository (e.g. \$(mktemp -d))"
            '';
          };
        }
      );

      nixosModules =
        let
          module = import ./nix/module.nix {
            defaultPackage = system: self.packages.${system}.default;
          };
        in
        {
          default = module;
          shiome = module;
        };
    };
}
