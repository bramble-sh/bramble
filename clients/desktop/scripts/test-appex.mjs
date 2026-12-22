/*
 * The AutoFill extension's pure Swift, tested without Xcode: compile it with its checks into a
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
const out = mkdtempSync(join(tmpdir(), "bramble-appex-test-"));
try {
	const suites = [
		[join(shared, "VaultCopies.swift"), "VaultCopiesTests.swift"],
		[join(src, "AppSession.swift"), "AppSessionTests.swift"],
		[join(shared, "AutofillMatch.swift"), "AutofillMatchTests.swift"],
		[[join(shared, "PasskeyList.swift"), join(shared, "AutofillMatch.swift")], "PasskeyListTests.swift"],
		[join(shared, "AutofillTheme.swift"), "AutofillThemeTests.swift"],
		[join(shared, "Totp.swift"), "TotpTests.swift"],
		[join(shared, "PasswordRules.swift"), "PasswordRulesTests.swift"],
		[
			[join(shared, "AutofillSave.swift"), join(shared, "AutofillMatch.swift"), join(app, "BrambleConstants.swift")],
			"AutofillSaveTests.swift",
		],
		[[join(shared, "AutofillInsert.swift"), join(shared, "Totp.swift")], "AutofillInsertTests.swift"],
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
	];
	for (const [files, tests] of suites) {
		const bin = join(out, tests.replace(".swift", ""));
		execFileSync(
			"swiftc",
			["-parse-as-library", "-o", bin, ...[files].flat(), join(src, "Tests", tests)],
			{ stdio: "inherit" },
		);
		execFileSync(bin, { stdio: "inherit" });
	}
} finally {
	rmSync(out, { recursive: true, force: true });
}
