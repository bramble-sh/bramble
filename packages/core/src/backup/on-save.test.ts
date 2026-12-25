import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type BackupTargetConfig, backupTargetsKeyFor } from "./config";
import { createSaveTrigger, noteSave, onSaveNoted, readSavedAt } from "./on-save";
import { SAVE_COOLDOWN_MS } from "./schedule";

const NOW = 1_700_000_000_000;
const SETTLE = 3000;

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

function setup(target: Partial<BackupTargetConfig> | null) {
	const meta = new Map<string, unknown>(
		target ? [[backupTargetsKeyFor("v1"), [{ id: "t", frequency: "off", ...target }]]] : [],
	);
	const storage = {
		getMeta: async <T>(k: string) => meta.get(k) as T | undefined,
		setMeta: async (k: string, v: unknown) => void meta.set(k, v),
	};
	const wake = vi.fn<(at: number) => void>();
	return { meta, storage, wake, trigger: createSaveTrigger(storage, async () => ["v1"], wake) };
}

it("notes a save only while a target backs up on save", async () => {
	const heard = vi.fn();
	const off = onSaveNoted(heard);
	const without = setup({ frequency: "daily" });
	await noteSave(without.storage, "v1");
	expect(await readSavedAt(without.storage, "v1")).toBeUndefined();
	expect(heard).not.toHaveBeenCalled();

	const { storage } = setup({ onSave: true });
	await noteSave(storage, "v1");
	expect(await readSavedAt(storage, "v1")).toBe(NOW);
	expect(heard).toHaveBeenCalledOnce();
	off();
});

it("never fails the save it notes", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const storage = {
		getMeta: async () => {
			throw new Error("disk");
		},
		setMeta: async () => {},
	};
	await expect(noteSave(storage, "v1")).resolves.toBeUndefined();
	warn.mockRestore();
});

it("wakes shortly after a save, or at the end of the cooldown", async () => {
	const fresh = setup({ onSave: true });
	await noteSave(fresh.storage, "v1");
	await fresh.trigger.saved();
	expect(fresh.wake).toHaveBeenCalledWith(NOW + SETTLE);

	const cooling = setup({ onSave: true, lastBackupAt: NOW - 60_000 });
	await noteSave(cooling.storage, "v1");
	await cooling.trigger.saved();
	expect(cooling.wake).toHaveBeenCalledWith(NOW - 60_000 + SAVE_COOLDOWN_MS);
});

it("after a run, wakes only for a save it left waiting", () => {
	const { trigger, wake } = setup({ onSave: true });
	trigger.ran(undefined);
	expect(wake).not.toHaveBeenCalled();
	trigger.ran(NOW + 1000);
	expect(wake).toHaveBeenCalledWith(NOW + 1000);
});
