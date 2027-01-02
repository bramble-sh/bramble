import {
	type NativeCreateOut,
	type NativeGetOut,
	nativeKeyError,
	nativeWebauthnBackend,
} from "@core/adapters/native-security-key";
import type { SecurityKeyPinAdapter, SecurityKeyStatus } from "@core/adapters/security-key";
import type { Platform } from "@core/index";
import { UNLOCK_RP_ID } from "@core/vault/reserved-rp";
import {
	setWebauthnBackend,
	setWebauthnRpId,
	stopAskingForKeys,
	type WebauthnBackend,
} from "@core/vault/webauthn-ceremony";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { onVaultClosed, onVaultStateChange, vaultOnScreen } from "./vault-session";

// The desktop app's webview has no usable WebAuthn, so core's key ceremonies run through Rust,
// which reaches the key itself (src-tauri/src/security_key). On macOS and Linux the PIN is typed
// into Bramble's own field and goes with the request; Windows asks in its own dialog. Security
// keys only: the desktop's Touch ID / Windows Hello is its own OS-gated unlock, not a slot.
// See docs/security-keys-desktop-firefox.md.

/** A Rust command, its refusal read the way core and the screens read errors. */
async function call<T>(cmd: string, args: object): Promise<T> {
	try {
		return await invoke<T>(cmd, args as Record<string, unknown>);
	} catch (e) {
		throw nativeKeyError(e);
	}
}

export const desktopWebauthnBackend: WebauthnBackend = nativeWebauthnBackend(
	{
		create: (args) => call<NativeCreateOut>("security_key_create", args),
		get: (args) => call<NativeGetOut>("security_key_get", args),
	},
	// Platform keys are browser-only; the native side always asks a new key for its PIN.
	"Bramble Desktop adds security keys only, with their PIN.",
);

const cancelRequest = (): Promise<void> => {
	stopAskingForKeys();
	return invoke("security_key_cancel");
};

const desktopSecurityKeyPin: SecurityKeyPinAdapter = {
	onStatus(cb) {
		const stop = listen<SecurityKeyStatus>("security-key-status", (event) => cb(event.payload));
		return () => {
			void stop.then((unlisten) => unlisten()).catch(() => {});
		};
	},
	keyPresent: () => invoke<boolean>("security_key_present").catch(() => false),
	cancel: cancelRequest,
	pinOptional: true,
};

/** What installSecurityKeys gives the screens, spread into the platform. */
export type SecurityKeyPlatform = Pick<Platform, "securityKeyPin" | "securityKeyAddPrompts">;

/**
 * Point core's key ceremonies at Rust, before the first render (useWebauthnUnlock reads this
 * once). Gives the screens the PIN field's adapter where Bramble asks for the PIN itself (macOS,
 * Linux), and where Windows asks, how many of its dialogs adding a key takes. Installs nothing
 * where no key can be reached, so the feature stays hidden. A lock mid-request (auto-lock while
 * adding a key) ends the request with it.
 */
export async function installSecurityKeys(): Promise<SecurityKeyPlatform> {
	const support = await invoke<string>("security_key_support").catch(() => "none");
	if (support !== "inline" && support !== "system" && support !== "system-once") {
		// Nothing can reach a key here (Windows until its webauthn.dll path ships). Without this,
		// core would fall back to the webview's own WebAuthn and register keys under an origin the
		// real path would never find again.
		setWebauthnRpId(undefined, { implicitUsable: false });
		return {};
	}
	setWebauthnRpId(UNLOCK_RP_ID, { implicitUsable: false });
	setWebauthnBackend(desktopWebauthnBackend);
	const cancel = () => void cancelRequest().catch(() => {});
	onVaultStateChange((locked) => {
		if (locked) cancel();
	});
	onVaultClosed((vaultId) => {
		if (vaultId === vaultOnScreen()) cancel();
	});
	if (support === "inline") return { securityKeyPin: desktopSecurityKeyPin };
	// "system-once": from webauthn.dll API 8, Windows reads the secret in the dialog that adds the key.
	return { securityKeyAddPrompts: support === "system-once" ? 1 : 2 };
}
