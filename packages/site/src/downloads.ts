/**
 * Where each desktop and command-line download lives, and what a package-manager install looks like.
 *
 * The version is read from the update manifest rather than kept as a constant here. That file is
 * written by the release script, and committing it redeploys this site (updates/README.md), so
 * the two cannot drift, and a release never needs to remember the website exists.
 */
import { execFileSync } from "node:child_process";
import { readCliStage } from "../../../scripts/cli-version";
import manifest from "../../../updates/desktop/latest.json";

const REPO = "https://github.com/bramble-sh/bramble";

export const DESKTOP_VERSION: string = manifest.version;

const TAG = `${DESKTOP_VERSION}-desktop`;

/**
 * Every desktop release, for when the latest one does not carry the platform being asked for: a
 * release can be cut without a platform (`--skip=`), so the newest one is exactly the wrong page
 * to send someone looking for the file it left out.
 */
export const DESKTOP_RELEASES = `${REPO}/releases?q=desktop&expanded=true`;

/** The updater's own artifacts, by target. Linux appears once a release is cut from Linux. */
const platforms = manifest.platforms as Record<string, { url: string } | undefined>;

export const DOWNLOADS = {
	/**
	 * Built by hand from the version, because the updater fetches the `.app.tar.gz` and never the
	 * disk image, so the manifest does not name it. `scripts/release.ts` asserts the build produced
	 * exactly this filename — a mismatch here is a 404 on the main macOS download.
	 *
	 * Only when the manifest has a macOS entry, though. A release cut with `--skip=macos` has no
	 * disk image, and the manifest's version would then name one that was never built.
	 */
	macos: platforms["darwin-aarch64"]
		? `${REPO}/releases/download/${TAG}/Bramble_${DESKTOP_VERSION}_universal.dmg`
		: undefined,

	/**
	 * Straight out of the manifest: it is the exact file the updater fetches, so it is known to
	 * exist. Undefined before the first Linux release, and the release page is a better answer
	 * than a link that 404s.
	 */
	appimage: platforms["linux-x86_64"]?.url,

	/**
	 * Also straight out of the manifest, and for a better reason than the AppImage: on Windows
	 * the installer IS the updater artifact, so this is not merely a file that is known to exist,
	 * it is the same one an installed app downloads to update itself. Undefined when the latest
	 * release skipped Windows.
	 */
	windows: platforms["windows-x86_64"]?.url,
} as const;

/**
 * Three commands because they are three trust decisions: fetch the key, scope it to this one
 * repository, install. The `Signed-By` line inside `bramble.sources` is the scoping, without
 * which a key added for Bramble would authenticate packages from anywhere. See
 * docs/apt-releases.md. The desktop app is `bramble`, the command-line app `bramble-cli`, from
 * the same repository.
 */
const aptInstall = (pkg: string) =>
	[
		"curl -fsSL https://apt.bramble.sh/keys.asc | sudo tee /usr/share/keyrings/bramble-keyring.asc > /dev/null",
		"curl -fsSL https://apt.bramble.sh/bramble.sources | sudo tee /etc/apt/sources.list.d/bramble.sources > /dev/null",
		`sudo apt update && sudo apt install ${pkg}`,
	].join("\n");

/**
 * The RPM repository beside the APT one, the same commands as the help center's. dnf asks to
 * import the keys in `keys.asc` the first time; zypper asks to trust the one that signed the
 * index. See docs/apt-releases.md, "The RPM repository".
 */
const dnfInstall = (pkg: string) =>
	[
		"curl -fsSL https://apt.bramble.sh/rpm/bramble.repo | sudo tee /etc/yum.repos.d/bramble.repo > /dev/null",
		`sudo dnf install ${pkg}`,
	].join("\n");

const zypperInstall = (pkg: string) =>
	[
		"sudo zypper addrepo https://apt.bramble.sh/rpm/bramble.repo",
		`sudo zypper install ${pkg}`,
	].join("\n");

export const APT_INSTALL = aptInstall("bramble");
export const DNF_INSTALL = dnfInstall("bramble");
export const ZYPPER_INSTALL = zypperInstall("bramble");

export const CLI_APT_INSTALL = aptInstall("bramble-cli");
export const CLI_DNF_INSTALL = dnfInstall("bramble-cli");
export const CLI_ZYPPER_INSTALL = zypperInstall("bramble-cli");

/** Git in the checkout this site builds from (`BRAMBLE_REPO_DIR` for the marketing pages). */
const git = (...args: string[]) =>
	execFileSync("git", args, {
		cwd: process.env.BRAMBLE_REPO_DIR || undefined,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});

/**
 * The command-line app's newest release, from its `X.Y.Z-cli` tags in the checkout this site
 * builds from (`BRAMBLE_REPO_DIR` for the marketing pages): undefined before the first, which
 * keeps it out of the download box. The publish job tags a release as it publishes it, and every
 * CLI release redeploys the site (deploy-website.yml), so the links follow on their own.
 */
function newestCli(): { version: string; stage: string } | undefined {
	const versions = git("tag", "--list", "*-cli")
		.split("\n")
		.map((tag) => /^(\d+)\.(\d+)\.(\d+)-cli$/.exec(tag.trim()))
		.filter((m): m is RegExpExecArray => m !== null)
		.map((m) => [Number(m[1]), Number(m[2]), Number(m[3])] as const)
		.sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
	const newest = versions[0];
	if (!newest) return undefined;
	const version = newest.join(".");
	// "alpha" while the crate says so at that release: the same switch the binary reads.
	const stage = readCliStage(git("show", `${version}-cli:clients/cli/src-rust/Cargo.toml`));
	return { version, stage };
}

export const CLI = newestCli();

/**
 * The release's tarballs, named as scripts/cli-packages.ts `packageNames` names them, which is
 * also what the publish job checks the release holds.
 */
export const CLI_DOWNLOADS = CLI && {
	macos: `${REPO}/releases/download/${CLI.version}-cli/bramble-cli_${CLI.version}_macos_universal.tar.gz`,
	linuxAmd64: `${REPO}/releases/download/${CLI.version}-cli/bramble-cli_${CLI.version}_linux_amd64.tar.gz`,
	linuxArm64: `${REPO}/releases/download/${CLI.version}-cli/bramble-cli_${CLI.version}_linux_arm64.tar.gz`,
};

/**
 * The one-line install (website/public/install-cli.sh), once the checkout has the update manifest it
 * reads, updates/cli/latest.json, which a release commits as it publishes (docs/cli.md, "Install and
 * updates"). Undefined before that, which keeps it out of the download box.
 */
export const CLI_INSTALL = (() => {
	try {
		git("cat-file", "-e", "HEAD:updates/cli/latest.json");
		return "curl -fsSL https://bramble.sh/install-cli.sh | sh";
	} catch {
		return undefined;
	}
})();

/** Built from source by the flake at the repository root. See docs/desktop-port.md. */
export const NIX_INSTALL = "nix profile install github:bramble-sh/bramble";

/**
 * In homebrew-cask itself, so there is no tap to add first. The canonical copy of the cask lives
 * at `clients/desktop/homebrew/bramble.rb` and is checked against the live release by
 * `pnpm run test:brew`. See docs/desktop-port.md.
 */
export const BREW_INSTALL = "brew install --cask bramble";
