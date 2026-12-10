import { expect, it, vi } from "vitest";

const invoke = vi.hoisted(() =>
	vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null),
);
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const { desktopSlotMarks } = await import("./slot-marks");

it("keeps each vault's mark in the OS credential store under its own key", async () => {
	await desktopSlotMarks.get("v1");
	await desktopSlotMarks.set("v1", "mark");
	await desktopSlotMarks.remove("v2");
	expect(invoke.mock.calls).toEqual([
		["secure_get", { key: "vault.slotMark.v1" }],
		["secure_set", { key: "vault.slotMark.v1", value: "mark" }],
		["secure_delete", { key: "vault.slotMark.v2" }],
	]);
});

it("hands a store that can't be read back as a failure, not as no mark", async () => {
	invoke.mockRejectedValueOnce("no credential store on this system");
	await expect(desktopSlotMarks.get("v1")).rejects.toBe("no credential store on this system");
});
