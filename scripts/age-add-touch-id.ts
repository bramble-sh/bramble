#!/usr/bin/env node
// Let Touch ID open a release secret as well as the YubiKey: re-wrap the .age file to both
// recipients. Costs one last YubiKey PIN + touch per file, then one Touch ID to prove the new
// file opens before it replaces the old one. The plaintext stays in memory. The YubiKey-only
// original is kept beside it as <file>.yubikey-only. See docs/release-signing.md.
//
// With --from, the secret comes from its offline copy (`age -p`, its passphrase typed) instead:
// for a file this Mac can't open, such as one wrapped for another Mac's Touch ID only. The file
// it replaces is kept as <file>.replaced.
//
//   pnpm keys:touch-id                       # the desktop updater key
//   pnpm keys:touch-id ~/.config/bramble/asc-api-key.age ...
//   pnpm keys:touch-id --from <offline copy> ~/.config/bramble/sigsum-signing-key.age

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	releaseIdentity,
	releaseRecipients,
	SE_IDENTITY,
	touchIdIdentity,
	touchIdRecipient,
} from "./age-yubikey-identity.ts";
import { KEY_AGE } from "./desktop-signing-key.ts";
import { notifyYubiKeyTouch } from "./yubikey-notify.ts";

const fail = (message: string): never => {
	console.error(message);
	process.exit(1);
};

const args = process.argv.slice(2);
const from = args[0] === "--from" ? args[1] : undefined;
if (args[0] === "--from" && (!from || args.length !== 3))
	fail("usage: pnpm keys:touch-id --from <offline copy> <file to write>");
if (from && !existsSync(from)) fail(`no ${from}`);
// The YubiKey, post-quantum where it has a hybrid slot, and Touch ID where this Mac's key is the
// same kind: age refuses a file for both kinds (age-yubikey-identity.ts, pickRecipients).
let recipients: string[] = [];
try {
	const picked = releaseRecipients();
	for (const note of picked.notes) console.error(`note: ${note}`);
	recipients = picked.recipients;
} catch (e) {
	fail(
		`${(e as Error).message}\nRe-wrapping needs the YubiKey this once, ` +
			(from ? "as a recipient." : "to open the current file."),
	);
}
const withTouchId = recipients.length > 1;
// Adding Touch ID is this script's point; restoring from an offline copy works without it.
if (!withTouchId && !from)
	fail(
		touchIdRecipient()
			? "Touch ID can't be added: its key isn't post-quantum like the YubiKey's slot. Make one with\n" +
					`  age-plugin-se keygen --pq --access-control any-biometry -o ${SE_IDENTITY}`
			: `no Touch ID identity at ${SE_IDENTITY}. Create it once with:\n` +
					`  brew install age-plugin-se && age-plugin-se keygen --pq --access-control any-biometry -o ${SE_IDENTITY}`,
	);
const files = from ? [args[2] as string] : args.length ? args : [KEY_AGE];

const tmp = mkdtempSync(join(tmpdir(), "bramble-touchid-"));
try {
	const both = join(tmp, "both.txt");
	const touchOnly = join(tmp, "touch-id.txt");
	writeFileSync(both, releaseIdentity(), { mode: 0o600 });
	writeFileSync(touchOnly, touchIdIdentity() ?? "", { mode: 0o600 });

	for (const file of files) {
		if (!from && !existsSync(file)) fail(`no ${file}`);
		if (from) console.error(`The passphrase of ${from}:`);
		else notifyYubiKeyTouch(`re-wrap ${file} for Touch ID`);
		const plaintext = execFileSync("age", from ? ["-d", from] : ["-d", "-i", both, file], {
			stdio: ["inherit", "pipe", "inherit"],
			maxBuffer: 1 << 24,
		});
		const next = `${file}.touchid.tmp`;
		execFileSync("age", ["-e", ...recipients.flatMap((r) => ["-r", r]), "-o", next], {
			input: plaintext,
		});
		// age -o follows the umask (0644 here); the originals are owner-only.
		chmodSync(next, 0o600);
		console.error(
			withTouchId
				? `Approve with Touch ID to check ${next} opens.`
				: `Touch the YubiKey to check ${next} opens.`,
		);
		const check = execFileSync("age", ["-d", "-i", withTouchId ? touchOnly : both, next], {
			stdio: ["ignore", "pipe", "inherit"],
			maxBuffer: 1 << 24,
		});
		const same = check.equals(plaintext);
		plaintext.fill(0);
		check.fill(0);
		if (!same) {
			rmSync(next, { force: true });
			fail(`${next} did not open to the same secret; ${file} is unchanged.`);
		}
		const old = from ? `${file}.replaced` : `${file}.yubikey-only`;
		if (existsSync(file)) renameSync(file, old);
		renameSync(next, file);
		console.error(
			`${file}: opens with ${withTouchId ? "Touch ID or the YubiKey" : "the YubiKey"} (old copy: ${old})`,
		);
	}
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
