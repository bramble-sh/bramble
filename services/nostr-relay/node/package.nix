# The node signalling relay, configured through the environment in ../README.md.

{
  lib,
  buildNpmPackage,
  nodejs_24,
  src ? ../../..,
}:

buildNpmPackage {
  pname = "bramble-relay";
  version = "0.1.1";

  src = "${src}/services/nostr-relay/node";

  nodejs = nodejs_24;
  npmDepsHash = "sha256-DT7ioENZKpBdPlx9BECA6nLbt96KZv63XkVFqREGSp8=";
  dontNpmBuild = true;

  postInstall = ''
    makeWrapper ${lib.getExe nodejs_24} $out/bin/bramble-relay \
      --add-flags $out/lib/node_modules/bramble-nostr-relay/relay.mjs
  '';

  meta = {
    description = "Signalling relay for Bramble device-to-device sync";
    homepage = "https://bramble.sh";
    license = lib.licenses.agpl3Only;
    mainProgram = "bramble-relay";
    platforms = lib.platforms.linux;
  };
}
