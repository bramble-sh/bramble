import { type PluginListenerHandle, registerPlugin } from "@capacitor/core";
import {
	type NativeCreateArgs,
	type NativeCreateOut,
	type NativeGetArgs,
	type NativeGetOut,
	nativeKeyError,
	nativeWebauthnBackend,
} from "@core/adapters/native-security-key";
import type { SecurityKeyPinAdapter, SecurityKeyStatus } from "@core/adapters/security-key";
import { UNLOCK_RP_ID } from "@core/vault/reserved-rp";
import {
	setWebauthnBackend,
	setWebauthnRpId,
	stopAskingForKeys,
	type WebauthnBackend,
} from "@core/vault/webauthn-ceremony";
import { armFilePickGrace } from "../auto-lock";
import { mobileCrypto } from "./crypto";
import { onVaultClosed, onVaultStateChange, vaultOnScreen } from "./vault-session";

// The phones' webviews have no WebAuthn for security keys, so core's key ceremonies run through
// the native SecurityKey plugin: AuthenticationServices on iOS (ios/App/App/SecurityKeyPlugin.swift),
// which asks for the PIN in its own sheet, and yubikit on Android (.../SecurityKeyPlugin.kt), where
// the PIN is typed into Bramble's field and goes with the request. Security keys only: Face ID and
// fingerprint are the phones' own biometric unlock, not a slot. See docs/security-keys-mobile.md.

interface SecurityKeyPlugin {
	/** "system" where iOS asks for the PIN, "inline" where Bramble does, "none" where no key can
	 * be reached (iOS before 26.4, a phone with neither NFC nor USB host). */
	support(): Promise<{ value: string }>;
	/** A key plugged in over USB. NFC keys are only there while held, so never count. */
	present(): Promise<{ value: boolean }>;
	create(args: NativeCreateArgs): Promise<NativeCreateOut>;
	get(args: NativeGetArgs): Promise<NativeGetOut>;
	cancel(): Promise<void>;
	addListener(
		event: "status",
		cb: (status: SecurityKeyStatus) => void,
	): Promise<PluginListenerHandle>;
}

const Native = registerPlugin<SecurityKeyPlugin>("SecurityKey");

/** A native call, its refusal read the way core and the screens read errors. Capacitor rejects
 * with `{ code, message, data }`, and the tries left travel in `data`. */
async function call<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (e) {
		const { code, message, data } = (e ?? {}) as {
			code?: string;
			message?: string;
			data?: { attemptsLeft?: number };
		};
		throw nativeKeyError({ code, message: message ?? String(e), attemptsLeft: data?.attemptsLeft });
	}
}

/** iOS's sheet, and Android's USB permission prompt, take the app out of the foreground, which
 * locked the vault under "Immediately" and ended the request with it (#387). Only while one is open:
 * a grace armed for an unlock would outlast it. */
async function overTheApp<T>(run: () => Promise<T>): Promise<T> {
	if (!(await mobileCrypto.isLocked())) armFilePickGrace();
	return run();
}

export const mobileWebauthnBackend: WebauthnBackend = nativeWebauthnBackend(
	{
		create: (args) => overTheApp(() => call(() => Native.create(args))),
		get: (args) => overTheApp(() => call(() => Native.get(args))),
	},
	"Bramble adds security keys only, with their PIN.",
);

const cancelRequest = (): Promise<void> => {
	stopAskingForKeys();
	return Native.cancel();
};

const mobileSecurityKeyPin: SecurityKeyPinAdapter = {
	onStatus(cb) {
		const handle = Native.addListener("status", cb);
		return () => {
			void handle.then((h) => h.remove()).catch(() => {});
		};
	},
	keyPresent: () =>
		Native.present()
			.then((r) => r.value)
			.catch(() => false),
	cancel: cancelRequest,
};

/**
 * Point core's key ceremonies at the plugin, before the first render (useWebauthnUnlock reads
 * this once). Returns the PIN field's adapter on Android, nothing on iOS, whose sheet asks for
 * the PIN, and installs nothing where no key can be reached, so the feature stays hidden. A lock
 * mid-request (auto-lock while adding a key) ends the request with it.
 */
export async function installSecurityKeys(): Promise<SecurityKeyPinAdapter | undefined> {
	const support = await Native.support()
		.then((r) => r.value)
		.catch(() => "none");
	if (support !== "inline" && support !== "system") {
		// Without this, core would fall back to the webview's own WebAuthn and register keys under
		// an origin the real path would never find again.
		setWebauthnRpId(undefined, { implicitUsable: false });
		return undefined;
	}
	setWebauthnRpId(UNLOCK_RP_ID, { implicitUsable: false });
	setWebauthnBackend(mobileWebauthnBackend);
	const cancel = () => void cancelRequest().catch(() => {});
	onVaultStateChange((locked) => {
		if (locked) cancel();
	});
	onVaultClosed((vaultId) => {
		if (vaultId === vaultOnScreen()) cancel();
	});
	return support === "inline" ? mobileSecurityKeyPin : undefined;
}
