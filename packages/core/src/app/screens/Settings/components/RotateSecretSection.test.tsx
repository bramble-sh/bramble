/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../../context/PlatformContext";
import type { RosterPayload } from "../../../../sync/roster";
import { ToastProvider } from "../../../components/ui/toast";
import { RotateSecretSection } from "./RotateSecretSection";

// Rotation is behind a flag because the operation ends with other devices unable to read the vault
// and a recovery code the user must save in that moment. A flag that does not actually hide the
// thing is worse than no flag: it reads as a safety net while offering the action anyway.

const h = vi.hoisted(() => ({
	flag: false,
	hasPasswordSlot: true,
	secondFactors: null as { keyFile: boolean; securityKey: boolean } | null,
	rotateSecret: async (_password: string, _newPassword?: string): Promise<string> => "CODE",
	roster: null as RosterPayload | null,
	locked: false,
	highlight: undefined as string | undefined,
	highlights: [] as (string | undefined)[],
}));

vi.mock("../../../../flags", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../../flags")>()),
	get flags() {
		return { rotateVaultSecret: h.flag };
	},
}));

vi.mock("../settings-search", () => ({
	useSettingsHighlight: () => [h.highlight, (next?: string) => void h.highlights.push(next)],
}));

vi.mock("../../../../hooks/useVault", () => ({
	useVault: () => h,
}));

const platform = {
	target: "desktop",
	clipboard: { copy: async () => {} },
	storage: { getMeta: async () => h.roster && { groupKey: "g", roster: h.roster } },
	crypto: { isLocked: async () => h.locked },
} as unknown as Platform;

const app = (screen: React.ReactNode) => (
	<I18nProvider i18n={i18n}>
		<PlatformProvider platform={platform}>
			<ToastProvider>{screen}</ToastProvider>
		</PlatformProvider>
	</I18nProvider>
);
const mount = () => render(app(<RotateSecretSection />));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

afterEach(() => {
	cleanup();
	h.flag = false;
	h.locked = false;
	h.hasPasswordSlot = true;
	h.secondFactors = null;
	h.rotateSecret = async () => "CODE";
	h.roster = null;
	h.highlight = undefined;
	h.highlights = [];
});

describe("the rotate-secret section", () => {
	it("renders nothing while the flag is off", () => {
		mount();
		expect(screen.queryByText(/rotate/i)).toBeNull();
	});

	it("is not offered for a vault with a second factor", () => {
		h.flag = true;
		h.secondFactors = { keyFile: true, securityKey: false };
		mount();
		expect(screen.queryByText(/rotate/i)).toBeNull();
	});

	it("offers it when the flag is on", () => {
		h.flag = true;
		mount();
		expect(screen.getByRole("button", { name: /rotate this vault's secret/i })).toBeTruthy();
	});

	it("stays hidden for a vault with no master password, flag or not", () => {
		// Rotation re-wraps the password slot, so the password is the one credential that has to
		// survive it. Offering the action without one would promise something it cannot do.
		h.flag = true;
		h.hasPasswordSlot = false;
		mount();
		expect(screen.queryByRole("button", { name: /rotate/i })).toBeNull();
	});

	it("opens its form when a link asks for it, once", () => {
		h.flag = true;
		h.highlight = "rotate-secret";
		mount();
		expect(screen.getByLabelText("Master password")).toBeTruthy();
		expect(h.highlights).toEqual([undefined]);
	});

	it("says in words that a lock cut the rotation short", async () => {
		h.flag = true;
		h.rotateSecret = async () => {
			throw new Error("vek_session_changed");
		};
		mount();
		fireEvent.click(screen.getByRole("button", { name: /rotate this vault's secret/i }));
		fireEvent.change(screen.getByLabelText(/master password/i), { target: { value: "pw" } });
		fireEvent.click(screen.getByRole("button", { name: /^rotate secret$/i }));
		expect(
			await screen.findByText(
				"The vault was locked or switched while that was in progress. Try again.",
			),
		).toBeTruthy();
	});
});

it("leaves the reason on screen when a failure locks the vault and the settings go away", async () => {
	h.flag = true;
	const { rerender } = mount();
	h.rotateSecret = async () => {
		h.locked = true;
		rerender(app(<p>Lock screen</p>));
		throw new Error("Rotation failed.");
	};
	rerender(app(<RotateSecretSection />));
	fireEvent.click(screen.getByRole("button", { name: /rotate this vault's secret/i }));
	fireEvent.change(screen.getByLabelText(/master password/i), { target: { value: "pw" } });
	fireEvent.click(screen.getByRole("button", { name: /^rotate secret$/i }));
	expect(await screen.findByText("Rotation failed.")).toBeTruthy();
	expect(screen.getByText("Lock screen")).toBeTruthy();
});

describe("a new master password in Rotate secret", () => {
	const hlc = { wall: 1, counter: 0, node: "own" };
	const phone = { id: "phone", publicKey: "cGhvbmU=", label: "Phone", addedAt: "", hlc };
	const removedPhone: RosterPayload = {
		devices: [],
		revoked: [{ id: "phone", hlc }],
		revokedKeys: [phone.publicKey],
	};
	const newPassword = () => screen.queryByLabelText("New master password (optional)");
	const type = (label: string, value: string) =>
		fireEvent.change(screen.getByLabelText(label), { target: { value } });
	const rotate = () => screen.getByRole<HTMLButtonElement>("button", { name: "Rotate secret" });

	/** The form, open, with the current password typed. */
	async function form(roster: RosterPayload | null) {
		h.flag = true;
		h.roster = roster;
		const rotateSecret = vi.fn(async (_password: string, _newPassword?: string) => "CODE");
		h.rotateSecret = rotateSecret;
		mount();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: /rotate this vault's secret/i }));
		});
		type("Master password", "current one");
		return rotateSecret;
	}
	const submit = () => act(async () => void fireEvent.click(rotate()));

	it.each([
		["outside a sync group", null],
		["when no device was removed", { devices: [phone], revoked: [] }],
		["for an old row of a device still here", { devices: [phone], revoked: [{ id: "old", hlc }] }],
		[
			"for a removed device that was added again",
			{
				...removedPhone,
				devices: [{ ...phone, id: "phone-again" }],
				records: [
					{ kind: "admit", key: "a2V5", sig: "c2ln", devices: [{ ...phone, id: "phone-again" }] },
				],
			},
		],
	] as [string, RosterPayload | null][])("isn't suggested %s", async (_when, roster) => {
		const rotateSecret = await form(roster);
		expect(screen.queryByText(/You removed a device/)).toBeNull();
		expect(newPassword()).toBeNull();
		await submit();
		expect(rotateSecret).toHaveBeenCalledWith("current one", undefined);
	});

	it("is suggested once a device was removed, and can be skipped", async () => {
		const rotateSecret = await form(removedPhone);
		expect(
			screen.getByText(
				"You removed a device. If its owner knows your master password, choose a new one.",
			),
		).toBeTruthy();
		expect(newPassword()).toBeTruthy();
		await submit();
		expect(rotateSecret).toHaveBeenCalledWith("current one", undefined);
	});

	it("goes with the new key", async () => {
		const rotateSecret = await form(removedPhone);
		type("New master password (optional)", "walnut-harbor-violet-93-kettle");
		type("Confirm new password", "walnut-harbor-violet-93-kettle");
		await submit();
		expect(rotateSecret).toHaveBeenCalledWith("current one", "walnut-harbor-violet-93-kettle");
	});

	it.each([
		["too short", "short", "short", /^Use at least/],
		["not the same twice", "walnut-harbor-violet-93", "walnut-harbor-violet-94", /don't match/],
		["only confirmed", "", "walnut-harbor-violet-93", /don't match/],
	])("rotates nothing when it is %s", async (_what, next, again, message) => {
		const rotateSecret = await form(removedPhone);
		type("New master password (optional)", next);
		type("Confirm new password", again);
		await submit();
		expect(screen.getByText(message)).toBeTruthy();
		expect(rotateSecret).not.toHaveBeenCalled();
	});

	it("is asked for on the other devices before they pair again, only when it changed", async () => {
		const FIRST = "On your other devices, change the master password to your new one first.";
		await form(removedPhone);
		await submit();
		expect(screen.getByText(/This device has left sync/)).toBeTruthy();
		expect(screen.queryByText(FIRST)).toBeNull();
		cleanup();

		await form(removedPhone);
		type("New master password (optional)", "correct horse battery staple");
		type("Confirm new password", "correct horse battery staple");
		await submit();
		expect(screen.getByText(FIRST)).toBeTruthy();
	});

	it("has to be accepted when it is weak", async () => {
		const rotateSecret = await form(removedPhone);
		type("New master password (optional)", "password1234");
		type("Confirm new password", "password1234");
		const anyway = await screen.findByText("Use this password anyway");
		expect(rotate().disabled).toBe(true);
		fireEvent.click(anyway);
		await submit();
		expect(rotateSecret).toHaveBeenCalledWith("current one", "password1234");
	});

	it("is forgotten on Cancel", async () => {
		const rotateSecret = await form(removedPhone);
		type("New master password (optional)", "walnut-harbor-violet-93-kettle");
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: /rotate this vault's secret/i }));
		});
		expect((newPassword() as HTMLInputElement).value).toBe("");
		type("Master password", "current one");
		await submit();
		expect(rotateSecret).toHaveBeenCalledWith("current one", undefined);
	});
});
