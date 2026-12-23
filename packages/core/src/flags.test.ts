import { describe, expect, it } from "vitest";
import { CAPABILITIES, can, type Target } from "./flags";

const TARGETS: Target[] = ["chromium", "firefox", "android", "ios"];

describe("can()", () => {
	it("resolves an { extension, mobile } capability by surface", () => {
		// `cloudBackup`: everywhere, once mobile had a transport that could reach a provider at
		// all. What differs is the promise, not the capability: only the desktop keeps a schedule
		// (tray-resident, credentials in the OS store, so a locked vault still backs up), while
		// mobile has no background scheduler and runs opportunistically on unlock and resume.
		expect(can("cloudBackup", "chromium")).toBe(true);
		expect(can("cloudBackup", "firefox")).toBe(true);
		expect(can("cloudBackup", "desktop")).toBe(true);
		expect(can("cloudBackup", "android")).toBe(true);
		expect(can("cloudBackup", "ios")).toBe(true);
	});

	it("offers Tap to unlock wherever either kind of key works", () => {
		// Touch ID / Windows Hello as a slot is the browsers' only: the desktop and mobile apps keep
		// their own OS-gated unlock. Key-only unlock follows the same split, for a different reason:
		// their AutoFill extensions unlock with the password slot or that OS-gated unlock.
		// See docs/security-keys-desktop-firefox.md and docs/security-keys-mobile.md.
		// Safari: not tried there yet (docs/safari-port.md).
		const browsersOnly: Record<Target, boolean> = {
			chromium: true,
			firefox: true,
			safari: false,
			android: false,
			ios: false,
			desktop: false,
		};
		for (const [target, expected] of Object.entries(browsersOnly) as [Target, boolean][]) {
			expect(can("platformKeys", target)).toBe(expected);
			expect(can("keyOnlyUnlock", target)).toBe(expected);
		}
	});

	it("keeps Safari's Mac App Store build to what App Review allows and Safari can do", () => {
		// No price and no purchase link in an App Store build, as on iOS.
		expect(can("mailboxPurchase", "safari")).toBe(false);
		expect(can("mailboxPurchase", "chromium")).toBe(true);
		// No idle API, so nothing tells it the screen locked.
		expect(can("lockOnScreenLock", "safari")).toBe(false);
		// Otherwise the extension it is: the page menu, saving, the passkey switch.
		expect(can("saveCapture", "safari")).toBe(true);
		expect(can("autofillToggle", "safari")).toBe(true);
		expect(can("passkeyProviderToggle", "safari")).toBe(true);
	});

	it("resolves a per-target capability that varies within a surface", () => {
		// `securityKeys`: both browsers (Firefox has PRF for keys since 135, 152 on a Mac).
		// See docs/security-keys-desktop-firefox.md.
		expect(can("securityKeys", "chromium")).toBe(true);
		expect(can("securityKeys", "firefox")).toBe(true);
		// The desktop and mobile apps reach the key natively (src-tauri/src/security_key, the
		// SecurityKey plugin). See docs/security-keys-mobile.md.
		expect(can("securityKeys", "desktop")).toBe(true);
		expect(can("securityKeys", "android")).toBe(true);
		expect(can("securityKeys", "ios")).toBe(true);
		// `saveCapture`: android yes, iOS no (no save surface).
		expect(can("saveCapture", "android")).toBe(true);
		expect(can("saveCapture", "ios")).toBe(false);
		// `passkeyProviderToggle`: extension has an in-app toggle; mobile's provider is OS-managed.
		expect(can("passkeyProviderToggle", "chromium")).toBe(true);
		expect(can("passkeyProviderToggle", "firefox")).toBe(true);
		expect(can("passkeyProviderToggle", "android")).toBe(false);
		expect(can("passkeyProviderToggle", "ios")).toBe(false);
		// `filePickerAcceptFilter`: extension only. Native document pickers grey out extensions
		// they can't map to a MIME type, which is every container format we read (issue #36).
		expect(can("filePickerAcceptFilter", "chromium")).toBe(true);
		expect(can("filePickerAcceptFilter", "firefox")).toBe(true);
		expect(can("filePickerAcceptFilter", "android")).toBe(false);
		expect(can("filePickerAcceptFilter", "ios")).toBe(false);
		// `credentialExchange`: iOS alone. Android's routing is in Play services, which we don't
		// ship, and the extension has no equivalent API.
		expect(can("credentialExchange", "ios")).toBe(true);
		expect(can("credentialExchange", "android")).toBe(false);
		expect(can("credentialExchange", "chromium")).toBe(false);
		expect(can("credentialExchange", "firefox")).toBe(false);
	});

	it("offers 'Lock when the screen locks' only where a screen lock is reported", () => {
		// Firefox's idle API never reports "locked", so the switch would do nothing there.
		expect(can("lockOnScreenLock", "chromium")).toBe(true);
		expect(can("lockOnScreenLock", "firefox")).toBe(false);
		expect(can("lockOnScreenLock", "android")).toBe(false);
		expect(can("lockOnScreenLock", "ios")).toBe(false);
		// The desktop shell reads the OS's session state itself (autolock.rs).
		expect(can("lockOnScreenLock", "desktop")).toBe(true);
	});

	it("offers the Immediate auto-lock everywhere but desktop", () => {
		expect(can("immediateAutoLock", "chromium")).toBe(true);
		expect(can("immediateAutoLock", "firefox")).toBe(true);
		expect(can("immediateAutoLock", "android")).toBe(true);
		expect(can("immediateAutoLock", "ios")).toBe(true);
		expect(can("immediateAutoLock", "desktop")).toBe(false);
	});

	it("returns a boolean for every capability on every target", () => {
		for (const cap of Object.keys(CAPABILITIES) as (keyof typeof CAPABILITIES)[])
			for (const t of TARGETS) expect(typeof can(cap, t)).toBe("boolean");
	});
});
