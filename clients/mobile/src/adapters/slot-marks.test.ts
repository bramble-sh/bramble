import { expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as unknown[][]);
vi.mock("../secure-storage", () => ({
	secureStorage: {
		get: async (...a: unknown[]) => {
			calls.push(["get", ...a]);
			return "mark";
		},
		set: async (...a: unknown[]) => void calls.push(["set", ...a]),
		remove: async (...a: unknown[]) => void calls.push(["remove", ...a]),
	},
}));

const { mobileSlotMarks } = await import("./slot-marks");

it("keeps each vault's mark in the Keychain or Keystore under its own key", async () => {
	expect(await mobileSlotMarks.get("v1")).toBe("mark");
	await mobileSlotMarks.set("v1", "m");
	await mobileSlotMarks.remove("v2");
	expect(calls).toEqual([
		["get", "vault.slotMark.v1"],
		["set", "vault.slotMark.v1", "m"],
		["remove", "vault.slotMark.v2"],
	]);
});
