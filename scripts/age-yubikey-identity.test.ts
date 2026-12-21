// node --test scripts/age-yubikey-identity.test.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	chooseSlot,
	combineIdentities,
	parseSlots,
	pickRecipients,
} from "./age-yubikey-identity.ts";

const SE = "AGE-PLUGIN-SE-1TOUCHID\n";
const YUBIKEY = "AGE-PLUGIN-YUBIKEY-1SLOT\n";
const unplugged = () => {
	throw new Error("no age identity found on the YubiKey. Is it plugged in?");
};

describe("combineIdentities", () => {
	it("lists Touch ID first, so a file wrapped to both never asks for the YubiKey", () => {
		assert.equal(
			combineIdentities(SE, () => YUBIKEY),
			`${SE}${YUBIKEY}`,
		);
	});

	it("goes without the YubiKey when Touch ID is set up and the key isn't plugged in", () => {
		assert.equal(combineIdentities(SE, unplugged), SE);
	});

	it("is the YubiKey alone where Touch ID isn't set up", () => {
		assert.equal(
			combineIdentities(undefined, () => YUBIKEY),
			YUBIKEY,
		);
	});

	it("says the YubiKey is missing when there is nothing else", () => {
		assert.throws(() => combineIdentities(undefined, unplugged), /plugged in/);
	});
});

// `age-plugin-yubikey --list` from 0.6.0: a slot made by 0.5.1 shows its old recipient only in a
// comment, and a hybrid slot's recipient is `age1tagpq1…` (recipients shortened).
const LISTED = `#       Serial: 35951932, Slot: 1
#         Name: age identity f16f6c99
#      Created: Sun, 14 Jun 2026 13:55:15 +0000
#   PIN policy: Once   (A PIN is required once per session, if set)
# Touch policy: Always (A physical touch is required for every decryption)
# Legacy recipient: age1yubikey1qfrlf2aaa
age1tag1qfrlf2aaa

#       Serial: 35951932, Slot: 2
#         Name: age identity 0a1b2c3d
#      Created: Sun, 20 Dec 2026 22:30:00 +0000
#   PIN policy: Once   (A PIN is required once per session, if set)
# Touch policy: Always (A physical touch is required for every decryption)
age1tagpq1zzzbbb
`;

describe("the YubiKey's slots", () => {
	it("reads each slot's recipient, not the old one in a comment", () => {
		assert.deepEqual(parseSlots(LISTED), [
			{ serial: "35951932", slot: "1", recipient: "age1tag1qfrlf2aaa" },
			{ serial: "35951932", slot: "2", recipient: "age1tagpq1zzzbbb" },
		]);
	});

	it("wraps new secrets for the post-quantum slot, wherever it sits", () => {
		const [classic, hybrid] = parseSlots(LISTED);
		assert.equal(chooseSlot(parseSlots(LISTED)).slot, "2");
		assert.equal(chooseSlot([hybrid as never, classic as never]).slot, "2");
		assert.equal(chooseSlot([classic as never]).slot, "1", "the only slot, hybrid or not");
	});
});

describe("pickRecipients", () => {
	const se = { classic: "age1se1classic", hybrid: "age1tagpq1touchid" };

	it("is post-quantum for both when both keys are", () => {
		assert.deepEqual(pickRecipients("age1tagpq1yubikey", se), {
			recipients: ["age1tagpq1yubikey", "age1tagpq1touchid"],
			notes: [],
		});
	});

	it("leaves out a Touch ID key that isn't post-quantum, rather than mix the kinds", () => {
		const picked = pickRecipients("age1tagpq1yubikey", { classic: "age1se1classic" });
		assert.deepEqual(picked.recipients, ["age1tagpq1yubikey"]);
		assert.match(picked.notes.join(), /Touch ID left out.*keygen --pq/);
	});

	it("stays classic, and says so, until the YubiKey has a post-quantum slot", () => {
		const picked = pickRecipients("age1tag1yubikey", se);
		assert.deepEqual(picked.recipients, ["age1tag1yubikey", "age1se1classic"]);
		assert.match(picked.notes.join(), /--type tagpq/);
	});

	it("is the YubiKey alone without Touch ID", () => {
		assert.deepEqual(pickRecipients("age1tagpq1yubikey", {}), {
			recipients: ["age1tagpq1yubikey"],
			notes: [],
		});
	});
});
