import { describe, expect, it } from "vitest";
import { vaultSyncSummary } from "./sync-summary";

const device = (publicKey: string) => ({
	id: publicKey,
	publicKey,
	label: publicKey,
	addedAt: 1,
	hlc: { wall: 1, counter: 0, node: publicKey },
});
const group = (...keys: string[]) => ({
	groupKey: "g",
	roster: { devices: keys.map(device), revoked: [] },
});

describe("vaultSyncSummary", () => {
	it("is this device only for a vault that syncs with nothing", () => {
		expect(vaultSyncSummary(undefined, undefined)).toEqual({ kind: "local" });
		expect(vaultSyncSummary(null, 5)).toEqual({ kind: "local" });
	});

	it("is this device only while it waits for a device to join", () => {
		expect(vaultSyncSummary(group("me"), undefined)).toEqual({ kind: "local" });
	});

	it("counts the devices it syncs with, this one included, and when it last did", () => {
		expect(vaultSyncSummary(group("me", "phone", "laptop"), 1_000)).toEqual({
			kind: "synced",
			devices: 3,
			at: 1_000,
		});
	});

	it("leaves out a removed device", () => {
		const g = group("me", "phone", "laptop");
		g.roster.revoked = [{ id: "laptop", hlc: { wall: 2, counter: 0, node: "me" } }] as never;
		expect(vaultSyncSummary(g, undefined)).toEqual({ kind: "synced", devices: 2 });
	});

	it("still says it syncs when the stored list can't be read, without a count", () => {
		expect(vaultSyncSummary({ groupKey: "g", roster: "garbage" }, "soon")).toEqual({
			kind: "synced",
		});
	});

	it("says sync didn't start, for either reason the app records", () => {
		const g = group("me", "phone");
		expect(vaultSyncSummary(g, 1_000, "relay")).toEqual({ kind: "stopped" });
		expect(vaultSyncSummary(g, 1_000, "failed")).toEqual({ kind: "stopped" });
		expect(vaultSyncSummary({ groupKey: "g", roster: "garbage" }, 1_000, "relay")).toEqual({
			kind: "stopped",
		});
	});

	it("still syncs through the mailbox when direct sync didn't start", () => {
		const g = group("me", "phone");
		const round = (status: string, at: number) => ({ status, at });
		expect(vaultSyncSummary(g, 1_000, "relay", round("synced", 1_000))).toEqual({
			kind: "synced",
			devices: 2,
			at: 1_000,
			directStopped: true,
		});
		// A failed round, one that left it behind, and a mailbox that was never used.
		for (const mailbox of [round("retry", 1_000), round("synced", 2_000), undefined, "junk"]) {
			expect(vaultSyncSummary(g, 1_000, "relay", mailbox)).toEqual({ kind: "stopped" });
		}
		expect(vaultSyncSummary(g, undefined, "relay", round("synced", 1_000))).toEqual({
			kind: "stopped",
		});
	});

	it("ignores anything else stored as why, and a group no one else is in", () => {
		expect(vaultSyncSummary(group("me", "phone"), 1_000, "nope")).toEqual({
			kind: "synced",
			devices: 2,
			at: 1_000,
		});
		expect(vaultSyncSummary(group("me"), undefined, "relay")).toEqual({ kind: "local" });
	});
});
