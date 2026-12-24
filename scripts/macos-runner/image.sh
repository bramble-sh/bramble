#!/usr/bin/env bash
# Builds the base VM that the macOS release jobs run in when GitHub's macOS runners are unavailable
# (docs/ci-releases.md, "Our own macOS runners"). host.sh never starts it, only throwaway clones.
#
# Nothing secret goes in: no Apple ID, no keys, no tokens. Everything is checked before it goes in:
# Xcode against Apple's signature, Homebrew and the runner against their GitHub release digests,
# rustup-init against its published SHA-256.
#
# Once, by hand:
#   tart create --from-ipsw latest --disk-size 120 bramble-macos-base
#   tart run bramble-macos-base
#     Setup Assistant: account "admin", a password of your choice, no Apple ID, every optional
#     thing off. System Settings > General > Sharing: Remote Login on. Leave it running, logged in.
#   The first run stops and prints two commands that take that password, once, to let this Mac's
#   key in and give admin passwordless sudo. The password isn't used after that.
# Then, with one <version>=<.xip or Xcode.app> per Xcode the release workflows select:
#   scripts/macos-runner/image.sh 26.4=~/Downloads/Xcode_26.4.xip 27.2=/Applications/Xcode.app
#
# Running it again on the same base adds or replaces what it's given; to start clean, delete the
# VM and begin from `tart create`.
set -euo pipefail

VM="${BRAMBLE_RUNNER_BASE:-bramble-macos-base}"
KEY="$HOME/.ssh/bramble-runner"
KNOWN="$HOME/.ssh/bramble-runner-known_hosts"
STATE="$HOME/Library/Application Support/bramble-macos-runner"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

die() { echo "image.sh: $*" >&2; exit 1; }
step() { printf '\n== %s\n' "$*"; }

[ $# -gt 0 ] || { sed -n '2,21p' "$0"; exit 2; }
for arg in "$@"; do
	case "$arg" in *=*.xip | *=*.app) ;; *) die "expected <version>=<path to .xip or .app>, got $arg" ;; esac
done

ip="$(tart ip --wait 120 "$VM")" || die "$VM isn't running"
first=(-o UserKnownHostsFile="$WORK/known_hosts" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10)
vm() { ssh -i "$KEY" -o IdentitiesOnly=yes "${first[@]}" "admin@$ip" "$@"; }
put() { scp -q -i "$KEY" -o IdentitiesOnly=yes "${first[@]}" "$1" "admin@$ip:$2"; }

# A GitHub release asset's URL and digest, picked by a jq test on its name.
asset() {
	gh api "repos/$1/releases/latest" \
		--jq ".assets[] | select(.name | test(\"$2\")) | \"\\(.browser_download_url) \\(.digest)\""
}
fetch() { # url sha256:digest file
	curl -fsSL -o "$3" "$1"
	[ "sha256:$(shasum -a 256 "$3" | cut -d' ' -f1)" = "$2" ] || die "$1 doesn't match its digest $2"
}

step "Key login and passwordless sudo"
[ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N "" -C "bramble-macos-runner" -f "$KEY"
if ! vm 'sudo -n true' 2>/dev/null; then
	cat <<EOF

Let this Mac's key in and give admin passwordless sudo. Each command asks for the VM's password:
  ssh-copy-id -i $KEY.pub -o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=no admin@$ip
  ssh -t -i $KEY -o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=no admin@$ip \\
    'echo "admin ALL=(ALL) NOPASSWD: ALL" | sudo tee /etc/sudoers.d/admin >/dev/null && sudo chmod 440 /etc/sudoers.d/admin'
Then run image.sh again.
EOF
	exit 1
fi
vm 'printf "PasswordAuthentication no\nKbdInteractiveAuthentication no\n" | sudo tee /etc/ssh/sshd_config.d/100-bramble.conf >/dev/null'

step "Guest settings"
vm 'sudo pmset -a sleep 0 displaysleep 0 disksleep 0 && sudo mdutil -a -i off >/dev/null'
vm 'sudo softwareupdate --schedule off >/dev/null 2>&1 || true'
vm 'sudo ln -sf /usr/share/zoneinfo/UTC /etc/localtime'
# The host's DNS forwarder for VMs can't be relied on (a VPN or firewall on the host breaks it), and
# Softnet lets VMs reach public addresses anyway: Quad9, which keeps no logs of who asked.
vm 'networksetup -listallnetworkservices | tail -n +2 | while read -r svc; do sudo networksetup -setdnsservers "$svc" 9.9.9.9 149.112.112.112; done'
vm 'for k in AutoSubmit ThirdPartyDataSubmit; do sudo defaults write "/Library/Application Support/CrashReporter/DiagnosticMessagesHistory.plist" "$k" -bool false; done'
vm 'curl -fsS -o /dev/null --max-time 15 https://github.com' || die "the VM can't reach github.com"

for arg in "$@"; do
	ver="${arg%%=*}"
	src="${arg#*=}"
	src="${src/#\~/$HOME}"
	app="/Applications/Xcode_$ver.app"
	step "Xcode $ver from $src"
	if [ "${src##*.}" = xip ]; then
		pkgutil --check-signature "$src" | grep "Status: signed Apple Software" >/dev/null || die "$src isn't signed by Apple"
		mkdir "$WORK/xip-$ver"
		(cd "$WORK/xip-$ver" && xip --expand "$src")
		expanded=("$WORK/xip-$ver"/Xcode*.app)
		dir="$WORK/xip-$ver"
		name="$(basename "${expanded[0]}")"
	else
		codesign --verify --deep --strict "$src" || die "$src fails its code signature"
		codesign -dvv "$src" 2>&1 | grep "^Authority=Software Signing$" >/dev/null || die "$src isn't signed by Apple"
		dir="$(dirname "$src")"
		name="$(basename "$src")"
	fi
	have="$(defaults read "$dir/$name/Contents/Info.plist" CFBundleShortVersionString)"
	[ "$have" = "$ver" ] || die "$src is Xcode $have, not $ver"
	vm "sudo rm -rf '$app'"
	tar -C "$dir" -s "|^$name|Xcode_$ver.app|" -cf - "$name" | vm 'sudo tar -C /Applications -xpf -'
	[ "${src##*.}" = xip ] && rm -rf "$dir"
	vm "codesign --verify '$app' && sudo DEVELOPER_DIR='$app/Contents/Developer' xcodebuild -license accept && sudo DEVELOPER_DIR='$app/Contents/Developer' xcodebuild -runFirstLaunch"
done
vm "sudo xcode-select -s '$app/Contents/Developer'"

step "Homebrew, gh and fastlane"
if ! vm 'test -x /opt/homebrew/bin/brew'; then
	read -r url digest < <(asset Homebrew/brew '\\.pkg$') || die "no Homebrew package in its latest release"
	fetch "$url" "$digest" "$WORK/brew.pkg"
	pkgutil --check-signature "$WORK/brew.pkg" | grep "Notarization: trusted by the Apple notary service" >/dev/null ||
		die "the Homebrew package isn't notarized"
	put "$WORK/brew.pkg" /tmp/brew.pkg
	# The package installs for the user at the console, and the VM runs headless with nobody there,
	# so name the user in the override Homebrew's scripts read (root's, mode 600, or it's ignored).
	vm 'sudo defaults write /var/tmp/.homebrew_pkg_user HOMEBREW_PKG_USER admin && sudo chmod 600 /var/tmp/.homebrew_pkg_user.plist'
	vm 'sudo installer -pkg /tmp/brew.pkg -target / && rm /tmp/brew.pkg && sudo rm /var/tmp/.homebrew_pkg_user.plist'
fi
vm 'HOMEBREW_NO_ANALYTICS=1 /opt/homebrew/bin/brew install --quiet gh fastlane'

step "Rust"
channel="$(sed -n 's/^channel = "\(.*\)"$/\1/p' "$ROOT/rust-toolchain.toml")"
[ -n "$channel" ] || die "no channel in rust-toolchain.toml"
base=https://static.rust-lang.org/rustup/dist/aarch64-apple-darwin
fetch "$base/rustup-init" "sha256:$(curl -fsSL "$base/rustup-init.sha256" | cut -d' ' -f1)" "$WORK/rustup-init"
put "$WORK/rustup-init" /tmp/rustup-init
vm "chmod +x /tmp/rustup-init && /tmp/rustup-init -y -q --no-modify-path --profile minimal --default-toolchain '$channel' \
	--component rustfmt,clippy \
	--target aarch64-apple-darwin,x86_64-apple-darwin,aarch64-apple-ios,aarch64-apple-ios-sim,x86_64-apple-ios,wasm32-unknown-unknown \
	&& rm /tmp/rustup-init"

step "GitHub Actions runner"
read -r url digest < <(asset actions/runner '^actions-runner-osx-arm64-[0-9.]+\\.tar\\.gz$') || die "no osx-arm64 runner in its latest release"
fetch "$url" "$digest" "$WORK/runner.tar.gz"
put "$WORK/runner.tar.gz" /tmp/runner.tar.gz
vm 'rm -rf ~/actions-runner && mkdir ~/actions-runner && tar -C ~/actions-runner -xzf /tmp/runner.tar.gz && rm /tmp/runner.tar.gz'
# What host.sh starts. The one-time runner config arrives on stdin, so it's never on a command line.
vm 'cat > ~/actions-runner/start.sh && chmod +x ~/actions-runner/start.sh' <<'EOF'
#!/bin/bash
set -euo pipefail
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 HOMEBREW_NO_ANALYTICS=1
read -r jit
cd "$HOME/actions-runner"
exec ./run.sh --jitconfig "$jit"
EOF

step "What's in it"
mkdir -p "$STATE"
vm 'sw_vers -productVersion
for x in /Applications/Xcode_*.app; do echo "$(basename "$x") $(defaults read "$x/Contents/version" ProductBuildVersion)"; done
~/.cargo/bin/rustc --version
/opt/homebrew/bin/brew --version | head -1
/opt/homebrew/bin/gh --version | head -1
echo "fastlane $(/opt/homebrew/bin/fastlane --version 2>/dev/null | grep -Eo "[0-9]+\.[0-9]+\.[0-9]+" | tail -1)"
echo "actions-runner $(cd ~/actions-runner && ./config.sh --version)"' | tee "$STATE/image.txt"
date -u +%FT%TZ >>"$STATE/image.txt"

# Every clone has this host key, so host.sh can check it at any address.
echo "* $(vm 'cut -d" " -f1,2 /etc/ssh/ssh_host_ed25519_key.pub')" >"$KNOWN"

step "Shutting $VM down"
vm 'rm -f ~/.zsh_history ~/.bash_history; sudo shutdown -h now' >/dev/null 2>&1 || true
for _ in $(seq 60); do
	tart list --format json | jq -e --arg vm "$VM" '.[] | select(.Name == $vm and .State == "running")' >/dev/null || break
	sleep 2
done
echo "Done. host.sh clones $VM from now on."
