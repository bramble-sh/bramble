import { SecurityKeyError, type SecurityKeyStatus } from "@core/adapters/security-key";
import { UNLOCK_RP_ID } from "@core/vault/reserved-rp";
import { rpIdFor, webauthnUnlockPossible } from "@core/vault/webauthn-ceremony";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The phones reach a security key through the native SecurityKey plugin (AuthenticationServices on
// iOS, yubikit on Android), so core's ceremony runs through it instead of navigator.credentials.
// Capacitor rejects with { code, message, data }; the tries left travel in data.

const h = vi.hoisted(() => ({
	calls: [] as { method: string; args: unknown }[],
	replies: {} as Record<string, unknown>,
	rejects: {} as Record<string, unknown>,
	status: null as ((s: SecurityKeyStatus) => void) | null,
	onState: null as ((locked: boolean) => void) | null,
	locked: false,
	order: [] as string[],
}));

const call = (method: string) => async (args?: unknown) => {
	h.calls.push({ method, args });
	h.order.push(method);
	if (method in h.rejects) throw h.rejects[method];
	return h.replies[method];
};

vi.mock("@capacitor/core", () => ({
	registerPlugin: () => ({
		support: call("support"),
		present: call("present"),
		create: call("create"),
		get: call("get"),
		cancel: call("cancel"),
		addListener: async (_event: string, cb: (s: SecurityKeyStatus) => void) => {
			h.status = cb;
			return { remove: async () => {} };
		},
	}),
}));
vi.mock("./vault-session", () => ({
	onVaultStateChange: (cb: (locked: boolean) => void) => {
		h.onState = cb;
		return () => {};
	},
}));
vi.mock("./crypto", () => ({ mobileCrypto: { isLocked: async () => h.locked } }));
vi.mock("../auto-lock", () => ({
	armFilePickGrace: () => h.order.push("grace"),
}));

const { mobileWebauthnBackend, installSecurityKeys } = await import("./security-key");

const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
const readKey = () =>
	mobileWebauthnBackend.get({
		rpId: UNLOCK_RP_ID,
		allow: [{ credentialId: new Uint8Array([1]) }],
		salt: new Uint8Array([2]),
		userVerification: "required",
		pin: "1234",
	});

beforeEach(() => {
	h.calls = [];
	h.replies = {};
	h.rejects = {};
	h.status = null;
	h.onState = null;
	h.locked = false;
	h.order = [];
});

const addKey = () =>
	mobileWebauthnBackend.create({
		rpId: UNLOCK_RP_ID,
		userName: "YubiKey",
		userId: new Uint8Array([1]),
		salt: new Uint8Array([2]),
		selection: { residentKey: "discouraged", userVerification: "required" },
	});

describe("mobileWebauthnBackend", () => {
	it("adds a key through the plugin and returns bytes", async () => {
		h.replies.create = { rawIdB64: b64([9]), prfEnabled: true, prfFirstB64: null, uv: true };
		const made = await mobileWebauthnBackend.create({
			rpId: UNLOCK_RP_ID,
			userName: "YubiKey",
			userId: new Uint8Array([1]),
			salt: new Uint8Array([2]),
			selection: { residentKey: "discouraged", userVerification: "required" },
			pin: "1234",
			exclude: [new Uint8Array([6])],
		});
		expect(h.calls).toEqual([
			{
				method: "create",
				args: {
					rpId: UNLOCK_RP_ID,
					userName: "YubiKey",
					userIdB64: b64([1]),
					saltB64: b64([2]),
					pin: "1234",
					excludeB64: [b64([6])],
				},
			},
		]);
		// A native backend reaches security keys only, so every answer is a roaming authenticator.
		expect(made).toEqual({
			rawId: new Uint8Array([9]),
			prfEnabled: true,
			uv: true,
			synced: false,
			attachment: "cross-platform",
		});
	});

	it("reads a wrong PIN's tries left from Capacitor's error data", async () => {
		h.rejects.get = { code: "PinWrong", message: "Wrong PIN.", data: { attemptsLeft: 6 } };
		const error = await readKey().catch((e) => e);
		expect(error).toBeInstanceOf(SecurityKeyError);
		expect(error).toMatchObject({ trouble: "wrong", attemptsLeft: 6 });
	});

	it("turns a cancel into WebAuthn's NotAllowedError", async () => {
		h.rejects.get = { code: "NotAllowedError", message: "cancelled" };
		await expect(readKey()).rejects.toMatchObject({ name: "NotAllowedError" });
	});

	it("says a key already in the vault as such", async () => {
		h.rejects.create = { code: "AlreadyAdded", message: "This key is already added." };
		const made = mobileWebauthnBackend.create({
			rpId: UNLOCK_RP_ID,
			userName: "YubiKey",
			userId: new Uint8Array([1]),
			salt: new Uint8Array([2]),
			selection: { residentKey: "discouraged", userVerification: "required" },
		});
		await expect(made).rejects.toMatchObject({ trouble: "already-added" });
	});

	it("adds security keys only, never a phone's own passkey as a slot", async () => {
		const made = mobileWebauthnBackend.create({
			rpId: UNLOCK_RP_ID,
			userName: "Face ID",
			userId: new Uint8Array([1]),
			salt: new Uint8Array([2]),
			selection: {
				authenticatorAttachment: "platform",
				residentKey: "required",
				userVerification: "required",
			},
		});
		await expect(made).rejects.toThrow();
		expect(h.calls).toEqual([]);
	});

	// #387: iOS's sheet (and Android's USB permission prompt) takes the app out of the
	// foreground, and "Immediately" locked the vault, which ended the request mid-add.
	describe("auto-lock while a key's sheet is up (#387)", () => {
		it("keeps an unlocked vault open through adding a key", async () => {
			h.replies.create = { rawIdB64: b64([9]), prfEnabled: true, prfFirstB64: null, uv: true };
			await addKey();
			expect(h.order).toEqual(["grace", "create"]);
		});

		it("and through a key read while unlocked (re-auth, the add's second tap)", async () => {
			h.replies.get = { rawIdB64: b64([1]), prfFirstB64: b64([3]), uv: true };
			await readKey();
			expect(h.order).toEqual(["grace", "get"]);
		});

		// A grace armed for an unlock would outlast it: the next trip out would not lock.
		it("arms nothing for an unlock", async () => {
			h.locked = true;
			h.replies.get = { rawIdB64: b64([1]), prfFirstB64: b64([3]), uv: true };
			await readKey();
			expect(h.order).toEqual(["get"]);
		});
	});
});

describe("installSecurityKeys", () => {
	it("on Android gives the screens a PIN field that follows the key", async () => {
		h.replies.support = { value: "inline" };
		h.replies.present = { value: true };
		const pin = await installSecurityKeys();
		expect(pin).toBeDefined();
		expect(await pin?.keyPresent()).toBe(true);

		const seen: SecurityKeyStatus[] = [];
		pin?.onStatus((s) => seen.push(s));
		await vi.waitFor(() => expect(h.status).not.toBeNull());
		h.status?.({ state: "hold" });
		expect(seen).toEqual([{ state: "hold" }]);
	});

	it("on iOS leaves the PIN to the system sheet, under the shared rpID", async () => {
		h.replies.support = { value: "system" };
		expect(await installSecurityKeys()).toBeUndefined();
		expect(webauthnUnlockPossible()).toBe(true);
		expect(rpIdFor("securityKey")).toBe(UNLOCK_RP_ID);
	});

	it("cancels a request when the vault locks", async () => {
		h.replies.support = { value: "inline" };
		await installSecurityKeys();
		h.onState?.(true);
		expect(h.calls.map((c) => c.method)).toContain("cancel");
	});

	it("hides the feature where nothing can reach a key", async () => {
		// iOS before 26.4, a phone with neither NFC nor USB host, or the web dev build.
		h.replies.support = { value: "none" };
		expect(await installSecurityKeys()).toBeUndefined();
		expect(webauthnUnlockPossible()).toBe(false);
		expect(h.onState).toBeNull();
	});

	it("hides it too when the plugin is missing", async () => {
		h.rejects.support = new Error("not implemented");
		expect(await installSecurityKeys()).toBeUndefined();
		expect(webauthnUnlockPossible()).toBe(false);
	});
});
