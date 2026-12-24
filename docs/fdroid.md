# F-Droid

F-Droid builds every app it lists from source on its own Debian buildserver. Bramble wants F-Droid
to ship **our** signed APK instead of one signed with F-Droid's key, so that a GitHub install and an
F-Droid install are the same app and either can update the other. Two different signing keys would
mean uninstalling to switch, and uninstalling wipes the vault on the phone.

F-Droid allows that when its build of a tag matches ours byte for byte ("reproducible builds"). It
then copies our signature onto its own build and publishes that. A version that doesn't match is
simply not published. This has to be on in the first merge request: without it F-Droid signs with
its own key from the start, and that can never change.

The recipe is [`fdroid/app.bramble.mobile.yml`](fdroid/app.bramble.mobile.yml). It lands as
`metadata/app.bramble.mobile.yml` in [fdroiddata](https://gitlab.com/fdroid/fdroiddata).

## What makes it work

- **The build reproduces.** Android releases build on CI as x86_64 Linux and are checked daily
  against a rebuild ([reproducible-builds.md](reproducible-builds.md)). The recipe installs the
  same pinned tools as `docker/reproducible-android.sh`: Rust 1.100.1, cargo-ndk 4.1.2, wasm-pack
  0.13.1, NDK 27.3.13750724, Node 24. A bump to any of them in `android-release.yml` goes in the
  recipe too. So does pnpm: the recipe installs the version `packageManager` names at the built
  commit (10.33.0 for 0.40.0, 12.29.0 for later releases).
- **wasm-bindgen is built from source, on both sides.** F-Droid doesn't allow the prebuilt
  wasm-bindgen that wasm-pack downloads. `scripts/install-wasm-bindgen.sh` builds the version
  `packages/core-rust/Cargo.lock` names from crates.io, and wasm-pack then uses that one. The
  release, the daily check and the recipe all run it, so a new wasm-bindgen needs no recipe change.
- **0.40.0 was the exception.** It shipped with the prebuilt wasm-bindgen, which writes the git
  commit it was built from into the WASM: `0.2.121 (49457f2db)`, where a crates.io build writes
  `0.2.121`. That was the only difference, so its recipe set `WBG_VERSION=49457f2db`. 0.41.0 is the
  first release built with the script.
- **Signing only adds a signature.** F-Droid moves our signature onto its build with
  `apksigcopier`, which needs every other byte of the two APKs equal. `apksigner` normally rewrites
  the zip padding as it signs, so `scripts/release.ts` signs with `--alignment-preserved`. Gradle
  already aligns native libs to 16 KB. Releases up to 0.39.1 were signed without it, and F-Droid
  can't publish them.
- **Nothing in the build runs TypeScript through Node.** Debian's Node is compiled without
  TypeScript support, so the Capacitor config is `capacitor.config.json`. A new build step that
  runs a `.ts` file with `node` would break F-Droid's build while CI stays green.
- **versionCode is in the source.** `build.gradle` holds it, and `pnpm release android` bumps it,
  so a rebuild of a tag carries the same number.
- **The store listing is in the repo.** fdroidserver reads `fastlane/metadata/android/<locale>/`
  at the repo root only, so it must stay there. Each release writes its notes to
  `changelogs/<versionCode>.txt`. F-Droid shows only the first 500 characters and reports longer
  notes, so `pnpm release android` refuses them.
- **The same native libraries for every ABI.** JNA's AAR carries `libjnidispatch.so` for seven
  ABIs, and `vault_crypto` is built for four. F-Droid reports an APK whose ABIs hold different
  libraries, so `build.gradle` keeps only the four in `abiFilters`. A new ABI goes in both
  `scripts/build-crypto-ffi.sh` and that list. 0.42.0 is the first release with the filter.
- **R8 shrinks the release build but renames nothing.** F-Droid asked for R8, for the size, so
  `build.gradle` sets `minifyEnabled` and `shrinkResources`, and `proguard-rules.pro` has
  `-dontobfuscate` and keeps JNA and the uniffi bindings whole: JNA binds the Rust functions and
  reads its structures by name. A new library that finds code by name needs a keep rule there. It
  took the 0.42.0 tree's APK from 17.7 to 15.0 MB (`classes.dex` from 9.9 to 2.0 MB unpacked), and
  two builds of the same tree came out byte-identical.
- **No update card.** An install from F-Droid or Obtainium makes no update check and shows no card
  ([mobile-update-notice.md](mobile-update-notice.md)).

## Node from Debian

The reviewer asked for Node and rustup from Debian packages. trixie ships Node 20 and Capacitor
needs 22, so the recipe adds forky (Debian testing, Node 24) as an apt source and installs
`nodejs` and `npm` from it. Releases build with Node 24 from nodejs.org; the bundler's output has
not depended on Node's minor version.

## Scanner

F-Droid's scanner runs after `prebuild` and before `build`. A reviewer asked that nothing be built
in `prebuild`, so `prebuild` only installs npm packages and `build` compiles everything, and the
scanner sees the source and the packages, never our own output. Every `scanignore` and `scandelete`
path must cover at least one file the scanner flags when it runs, or the scan fails.

- `scandelete: node_modules`: deletes every prebuilt binary that npm packages bring (esbuild,
  workerd, biome, the native `tsc`, sharp's libvips, a few `.wasm` files). The Android build runs
  none of them: `vite build` bundles with Rolldown.
- `scanignore`: Capacitor's `capacitor-cordova-android-plugins.tar.gz`. `cap sync android`
  unpacks it into `android/capacitor-cordova-android-plugins/` on every run, and Gradle builds that
  folder. It holds a `build.gradle` and an `AndroidManifest.xml`, nothing compiled.
- `scandelete`: also the test fixtures (zips and one `.bin`) that never reach the app, and the
  entry-icons sources (`notion.so.png` reads as a shared library). They're deleted before `build`
  runs, so the build mustn't read them. A new binary fixture anywhere in the repo, or a file whose
  name contains `.so.`, `.jar` or `.apk`, needs adding here.
- `scandelete: clients/desktop/vendor`: the scanner fails a `Cargo.toml` or `package.json` with no
  lockfile in its own folder or any folder above it. The desktop app's patched `authenticator`
  crate is locked by `clients/desktop/src-tauri/Cargo.lock`, a sibling folder, which the scanner
  doesn't look in. A new crate or npm package outside a locked folder needs adding here too.

## Submitting

The first merge request, [!43708](https://gitlab.com/fdroid/fdroiddata/-/merge_requests/43708), was
closed on 2026-08-11, reopened on 2026-12-15 with the recipe for 0.40.0, and moved to 0.41.0 on
2026-12-18 and to 0.42.0 on 2026-12-19. To send a new recipe:

1. Cut an Android release. 0.40.0 was the first with `--alignment-preserved` signing and the JSON
   Capacitor config.
2. Point the build entry and `CurrentVersion` at it: `versionName`, `versionCode`, and `commit`
   as the full hash of the `<version>-android` tag.
3. In the fork: copy the recipe to `metadata/app.bramble.mobile.yml`, run `fdroid rewritemeta
   app.bramble.mobile` and `fdroid lint app.bramble.mobile` (both should change and report
   nothing), commit, push to `app.bramble.mobile`.
4. Open or update the merge request. Its `fdroid build` job builds the tag and compares it with
   the GitHub APK. A green pipeline that produced no APK means the build was skipped.
5. Read the merge request's **Reports** tab as well. `check_apk` and `check_source_code` pass even
   with findings, and list them only there; reviewers ask for them to be fixed. On 0.41.0 they
   were the extra ABIs, the notes length and R8.

After it's merged, F-Droid finds each new `<version>-android` tag by itself (`UpdateCheckMode:
Tags`) and reads the version from `build.gradle`, copying the last build entry. A release that
changes a pinned tool (pnpm, or anything in `android-release.yml`) needs a merge request with the new
entry instead.

## Checking a build before F-Droid does

`docker/fdroid-build.sh` replays fdroiddata's `fdroid build` CI job: F-Droid's buildserver image,
the fdroidserver commit that job pins, the scanner, and the comparison with the GitHub APK. It needs
Docker and about 12 GB, and takes 20 minutes to an hour under emulation on Apple silicon.

```sh
cd <roomy directory>
git clone --depth 1 --filter=blob:none --sparse https://gitlab.com/fdroid/fdroiddata.git
git -C fdroiddata sparse-checkout set config tools
mkdir -p fdroiddata/metadata fdroiddata/srclibs
cp <repo>/docs/fdroid/app.bramble.mobile.yml fdroiddata/metadata/
cp <repo>/docker/fdroid-build.sh .
docker run --rm --platform linux/amd64 -v "$PWD":/work \
  registry.gitlab.com/fdroid/fdroidserver:buildserver-trixie \
  bash /work/fdroid-build.sh app.bramble.mobile:<versionCode>
```

F-Droid's unsigned APK lands in `fdroiddata/tmp/`. With `Binaries:` in the recipe, the build itself
compares it with the release and fails with "compared built binary to supplied reference binary but
failed" when they differ.

Checked 2026-12-15 on 0.40.0, the first release signed with `--alignment-preserved`: the scanner
passed, and `fdroid build` reported "compared built binary to supplied reference binary
successfully" with our signer. Checked again 2026-12-16 after moving the build from `prebuild` to
`build`, and again after deleting `node_modules` binaries and building wasm-bindgen from source,
with the same result. Checked 2026-12-18 on 0.41.0, the first release built with
`scripts/install-wasm-bindgen.sh` and pnpm 12: the scan passed, and its build matched the release
with our signer. Checked 2026-12-19 on 0.42.0, the first release with `abiFilters`: the same 45
scanner removals, and its build matched the release with our signer, in 18 minutes from an
empty cache. Checked 2026-12-22 on 0.42.1: one more removal, its new import fixture, and a match
in 14 minutes with the tools cached. Checked 2026-12-24 on 0.42.2, the first release with R8 and
Rust 1.100.1: the scan failed on the desktop app's vendored crate until the recipe deleted it, and
then the build matched the release with our signer, in 19 minutes with no Rust tools cached.
Before that, 0.39.1 matched byte for byte only once padded the way `apksigner` padded it.

The replay keeps `home-vagrant/` between runs for its caches, so `cargo install` skips a tool
already there ("Ignored package ... is already installed"). After changing how the recipe builds a
tool, run `cargo uninstall --root home-vagrant/.cargo <crate>` or delete `home-vagrant/.cargo`
first; F-Droid's buildserver always starts empty.

Under emulation `cargo install` can hang with finished `rustc` processes never reaped (zombies, no
CPU). That's the emulator, not the recipe: stop the container and run it again.

## Things a reviewer may still ask about

- `npm install -g pnpm`: pnpm isn't packaged in Debian. From pnpm 12 the npm package installs a
  prebuilt native binary (`@pnpm/exe.linux-x64`) rather than JavaScript.
- `sdkmanager "platforms;android-37.0"`: yubikit 3.2+ needs API 37 to compile against.
