/** @vitest-environment happy-dom */
// Picking a .bramble to import, and the unlock ahead of it: each asks for what opens the vault.
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import {
	fill,
	passwordSlot,
	personSlot,
	testVaultBlob,
	twoFactorSlot,
} from "../../../test/vault-fixtures";
import { SecondFactorError } from "../../../vault/two-factor";
import { encodeVaultBlob, SLOT_KIND_RECOVERY, type VaultBlob } from "../../../vault-format";
import { ImportShell } from "./ImportShell";

const { vault } = vi.hoisted(() => ({
	vault: {
		isLocked: false,
		hasPasswordSlot: true,
		secondFactors: null as { keyFile: boolean; securityKey: boolean } | null,
		hasRecoveryCode: false,
		unlock: vi.fn(async (..._a: unknown[]) => {}),
		unlockWithRecoveryCode: vi.fn(async (..._a: unknown[]) => {}),
		openBrambleFile: vi.fn(async (..._a: unknown[]): Promise<null> => null),
	},
}));
vi.mock("../../../hooks/useVault", async (importOriginal) => ({
	...(await importOriginal<object>()),
	useVault: () => ({
		ready: true,
		hasVault: true,
		vaultOpen: true,
		switchVault: vi.fn(),
		importEntries: vi.fn(),
		entries: [],
		files: [],
		describeFile: vi.fn(),
		...vault,
	}),
}));
vi.mock("../../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		activeId: "A",
		selectVault: () => {},
		vaults: [{ id: "A", label: "Personal", createdAt: 1, number: 1 }],
	}),
}));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	vault.isLocked = false;
	vault.secondFactors = null;
	vault.hasRecoveryCode = false;
});

const platform = {
	target: "chromium",
	shell: { appName: "Bramble" },
	storage: { getMeta: async () => undefined },
	crypto: {},
} as unknown as Platform;
const mount = () =>
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<ImportShell onClose={() => {}} backupOnly />
			</PlatformProvider>
		</I18nProvider>,
	);
const type = (label: string | RegExp, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (text: string) => act(async () => void fireEvent.click(screen.getByText(text)));

async function pickBramble(bytes: Uint8Array, size?: number) {
	const view = mount();
	const row = [...view.container.querySelectorAll("label")].find((l) =>
		l.textContent?.includes(".bramble"),
	);
	const file = new File([bytes as BlobPart], "old.bramble");
	if (size !== undefined) Object.defineProperty(file, "size", { value: size });
	await act(async () => {
		fireEvent.change(row?.querySelector("input[type=file]") as HTMLInputElement, {
			target: { files: [file] },
		});
	});
}
const withSlots = (slots: VaultBlob["slots"]) =>
	encodeVaultBlob({ ...testVaultBlob(fill(20, 7)), slots });
const code = { ...passwordSlot(), kind: SLOT_KIND_RECOVERY as typeof SLOT_KIND_RECOVERY };
const keyFile = twoFactorSlot(3, new TextEncoder().encode("7K2M"));

it("opens a backup with its password or its emergency code", async () => {
	await pickBramble(withSlots([passwordSlot(), code]));
	type(/^Password for the file/, "pw");
	await press("Open file");
	expect(vault.openBrambleFile.mock.calls[0]?.[1]).toEqual({ password: "pw" });
	expect(screen.getByText("That password didn't open the file.")).toBeTruthy();
	await press("Use emergency code instead");
	type("Emergency code", "ABCDE");
	await press("Open file");
	expect(vault.openBrambleFile.mock.calls[1]?.[1]).toEqual({ emergencyCode: "ABCDE" });
	expect(screen.getByText("Incorrect emergency code")).toBeTruthy();
});

it("takes a backup larger than any other file it imports", async () => {
	await pickBramble(withSlots([passwordSlot()]), 300 * 1024 * 1024);
	expect(screen.getByLabelText(/^Password for the file/)).toBeTruthy();
});

it("asks for a backup's second factor, and says when it's the wrong one", async () => {
	await pickBramble(withSlots([keyFile]));
	type("Backup's master password", "pw");
	await press("Type its code instead");
	type("Key file code", "7K2M");
	vault.openBrambleFile.mockRejectedValueOnce(new SecondFactorError("other-key-file", "Not it."));
	await press("Open file");
	expect(vault.openBrambleFile.mock.calls[0]?.[1]).toEqual({
		password: "pw",
		factor: { kind: "key-file", text: "7K2M" },
	});
	expect(screen.getByText("Not it.")).toBeTruthy();
});

it("asks for a second factor only after the password, where not everyone needs one", async () => {
	const robin = { ...passwordSlot(), slotId: fill(16, 0x90) };
	await pickBramble(withSlots([personSlot(1, keyFile), robin]));
	type("Backup's master password", "pw");
	expect(screen.queryByText("Choose key file")).toBeNull();
	vault.openBrambleFile.mockRejectedValueOnce(
		new SecondFactorError("or-second-factor", "Or both."),
	);
	await press("Open file");
	expect(vault.openBrambleFile.mock.calls[0]?.[1]).toEqual({ password: "pw" });
	expect(screen.getByText("Or both.")).toBeTruthy();
	await press("Type its code instead");
	type("Key file code", "7K2M");
	await press("Open file");
	expect(vault.openBrambleFile.mock.calls[1]?.[1]).toEqual({
		password: "pw",
		factor: { kind: "key-file", text: "7K2M" },
	});
});

it("says at once when the file isn't one it can open", async () => {
	await pickBramble(new Uint8Array([1, 2, 3]));
	expect(screen.getByText(/doesn't look like a Bramble export/)).toBeTruthy();
	expect(screen.queryByText("Open file")).toBeNull();
});

it("unlocks the vault it imports into with its second factor, or its emergency code", async () => {
	vault.isLocked = true;
	vault.secondFactors = { keyFile: true, securityKey: false };
	vault.hasRecoveryCode = true;
	mount();
	type("Master password", "pw");
	await press("Type its code instead");
	type("Key file code", "7K2M");
	await press("Unlock");
	expect(vault.unlock).toHaveBeenCalledWith("pw", undefined, { kind: "key-file", text: "7K2M" });
	await press("Use emergency code instead");
	type("Emergency code", "ABCDE");
	await press("Unlock");
	expect(vault.unlockWithRecoveryCode).toHaveBeenCalledWith("ABCDE");
});
