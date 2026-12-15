#!/bin/bash
# Replays fdroiddata's "fdroid build" CI job (its .gitlab-ci.yml) for one build, in
# registry.gitlab.com/fdroid/fdroidserver:buildserver-trixie. docs/fdroid.md says how to run it.
# Two changes from that job: the build user's home lives on /work, for disk space and caches, and
# Gradle runs with two workers and Kotlin in-process, since aapt2 hangs under x86_64 emulation on
# Apple silicon. Neither changes the output.
set -euxo pipefail
BUILD=${1:?usage: fdroid-build.sh <appid>:<versionCode>}
export CI_PROJECT_DIR=/work/fdroiddata
cd "$CI_PROJECT_DIR"

apt-get update
apt-get -y dist-upgrade
set +u; source /etc/profile.d/bsenv.sh; set -u

if [ ! -L "$home_vagrant" ]; then
	[ -d /work/home-vagrant ] || cp -a "$home_vagrant" /work/home-vagrant
	rm -rf "$home_vagrant" && ln -s /work/home-vagrant "$home_vagrant"
fi
rm -rf "$home_vagrant/build" "$home_vagrant/tmp" "$home_vagrant/srclibs" "$home_vagrant/metadata"
mkdir -p "$home_vagrant/.gradle"
printf 'org.gradle.workers.max=2\nkotlin.compiler.execution.strategy=in-process\n' > "$home_vagrant/.gradle/gradle.properties"
chown -R vagrant:vagrant /work/home-vagrant

sdkmanager "platform-tools" "build-tools;31.0.0"

rm -rf "$fdroidserver"
git clone --shallow-since=2026-07-13 https://gitlab.com/fdroid/fdroidserver.git "$fdroidserver"
git -C "$fdroidserver" config transfer.fsckObjects true
git -C "$fdroidserver" checkout -B master a35fdfddd9c66823987a410566a6101186e39c84
git -C "$fdroidserver" pull origin master --ff-only
export PATH="$fdroidserver:$PATH" PYTHONPATH="$fdroidserver:$fdroidserver/examples" PYTHONUNBUFFERED=true serverwebroot=/tmp

git -C "$home_vagrant/gradlew-fdroid" pull

rm -rf /tmp/fdroid-bootstrap-buildserver
git -C /tmp/ clone https://gitlab.com/fdroid/fdroid-bootstrap-buildserver.git
export BOOTSTRAP_BUILDSERVER=/tmp/fdroid-bootstrap-buildserver
git -C $BOOTSTRAP_BUILDSERVER config transfer.fsckObjects true
git -C $BOOTSTRAP_BUILDSERVER checkout -B master b33507043e6750065745dd2d8c35d3bb5c633c11
git -C $BOOTSTRAP_BUILDSERVER pull origin master --ff-only
cp $BOOTSTRAP_BUILDSERVER/roles/production_hardening/files/gitconfig "$CI_PROJECT_DIR/../.gitconfig"

for d in logs tmp unsigned build "$home_vagrant/.android" "$home_vagrant/.gradle" "$home_vagrant/metadata"; do
	test -d "$d" || mkdir "$d"
	chown -R vagrant "$d"
done
ln -s "$CI_PROJECT_DIR/tmp" "$home_vagrant/tmp"
ln -s "$CI_PROJECT_DIR/srclibs" "$home_vagrant/srclibs"
sysctl fs.inotify.max_user_watches=524288 || true
export GRADLE_USER_HOME=$home_vagrant/.gradle
TERM=${TERM:-dumb}
fdroid="sudo --preserve-env --user vagrant
	env PATH=$fdroidserver:$(sudo --user vagrant -i printenv PATH)
	env PYTHONPATH=$fdroidserver:$fdroidserver/examples
	env PYTHONUNBUFFERED=true
	env TERM=$TERM
	env HOME=$home_vagrant
	fdroid"

export keystorepass='r9aquRHYoI8+dYz6jKrLntQ5/NJNASFBacJh7Jv2BlI='
export keypass='r9aquRHYoI8+dYz6jKrLntQ5/NJNASFBacJh7Jv2BlI='
export keystore=$fdroidserver/tests/keystore.jks
keytool -changealias -alias sova -destalias ciarang \
	-keystore $keystore -storepass:env keystorepass -keypass:env keypass

apt-get install -y sudo
apt-get install -y openjdk-21-jdk-headless
update-alternatives --set java /usr/lib/jvm/java-21-openjdk-amd64/bin/java
cp -R "$CI_PROJECT_DIR/build" "$home_vagrant/build"
appid=${BUILD%:*}
cp -R "metadata/$appid.yml" "$home_vagrant/metadata"
chown -R vagrant "$home_vagrant/" "$CI_PROJECT_DIR"
pushd "$home_vagrant"
ln -s "$CI_PROJECT_DIR" "$home_vagrant/fdroiddata"
ln -s "$CI_PROJECT_DIR/../.gitconfig" "$home_vagrant/.gitconfig"
$fdroid fetchsrclibs "$BUILD" --verbose
rm "$home_vagrant/fdroiddata" "$home_vagrant/.gitconfig"
(unset CI; $fdroid build --verbose --test --refresh-scanner --on-server --no-tarball "$BUILD")
apt-get install -y sudo
popd
ls -la "$CI_PROJECT_DIR/tmp" "$CI_PROJECT_DIR/tmp/binaries" "$CI_PROJECT_DIR/unsigned" 2>/dev/null || true
./tools/build-contains-signatures.py "$BUILD" && $fdroid publish --verbose --error-on-failed "$BUILD"
echo "CI-REPLAY-DONE"
