import { expect, it } from "vitest";
import { type BackupTargetConfig, backupTargetsKeyFor } from "./config";
import { changeTargets } from "./target-list";

it("loses neither of two changes made at once", async () => {
	const meta = new Map<string, unknown>([[backupTargetsKeyFor("v1"), [{ id: "t1" }]]]);
	const slow = () => new Promise((r) => setTimeout(r, 2));
	const store = {
		getMeta: async <T>(k: string) => {
			await slow();
			return meta.get(k) as T | undefined;
		},
		setMeta: async (k: string, v: unknown) => {
			await slow();
			meta.set(k, v);
		},
	};
	const set = (extra: Partial<BackupTargetConfig>) =>
		changeTargets(store, "v1", (list) => list.map((t) => ({ ...t, ...extra })));
	await Promise.all([set({ lastBackupAt: 7, snapshots: ["one"] }), set({ frequency: "weekly" })]);
	expect(meta.get(backupTargetsKeyFor("v1"))).toEqual([
		{ id: "t1", lastBackupAt: 7, snapshots: ["one"], frequency: "weekly" },
	]);
});
