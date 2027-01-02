import { expect, it } from "vitest";
import { autoLockMinutes, readAutoLockMinutes } from "./auto-lock-minutes";

it("is the vault's own timeout, else the device's, else 15 minutes", () => {
	expect(autoLockMinutes(5, 60)).toBe(5);
	// "Never" and "Immediately" are answers, not absences.
	expect(autoLockMinutes(0, 60)).toBe(0);
	expect(autoLockMinutes(-1, 60)).toBe(-1);
	expect(autoLockMinutes(undefined, 60)).toBe(60);
	expect(autoLockMinutes(undefined, 0)).toBe(0);
	expect(autoLockMinutes(undefined, undefined)).toBe(15);
});

it("passes over a stored value that isn't a number", () => {
	expect(autoLockMinutes("5", 60)).toBe(60);
	expect(autoLockMinutes(Number.NaN, "60")).toBe(15);
});

it("reads each vault's own from beside the device's", async () => {
	const meta: Record<string, unknown> = {
		"pref.autoLockMinutes": 15,
		"pref.autoLockMinutes:work": 5,
	};
	const storage = { getMeta: async <T>(key: string) => meta[key] as T | undefined };
	expect(await readAutoLockMinutes(storage, "work")).toBe(5);
	expect(await readAutoLockMinutes(storage, "personal")).toBe(15);
	expect(await readAutoLockMinutes(storage)).toBe(15);
});
