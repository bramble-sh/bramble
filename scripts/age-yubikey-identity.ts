// The age identity stub for the YubiKey slot that holds Bramble's release keys.
//
// Split out because a bare `age-plugin-yubikey --identity` prints NOTHING on 0.5.1: the slot has
// to be named with --serial/--slot. It exits 0 while doing it, so the empty file lands on disk and
// the failure surfaces later as an unexplained `age -d` error, which is a bad half hour to spend
// during a release. Discovering the slot from --list keeps it working across YubiKeys.
//
// The stub is not key material. It points at a slot; decrypting still needs the physical key,
// its PIN, and a touch.
//
// Touch ID can stand in for it on this Mac: a Secure Enclave age identity (age-plugin-se), which
// `pnpm keys:touch-id` adds as a second recipient on a release secret. See docs/release-signing.md.
//
// Post-quantum from 2026-12-20: a new secret is wrapped for the YubiKey's hybrid slot (ML-KEM-768 +
// P-256, `age1tagpq1…`) where it has one, and for Touch ID only when its key is hybrid too, since
// a file can't mix the two kinds. Older files keep opening with the slot they were wrapped for:
// every slot's identity is offered when decrypting.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** A reference to a Secure Enclave key that never leaves this Mac and opens only with Touch ID. */
export const SE_IDENTITY =
	process.env.AGE_SE_IDENTITY ?? join(homedir(), ".config/bramble/age-se-identity.txt");

/** Set these when more than one slot is configured and the wrong one would be picked. */
const SERIAL = process.env.AGE_YUBIKEY_SERIAL;
const SLOT = process.env.AGE_YUBIKEY_SLOT;

type Slot = { serial: string; slot: string; recipient: string };

/** Whether a recipient is the post-quantum hybrid kind (ML-KEM-768 + P-256). */
export const isHybrid = (recipient: string): boolean => recipient.startsWith("age1tagpq1");

/** The age slots on the YubiKey, or the one AGE_YUBIKEY_SERIAL/SLOT name. */
function slots(): Slot[] {
	const all = parseSlots(
		execFileSync("age-plugin-yubikey", ["--list"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}),
	);
	if (all.length === 0)
		throw new Error(
			"no age identity found on the YubiKey. Is it plugged in? See docs/release-signing.md",
		);
	if (!SERIAL && !SLOT) return all;
	const named = all.filter((s) => (!SERIAL || s.serial === SERIAL) && (!SLOT || s.slot === SLOT));
	// Guessing here would decrypt with the wrong key and report it as a corrupt file.
	if (named.length === 0)
		throw new Error(
			`no YubiKey slot matches AGE_YUBIKEY_SERIAL/SLOT. Available:\n${all
				.map((s) => `  serial ${s.serial}, slot ${s.slot}`)
				.join("\n")}`,
		);
	return named;
}

/** The slot a new secret is wrapped for: the first hybrid one, else the first. */
export function chooseSlot(all: Slot[]): Slot {
	return all.find((s) => isHybrid(s.recipient)) ?? (all[0] as Slot);
}

/**
 * The recipient to encrypt a new secret to, for the same slot that decrypts: the hybrid
 * `age1tagpq1…` where the YubiKey has one. Encrypting needs neither PIN nor touch: it is a public
 * key.
 */
export function yubiKeyRecipient(): string {
	const { serial, slot, recipient } = chooseSlot(slots());
	if (!recipient)
		throw new Error(`age-plugin-yubikey listed no recipient for serial ${serial}, slot ${slot}`);
	return recipient;
}

/** Every slot's identity stub, so a file opens whichever slot it was wrapped for. */
export function yubiKeyIdentity(): string {
	return slots()
		.map((chosen) => {
			const identity = execFileSync(
				"age-plugin-yubikey",
				["--identity", "--serial", chosen.serial, "--slot", chosen.slot],
				// Progress goes to stderr; only stdout is the stub.
				{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
			);
			if (!identity.includes("AGE-PLUGIN-YUBIKEY-"))
				throw new Error(`age-plugin-yubikey returned no identity for slot ${chosen.slot}`);
			return identity.endsWith("\n") ? identity : `${identity}\n`;
		})
		.join("");
}

/**
 * The slots in `age-plugin-yubikey --list`. Split on the slot headers first, then look inside each
 * block, rather than matching both in one pass: a slot whose recipient line is missing would drop
 * out of the list entirely, and the identity lookup would report a YubiKey with no age identity.
 *
 * The recipient is the unlabelled line under the `#` comments, matched by shape: `age1yubikey1…`
 * up to 0.5.1; from 0.6.0 `age1tag1…`, or `age1tagpq1…` for a hybrid slot, with an older slot's
 * `age1yubikey1…` only in a comment. The identity stub in the same block is uppercase.
 */
export function parseSlots(listed: string): Slot[] {
	const blocks = listed.matchAll(
		/Serial:\s*(\d+),\s*Slot:\s*(\d+)([\s\S]*?)(?=Serial:\s*\d+,\s*Slot:|$)/g,
	);
	return [...blocks].map((m) => ({
		serial: m[1] as string,
		slot: m[2] as string,
		recipient: /^\s*(age1\S+)\s*$/m.exec(m[3] as string)?.[1] ?? "",
	}));
}

const has = (bin: string): boolean => {
	try {
		execFileSync("/bin/sh", ["-c", `command -v ${bin}`], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
};

/** The Touch ID identity, where it is set up and its plugin is installed. */
export function touchIdIdentity(): string | undefined {
	return existsSync(SE_IDENTITY) && has("age-plugin-se")
		? readFileSync(SE_IDENTITY, "utf8")
		: undefined;
}

/**
 * Identities for `age -d -i`, Touch ID first: age tries them in order, so a file wrapped to both
 * opens with a fingerprint and an unplugged YubiKey is only an error when nothing else can open it.
 */
export function combineIdentities(touchId: string | undefined, yubiKey: () => string): string {
	const parts = touchId ? [touchId.trim()] : [];
	try {
		parts.push(yubiKey().trim());
	} catch (e) {
		if (!touchId) throw e;
	}
	return `${parts.join("\n")}\n`;
}

/** What to decrypt a release secret with: Touch ID where set up, and the YubiKey if plugged in. */
export function releaseIdentity(): string {
	return combineIdentities(touchIdIdentity(), yubiKeyIdentity);
}

/**
 * The Touch ID recipient for re-wrapping a secret, or undefined where not set up: with `hybrid`,
 * its post-quantum `age1tagpq1…`, undefined when its key has none (made without `keygen --pq`).
 */
export function touchIdRecipient(hybrid = false): string | undefined {
	if (!touchIdIdentity()) return undefined;
	try {
		return execFileSync(
			"age-plugin-se",
			["recipients", ...(hybrid ? ["--pq"] : []), "-i", SE_IDENTITY],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		).trim();
	} catch (e) {
		if (hybrid) return undefined;
		throw e;
	}
}

/**
 * Whom to wrap a new release secret for, and what was left out: the YubiKey always, and Touch ID
 * where its key is the same kind as the YubiKey's, since age refuses a file for both hybrid and
 * non-hybrid recipients.
 */
export function pickRecipients(
	yubiKey: string,
	touchId: { classic?: string; hybrid?: string },
): { recipients: string[]; notes: string[] } {
	const notes: string[] = [];
	if (!isHybrid(yubiKey))
		notes.push(
			"the YubiKey has no post-quantum age slot, so this file isn't post-quantum. Make one with " +
				"`age-plugin-yubikey --generate --type tagpq` (docs/release-signing.md).",
		);
	const touch = isHybrid(yubiKey) ? touchId.hybrid : touchId.classic;
	if (!touch && touchId.classic)
		notes.push(
			"Touch ID left out: its key isn't post-quantum. Make one with " +
				"`age-plugin-se keygen --pq` (docs/release-signing.md).",
		);
	return { recipients: [yubiKey, ...(touch ? [touch] : [])], notes };
}

/** pickRecipients for this Mac and the YubiKey plugged in. */
export function releaseRecipients(): { recipients: string[]; notes: string[] } {
	const yubiKey = yubiKeyRecipient();
	return pickRecipients(yubiKey, {
		classic: touchIdRecipient(),
		hybrid: isHybrid(yubiKey) ? touchIdRecipient(true) : undefined,
	});
}
