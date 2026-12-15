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
  same pinned tools as `docker/reproducible-android.sh`: Rust 1.95.0, cargo-ndk 4.1.2, wasm-pack
  0.13.1 (newer ones build wasm-bindgen from source and change the WASM), NDK 27.3.13750724, Node
  24. A bump to any of them in `android-release.yml` goes in the recipe too.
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
  `changelogs/<versionCode>.txt`.
- **No update card.** An install from F-Droid or Obtainium makes no update check and shows no card
  ([mobile-update-notice.md](mobile-update-notice.md)).

## Node from Debian

The reviewer asked for Node and rustup from Debian packages. trixie ships Node 20 and Capacitor
needs 22, so the recipe adds forky (Debian testing, Node 24) as an apt source and installs
`nodejs` and `npm` from it. Releases build with Node 24 from nodejs.org; the bundler's output has
not depended on Node's minor version.

## Scanner

F-Droid's scanner runs after `prebuild`, so it sees what the build generated. Every `scanignore`
and `scandelete` path must exist at that point, and every `scanignore` must match something, or
the scan fails.

- `scanignore`: the Rust libraries and the WASM the app is built from, and `node_modules/.pnpm`,
  where npm packages keep their prebuilt binaries.
- `scandelete`: Cargo's `target/`, the other generated copies, and the test fixtures (zips and one
  `.bin`) that never reach the app. A new binary fixture anywhere in the repo needs adding here.

## Submitting

The first merge request, [!43708](https://gitlab.com/fdroid/fdroiddata/-/merge_requests/43708), was
closed on 2026-08-11. Its branch `app.bramble.mobile` on the fork still exists, so it can be
reopened with the new recipe:

1. Cut an Android release with `--alignment-preserved` signing and the JSON Capacitor config (the
   first after 0.39.1).
2. Point the build entry and `CurrentVersion` at it: `versionName`, `versionCode`, and `commit`
   as the full hash of the `<version>-android` tag.
3. In the fork: copy the recipe to `metadata/app.bramble.mobile.yml`, run `fdroid rewritemeta
   app.bramble.mobile` and `fdroid lint app.bramble.mobile` (both should change and report
   nothing), commit, push to `app.bramble.mobile`.
4. Reopen the merge request. Its `fdroid build` job builds the tag and compares it with the GitHub
   APK. A green pipeline that produced no APK means the build was skipped.

After it's merged, F-Droid finds each new `<version>-android` tag by itself (`UpdateCheckMode:
Tags`) and reads the version from `build.gradle`. Nothing else is needed per release.

## Checking a build before F-Droid does

`docker/fdroid-build.sh` replays fdroiddata's `fdroid build` CI job: F-Droid's buildserver image,
the fdroidserver commit that job pins, the scanner, and the comparison with the GitHub APK. It needs
Docker and about 12 GB, and takes about an hour under emulation on Apple silicon.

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

F-Droid's unsigned APK lands in `fdroiddata/tmp/`. With `binary:` in the recipe, the build itself
compares it with the release and fails with "compared built binary to supplied reference binary but
failed" when they differ.

Checked 2026-12-14 on 0.39.1, with its Capacitor config swapped for the JSON one: the scanner
passed, and F-Droid's build matched the published APK byte for byte once padded the way `apksigner`
padded it. 0.39.1 itself fails the check, since it predates `--alignment-preserved`.

## Things a reviewer may still ask about

- `npm install -g pnpm`: pnpm isn't packaged in Debian.
- wasm-pack downloads the prebuilt wasm-bindgen that `Cargo.lock` names, as on CI. Newer
  wasm-pack builds it from source without a lockfile, which gave a different WASM.
- `sdkmanager "platforms;android-37.0"`: yubikit 3.2+ needs API 37 to compile against.
