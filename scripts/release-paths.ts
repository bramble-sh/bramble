// Which files each release ships, and which of them are security-sensitive. Release notes are
// narrowed to the first; every GitHub release page lists the commits that touched the second
// (scripts/release-evidence.ts, docs/ci-releases.md).

// What each target actually ships, as git pathspecs. A commit belongs to a release only if it
// touched one of these, so the notes describe THAT target rather than everything that happened in
// the range. Shared paths are deliberately in every list: a core fix ships in all five, and it
// should be listed in all five rather than attributed to whichever one released first.
//
// Paths decide what a release INCLUDES, and never the commit scope: a `feat(desktop):` that only
// touches scripts/ or website/ is real work but not shipped code, and guessing from a scope that
// nothing enforces would put commits in the wrong release. Silently dropping a few is the cheaper
// mistake. Scope only ever subtracts, in PLATFORM_SCOPES in release.ts.
export const SHARED_PATHS = ["packages/core", "packages/core-rust", "packages/theme"];
export const PLATFORM_PATHS: Record<string, string[]> = {
	chromium: ["clients/extension", "packages/manifests/chromium"],
	firefox: ["clients/extension", "packages/manifests/firefox"],
	safari: ["clients/extension", "packages/manifests/safari", "clients/safari"],
	desktop: ["clients/desktop"],
	// One mobile package builds both, so each excludes the other's native half and keeps the
	// shared src/. Order matters to git: the exclude has to follow what it subtracts from.
	ios: ["clients/mobile", ":(exclude)clients/mobile/android"],
	android: ["clients/mobile", ":(exclude)clients/mobile/ios"],
	// The vault files and the credential store it shares with the desktop app are its own code too,
	// and so are the Sigsum keys its updates are checked against.
	cli: ["clients/cli", "packages/vault-store", "clients/desktop/src-tauri/sigsum-keys.txt"],
};

/**
 * What release commits write: each target's version and the metadata a release publishes. One
 * release is committed over another's bump only if that bump touched nothing but these
 * (commitOverReleases in github-commit.ts), and a release dispatched from a bump waits for CI on
 * the commit under it (release-evidence.ts).
 */
export const RELEASE_FILES = new Set([
	"clients/mobile/android/app/build.gradle",
	"clients/mobile/ios/App/App.xcodeproj/project.pbxproj",
	"packages/manifests/firefox/manifest.json",
	"packages/manifests/chromium/manifest.json",
	"packages/manifests/safari/manifest.json",
	"clients/desktop/src-tauri/tauri.conf.json",
	"updates/desktop/latest.json",
	"updates/android/latest.json",
	"clients/desktop/homebrew/bramble.rb",
	"clients/cli/src-rust/Cargo.toml",
	"clients/cli/src-rust/Cargo.lock",
	"updates/cli/latest.json",
]);
export const isReleaseFile = (path: string): boolean =>
	RELEASE_FILES.has(path) ||
	/^fastlane\/metadata\/android\/[^/]+\/changelogs\/\d+\.txt$/.test(path);

/**
 * Code where a mistake can expose a secret, weaken a lock, or let a page, a peer or an update in.
 * A path is a file or a directory; `*` matches within one path segment. Tests and docs under these
 * paths are not shipped and never count.
 */
export const SECURITY_PATHS: { path: string; why: string }[] = [
	// Every app
	{ path: "packages/core-rust", why: "cryptography: key derivation, encryption, signatures" },
	{ path: "packages/core/src/vault-format.ts", why: "the encrypted vault format" },
	{ path: "packages/core/src/vault", why: "vault storage, key slots, recovery codes, passkeys" },
	{ path: "packages/core/src/sync", why: "sync, pairing and device rosters" },
	{ path: "packages/core/src/backup", why: "encrypted backups and cloud credentials" },
	{ path: "packages/core/src/exchange", why: "credential import and export between apps" },
	{ path: "packages/core/src/import", why: "reading other apps' exports" },
	{ path: "packages/core/src/export", why: "vault exports" },
	{ path: "packages/core/src/aliases", why: "alias accounts: their keys and what they are sent" },
	{ path: "packages/core/src/entry-icons/fetch*", why: "what site icon requests send" },
	{ path: "packages/core/src/entry-icons/icon-bytes*", why: "which icon files are accepted" },
	{ path: "packages/core/src/adapters", why: "what the shared code asks of each app's shell" },
	{ path: "packages/core/src/util/pwned.ts", why: "what breach checks send" },
	{ path: "packages/core/src/util/aead.ts", why: "subkeys and encryption outside the Rust core" },
	{ path: "packages/core/src/util/totp.ts", why: "2FA codes" },
	{ path: "packages/core/src/util/password-gen.ts", why: "generated passwords" },
	{ path: "packages/core/src/util/url.ts", why: "which stored links may open" },
	{ path: "packages/core/src/util/markdown.ts", why: "how notes are drawn" },
	{ path: "packages/core/src/flags.json", why: "security switches shared by every app" },
	{ path: "packages/core/src/hooks/useVault*", why: "the open vault: unlock, lock and writes" },
	{ path: "packages/core/src/hooks/useSyncEnrollment*", why: "pairing devices" },
	{ path: "packages/core/src/hooks/usePending*", why: "device approvals and autofill's handoffs" },
	{ path: "packages/core/src/hooks/useBackup*", why: "backups and their second factor" },
	{ path: "packages/core/src/hooks/useSshAgent*", why: "approving SSH key use" },
	{ path: "packages/core/src/app/router.tsx", why: "what shows while the vault is locked" },
	{ path: "packages/core/src/app/app-update.ts", why: "which updates the phone apps offer" },
	{ path: "packages/core/src/app/pending-totp.ts", why: "2FA keys the system hands over" },
	{ path: "packages/core/src/app/screen-capture.ts", why: "blocking screenshots" },
	{ path: "packages/core/src/app/screens/Auth", why: "unlock and lock" },
	{ path: "packages/core/src/app/screens/VaultPicker", why: "choosing which vault to unlock" },
	{
		path: "packages/core/src/app/screens/VaultSetup",
		why: "creating, joining and restoring vaults",
	},
	{ path: "packages/core/src/app/hooks/useWebauthn*", why: "passkey and security key unlock" },
	{ path: "packages/core/src/app/hooks/useSecurityKeyPin*", why: "security key PINs" },
	{ path: "packages/core/src/app/hooks/useReauth*", why: "asking for the master password again" },
	{ path: "packages/core/src/app/hooks/useVaultTransfer*", why: "moving entries between vaults" },
	{ path: "packages/core/src/app/hooks/useDesktopLink*", why: "linking to the desktop app" },
	// Browser extensions
	{ path: "clients/extension/src", why: "the extension: keys, messaging, autofill on pages" },
	{ path: "packages/manifests", why: "extension permissions and content security policy" },
	{ path: "clients/safari", why: "the app Safari's extension comes in" },
	// Desktop
	{ path: "clients/desktop/src-tauri/src", why: "the native app: keys, biometrics, updates" },
	{ path: "clients/desktop/src-tauri/capabilities", why: "what the app's webview may call" },
	{ path: "clients/desktop/src-tauri/tauri.conf.json", why: "updater, signing and webview policy" },
	{ path: "clients/desktop/src-tauri/sigsum-keys.txt", why: "keys that may sign updates" },
	{ path: "clients/desktop/src-tauri/entitlements.plist", why: "macOS permissions" },
	{ path: "clients/desktop/src-tauri/windows", why: "what the Windows installer runs" },
	{ path: "clients/desktop/apt", why: "what the Debian package runs, and the APT signing keys" },
	{ path: "clients/desktop/rpm", why: "the RPM repository and its signing keys" },
	{ path: "clients/desktop/vendor", why: "native libraries kept in this repository" },
	{ path: "clients/desktop/src-tauri/Cargo.lock", why: "native dependencies" },
	{ path: "clients/desktop/src/adapters", why: "the desktop shell" },
	{ path: "clients/desktop/src/sync", why: "desktop sync" },
	{ path: "clients/desktop/src/sync-crypto.ts", why: "desktop sync encryption" },
	{ path: "clients/desktop/src/auto-lock.ts", why: "auto-lock" },
	{ path: "clients/desktop/src/totp-handoff.ts", why: "2FA keys the system hands over" },
	{ path: "clients/desktop/src/open-links.ts", why: "links the app opens" },
	{ path: "clients/desktop/macos/BrambleAutoFill", why: "the macOS AutoFill extension" },
	// Command-line app
	{ path: "clients/cli/src-rust/src/agent", why: "the CLI's agent: who may ask it for secrets" },
	{ path: "clients/cli/src-rust/src/client", why: "the CLI's password prompts" },
	{ path: "clients/cli/src-rust/src/commands", why: "what the CLI's engine may do on the system" },
	{ path: "clients/cli/src-rust/src/engine", why: "the CLI's JavaScript engine and its limits" },
	{ path: "clients/cli/src-rust/src/net", why: "the CLI's network: TLS and the relay" },
	{ path: "clients/cli/src-rust/src/web", why: "the cryptography the CLI's JavaScript calls" },
	{
		path: "clients/cli/src-rust/src/update",
		why: "the CLI's updates: what it installs over itself",
	},
	{ path: "clients/cli/src-rust/update-keys.txt", why: "keys that may sign the CLI's updates" },
	{ path: "clients/cli/src-rust/glibc-floor.h", why: "C compiled into the CLI" },
	{ path: "clients/cli/src-rust/Cargo.lock", why: "the CLI's native dependencies" },
	{ path: "clients/cli/src/session", why: "the CLI's unlock, lock and vault session" },
	{ path: "clients/cli/src/sync", why: "CLI sync and its keys" },
	{ path: "clients/cli/src/sync-crypto.ts", why: "CLI sync encryption" },
	{ path: "clients/cli/src/adapters", why: "the CLI shell" },
	{ path: "clients/cli/src/web", why: "the cryptography and network the CLI gives shared code" },
	{ path: "packages/vault-store/src", why: "vault files, the write lock and the credential store" },
	// iPhone and Android
	{ path: "clients/mobile/src/adapters", why: "the mobile shell" },
	{ path: "clients/mobile/src/sync", why: "mobile sync" },
	{ path: "clients/mobile/src/native-crypto.ts", why: "the bridge to native cryptography" },
	{ path: "clients/mobile/src/secure-storage.ts", why: "keys kept by the system" },
	{ path: "clients/mobile/src/auto-lock*", why: "auto-lock" },
	{ path: "clients/mobile/src/autofill-pending*", why: "what autofill hands the app" },
	{ path: "clients/mobile/src/encrypted-handoff.ts", why: "encrypted handoff to the app" },
	{ path: "clients/mobile/src/credential-exchange.ts", why: "credential import and export" },
	{ path: "clients/mobile/src/totp-handoff.ts", why: "2FA keys the system hands over" },
	{ path: "clients/mobile/src/screen-capture.ts", why: "blocking screenshots" },
	{ path: "clients/mobile/scripts/vite-csp.mjs", why: "the app's content security policy" },
	{ path: "clients/mobile/capacitor.config.json", why: "what the app's webview may load" },
	{ path: "clients/mobile/android/app/src/main/java", why: "Android autofill, passkeys, keys" },
	{ path: "clients/mobile/android/app/src/main/AndroidManifest.xml", why: "Android permissions" },
	{ path: "clients/mobile/android/app/src/main/res/xml", why: "autofill, backup and file rules" },
	{ path: "clients/mobile/ios/App/App/*.swift", why: "the iPhone app's native code" },
	{ path: "clients/mobile/ios/App/App/App.entitlements", why: "iPhone permissions" },
	{ path: "clients/mobile/ios/App/App/Info.plist", why: "iPhone app settings" },
	{ path: "clients/mobile/ios/App/AutoFillProbe", why: "the iPhone AutoFill extension" },
];

const NOT_SHIPPED =
	/(^|\/)(tests?|Tests|__tests__|androidTest|fixtures)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.harness\.ts$|\.md$/;

/** A SECURITY_PATHS entry as a regular expression over repository paths. */
export const pathPattern = (path: string): RegExp =>
	new RegExp(
		`^${path
			.split("*")
			.map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
			.join("[^/]*")}(/|$)`,
	);
const SECURITY_PATTERNS = SECURITY_PATHS.map((p) => pathPattern(p.path));

const under = (file: string, dir: string) => file === dir || file.startsWith(`${dir}/`);

/** Whether a target's build contains `file`, by the same pathspecs its release notes use. */
export function shipsIn(file: string, target: string): boolean {
	const specs = PLATFORM_PATHS[target];
	if (!specs) throw new Error(`no paths defined for target "${target}"`);
	const excluded = specs.filter((s) => s.startsWith(":(exclude)")).map((s) => s.slice(10));
	const included = [...specs.filter((s) => !s.startsWith(":")), ...SHARED_PATHS];
	return included.some((d) => under(file, d)) && !excluded.some((d) => under(file, d));
}

/** The files among `files` that are security-sensitive and ship in `target`. */
export function securityFiles(files: string[], target: string): string[] {
	return files.filter(
		(f) => !NOT_SHIPPED.test(f) && shipsIn(f, target) && SECURITY_PATTERNS.some((p) => p.test(f)),
	);
}
