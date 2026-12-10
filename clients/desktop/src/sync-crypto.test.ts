import { describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (_cmd: string, _args?: object): Promise<unknown> => 0));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const { desktopSyncCrypto } = await import("./sync-crypto");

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
