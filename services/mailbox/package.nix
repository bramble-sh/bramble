# The self-hosted mailbox server, configured through the environment in README.md.

{
  lib,
  stdenv,
  nodejs_24,
  fetchPnpmDeps,
  pnpm_12,
  pnpmConfigHook,
  makeWrapper,
  node-gyp,
  python3,
  src ? ../..,
}:

stdenv.mkDerivation (finalAttrs: {
  pname = "bramble-mailbox";
  version = "0.0.0";

  inherit src;

  pnpmWorkspaces = [ "bramble-mailbox-server" ];
  pnpmInstallFlags = [ "--prod" ];
  # protocol.ts, shared with packages/core, resolves zod from the root node_modules.
  prePnpmInstall = "pnpmInstallFlags+=(--config.public-hoist-pattern=zod)";

  pnpmDeps = fetchPnpmDeps {
    inherit (finalAttrs)
      pname
      version
      src
      pnpmWorkspaces
      pnpmInstallFlags
      ;
    pnpm = pnpm_12;
    fetcherVersion = 5;
    hash = "sha256-C6fHqTcwioZOnyoMwb2gfeV/8LftvJU/p1wSuYuwhpc=";
  };

  nativeBuildInputs = [
    nodejs_24
    pnpm_12
    pnpmConfigHook
    makeWrapper
    node-gyp
    python3
  ];

  # The shipped prebuild links against a libstdc++ NixOS does not have at that path.
  buildPhase = ''
    runHook preBuild
    pushd node_modules/.pnpm/better-sqlite3@*/node_modules/better-sqlite3
    rm -r prebuilds
    node-gyp rebuild --release --nodedir=${nodejs_24}
    mv build/Release/better_sqlite3.node .
    rm -r build deps src binding.gyp
    install -D better_sqlite3.node build/Release/better_sqlite3.node
    rm better_sqlite3.node
    popd
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    app=$out/lib/bramble-mailbox
    mkdir -p $app/packages/core/src/sync/mailbox $app/services
    cp -r node_modules package.json LICENSE $app/
    cp packages/core/package.json $app/packages/core/
    cp packages/core/src/sync/mailbox/protocol.ts $app/packages/core/src/sync/mailbox/
    cp -r services/mailbox $app/services/
    rm -r $app/services/mailbox/src/{test,worker} $app/services/mailbox/package.nix
    find $app/services/mailbox/src -name '*.test.ts' -delete
    makeWrapper ${lib.getExe nodejs_24} $out/bin/bramble-mailbox \
      --set-default NODE_ENV production \
      --add-flags $app/services/mailbox/src/node/bin.ts
    runHook postInstall
  '';

  meta = {
    description = "Store-and-forward mailbox for Bramble sync";
    homepage = "https://bramble.sh";
    license = lib.licenses.agpl3Only;
    mainProgram = "bramble-mailbox";
    platforms = lib.platforms.linux;
  };
})
