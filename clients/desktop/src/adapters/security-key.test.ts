import { SecurityKeyError } from "@core/adapters/security-key";
import { OLD_UNLOCK_RP_ID, UNLOCK_RP_ID } from "@core/vault/reserved-rp";
import { getPrfSecretAcrossRpIds, webauthnUnlockPossible } from "@core/vault/webauthn-ceremony";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The desktop app reaches a security key through Rust (src-tauri/src/security_key), so core's
// WebAuthn ceremony runs through this backend instead of navigator.credentials. Bytes cross as
// base64; the PIN typed into Bramble goes with the request; a cancel or timeout must come back
// as WebAuthn's NotAllowedError for core's copy, and PIN trouble as a SecurityKeyError for the
// screen to say in place.

const h = vi.hoisted(() => ({
	calls: [] as { cmd: string; args: unknown }[],
	replies: {} as Record<string, unknown>,
	rejects: {} as Record<string, unknown>,
	onState: null as ((locked: boolean) => void) | null,
	onClosed: null as ((vaultId: string) => void) | null,
}));

vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (cmd: string, args: unknown) => {
		h.calls.push({ cmd, args });
		if (cmd in h.rejects) throw h.rejects[cmd];
		return h.replies[cmd];
	},
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("./vault-session", () => ({
	onVaultStateChange: (cb: (locked: boolean) => void) => {
		h.onState = cb;
		return () => {};
	},
	onVaultClosed: (cb: (vaultId: string) => void) => {
		h.onClosed = cb;
		return () => {};
	},
	vaultOnScreen: () => "shown",
}));

const { desktopWebauthnBackend, installSecurityKeys } = await import("./security-key");

const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
const KEY_SELECTION = { residentKey: "discouraged", userVerification: "required" } as const;
const addKey = (extra: { pin?: string; newPin?: string; exclude?: Uint8Array[] } = {}) =>
	desktopWebauthnBackend.create({
		rpId: UNLOCK_RP_ID,
		userName: "YubiKey",
		userId: new Uint8Array([1, 2]),
		salt: new Uint8Array([3, 4]),
		selection: KEY_SELECTION,
		...extra,
	});
const readKey = (pin?: string) =>
	desktopWebauthnBackend.get({
		rpId: UNLOCK_RP_ID,
		allow: [{ credentialId: new Uint8Array([1]) }],
		salt: new Uint8Array([2]),
		userVerification: "required",
		...(pin ? { pin } : {}),
	});

beforeEach(() => {
	h.calls = [];
	h.replies = {};
	h.rejects = {};
	h.onState = null;
});

describe("desktopWebauthnBackend", () => {
	it("adds a key with its PIN, in base64, and returns bytes", async () => {
		h.replies.security_key_create = {
			rawIdB64: b64([9, 9]),
			prfEnabled: true,
			prfFirstB64: b64([5]),
			uv: true,
		};
		const made = await addKey({ pin: "1234" });

		expect(h.calls).toEqual([
			{
				cmd: "security_key_create",
				args: {
					rpId: UNLOCK_RP_ID,
					userName: "YubiKey",
					userIdB64: b64([1, 2]),
					saltB64: b64([3, 4]),
					pin: "1234",
				},
			},
		]);
		expect(made).toEqual({
			rawId: new Uint8Array([9, 9]),
			prfEnabled: true,
			prfFirst: new Uint8Array([5]),
			uv: true,
			synced: false,
			attachment: "cross-platform",
		});
	});

	it("names the keys the vault already has, for the key to refuse a second time", async () => {
		h.replies.security_key_create = {
			rawIdB64: b64([9]),
			prfEnabled: true,
			prfFirstB64: null,
			uv: true,
		};
		await addKey({ pin: "1234", exclude: [new Uint8Array([6, 6])] });
		expect(h.calls[0]?.args).toMatchObject({ excludeB64: [b64([6, 6])] });
	});

	it("sends a first PIN for a key that has none", async () => {
		h.replies.security_key_create = {
			rawIdB64: b64([9]),
			prfEnabled: true,
			prfFirstB64: null,
			uv: true,
		};
		await addKey({ newPin: "4321" });
		expect(h.calls[0]?.args).toMatchObject({ newPin: "4321" });
		expect(h.calls[0]?.args).not.toHaveProperty("pin");
	});

	it("turns a cancel or timeout into WebAuthn's NotAllowedError", async () => {
		h.rejects.security_key_create = { code: "NotAllowedError", message: "cancelled" };
		const made = addKey({ pin: "1234" });
		await expect(made).rejects.toMatchObject({ name: "NotAllowedError" });
		expect(await made.catch((e) => e instanceof DOMException)).toBe(true);
	});

	it("says a wrong PIN with the tries left, for the screen to show in place", async () => {
		h.rejects.security_key_get = { code: "PinWrong", message: "Wrong PIN.", attemptsLeft: 7 };
		const error = await readKey("0000").catch((e) => e);
		expect(error).toBeInstanceOf(SecurityKeyError);
		expect(error).toMatchObject({ trouble: "wrong", attemptsLeft: 7 });
	});

	it("names the other PIN troubles the same way", async () => {
		for (const [code, trouble] of [
			["PinBlocked", "blocked"],
			["PinAuthBlocked", "auth-blocked"],
			["PinNotSet", "not-set"],
			["PinRequired", "required"],
			["PinPolicy", "policy"],
			["NoAccess", "no-access"],
			["Busy", "busy"],
			["AlreadyAdded", "already-added"],
			["NotSecurityKey", "not-security-key"],
		] as const) {
			h.rejects.security_key_get = { code, message: code };
			await expect(readKey("1234")).rejects.toMatchObject({ trouble });
		}
	});

	it("keeps any other refusal's own message", async () => {
		h.rejects.security_key_get = { code: "Internal", message: "The key returned no credential." };
		await expect(readKey("1234")).rejects.toThrow("The key returned no credential.");
	});

	it("sends each key with its own salt, the way to ask, and the PIN", async () => {
		h.replies.security_key_get = { rawIdB64: b64([7]), prfFirstB64: b64([5, 5]), uv: true };
		const got = await desktopWebauthnBackend.get({
			rpId: UNLOCK_RP_ID,
			allow: [
				{ credentialId: new Uint8Array([7]), salt: new Uint8Array([8]) },
				{ credentialId: new Uint8Array([6]) },
			],
			salt: new Uint8Array([2]),
			userVerification: "required",
			pin: "1234",
		});

		expect(h.calls[0]).toEqual({
			cmd: "security_key_get",
			args: {
				rpId: UNLOCK_RP_ID,
				allow: [
					{ credentialIdB64: b64([7]), saltB64: b64([8]) },
					{ credentialIdB64: b64([6]), saltB64: b64([2]) },
				],
				saltB64: b64([2]),
				userVerification: "required",
				pin: "1234",
			},
		});
		expect(got).toEqual({
			rawId: new Uint8Array([7]),
			prfFirst: new Uint8Array([5, 5]),
			uv: true,
			attachment: "cross-platform",
		});
	});

	it("adds security keys only, never Touch ID as a slot", async () => {
		await expect(
			desktopWebauthnBackend.create({
				rpId: UNLOCK_RP_ID,
				userName: "Touch ID",
				userId: new Uint8Array([1]),
				salt: new Uint8Array([2]),
				selection: {
					authenticatorAttachment: "platform",
					residentKey: "required",
					userVerification: "required",
				},
			}),
		).rejects.toThrow();
		expect(h.calls).toEqual([]);
	});
});

describe("installSecurityKeys", () => {
	it("gives the screens a PIN field where Bramble asks for the PIN itself", async () => {
		h.replies.security_key_support = "inline";
		h.replies.security_key_present = true;
		const { securityKeyPin: pin, securityKeyAddPrompts } = await installSecurityKeys();
		expect(pin).toBeDefined();
		expect(await pin?.keyPresent()).toBe(true);
		expect(h.calls.map((c) => c.cmd)).toContain("security_key_present");
		// A key with a fingerprint reader is asked without one.
		expect(pin?.pinOptional).toBe(true);
		expect(securityKeyAddPrompts).toBeUndefined();
	});

	it("says how many Windows dialogs adding a key takes, where Windows asks for the PIN", async () => {
		h.replies.security_key_support = "system";
		expect(await installSecurityKeys()).toEqual({ securityKeyAddPrompts: 2 });
		expect(webauthnUnlockPossible()).toBe(true);
		// webauthn.dll API 8 reads the secret in the dialog that adds the key.
		h.replies.security_key_support = "system-once";
		expect(await installSecurityKeys()).toEqual({ securityKeyAddPrompts: 1 });
		expect(webauthnUnlockPossible()).toBe(true);
	});

	it("cancels a request when the vault locks", async () => {
		h.replies.security_key_support = "inline";
		await installSecurityKeys();
		h.onState?.(true);
		expect(h.calls.map((c) => c.cmd)).toContain("security_key_cancel");
	});

	it("cancels one when the vault on the screen closes, and not for another", async () => {
		h.replies.security_key_support = "inline";
		await installSecurityKeys();
		const cancels = () => h.calls.filter((c) => c.cmd === "security_key_cancel").length;
		h.onClosed?.("behind");
		expect(cancels()).toBe(0);
		h.onClosed?.("shown");
		expect(cancels()).toBe(1);
	});

	it.each(["a lock", "the vault closing", "the screen's Cancel"])(
		"%s ends an unlock that would ask again for an older key",
		async (how) => {
			h.replies.security_key_support = "inline";
			const { securityKeyPin } = await installSecurityKeys();
			h.rejects.security_key_get = { code: "NotAllowedError", message: "cancelled" };

			const unlock = getPrfSecretAcrossRpIds(
				[{ credentialId: new Uint8Array([1]) }],
				new Uint8Array([2]),
				[UNLOCK_RP_ID, OLD_UNLOCK_RP_ID],
			);
			if (how === "a lock") h.onState?.(true);
			else if (how === "the vault closing") h.onClosed?.("shown");
			else await securityKeyPin?.cancel();

			await expect(unlock).rejects.toThrow();
			expect(h.calls.filter((c) => c.cmd === "security_key_get")).toHaveLength(1);
		},
	);

	it("installs nothing where this build cannot reach a key", async () => {
		h.replies.security_key_support = "none";
		expect(await installSecurityKeys()).toEqual({});
		expect(h.onState).toBeNull();
	});

	it("hides the feature where this build cannot reach a key", async () => {
		// Windows until its webauthn.dll path ships: the webview's own WebAuthn would register keys
		// under an origin the real path would never find again.
		h.replies.security_key_support = "inline";
		await installSecurityKeys();
		expect(webauthnUnlockPossible()).toBe(true);
		h.replies.security_key_support = "none";
		await installSecurityKeys();
		expect(webauthnUnlockPossible()).toBe(false);
	});
});
