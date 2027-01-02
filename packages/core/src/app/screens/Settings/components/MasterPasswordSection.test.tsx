/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../../context/PlatformContext";
import type { Target } from "../../../../flags";
import { ReauthFailedError } from "../../../../vault/reauth";
import { markCodeUnlock, wasCodeUnlock } from "../../../code-unlock-mark";
import { MasterPasswordSection } from "./MasterPasswordSection";

// Someone who unlocked with the recovery code has usually forgotten the master password, so the
// change form must accept the recovery code as the current credential, and then suggest (not
// force) rotating the code that was just used.

const h = vi.hoisted(() => ({
	unlockedWithRecoveryCode: false,
	highlight: undefined as string | undefined,
	/** setHighlight calls, in order. */
	highlights: [] as (string | undefined)[],
	verifiedPasswords: [] as string[],
	verifiedCodes: [] as string[],
	changed: [] as string[],
	/** The current password each change was handed (undefined for a recovery-code change). */
	currents: [] as (string | undefined)[],
	othersOnOldPassword: false,
	webauthnKeys: [] as object[],
	inSyncGroup: false,
	hasPasswordSlot: true,
	/** What each attempt to turn the password off was handed as proof. */
	disabledWith: [] as object[],
}));

vi.mock("../../../hooks/useWebauthnHandoff", () => ({
	useWebauthnHandoff: () => ({ mustHandOff: false, handOff: () => {}, openWindow: () => {} }),
}));
vi.mock("../../../../hooks/useVault", () => ({
	useVault: () => ({
		hasPasswordSlot: h.hasPasswordSlot,
		hasRecoveryCode: true,
		unlockedWithRecoveryCode: h.unlockedWithRecoveryCode,
		webauthnKeys: h.webauthnKeys,
		verifyMasterPassword: async (p: string) => {
			h.verifiedPasswords.push(p);
			return p === "old-password";
		},
		verifyRecoveryCode: async (c: string) => {
			h.verifiedCodes.push(c);
			return c === "RECOVERY";
		},
		changeMasterPassword: async (p: string, current?: string) => {
			h.changed.push(p);
			h.currents.push(current);
			return { othersOnOldPassword: h.othersOnOldPassword };
		},
		setMasterPassword: async () => {},
		disableMasterPassword: async (auth: { password: string }) => {
			h.disabledWith.push(auth);
			if (auth.password !== "old-password") {
				throw new ReauthFailedError("Incorrect master password");
			}
		},
	}),
}));

vi.mock("../../../hooks/useInSyncGroup", () => ({ useInSyncGroup: () => h.inSyncGroup }));

vi.mock("../settings-search", () => ({
	useSettingsHighlight: () => [h.highlight, (next?: string) => void h.highlights.push(next)],
}));

const NEW_PASSWORD = "plover-quintet-marmalade-71";

function mount(target: Target = "chromium") {
	return render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={{ target } as unknown as Platform}>
				<MasterPasswordSection />
			</PlatformProvider>
		</I18nProvider>,
	);
}

async function submitChange(current: string) {
	fireEvent.change(screen.getByLabelText(/^current/i), { target: { value: current } });
	fireEvent.change(screen.getByLabelText("New password"), { target: { value: NEW_PASSWORD } });
	fireEvent.change(screen.getByLabelText("Confirm new password"), {
		target: { value: NEW_PASSWORD },
	});
	const submit = screen.getByRole("button", { name: "Update password" }) as HTMLButtonElement;
	await waitFor(() => expect(submit.disabled).toBe(false));
	fireEvent.click(submit);
}

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

beforeEach(() => {
	h.unlockedWithRecoveryCode = false;
	h.highlight = undefined;
	h.highlights = [];
	h.verifiedPasswords = [];
	h.verifiedCodes = [];
	h.changed = [];
	h.currents = [];
	h.othersOnOldPassword = false;
	h.webauthnKeys = [];
	h.inSyncGroup = false;
	h.hasPasswordSlot = true;
	h.disabledWith = [];
});

afterEach(cleanup);

describe("MasterPasswordSection after a recovery-code unlock", () => {
	beforeEach(() => {
		h.unlockedWithRecoveryCode = true;
	});

	it("asks for the recovery code, changes the password, then suggests a new code", async () => {
		mount();
		fireEvent.click(screen.getByRole("button", { name: "Change" }));
		expect(screen.getByLabelText("Current emergency code")).toBeTruthy();

		await submitChange("RECOVERY");

		await waitFor(() => expect(h.changed).toEqual([NEW_PASSWORD]));
		expect(h.verifiedCodes).toEqual(["RECOVERY"]);
		expect(h.verifiedPasswords).toEqual([]);
		expect(h.highlights).toEqual(["recovery-code"]);
	});

	it("refuses a wrong recovery code", async () => {
		mount();
		fireEvent.click(screen.getByRole("button", { name: "Change" }));
		await submitChange("WRONG");

		await screen.findByText("Emergency code is incorrect");
		expect(h.changed).toEqual([]);
		expect(h.highlights).toEqual([]);
	});

	it("explains the highlight it lands on", () => {
		h.highlight = "master-password";
		mount();
		expect(screen.getByText(/you unlocked with your emergency code/i)).toBeTruthy();
	});

	it("is asked once: the next app to open doesn't ask again", () => {
		markCodeUnlock("v1");
		mount();
		expect(wasCodeUnlock("v1")).toBe(true);
		cleanup();
		h.highlight = "master-password";
		mount();
		expect(wasCodeUnlock("v1")).toBe(false);
	});
});

describe("MasterPasswordSection and the sync group", () => {
	it("passes the current password through when changing it", async () => {
		mount();
		fireEvent.click(screen.getByRole("button", { name: "Change" }));
		await submitChange("old-password");
		await waitFor(() => expect(h.currents).toEqual(["old-password"]));
	});

	it("after a recovery-code change, says the other devices still use the old password", async () => {
		h.unlockedWithRecoveryCode = true;
		h.othersOnOldPassword = true;
		mount();
		fireEvent.click(screen.getByRole("button", { name: "Change" }));
		await submitChange("RECOVERY");
		await waitFor(() => expect(h.currents).toEqual([undefined]));
		await screen.findByText(
			"Your other devices still use the old master password. Change it there too.",
		);
	});
});

describe("MasterPasswordSection in a password session", () => {
	it("asks for the current password and does not suggest a new recovery code", async () => {
		mount();
		fireEvent.click(screen.getByRole("button", { name: "Change" }));
		expect(screen.getByLabelText("Current password")).toBeTruthy();

		await submitChange("old-password");

		await waitFor(() => expect(h.changed).toEqual([NEW_PASSWORD]));
		expect(h.verifiedCodes).toEqual([]);
		expect(h.highlights).toEqual([]);
	});

	// A closed extension popup forgets how the session was unlocked, so the switch must stay
	// reachable or a user who forgot the password is stuck again.
	it("can switch to the recovery code, which then suggests rotating it", async () => {
		mount();
		fireEvent.click(screen.getByRole("button", { name: "Change" }));
		fireEvent.click(screen.getByRole("button", { name: "Use your emergency code instead" }));
		expect(screen.getByLabelText("Current emergency code")).toBeTruthy();

		await submitChange("RECOVERY");

		await waitFor(() => expect(h.changed).toEqual([NEW_PASSWORD]));
		expect(h.verifiedPasswords).toEqual([]);
		expect(h.highlights).toEqual(["recovery-code"]);
	});
});

// The new password's rules: under the floor is refused, weak needs the user's say-so, and both
// are said in the user's language.
describe("the new master password's rules", () => {
	async function enter(password: string) {
		mount();
		fireEvent.click(screen.getByRole("button", { name: "Change" }));
		fireEvent.change(screen.getByLabelText("Current password"), {
			target: { value: "old-password" },
		});
		fireEvent.change(screen.getByLabelText("New password"), { target: { value: password } });
		fireEvent.change(screen.getByLabelText("Confirm new password"), {
			target: { value: password },
		});
		return screen.getByRole("button", { name: "Update password" }) as HTMLButtonElement;
	}

	it("refuses one under 8 characters", async () => {
		fireEvent.click(await enter("seven77"));
		expect(await screen.findByText("Use at least 8 characters.")).toBeTruthy();
		expect(h.changed).toEqual([]);
	});

	it("holds a weak one until the user says to use it anyway", async () => {
		const submit = await enter("password1");
		expect(
			await screen.findByText(
				"This password is weak. Anyone who gets your vault file could crack it offline.",
			),
		).toBeTruthy();
		expect(submit.disabled).toBe(true);
		fireEvent.click(screen.getByText("Use this password anyway"));
		await waitFor(() => expect(submit.disabled).toBe(false));
		fireEvent.click(submit);
		await waitFor(() => expect(h.changed).toEqual(["password1"]));
	});

	it("says both in the user's language", async () => {
		const { messages } = await import("../../../../locales/de/messages");
		i18n.load("de", messages);
		i18n.activate("de");
		try {
			const view = mount();
			fireEvent.click(screen.getByRole("button", { name: "Ändern" }));
			const fields = view.container.querySelectorAll<HTMLInputElement>('input[type="password"]');
			const [current, next, again] = [...fields] as [
				HTMLInputElement,
				HTMLInputElement,
				HTMLInputElement,
			];
			fireEvent.change(current, { target: { value: "old-password" } });
			fireEvent.change(next, { target: { value: "password1" } });
			fireEvent.change(again, { target: { value: "password1" } });
			expect(await screen.findByText(/Dieses Passwort ist schwach/)).toBeTruthy();
			fireEvent.change(next, { target: { value: "seven77" } });
			fireEvent.change(again, { target: { value: "seven77" } });
			fireEvent.submit(next.closest("form") as HTMLFormElement);
			expect(await screen.findByText("Verwenden Sie mindestens 8 Zeichen.")).toBeTruthy();
		} finally {
			i18n.activate("en");
		}
	});
});

// Pairing requires a master password, and a synced vault can pair again at any time.
describe("turning the master password off", () => {
	const open = () => {
		h.webauthnKeys = [{ credentialIdB64: "a" }];
		mount();
		fireEvent.click(screen.getByRole("button", { name: "Require master password to unlock" }));
	};
	const confirm = () =>
		screen.getByRole("button", { name: "Disable master password" }) as HTMLButtonElement;
	const type = (value: string) =>
		fireEvent.change(screen.getByLabelText("Master password"), { target: { value } });

	it("asks for it first", async () => {
		open();
		expect(confirm().disabled).toBe(true);
		type("old-password");
		fireEvent.click(confirm());
		await waitFor(() => expect(screen.queryByText("Disable master password?")).toBeNull());
		expect(h.disabledWith).toEqual([{ password: "old-password" }]);
	});

	it("says so when it is wrong, and keeps the dialog open", async () => {
		open();
		type("guess");
		fireEvent.click(confirm());
		expect(await screen.findByText("Incorrect master password")).toBeTruthy();
		expect(screen.getByText("Disable master password?")).toBeTruthy();
	});

	it("forgets what was typed when it is cancelled", () => {
		open();
		type("old-password");
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		fireEvent.click(screen.getByRole("button", { name: "Require master password to unlock" }));
		expect((screen.getByLabelText("Master password") as HTMLInputElement).value).toBe("");
	});
});

describe("turning the master password off on a synced vault", () => {
	const toggle = () =>
		screen.getByRole("button", { name: "Require master password to unlock" }) as HTMLButtonElement;

	beforeEach(() => {
		h.webauthnKeys = [{ slotIdB64: "AA==", label: "Touch ID", addedAt: 1, kind: "platform" }];
	});

	it("is not offered while the vault is in a sync group, and says why", () => {
		h.inSyncGroup = true;
		mount();
		expect(toggle().disabled).toBe(true);
		expect(screen.getByText(/Pairing devices needs a master password/)).toBeTruthy();
	});

	it("is offered once the vault no longer syncs", () => {
		mount();
		expect(toggle().disabled).toBe(false);
		expect(screen.queryByText(/Pairing devices needs a master password/)).toBeNull();
	});
});

describe("turning the master password off when Bramble Desktop holds the only key", () => {
	const toggle = () =>
		screen.getByRole("button", { name: "Require master password to unlock" }) as HTMLButtonElement;

	it("is not offered, and says why", () => {
		h.webauthnKeys = [
			{ slotIdB64: "AA==", label: "Touch ID", addedAt: 1, kind: "platform", heldByBramble: true },
		];
		mount();
		expect(toggle().disabled).toBe(true);
		expect(screen.getByText(/Add a key outside Bramble Desktop/)).toBeTruthy();
	});

	it("is offered once another key is added", () => {
		h.webauthnKeys = [
			{ slotIdB64: "AA==", label: "Touch ID", addedAt: 1, kind: "platform", heldByBramble: true },
			{ slotIdB64: "AQ==", label: "YubiKey", addedAt: 2, kind: "securityKey" },
		];
		mount();
		expect(toggle().disabled).toBe(false);
	});
});

// The desktop's AutoFill extension unlocks a vault on its own with the password slot, so a key
// there is an extra way in, never the only one. A switch that can only
// ever be on is noise, and so is a hint about turning it off.
describe("where key-only unlock is off", () => {
	const toggle = () => screen.queryByRole("button", { name: "Require master password to unlock" });

	it("keeps the master password on where key-only unlock is off", () => {
		h.webauthnKeys = [{ slotIdB64: "AA==", label: "YubiKey", addedAt: 1, kind: "securityKey" }];
		mount("desktop");
		expect(toggle()).toBeNull();
		expect(screen.getByText("Required to unlock your vault.")).toBeTruthy();
		expect(screen.queryByText(/before you can turn off the master password/)).toBeNull();
	});

	it("does not say how to turn it off on a phone", () => {
		mount("android");
		expect(toggle()).toBeNull();
		expect(screen.queryByText(/before you can turn off the master password/)).toBeNull();
	});

	it("still lets a vault without a master password get one back", () => {
		h.hasPasswordSlot = false;
		h.webauthnKeys = [{ slotIdB64: "AA==", label: "YubiKey", addedAt: 1, kind: "securityKey" }];
		mount("desktop");
		expect(toggle()).toBeTruthy();
	});
});
