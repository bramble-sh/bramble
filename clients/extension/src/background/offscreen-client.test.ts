import { CRYPTO_SESSION_CHANGED } from "@core/adapters/crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncBridge } from "../offscreen-core";

const host = vi.hoisted(() => ({
	loads: 0,
	fail: false,
	setSyncBridge: vi.fn(),
	handleHostMessage: vi.fn(async () => ({ ok: true, data: "done" as unknown })),
	setVek: vi.fn(async (_id: string, _vek: string, _epoch: number) => true),
}));
vi.mock("./vek-store", () => ({
	vekMutationSnapshot: () => 0,
	getVek: (id: string) => (id === "locked" ? null : `vek:${id}`),
	setVek: host.setVek,
	resolveActiveVaultId: async () => "active",
	unwrapsSlot: (type: string) => type.startsWith("CRYPTO_UNWRAP_"),
}));

const bridge: SyncBridge = {
	fetchLocalPayload: async () => "payload",
	pushRemotePayload: async () => {},
	fetchLocalRoster: async () => "roster",
	pushRemoteRoster: async () => {},
};

beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
	host.loads = 0;
	host.fail = false;
	vi.doMock("../offscreen-core", () => {
		host.loads++;
		if (host.fail) throw new Error("host chunk failed to load");
		return { setSyncBridge: host.setSyncBridge, handleHostMessage: host.handleHostMessage };
	});

	vi.stubGlobal("chrome", { runtime: {} });
});
afterEach(() => vi.unstubAllGlobals());

describe("offscreen document", () => {
	it("creates it in a browser whose chrome.offscreen has no Reason enum (#255)", async () => {
		const createDocument = vi.fn(async () => {});
		vi.stubGlobal("chrome", {
			runtime: {},
			offscreen: { hasDocument: async () => false, createDocument },
		});
		const client = await import("./offscreen-client");
		await client.ensureOffscreen();
		expect(createDocument).toHaveBeenCalledWith(
			expect.objectContaining({ reasons: ["WORKERS", "CLIPBOARD", "WEB_RTC"] }),
		);
	});
});

describe("lazy in-process sync host", () => {
	it("registers the bridge before dispatch, without loading the host at registration", async () => {
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		expect(host.loads).toBe(0);
		await expect(client.sendToOffscreen({ type: "SYNC_ROSTER_SYNC" })).resolves.toEqual({
			ok: true,
			data: "done",
		});
		expect(host.setSyncBridge).toHaveBeenCalledWith(bridge);
		expect(host.setSyncBridge.mock.invocationCallOrder[0]).toBeLessThan(
			host.handleHostMessage.mock.invocationCallOrder[0]!,
		);
	});
	it("propagates a chunk-load failure instead of running without a bridge", async () => {
		host.fail = true;
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		await expect(client.sendToOffscreen({ type: "SYNC_ROSTER_SYNC" })).rejects.toThrow();
		expect(host.handleHostMessage).not.toHaveBeenCalled();
	});
	it("fails explicitly when the bridge has not been registered", async () => {
		const client = await import("./offscreen-client");
		await expect(client.sendToOffscreen({ type: "SYNC_ROSTER_SYNC" })).rejects.toThrow(
			"sync bridge not registered",
		);
		expect(host.handleHostMessage).not.toHaveBeenCalled();
	});
	// The memo must not cache a rejection: one failure would otherwise reject every later
	// CRYPTO_*/SYNC_* op for the life of the event page, not just the caller that hit it.
	it("retries the host load after a transient chunk-load failure", async () => {
		host.fail = true;
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		await expect(client.sendToOffscreen({ type: "SYNC_ROSTER_SYNC" })).rejects.toThrow();
		host.fail = false;
		await expect(client.sendToOffscreen({ type: "SYNC_ROSTER_SYNC" })).resolves.toEqual({
			ok: true,
			data: "done",
		});
	});
	it("recovers once the bridge is registered after a failed op", async () => {
		const client = await import("./offscreen-client");
		await expect(client.sendToOffscreen({ type: "SYNC_ROSTER_SYNC" })).rejects.toThrow(
			"sync bridge not registered",
		);
		client.setInProcessSyncBridge(bridge);
		await expect(client.sendToOffscreen({ type: "SYNC_ROSTER_SYNC" })).resolves.toEqual({
			ok: true,
			data: "done",
		});
	});
	// The other half of the memo: retrying on failure must not turn into re-importing per message.
	it("loads the host once across repeated ops on the happy path", async () => {
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		await client.sendToOffscreen({ type: "SYNC_ROSTER_SYNC" });
		await client.sendToOffscreen({ type: "SYNC_ROSTER_SYNC" });
		await client.sendToOffscreen({ type: "SYNC_ROSTER_SYNC" });
		expect(host.loads).toBe(1);
		expect(host.setSyncBridge).toHaveBeenCalledTimes(1);
	});
	it("uses messaging on Chromium without importing the in-process host", async () => {
		const sendMessage = vi.fn(async () => ({ ok: true }));
		vi.stubGlobal("chrome", {
			runtime: { sendMessage },
			offscreen: { hasDocument: async () => true },
		});
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		await expect(client.sendToOffscreen({ type: "SYNC_ROSTER_SYNC" })).resolves.toEqual({
			ok: true,
		});
		expect(sendMessage).toHaveBeenCalledWith({ type: "SYNC_ROSTER_SYNC", target: "offscreen" });
		expect(host.loads).toBe(0);
	});
});

// A file op writes to a vault's attachment store, so the store it names and the key it seals
// under must be the same vault's. Both come from the seam's one resolution, never from the view.
describe("file ops through the seam", () => {
	it("injects the vek and the vault id together, over any vault id the view sent", async () => {
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		await client.sendToOffscreen({
			type: "CRYPTO_FILE_SEAL",
			vaultId: "v1",
			payload: { handoff: "h", metaJson: "{}", vaultId: "someone-else" },
		});
		expect(host.handleHostMessage).toHaveBeenCalledWith("CRYPTO_FILE_SEAL", {
			handoff: "h",
			metaJson: "{}",
			vaultId: "v1",
			vekB64: "vek:v1",
		});
	});

	it("scopes an untagged op to the active vault", async () => {
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		await client.sendToOffscreen({ type: "CRYPTO_FILE_OPEN", payload: { hash: "h" } });
		expect(host.handleHostMessage).toHaveBeenCalledWith("CRYPTO_FILE_OPEN", {
			hash: "h",
			vaultId: "active",
			vekB64: "vek:active",
		});
	});

	it("refuses a locked vault without reaching the host", async () => {
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		await expect(
			client.sendToOffscreen({ type: "CRYPTO_FILE_META", vaultId: "locked", payload: {} }),
		).resolves.toEqual({ ok: false, error: "vault locked" });
		expect(host.handleHostMessage).not.toHaveBeenCalled();
	});
});

describe("a save's batch encrypt through the seam", () => {
	it("injects the vault's vek, as for a single entry", async () => {
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		await client.sendToOffscreen({
			type: "CRYPTO_ENCRYPT_BATCH",
			vaultId: "v1",
			payload: { plaintextJsons: ["a"] },
		});
		expect(host.handleHostMessage).toHaveBeenCalledWith("CRYPTO_ENCRYPT_BATCH", {
			plaintextJsons: ["a"],
			vekB64: "vek:v1",
		});
	});
});

describe("two-factor slots through the seam", () => {
	it("injects the tagged vault's VEK into the calls an open vault makes", async () => {
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		for (const type of [
			"CRYPTO_VERIFY_TWO_FACTOR_PASSWORD",
			"CRYPTO_REWRAP_TWO_FACTOR_SLOTS",
			"CRYPTO_MAKE_TWO_FACTOR_SLOTS",
		]) {
			await client.sendToOffscreen({ type, vaultId: "v1", payload: { password: "pw" } });
			expect(host.handleHostMessage).toHaveBeenLastCalledWith(type, {
				password: "pw",
				vekB64: "vek:v1",
			});
		}
	});
});

// Mailbox crypto runs under one vault's key, the one the op is tagged with, never whichever vault
// is active; the seam injects it and the offscreen loads it in the same synchronous section.
describe("mailbox ops through the seam", () => {
	it("injects the tagged vault's VEK into each mailbox op, not the active vault's", async () => {
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		for (const type of ["CRYPTO_MAILBOX_ID", "CRYPTO_MAILBOX_SEAL", "CRYPTO_MAILBOX_OPEN"]) {
			await client.sendToOffscreen({ type, vaultId: "v1", payload: { groupKeyB64: "g" } });
			expect(host.handleHostMessage).toHaveBeenLastCalledWith(type, {
				groupKeyB64: "g",
				vekB64: "vek:v1",
			});
		}
	});

	it("fails a mailbox op fast while that vault is locked", async () => {
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		await expect(
			client.sendToOffscreen({ type: "CRYPTO_MAILBOX_SEAL", vaultId: "locked", payload: {} }),
		).resolves.toEqual({ ok: false, error: "vault locked" });
		expect(host.handleHostMessage).not.toHaveBeenCalled();
	});
});

// The background's hooks run around every VEK install: the sync keys sealed under the old key get a
// copy under the new one first, and a failure there refuses the install before anything changed.
describe("installing a vault key", () => {
	async function withInstaller() {
		const client = await import("./offscreen-client");
		client.setInProcessSyncBridge(bridge);
		const installer = vi.fn(
			async (
				_id: string,
				_previous: string | null,
				_next: string,
				setVek: () => Promise<boolean>,
			) => setVek(),
		);
		client.setVekInstaller(installer);
		return { client, installer };
	}
	const unlockWith = (vaultId: string, vekB64: string) => ({
		type: "CRYPTO_UNLOCK_WITH_VEK",
		vaultId,
		payload: { vekB64 },
	});
	const unwrap = (vaultId: string, payload: Record<string, unknown> = {}) => ({
		type: "CRYPTO_UNWRAP_PASSWORD_SLOT",
		vaultId,
		payload,
	});
	const unwrapsTo = (vekB64: string) =>
		host.handleHostMessage.mockResolvedValueOnce({ ok: true, data: { ok: true, vekB64 } });

	it("goes through the installer, with the key loaded before it", async () => {
		const { client, installer } = await withInstaller();
		await expect(client.sendToOffscreen(unlockWith("v1", "new"))).resolves.toEqual({
			ok: true,
			data: null,
		});
		expect(installer).toHaveBeenCalledWith("v1", "vek:v1", "new", expect.any(Function));
		expect(host.setVek).toHaveBeenCalledWith("v1", "new", 0);

		await client.sendToOffscreen(unlockWith("locked", "new"));
		expect(installer).toHaveBeenLastCalledWith("locked", null, "new", expect.any(Function));
	});

	it("installs nothing when the installer refuses", async () => {
		const { client, installer } = await withInstaller();
		installer.mockRejectedValueOnce(new Error("vek_persistence_failed: full"));
		await expect(client.sendToOffscreen(unlockWith("v1", "new"))).resolves.toEqual({
			ok: false,
			error: "vek_persistence_failed: full",
		});
		expect(host.setVek).not.toHaveBeenCalled();
	});

	it("answers that the session changed when the install lost a race", async () => {
		const { client } = await withInstaller();
		host.setVek.mockResolvedValueOnce(false);
		await expect(client.sendToOffscreen(unlockWith("v1", "new"))).resolves.toEqual({
			ok: false,
			error: CRYPTO_SESSION_CHANGED,
		});
	});

	it("lets the key store's own failure through as a rejection", async () => {
		const { client } = await withInstaller();
		host.setVek.mockRejectedValueOnce(new Error("vek_persistence_failed: rollback failed: x"));
		await expect(client.sendToOffscreen(unlockWith("v1", "new"))).rejects.toThrow(
			"vek_persistence_failed: rollback failed: x",
		);
	});

	it("installs a rotated key and an unwrapped one the same way", async () => {
		const { client, installer } = await withInstaller();
		host.handleHostMessage.mockResolvedValueOnce({ ok: true, data: "rotated" });
		await expect(
			client.sendToOffscreen({ type: "CRYPTO_ROTATE_VEK", vaultId: "v1" }),
		).resolves.toEqual({ ok: true, data: null });
		expect(installer).toHaveBeenLastCalledWith("v1", "vek:v1", "rotated", expect.any(Function));

		unwrapsTo("unwrapped");
		installer.mockRejectedValueOnce(new Error("vek_persistence_failed: full"));
		await expect(client.sendToOffscreen(unwrap("v1"))).resolves.toEqual({
			ok: false,
			error: "vek_persistence_failed: full",
		});
		expect(host.setVek).toHaveBeenCalledTimes(1);
	});

	it("refuses to swap in a new key once the vault has been locked", async () => {
		const { client, installer } = await withInstaller();
		host.handleHostMessage.mockResolvedValueOnce({ ok: true, data: "rotated" });
		await expect(
			client.sendToOffscreen({ type: "CRYPTO_ROTATE_VEK", vaultId: "locked" }),
		).resolves.toEqual({ ok: false, error: CRYPTO_SESSION_CHANGED });
		unwrapsTo("theirs");
		await expect(client.sendToOffscreen(unwrap("locked", { replacesKey: true }))).resolves.toEqual({
			ok: false,
			error: CRYPTO_SESSION_CHANGED,
		});
		expect(installer).not.toHaveBeenCalled();
		expect(host.setVek).not.toHaveBeenCalled();

		// An unlock replaces nothing.
		unwrapsTo("own");
		await expect(client.sendToOffscreen(unwrap("locked"))).resolves.toEqual({
			ok: true,
			data: true,
		});
		expect(host.setVek).toHaveBeenCalledWith("locked", "own", 0);
	});
});
