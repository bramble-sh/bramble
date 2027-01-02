import { describe, expect, it } from "vitest";
import { isReservedRpId, isUnlockRpId, OLD_UNLOCK_RP_ID, UNLOCK_RP_ID } from "./reserved-rp";

describe("the unlock keys' rpIDs", () => {
	it("are the one new keys get and the one older keys have", () => {
		expect(UNLOCK_RP_ID).toBe("unlock.bramble.sh");
		expect(OLD_UNLOCK_RP_ID).toBe("bramble.sh");
		expect(["unlock.bramble.sh", "bramble.sh"].every(isUnlockRpId)).toBe(true);
		for (const rp of ["www.bramble.sh", "BRAMBLE.SH", "", undefined, null])
			expect(isUnlockRpId(rp)).toBe(false);
	});
});

describe("isReservedRpId", () => {
	it("reserves both in any case and with a trailing dot", () => {
		for (const rp of ["bramble.sh", "BRAMBLE.SH", "bramble.sh."])
			expect(isReservedRpId(rp)).toBe(true);
		for (const rp of ["unlock.bramble.sh", "Unlock.Bramble.sh", "unlock.bramble.sh."])
			expect(isReservedRpId(rp)).toBe(true);
	});

	it("leaves other subdomains and lookalikes alone", () => {
		for (const rp of [
			"mailbox.bramble.sh",
			"x.unlock.bramble.sh",
			"notbramble.sh",
			"bramble.sh.evil.com",
			"",
		])
			expect(isReservedRpId(rp)).toBe(false);
	});
});
