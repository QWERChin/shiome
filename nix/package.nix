{
  lib,
  stdenvNoCC,
  nodejs,
  pnpm,
  fetchPnpmDeps,
  pnpmConfigHook,
  makeWrapper,
}:
let
  packageJson = builtins.fromJSON (builtins.readFile ../package.json);

  pnpmDepsSrc = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../pnpm-workspace.yaml
      ../pnpm-lock.yaml
      ../packages/shared/package.json
      ../packages/sources/package.json
      ../packages/server/package.json
      ../packages/web/package.json
    ];
  };

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.difference
      (lib.fileset.unions [
        ../package.json
        ../pnpm-workspace.yaml
        ../pnpm-lock.yaml
        ../tsconfig.base.json
        ../packages
      ])
      (lib.fileset.unions [
        (lib.fileset.maybeMissing ../packages/shared/node_modules)
        (lib.fileset.maybeMissing ../packages/shared/dist)
        (lib.fileset.maybeMissing ../packages/sources/node_modules)
        (lib.fileset.maybeMissing ../packages/sources/dist)
        (lib.fileset.maybeMissing ../packages/server/node_modules)
        (lib.fileset.maybeMissing ../packages/server/dist)
        (lib.fileset.maybeMissing ../packages/web/node_modules)
        (lib.fileset.maybeMissing ../packages/web/dist)
      ]);
  };
in
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "shiome";
  version = packageJson.version;

  inherit src;

  pnpmDeps = fetchPnpmDeps {
    inherit (finalAttrs) pname version;
    src = pnpmDepsSrc;
    inherit pnpm;
    fetcherVersion = 5;
    hash = "sha256-SKh24PvEPH33kTKyjiAbiCAUt6skoHPV/QJSLlpx5GE=";
  };

  nativeBuildInputs = [
    nodejs
    pnpm
    pnpmConfigHook
    makeWrapper
  ];

  buildPhase = ''
    runHook preBuild

    pnpm -r build

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    # Re-link only production runtime dependencies for @shiome/server and its workspace deps
    # so dev-only tooling (vite, rollup, esbuild, vitest, typescript) is excluded from $out.
    rm -rf node_modules packages/*/node_modules
    pnpm install \
      --prod \
      --offline \
      --ignore-scripts \
      --frozen-lockfile \
      --filter @shiome/server...

    local appDir="$out/lib/shiome"
    mkdir -p "$appDir/packages/shared" \
      "$appDir/packages/sources" \
      "$appDir/packages/server" \
      "$appDir/packages/web"

    cp package.json pnpm-workspace.yaml "$appDir/"
    cp -a node_modules "$appDir/node_modules"

    cp packages/shared/package.json "$appDir/packages/shared/"
    cp -a packages/shared/dist "$appDir/packages/shared/dist"
    if [ -d packages/shared/node_modules ]; then
      cp -a packages/shared/node_modules "$appDir/packages/shared/node_modules"
    fi

    cp packages/sources/package.json "$appDir/packages/sources/"
    cp -a packages/sources/dist "$appDir/packages/sources/dist"
    if [ -d packages/sources/node_modules ]; then
      cp -a packages/sources/node_modules "$appDir/packages/sources/node_modules"
    fi

    cp packages/server/package.json "$appDir/packages/server/"
    cp -a packages/server/dist "$appDir/packages/server/dist"
    if [ -d packages/server/node_modules ]; then
      cp -a packages/server/node_modules "$appDir/packages/server/node_modules"
    fi

    cp -a packages/web/dist "$appDir/packages/web/dist"

    mkdir -p "$out/bin"
    makeWrapper "${lib.getExe nodejs}" "$out/bin/shiome" \
      --add-flags "$appDir/packages/server/dist/cli.js" \
      --set-default SHIOME_WEB_DIST "$appDir/packages/web/dist" \
      --set-default NODE_ENV "production" \
      --set-default NODE_USE_ENV_PROXY "1"

    runHook postInstall
  '';

  meta = {
    description = "Shiome (潮目) personal resource subscription center";
    mainProgram = "shiome";
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
      "aarch64-darwin"
    ];
  };
})
