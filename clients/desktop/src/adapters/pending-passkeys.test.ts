import type { PasskeyCredential } from "@core/hooks/useVault";
import { describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({
	invoke: vi.fn(async (cmd: string, _args?: unknown) =>
		cmd === "autofill_consume_pending_passkeys"
			? [
					{ iv: "IV", ciphertext: JSON.stringify({ credentialId: "a", rpId: "github.com" }) },
					{ iv: "IV", ciphertext: "other-vault" },
				]
			: undefined,
	),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./crypto", () => ({
	cryptoFor: (vaultId: string) => ({
		decryptWithVek: async (_iv: string, ct: string) => {
			if (vaultId !== "v1" || ct === "other-vault") throw new Error("aead");
			return ct;
		},
		encryptWithVek: async (plaintext: string) => ({
			iv: "IV",
			ciphertext: `${vaultId} ${plaintext}`,
		}),
	}),
}));

const { consumePendingPasskeys, returnPendingPasskeys } = await import("./pending-passkeys");

describe("consumePendingPasskeys", () => {
	it("takes in what the AutoFill extension created and keeps another vault's", async () => {
		expect(await consumePendingPasskeys("v1")).toEqual([{ credentialId: "a", rpId: "github.com" }]);
		expect(invoke).toHaveBeenCalledWith("autofill_restore_pending_passkeys", {
			keep: [{ iv: "IV", ciphertext: "other-vault" }],
		});
	});

	it("puts back one it couldn't save, sealed for the vault it belongs to", async () => {
		invoke.mockClear();
		const passkey = { credentialId: "a", rpId: "github.com" } as PasskeyCredential;
		await returnPendingPasskeys("v1", [passkey]);
		expect(invoke.mock.calls).toEqual([
			[
				"autofill_restore_pending_passkeys",
				{ keep: [{ iv: "IV", ciphertext: `v1 ${JSON.stringify(passkey)}` }] },
			],
		]);
	});
});
