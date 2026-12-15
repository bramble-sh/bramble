import { CRYPTO_SESSION_CHANGED } from "@core/adapters/crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryStorageArea } from "../test/test-harness";

// The seam as background.ts wires it: offscreen-client installing a vault's key through
// device-keys, over the real key store. Only the crypto host and the vault file are stand-ins.
const host = vi.hoisted(() => ({ handleHostMessage: vi.fn() }));
vi.mock("./vault-io", () => ({ readAndDecodeVault: async () => null }));

const b64 = (fill: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));
const VEK_A = b64(0xa1);
const VEK_B = b64(0xb2);
const DEVICE = { publicKey: b64(1), secret: b64(2) };

let local: Record<string, unknown>;

beforeEach(() => {
	vi.resetModules();
	vi.doMock("../offscreen-core", () => ({
		setSyncBridge: () => {},
		handleHostMessage: host.handleHostMessage,
	}));
	local = {};
	vi.stubGlobal("chrome", {
		runtime: {},
		storage: {
			local: memoryStorageArea(local),
			session: memoryStorageArea({ "vault.vek:v1": VEK_A }),
		},
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

/** A vault unlocked under VEK_A, with this device's key sealed under it. */
async function load() {
	const client = await import("./offscreen-client");
	const keys = await import("./device-keys");
	const vekStore = await import("./vek-store");
	await vekStore.vekStoreHydration;
	client.setInProcessSyncBridge({
		fetchLocalPayload: async () => "",
		pushRemotePayload: async () => {},
		fetchLocalRoster: async () => "",
		pushRemoteRoster: async () => {},
	});
	client.setVekInstaller(keys.installVekWithSyncKeys);
	await keys.ensureSyncKey("device", "v1", async () => DEVICE);
	return { client, keys, vekStore };
}

const copies = () => (local["sync.deviceKeypair:v1"] as { sealed: string[] }).sealed.length;
const rotate = { type: "CRYPTO_ROTATE_VEK", vaultId: "v1" };
const pairAgain = {
	type: "CRYPTO_UNWRAP_PASSWORD_SLOT",
	vaultId: "v1",
	payload: { replacesKey: true },
};

describe("a vault key installed through the offscreen client", () => {
	it("takes the sync keys along when a rotation or pairing again replaces it", async () => {
		const { client, keys, vekStore } = await load();
		host.handleHostMessage.mockResolvedValueOnce({ ok: true, data: VEK_B });
		await expect(client.sendToOffscreen(rotate)).resolves.toEqual({ ok: true, data: null });
		expect(vekStore.getVek("v1")).toBe(VEK_B);
		expect(copies()).toBe(2);
		expect(await keys.openSyncKey("device", "v1")).toEqual({ status: "open", ...DEVICE });

		host.handleHostMessage.mockResolvedValueOnce({ ok: true, data: { ok: true, vekB64: VEK_A } });
		await expect(client.sendToOffscreen(pairAgain)).resolves.toEqual({ ok: true, data: true });
		expect(vekStore.getVek("v1")).toBe(VEK_A);
		expect(await keys.openSyncKey("device", "v1")).toEqual({ status: "open", ...DEVICE });
	});

	it("is refused when the vault was locked before a rotation or pairing again", async () => {
		const { client, keys, vekStore } = await load();
		await vekStore.removeVek("v1");
		host.handleHostMessage.mockResolvedValueOnce({ ok: true, data: VEK_B });
		await expect(client.sendToOffscreen(rotate)).resolves.toEqual({
			ok: false,
			error: CRYPTO_SESSION_CHANGED,
		});
		host.handleHostMessage.mockResolvedValueOnce({ ok: true, data: { ok: true, vekB64: VEK_B } });
		await expect(client.sendToOffscreen(pairAgain)).resolves.toEqual({
			ok: false,
			error: CRYPTO_SESSION_CHANGED,
		});
		expect(vekStore.getVek("v1")).toBeNull();
		expect(copies()).toBe(1);

		await vekStore.setVek("v1", VEK_A);
		expect(await keys.openSyncKey("device", "v1")).toEqual({ status: "open", ...DEVICE });
	});

	it("is refused when the vault locks while the keys are carried, which open as before", async () => {
		const { client, keys, vekStore } = await load();
		const area = chrome.storage.local as unknown as {
			set: (items: Record<string, unknown>) => Promise<void>;
		};
		const set = area.set;
		area.set = async (items) => {
			await set(items);
			await vekStore.removeVek("v1");
		};
		host.handleHostMessage.mockResolvedValueOnce({ ok: true, data: VEK_B });
		await expect(client.sendToOffscreen(rotate, vekStore.beginVekMutation())).resolves.toEqual({
			ok: false,
			error: CRYPTO_SESSION_CHANGED,
		});
		expect(copies()).toBe(2);
		expect(vekStore.getVek("v1")).toBeNull();

		area.set = set;
		await vekStore.setVek("v1", VEK_A);
		expect(await keys.openSyncKey("device", "v1")).toEqual({ status: "open", ...DEVICE });
	});
});
