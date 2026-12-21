#!/bin/sh
# Installs Bramble's command-line app, `bramble`, for macOS or Linux:
#
#   curl -fsSL https://bramble.sh/install-cli.sh | sh
#
# It reads the newest version from updates/cli/latest.json in github.com/bramble-sh/bramble, downloads
# that release's tarball for this computer and its SHA256SUMS from the same repository's releases,
# checks the one against the other, and puts `bramble` in ~/.local/bin (in /usr/local/bin when run as
# root; BRAMBLE_INSTALL_DIR chooses another folder). No sudo, so `bramble update` can keep it
# current. This file is website/public/install-cli.sh in that repository; docs/cli.md, "Install and
# updates", explains the rest.
#
# Everything is inside main(), called on the last line, so a download cut short runs nothing.

set -eu

REPO="https://github.com/bramble-sh/bramble"
MANIFEST="https://raw.githubusercontent.com/bramble-sh/bramble/main/updates/cli/latest.json"
HELP="https://bramble.sh/docs/command-line-app"

say() { printf '%s\n' "$*"; }
fail() {
	printf 'bramble: %s\n' "$*" >&2
	exit 1
}
need() { command -v "$1" >/dev/null 2>&1 || fail "this needs $1, which isn't installed"; }

platform() {
	case "$(uname -s)" in
	Darwin) echo macos_universal ;;
	Linux)
		case "$(uname -m)" in
		x86_64 | amd64) echo linux_amd64 ;;
		aarch64 | arm64) echo linux_arm64 ;;
		*) fail "there's no build for $(uname -m) yet" ;;
		esac
		;;
	*) fail "there's no build for $(uname -s). On Windows, use WSL: $HELP" ;;
	esac
}

sha256() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d ' ' -f 1
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" | cut -d ' ' -f 1
	else
		fail "this needs sha256sum or shasum, and neither is installed"
	fi
}

main() {
	need curl
	need tar
	need uname
	platform=$(platform)

	# The manifest is the release's own update.json, one field per line.
	version=$(curl -fsSL "$MANIFEST" |
		sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)".*/\1/p' |
		head -n 1) || true
	[ -n "$version" ] || fail "couldn't learn the newest version from $MANIFEST"

	if [ -n "${BRAMBLE_INSTALL_DIR:-}" ]; then
		dir=$BRAMBLE_INSTALL_DIR
	elif [ "$(id -u)" = 0 ]; then
		dir=/usr/local/bin
	else
		dir="$HOME/.local/bin"
	fi

	tmp=$(mktemp -d)
	trap 'rm -rf "$tmp"' EXIT
	trap 'exit 1' HUP INT TERM
	name="bramble-cli_${version}_${platform}.tar.gz"
	say "Downloading bramble $version..."
	curl -fsSL -o "$tmp/$name" "$REPO/releases/download/${version}-cli/$name" ||
		fail "couldn't download $name"
	curl -fsSL -o "$tmp/SHA256SUMS" "$REPO/releases/download/${version}-cli/SHA256SUMS" ||
		fail "couldn't download the release's SHA256SUMS"
	expected=$(awk -v n="$name" '$2 == n { print $1 }' "$tmp/SHA256SUMS")
	[ -n "$expected" ] && [ "$expected" = "$(sha256 "$tmp/$name")" ] ||
		fail "the download doesn't match the release's SHA256SUMS, so nothing was installed"

	tar -xzf "$tmp/$name" -C "$tmp" "bramble-cli-$version/bramble" ||
		fail "couldn't unpack $name"
	mkdir -p "$dir" || fail "couldn't create $dir"
	# Beside the old one, then renamed over it, so there is never half a program in its place.
	new="$dir/.bramble.install.$$"
	cp "$tmp/bramble-cli-$version/bramble" "$new" &&
		chmod 755 "$new" &&
		mv -f "$new" "$dir/bramble" || {
		rm -f "$new"
		fail "couldn't write to $dir. Choose a folder you own with BRAMBLE_INSTALL_DIR"
	}

	say "Installed bramble $version in $dir."
	case ":$PATH:" in
	*":$dir:"*)
		found=$(command -v bramble || true)
		if [ "$found" != "$dir/bramble" ]; then
			say "$found comes first on your PATH, so \`bramble\` runs that one."
		fi
		;;
	*)
		say ""
		say "$dir isn't on your PATH. To add it:"
		case "${SHELL:-}" in
		*/zsh) say "  echo 'export PATH=\"$dir:\$PATH\"' >> ~/.zshrc && exec zsh" ;;
		*/bash) say "  echo 'export PATH=\"$dir:\$PATH\"' >> ~/.bashrc && exec bash" ;;
		*/fish) say "  fish_add_path $dir" ;;
		*) say "  add $dir to PATH in your shell's startup file" ;;
		esac
		;;
	esac
	say ""
	say "Start with \`bramble\`. Updates: \`bramble update\`. Help: $HELP"
}

main "$@"
