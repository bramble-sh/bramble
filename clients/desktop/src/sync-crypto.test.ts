import { describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (_cmd: string, _args?: object): Promise<unknown> => 0));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const { desktopSyncCrypto } = await import("./sync-crypto");
const { onVaultStateChange } = await import("./adapters/vault-session");

describe("desktop sync crypto: joining", () => {
	// The shell keeps a key per open vault, and a device joining has no vault yet.
	it("holds the key it was sent unnamed, says nothing opened, and drops it after", async () => {
		const states: boolean[] = [];
		const off = onVaultStateChange((locked) => states.push(locked));
		invoke.mockClear();
		await desktopSyncCrypto.unlock_with_vek("K");
		await desktopSyncCrypto.decrypt_with_vek("I", "C");
		await desktopSyncCrypto.forget_vek();
		expect(invoke.mock.calls).toEqual([
			["crypto_unlock_with_vek", { vekB64: "K" }],
			["crypto_decrypt_with_vek", { iv: "I", ciphertext: "C" }],
			["crypto_close_vault"],
		]);
		expect(states).toEqual([]);
		off();
	});
});

describe("desktop sync crypto: KK start", () => {
	it("hands the shell the pre-shared key when there is one, and no key otherwise", async () => {
		await desktopSyncCrypto.handshake_start_initiator("P", "R", "K");
		expect(invoke.mock.lastCall).toStrictEqual([
			"sync_handshake_start_initiator",
			{ localPrivB64: "P", remotePubB64: "R", pskB64: "K" },
		]);
		await desktopSyncCrypto.handshake_start_responder("P", "R", "K");
		expect(invoke.mock.lastCall).toStrictEqual([
			"sync_handshake_start_responder",
			{ localPrivB64: "P", remotePubB64: "R", pskB64: "K" },
		]);

		await desktopSyncCrypto.handshake_start_initiator("P", "R");
		expect(invoke.mock.lastCall).toStrictEqual([
			"sync_handshake_start_initiator",
			{ localPrivB64: "P", remotePubB64: "R" },
		]);
		await desktopSyncCrypto.handshake_start_responder("P", "R");
		expect(invoke.mock.lastCall).toStrictEqual([
			"sync_handshake_start_responder",
			{ localPrivB64: "P", remotePubB64: "R" },
		]);
	});
});
