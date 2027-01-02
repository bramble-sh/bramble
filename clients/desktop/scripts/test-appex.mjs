/*
 * The AutoFill extension's UI-free Swift, tested without Xcode: compile it with its checks into a
 * throwaway binary and run it. macOS only; the extension does not exist elsewhere.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
	console.log("test:appex: macOS only, skipped");
	process.exit(0);
}

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "macos", "BrambleAutoFill");
// The code iOS's extension shares with this one (build-appex.mjs).
const shared = join(here, "..", "..", "mobile", "ios", "App", "AutoFillProbe");
// And with the iOS app, whose handoff queue the extension reads.
const app = join(here, "..", "..", "mobile", "ios", "App", "App");
// Passed to every suite, for the cases it shares with the other apps.
const repo = join(here, "..", "..", "..");
// The Rust core, for the suites that make one-time codes or match a website: a debug build for this Mac, its Swift glue
// from the same build.
const glue = join(repo, "clients", "mobile", "native-build", "swift-autofill");
const core = [
	join(glue, "vault_crypto.swift"),
	"-I",
	glue,
	"-Xcc",
	`-fmodule-map-file=${join(glue, "vault_cryptoFFI.modulemap")}`,
	join(repo, "packages", "core-rust", "target", "debug", "libvault_crypto.a"),
];
const totp = [join(shared, "Totp.swift"), ...core];
const match = [join(shared, "AutofillMatch.swift"), ...core];
execFileSync("bash", [join(repo, "scripts", "build-crypto-ffi.sh"), "swift"], { stdio: "inherit" });

const out = mkdtempSync(join(tmpdir(), "bramble-appex-test-"));
try {
	const suites = [
		[join(shared, "VaultCopies.swift"), "VaultCopiesTests.swift"],
		[join(src, "AppSession.swift"), "AppSessionTests.swift"],
		[join(src, "TextScale.swift"), "TextScaleTests.swift"],
		[match, "AutofillMatchTests.swift"],
		[[join(shared, "PasskeyList.swift"), ...match], "PasskeyListTests.swift"],
		[
			[...["VaultGroups", "AutofillCore", "AutofillInsert", "Totp"].map((f) => join(shared, `${f}.swift`)), ...match],
			"AutofillCoreTests.swift",
		],
		[
			[...["LoginList", "VaultGroups", "AutofillCore", "AutofillInsert", "Totp"].map((f) => join(shared, `${f}.swift`)), ...match],
			"LoginListTests.swift",
		],
		[join(shared, "AutofillTheme.swift"), "AutofillThemeTests.swift"],
		[totp, "TotpTests.swift"],
		[join(shared, "PasswordRules.swift"), "PasswordRulesTests.swift"],
		[
			[join(shared, "AutofillSave.swift"), ...match, join(app, "BrambleConstants.swift")],
			"AutofillSaveTests.swift",
		],
		[[join(shared, "AutofillInsert.swift"), join(shared, "VaultGroups.swift"), ...totp], "AutofillInsertTests.swift"],
		[
			[join(app, "AppGroupHandoff.swift"), join(app, "BrambleConstants.swift")],
			"AppGroupHandoffTests.swift",
		],
		[
			[join(app, "AutofillSeal.swift"), join(app, "AppGroupHandoff.swift"), join(app, "BrambleConstants.swift")],
			"AutofillSealTests.swift",
		],
		[
			[join(app, "AutofillCopies.swift"), join(shared, "VaultCopies.swift"), join(app, "BrambleConstants.swift")],
			"AutofillCopiesTests.swift",
		],
		[join(app, "BrambleConstants.swift"), "SessionWindowTests.swift"],
	];
	for (const [files, tests] of suites) {
		const bin = join(out, tests.replace(".swift", ""));
		execFileSync(
			"swiftc",
			["-parse-as-library", "-o", bin, ...[files].flat(), join(src, "Tests", tests)],
			{ stdio: "inherit" },
		);
		execFileSync(bin, [repo], { stdio: "inherit" });
	}
} finally {
	rmSync(out, { recursive: true, force: true });
}
