/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	SecurityKeyError,
	type SecurityKeyPinAdapter,
	type SecurityKeyStatus,
} from "../../../../adapters/security-key";
import { type Platform, PlatformProvider } from "../../../../context/PlatformContext";
import { clearOverrides, setOverride } from "../../../../dev-flags";
import type { CapabilityKey } from "../../../../flags";
import { ReauthFailedError, type VaultReauth } from "../../../../vault/reauth";
import type { WebauthnHandoff } from "../../../hooks/useWebauthnHandoff";
import { TapToUnlockSection } from "./TapToUnlockSection";

// Capability overrides for one test. No target has platform keys off and security keys on until
// the desktop's native path ships, so that combination is set here rather than borrowed.
const caps = vi.hoisted(() => ({ over: {} as Partial<Record<string, boolean>> }));
vi.mock("../../../../context/PlatformContext", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../../context/PlatformContext")>();
	return {
		...actual,
		useCan: (cap: CapabilityKey) => {
			const real = actual.useCan(cap);
			return caps.over[cap] ?? real;
		},
	};
});

const registerWebauthnKey = vi.fn(
	async (
		_label: string,
		_kind: string,
		_auth: VaultReauth,
		_opts?: { pin?: string; newPin?: string; signal?: AbortSignal },
	) => {},
);
// The browser suites run on a vault without a master password, where adding a key asks for a tap of
// one it has (`KEY`); desktop always has one (`MASTER`). "Asking who is at the device" covers both.
const KEY = { webauthnKey: true };
const MASTER = { password: "my-master" };
const SIGNAL = expect.any(AbortSignal);
const vault = vi.hoisted(() => ({ hasPasswordSlot: false }));
const handoff = vi.hoisted(() => ({
	mustHandOff: false,
	handOff: (_intent: unknown) => {},
	onResume: undefined as ((intent: unknown) => void) | undefined,
}));
let keys: {
	slotIdB64: string;
	label: string;
	addedAt: number;
	kind: string;
	synced: boolean;
	heldByBramble?: true;
	uv?: boolean;
	travels?: true;
	addedBy?: string;
	addedOn?: string;
	keptHere?: true;
	browserOnly?: true;
	olderKey?: true;
}[] = [];
const revokeWebauthnKey = vi.fn(async (_slotIdB64: string) => {});

vi.mock("../../../../hooks/useVault", () => ({
	useVault: () => ({
		webauthnKeys: keys,
		registerWebauthnKey,
		revokeWebauthnKey,
		hasPasswordSlot: vault.hasPasswordSlot,
		hasRecoveryCode: true,
		unlockedWithRecoveryCode: false,
	}),
}));
vi.mock("../../../../hooks/usePrefs", () => ({
	usePrefs: () => ({ prefs: { biometricAutoPrompt: false }, update: vi.fn() }),
}));
vi.mock("../../../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		vaults: [{ id: "v1", label: "Personal", number: 1 }],
		activeId: "v1",
	}),
}));
const system = vi.hoisted(() => ({ name: "Mac" }));
vi.mock("../../../../util/device-label", () => ({
	browserName: () => "Firefox",
	isMac: () => system.name === "Mac",
	isWindows: () => system.name === "Windows",
}));
vi.mock("../../../hooks/useWebauthnHandoff", () => ({
	useWebauthnHandoff: (onResume?: (intent: unknown) => void) => {
		if (onResume) handoff.onResume = onResume;
		return { mustHandOff: handoff.mustHandOff, handOff: handoff.handOff, openWindow: () => {} };
	},
}));

afterEach(() => {
	cleanup();
	keys = [];
	caps.over = {};
	system.name = "Mac";
	vault.hasPasswordSlot = false;
	handoff.mustHandOff = false;
	handoff.handOff = () => {};
	registerWebauthnKey.mockReset();
	revokeWebauthnKey.mockReset();
});

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

async function mount() {
	const platform = { target: "chromium" } as unknown as Platform;
	await act(async () => {
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={platform}>
					<TapToUnlockSection />
				</PlatformProvider>
			</I18nProvider>,
		);
	});
}

describe("TapToUnlockSection, its name in a browser", () => {
	it.each([
		["Mac", "Security keys and Touch ID"],
		["Windows", "Security keys and Windows Hello"],
		["Linux", "Security keys"],
	])("on %s is %s", async (name, title) => {
		system.name = name;
		await mount();
		expect(screen.getByText(title)).toBeTruthy();
	});
});

describe("TapToUnlockSection, a key Bramble Desktop holds", () => {
	it("says where it lives instead of claiming every device", async () => {
		keys = [
			{
				slotIdB64: "AA==",
				label: "Touch ID",
				addedAt: 1,
				kind: "platform",
				synced: true,
				heldByBramble: true,
			},
		];
		await mount();
		expect(screen.getByText("in Bramble Desktop")).toBeTruthy();
		expect(screen.queryByText("all your devices")).toBeNull();
	});

	it("drops where it lives while asking to remove it, so the name and buttons fit one line", async () => {
		keys = [
			{
				slotIdB64: "AA==",
				label: "Touch ID",
				addedAt: 1,
				kind: "platform",
				synced: true,
				heldByBramble: true,
			},
		];
		await mount();
		fireEvent.click(screen.getByRole("button", { name: "Remove Touch ID" }));
		expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
		expect(screen.queryByText("in Bramble Desktop")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.getByText("in Bramble Desktop")).toBeTruthy();
	});
});

describe("TapToUnlockSection, naming a new key", () => {
	it("names a Touch ID key after this browser and vault when left blank", async () => {
		await mount();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Add" }));
		});
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "This device" }));
		});
		expect(registerWebauthnKey).toHaveBeenCalledWith("Firefox · Personal", "platform", KEY);
	});
});

describe("TapToUnlockSection, where only security keys can be added", () => {
	it("offers only Security key where platform keys are off", async () => {
		caps.over = { platformKeys: false, securityKeys: true };
		await mount();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Add" }));
		});
		expect(screen.queryByRole("button", { name: "This device" })).toBeNull();
		// The security-key-only form adds a key directly; there is no kind to choose.
		expect(screen.getByRole("button", { name: "Add key" })).toBeTruthy();
		expect(screen.getByText("Use a security key, like a YubiKey")).toBeTruthy();
	});

	it("says a key is already added in its own words where the kind is chosen", async () => {
		registerWebauthnKey.mockRejectedValueOnce(
			new SecurityKeyError("already-added", "This key is already added to this vault."),
		);
		await mount();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Add" }));
		});
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Security key" }));
		});
		expect(screen.getByText("This key is already added.")).toBeTruthy();
	});
});

describe("TapToUnlockSection, a key that skips its PIN", () => {
	it("says when a key does not use its PIN", async () => {
		keys = [
			{
				slotIdB64: "AA==",
				label: "YubiKey",
				addedAt: 1,
				kind: "securityKey",
				synced: false,
				uv: false,
			},
		];
		await mount();
		expect(screen.getByText("PIN not used. Add this key again to use its PIN.")).toBeTruthy();
	});

	it("says nothing about a key that uses its PIN", async () => {
		keys = [
			{
				slotIdB64: "AA==",
				label: "YubiKey",
				addedAt: 1,
				kind: "securityKey",
				synced: false,
				uv: true,
			},
		];
		await mount();
		expect(screen.queryByText(/PIN not used/)).toBeNull();
	});
});

describe("TapToUnlockSection, a key from before new keys had an rpID of their own", () => {
	const older = (over: Partial<(typeof keys)[number]> = {}) => ({
		slotIdB64: "AA==",
		label: "Laptop",
		addedAt: 1,
		kind: "platform",
		synced: true,
		olderKey: true as const,
		...over,
	});
	const click = (name: string) =>
		act(async () => {
			fireEvent.click(screen.getByRole("button", { name }));
		});
	const NOTE = "Older key. Add it again for better protection.";

	it("says so, and adds a Touch ID key again before the old one goes", async () => {
		keys = [older()];
		let revokedFirst = false;
		registerWebauthnKey.mockImplementationOnce(async () => {
			revokedFirst = revokeWebauthnKey.mock.calls.length > 0;
		});
		await mount();
		expect(screen.getByText(NOTE)).toBeTruthy();
		await click("Add again");
		await click("This device");
		expect(registerWebauthnKey).toHaveBeenCalledWith("Laptop", "platform", KEY, {
			replaces: "AA==",
		});
		expect(revokedFirst).toBe(false);
		expect(revokeWebauthnKey).toHaveBeenCalledWith("AA==");
	});

	it("keeps it when the key added is of the other kind", async () => {
		keys = [older()];
		await mount();
		await click("Add again");
		await click("Security key");
		expect(registerWebauthnKey).toHaveBeenCalledWith("Laptop", "securityKey", KEY);
		expect(revokeWebauthnKey).not.toHaveBeenCalled();
	});

	it("says one thing of a security key that skips its PIN too: adding it again settles both", async () => {
		keys = [older({ kind: "securityKey", uv: false })];
		await mount();
		expect(screen.getByText(NOTE)).toBeTruthy();
		expect(screen.queryByText(/PIN not used/)).toBeNull();
		expect(screen.getAllByRole("button", { name: "Add again" })).toHaveLength(1);
	});

	it("offers nothing in a Firefox popup, which can't add a key itself", async () => {
		handoff.mustHandOff = true;
		keys = [older()];
		await mount();
		expect(screen.getByText(NOTE)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Add again" })).toBeNull();
	});

	it("says nothing of a newer key", async () => {
		keys = [older({ olderKey: undefined })];
		await mount();
		expect(screen.queryByText(NOTE)).toBeNull();
		expect(screen.queryByRole("button", { name: "Add again" })).toBeNull();
	});
});

// A security key that travels unlocks on every device of the group (docs/security-key-sync.md).
describe("TapToUnlockSection, keys on every device", () => {
	beforeEach(() => {
		setOverride("securityKeySync", true);
	});
	afterEach(() => {
		clearOverrides();
	});

	const yubikey = (over: Partial<(typeof keys)[number]> = {}) => ({
		slotIdB64: "AA==",
		label: "YubiKey",
		addedAt: 1,
		kind: "securityKey",
		synced: false,
		uv: true,
		...over,
	});

	it("says a key that travels works on all your devices, and removing it removes it everywhere", async () => {
		keys = [yubikey({ travels: true })];
		await mount();
		expect(screen.getByText("all your devices")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Remove YubiKey" }));
		expect(screen.getByRole("button", { name: "Remove from all devices" })).toBeTruthy();
	});

	it("says a key that doesn't travel works on this device only", async () => {
		keys = [yubikey()];
		await mount();
		expect(screen.getByText("this device only")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Remove YubiKey" }));
		expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
	});

	it("says which device added a key", async () => {
		keys = [yubikey({ travels: true, addedBy: "laptop", addedOn: "Firefox on Mac" })];
		await mount();
		expect(screen.getByText("Added on Firefox on Mac")).toBeTruthy();
	});

	it("says why a key removed elsewhere is still here", async () => {
		keys = [yubikey({ keptHere: true })];
		await mount();
		expect(screen.getByText(/kept here as your only way in/)).toBeTruthy();
	});

	it("adds Chrome's older key again, then removes the old one", async () => {
		keys = [yubikey({ browserOnly: true })];
		await mount();
		expect(screen.getByText("this browser only")).toBeTruthy();
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: "Add again to use it on all your devices" }),
			);
		});
		expect((screen.getByLabelText("Name this key (optional)") as HTMLInputElement).value).toBe(
			"YubiKey",
		);
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Security key" }));
		});
		// The old key's credential mustn't refuse the new one (the same key, perhaps the same rpID).
		expect(registerWebauthnKey).toHaveBeenCalledWith("YubiKey", "securityKey", KEY, {
			replaces: "AA==",
		});
		expect(revokeWebauthnKey).toHaveBeenCalledWith("AA==");
	});

	it("keeps the old key when adding it again fails", async () => {
		keys = [yubikey({ browserOnly: true })];
		registerWebauthnKey.mockRejectedValueOnce(new Error("cancelled"));
		await mount();
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: "Add again to use it on all your devices" }),
			);
		});
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Security key" }));
		});
		expect(revokeWebauthnKey).not.toHaveBeenCalled();
	});

	it("removes nothing when a plain Add follows a cancelled Add again", async () => {
		keys = [yubikey({ browserOnly: true })];
		await mount();
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: "Add again to use it on all your devices" }),
			);
		});
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		});
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Add" }));
		});
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Security key" }));
		});
		expect(revokeWebauthnKey).not.toHaveBeenCalled();
	});
});

describe("TapToUnlockSection, while keys don't travel", () => {
	beforeEach(() => {
		setOverride("securityKeySync", false);
	});
	afterEach(() => {
		clearOverrides();
	});

	it("says nothing of where a security key works, as before", async () => {
		keys = [
			{
				slotIdB64: "AA==",
				label: "YubiKey",
				addedAt: 1,
				kind: "securityKey",
				synced: false,
				uv: true,
			},
		];
		await mount();
		expect(screen.getByText("YubiKey")).toBeTruthy();
		expect(screen.queryByText("this device only")).toBeNull();
	});
});

// The desktop app: security keys only, under their own name, with the key's PIN typed in place and
// one touch. See docs/security-keys-desktop-firefox.md, section 6.
describe("TapToUnlockSection on desktop", () => {
	beforeEach(() => {
		vault.hasPasswordSlot = true;
	});
	function fakeKeyPin() {
		let listener: ((s: SecurityKeyStatus) => void) | null = null;
		const adapter = {
			onStatus: (cb: (s: SecurityKeyStatus) => void) => {
				listener = cb;
				return () => {
					listener = null;
				};
			},
			keyPresent: async () => true,
			cancel: async () => {},
		} satisfies SecurityKeyPinAdapter;
		return { adapter, send: (st: SecurityKeyStatus) => act(() => listener?.(st)) };
	}

	async function mountDesktop(
		keyPin?: SecurityKeyPinAdapter,
		target = "desktop",
		more: Partial<Platform> = {},
	) {
		const platform = { target, securityKeyPin: keyPin, ...more } as unknown as Platform;
		await act(async () => {
			render(
				<I18nProvider i18n={i18n}>
					<PlatformProvider platform={platform}>
						<TapToUnlockSection />
					</PlatformProvider>
				</I18nProvider>,
			);
		});
	}

	const type = (label: string, value: string) =>
		fireEvent.change(screen.getByLabelText(label), { target: { value } });
	/** Add, with the master password typed in if it isn't yet. */
	const addKey = () =>
		act(async () => {
			const master = screen.queryByLabelText("Master password") as HTMLInputElement | null;
			if (master && !master.value) {
				fireEvent.change(master, { target: { value: MASTER.password } });
			}
			fireEvent.click(screen.getByRole("button", { name: "Add key" }));
		});

	it("is called Security keys, beside the app's own Touch ID", async () => {
		await mountDesktop(fakeKeyPin().adapter);
		expect(screen.getByText("Security keys")).toBeTruthy();
	});

	it("adds a key with the PIN typed in place", async () => {
		await mountDesktop(fakeKeyPin().adapter);
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		type("Key name (optional)", "Work key");
		type("Security key PIN", "1234");
		await addKey();
		expect(registerWebauthnKey).toHaveBeenCalledWith("Work key", "securityKey", MASTER, {
			pin: "1234",
			signal: SIGNAL,
		});
	});

	it("adds an older key again under its name, then removes the old one", async () => {
		keys = [
			{
				slotIdB64: "AA==",
				label: "Work key",
				addedAt: 1,
				kind: "securityKey",
				synced: false,
				uv: true,
				olderKey: true,
			},
		];
		await mountDesktop(fakeKeyPin().adapter);
		fireEvent.click(screen.getByRole("button", { name: "Add again" }));
		type("Security key PIN", "1234");
		await addKey();
		expect(registerWebauthnKey).toHaveBeenCalledWith("Work key", "securityKey", MASTER, {
			pin: "1234",
			replaces: "AA==",
			signal: SIGNAL,
		});
		expect(revokeWebauthnKey).toHaveBeenCalledWith("AA==");

		// And a plain Add after it replaces nothing.
		revokeWebauthnKey.mockClear();
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		type("Security key PIN", "1234");
		await addKey();
		expect(revokeWebauthnKey).not.toHaveBeenCalled();
	});

	it("keeps the older key when adding it again fails or is cancelled", async () => {
		keys = [
			{
				slotIdB64: "AA==",
				label: "Work key",
				addedAt: 1,
				kind: "securityKey",
				synced: false,
				uv: true,
				olderKey: true,
			},
		];
		registerWebauthnKey.mockRejectedValueOnce(new SecurityKeyError("wrong", "Wrong PIN.", 7));
		await mountDesktop(fakeKeyPin().adapter);
		fireEvent.click(screen.getByRole("button", { name: "Add again" }));
		type("Security key PIN", "0000");
		await addKey();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		});
		expect(revokeWebauthnKey).not.toHaveBeenCalled();
	});

	it("adds a key that reads a fingerprint with the PIN left empty", async () => {
		await mountDesktop({ ...fakeKeyPin().adapter, pinOptional: true });
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		await addKey();
		expect(registerWebauthnKey).toHaveBeenCalledWith("Security key", "securityKey", MASTER, {
			signal: SIGNAL,
		});
	});

	it("asks for the PIN first where the key can't be asked without one", async () => {
		await mountDesktop(fakeKeyPin().adapter, "android");
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		await addKey();
		expect(screen.getByText("Enter your security key's PIN.")).toBeTruthy();
		expect(registerWebauthnKey).not.toHaveBeenCalled();
	});

	it("says the PIN it asks for is never kept", async () => {
		await mountDesktop(fakeKeyPin().adapter);
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(screen.getByLabelText("Key name (optional)")).toBeTruthy();
		expect(screen.getByLabelText("Security key PIN")).toBeTruthy();
		expect(screen.getByText("Bramble never stores this PIN.")).toBeTruthy();
	});

	it("says a wrong PIN in place and clears the field", async () => {
		registerWebauthnKey.mockRejectedValueOnce(new SecurityKeyError("wrong", "Wrong PIN.", 7));
		await mountDesktop(fakeKeyPin().adapter);
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		type("Security key PIN", "0000");
		await addKey();
		expect(screen.getByText("Wrong PIN. 7 tries left.")).toBeTruthy();
		expect((screen.getByLabelText("Security key PIN") as HTMLInputElement).value).toBe("");
	});

	it("asks a key without a PIN for a new one, confirmed", async () => {
		registerWebauthnKey.mockRejectedValueOnce(new SecurityKeyError("not-set", "No PIN."));
		await mountDesktop(fakeKeyPin().adapter);
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		type("Security key PIN", "1234");
		await addKey();

		expect(screen.getByText("This key has no PIN yet. Choose one.")).toBeTruthy();
		expect(screen.getByText("Bramble never stores this PIN.")).toBeTruthy();
		type("New PIN", "4321");
		type("Confirm PIN", "4322");
		await addKey();
		expect(screen.getByText("The PINs don't match.")).toBeTruthy();
		type("Confirm PIN", "4321");
		await addKey();
		expect(registerWebauthnKey).toHaveBeenLastCalledWith("Security key", "securityKey", MASTER, {
			newPin: "4321",
			signal: SIGNAL,
		});
	});

	it("says what the key needs while it is added", async () => {
		const key = fakeKeyPin();
		let finish = () => {};
		registerWebauthnKey.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		await mountDesktop(key.adapter);
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		type("Security key PIN", "1234");
		await addKey();
		await key.send({ state: "touch" });
		expect(screen.getByText("Touch your security key")).toBeTruthy();
		await act(async () => finish());
	});

	it("asks for the second touch as a second one, so the first doesn't look lost", async () => {
		const key = fakeKeyPin();
		let finish = () => {};
		registerWebauthnKey.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		await mountDesktop(key.adapter);
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		type("Security key PIN", "1234");
		await addKey();
		await key.send({ state: "touch-again" });
		expect(screen.getByText("Touch your security key again")).toBeTruthy();
		await act(async () => finish());
	});

	it("leaves the PIN to Windows' own dialog where Bramble does not ask for it", async () => {
		await mountDesktop(undefined);
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(screen.queryByLabelText("Security key PIN")).toBeNull();
		await addKey();
		expect(registerWebauthnKey).toHaveBeenCalledWith("Security key", "securityKey", MASTER, {
			signal: SIGNAL,
		});
	});

	it("says Windows asks twice, so its second prompt is no surprise", async () => {
		await mountDesktop(undefined, "desktop", { securityKeyAddPrompts: 2 });
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(screen.getByText("Windows asks for your key's PIN and a touch, twice.")).toBeTruthy();
	});

	it("says Windows asks once where its dialog reads the secret too (#361)", async () => {
		await mountDesktop(undefined, "desktop", { securityKeyAddPrompts: 1 });
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(screen.queryByLabelText("Security key PIN")).toBeNull();
		expect(screen.getByText("Windows asks for your key's PIN in its own window.")).toBeTruthy();
		expect(screen.queryByText(/twice/)).toBeNull();
	});

	it("says an iPhone asks twice too, in its own words", async () => {
		await mountDesktop(undefined, "ios");
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(screen.queryByLabelText("Security key PIN")).toBeNull();
		expect(screen.getByText("Your iPhone asks for your key's PIN and a tap, twice.")).toBeTruthy();
		expect(screen.queryByText(/Windows asks/)).toBeNull();
	});

	it("on a phone, asks for the key held to it or plugged in, and held still after a slip", async () => {
		const key = fakeKeyPin();
		let finish = () => {};
		registerWebauthnKey.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		await mountDesktop(key.adapter, "android");
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		type("Security key PIN", "1234");
		await addKey();
		await key.send({ state: "hold" });
		expect(screen.getByText("Hold your key to the back of your phone, or plug it in")).toBeTruthy();
		await key.send({ state: "hold-still" });
		expect(screen.getByText("Hold the key still until it's done")).toBeTruthy();
		await act(async () => finish());
	});

	it("on a phone, asks for a second tap to read a key just added over NFC", async () => {
		// NFC gives a key one touch per tap: the add spends it, so its secret needs a tap of its own.
		const key = fakeKeyPin();
		let finish = () => {};
		registerWebauthnKey.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		await mountDesktop(key.adapter, "android");
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		type("Security key PIN", "1234");
		await addKey();
		await key.send({ state: "hold-again" });
		// In the warning colour: easy to miss, and the add waits on it.
		expect(screen.getByRole("status").className).toContain("text-warning");
		expect(screen.getByText("Lift your key, then hold it to the phone again")).toBeTruthy();
		await key.send({ state: "hold" });
		expect(screen.getByRole("status").className).not.toContain("text-warning");
		await act(async () => finish());
	});

	it("says nothing about Windows where Bramble asks for the PIN", async () => {
		await mountDesktop(fakeKeyPin().adapter);
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(screen.queryByText(/Windows asks/)).toBeNull();
	});

	it("can be cancelled while the key waits", async () => {
		const key = fakeKeyPin();
		const cancel = vi.spyOn(key.adapter, "cancel");
		registerWebauthnKey.mockImplementationOnce(() => new Promise<void>(() => {}));
		await mountDesktop(key.adapter);
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		type("Security key PIN", "1234");
		await addKey();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		});
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(screen.queryByLabelText("Security key PIN")).toBeNull();
	});

	it("says a key that never answered in the desktop's own words", async () => {
		registerWebauthnKey.mockRejectedValueOnce(
			new Error("Registration was cancelled or timed out. Adding a security key takes two taps.", {
				cause: new DOMException("x", "NotAllowedError"),
			}),
		);
		await mountDesktop(fakeKeyPin().adapter);
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		type("Security key PIN", "1234");
		await addKey();
		expect(screen.getByText("Your key didn't answer in time. Try again.")).toBeTruthy();
	});

	it("asks for the PIN just chosen when adding failed after it was set", async () => {
		registerWebauthnKey.mockRejectedValueOnce(new SecurityKeyError("not-set", "No PIN."));
		registerWebauthnKey.mockRejectedValueOnce(new SecurityKeyError("required", "PIN required."));
		await mountDesktop(fakeKeyPin().adapter);
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		type("Security key PIN", "1234");
		await addKey();
		type("New PIN", "4321");
		type("Confirm PIN", "4321");
		await addKey();

		expect(screen.getByText("This key has a PIN now. Enter it to add the key.")).toBeTruthy();
		type("Security key PIN", "4321");
		await addKey();
		expect(registerWebauthnKey).toHaveBeenLastCalledWith("Security key", "securityKey", MASTER, {
			pin: "4321",
			signal: SIGNAL,
		});
	});
});

// A new key is a new way in: an unlocked vault left alone must not be enough to add a stranger's.
describe("TapToUnlockSection, asking who is at the device", () => {
	const type = (label: string, value: string) =>
		fireEvent.change(screen.getByLabelText(label), { target: { value } });
	const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
	const click = (name: string) =>
		act(async () => {
			fireEvent.click(button(name));
		});

	it("holds both kinds of key until the master password is typed, then adds with it", async () => {
		vault.hasPasswordSlot = true;
		await mount();
		await click("Add");
		expect(button("This device").disabled).toBe(true);
		expect(button("Security key").disabled).toBe(true);

		type("Master password", "my-master");
		await click("This device");
		expect(registerWebauthnKey).toHaveBeenCalledWith("Firefox · Personal", "platform", {
			password: "my-master",
		});
	});

	it("says a wrong master password under its field and keeps the dialog open", async () => {
		vault.hasPasswordSlot = true;
		registerWebauthnKey.mockRejectedValueOnce(new ReauthFailedError("Incorrect master password"));
		await mount();
		await click("Add");
		type("Master password", "guess");
		await click("Security key");
		expect(screen.getByText("Incorrect master password")).toBeTruthy();
		expect(screen.getByLabelText("Master password").getAttribute("aria-invalid")).toBe("true");
	});

	it("tells a vault without one that a key it has confirms it first", async () => {
		await mount();
		await click("Add");
		expect(screen.queryByLabelText("Master password")).toBeNull();
		expect(screen.getByText(/You'll confirm it's you with one of your keys first\./)).toBeTruthy();
	});

	it("asks in the window a Firefox popup hands the key to, never in the popup", async () => {
		vault.hasPasswordSlot = true;
		handoff.mustHandOff = true;
		const handOff = vi.fn();
		handoff.handOff = handOff;
		await mount();
		await click("Add");
		expect(screen.queryByLabelText("Master password")).toBeNull();
		await click("This device");
		expect(handOff).toHaveBeenCalledWith({
			webauthn: "register",
			kind: "platform",
			label: "Firefox · Personal",
		});
		expect(registerWebauthnKey).not.toHaveBeenCalled();
	});

	it("opens the dialog again in that window, named, and adds nothing until asked", async () => {
		vault.hasPasswordSlot = true;
		await mount();
		const intent: WebauthnHandoff = { webauthn: "register", kind: "platform", label: "Laptop" };
		await act(async () => handoff.onResume?.(intent));
		expect((screen.getByLabelText(/Name this key/) as HTMLInputElement).value).toBe("Laptop");
		expect(screen.getByLabelText("Master password")).toBeTruthy();
		expect(registerWebauthnKey).not.toHaveBeenCalled();
	});

	it("asks for it on desktop too, beside the key's PIN", async () => {
		vault.hasPasswordSlot = true;
		const platform = { target: "desktop" } as unknown as Platform;
		await act(async () => {
			render(
				<I18nProvider i18n={i18n}>
					<PlatformProvider platform={platform}>
						<TapToUnlockSection />
					</PlatformProvider>
				</I18nProvider>,
			);
		});
		await click("Add");
		expect(button("Add key").disabled).toBe(true);
		type("Master password", "my-master");
		await click("Add key");
		expect(registerWebauthnKey).toHaveBeenCalledWith(
			"Security key",
			"securityKey",
			{ password: "my-master" },
			{ signal: SIGNAL },
		);
	});

	it("stops an add whose check is still running when Cancel is pressed, before the key is asked", async () => {
		vault.hasPasswordSlot = true;
		let signal: AbortSignal | undefined;
		registerWebauthnKey.mockImplementationOnce(
			(_l, _k, _a, opts) =>
				new Promise<void>((_, reject) => {
					signal = opts?.signal;
					signal?.addEventListener("abort", () => reject(signal?.reason));
				}),
		);
		const platform = { target: "desktop" } as unknown as Platform;
		await act(async () => {
			render(
				<I18nProvider i18n={i18n}>
					<PlatformProvider platform={platform}>
						<TapToUnlockSection />
					</PlatformProvider>
				</I18nProvider>,
			);
		});
		await click("Add");
		type("Master password", "my-master");
		await click("Add key");
		expect(signal?.aborted).toBe(false);
		await click("Cancel");
		expect(signal?.aborted).toBe(true);
		expect(screen.queryByLabelText("Master password")).toBeNull();
	});

	it("says a wrong one on desktop under its field", async () => {
		vault.hasPasswordSlot = true;
		registerWebauthnKey.mockRejectedValueOnce(new ReauthFailedError("Incorrect master password"));
		const platform = { target: "desktop" } as unknown as Platform;
		await act(async () => {
			render(
				<I18nProvider i18n={i18n}>
					<PlatformProvider platform={platform}>
						<TapToUnlockSection />
					</PlatformProvider>
				</I18nProvider>,
			);
		});
		await click("Add");
		type("Master password", "guess");
		await click("Add key");
		expect(screen.getByLabelText("Master password").getAttribute("aria-invalid")).toBe("true");
		expect(screen.getByText("Incorrect master password")).toBeTruthy();
	});
});
