/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CryptoAdapter } from "../../../adapters/crypto";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import { fill, passwordSlot, testVaultBlob, twoFactorSlot } from "../../../test/vault-fixtures";
import {
	encodeVaultBlob,
	SLOT_KIND_RECOVERY,
	SLOT_KIND_TWO_FACTOR,
	type VaultBlob,
} from "../../../vault-format";
import { RestoreShell } from "./RestoreShell";

type OpenInput = Parameters<NonNullable<CryptoAdapter["openPortableVault"]>>[0];

const h = vi.hoisted(() => ({
	unlock: vi.fn(async (..._a: unknown[]) => {}),
	unlockWithRecoveryCode: vi.fn(async (..._a: unknown[]) => {}),
}));
vi.mock("../../../hooks/useVault", () => ({ useVault: () => h }));
vi.mock("../../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({ createRecord: async () => "new" }),
}));
vi.mock("../../hooks/useSetupFinished", () => ({ useSetupFinished: () => {} }));
vi.mock("../../hooks/useWebauthnUnlock", () => ({ useWebauthnUnlock: () => false }));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	h.unlock.mockReset();
	h.unlockWithRecoveryCode.mockReset();
});

const keyFile = twoFactorSlot(3, new TextEncoder().encode("7K2M"));
const code = { ...passwordSlot(), kind: SLOT_KIND_RECOVERY as typeof SLOT_KIND_RECOVERY };

async function mount(slots: VaultBlob["slots"], opens: (input: OpenInput) => boolean) {
	const bytes = encodeVaultBlob({ ...testVaultBlob(fill(20, 7)), slots });
	const writeVaultBlob = vi.fn(async () => {});
	const setMeta = vi.fn(async (_key: string, _value: unknown) => {});
	const onRestored = vi.fn();
	const platform = {
		target: "desktop",
		shell: {},
		storage: { hasVaultHandle: async () => false, writeVaultBlob, setMeta },
		crypto: {
			openPortableVault: async (input: OpenInput) => (opens(input) ? "{}" : null),
			readKeyFile: async (text: string) => ({
				found: text === "the file" ? "ok" : "not-a-key-file",
				keyId: "7K2M",
				secret: "c2VjcmV0",
			}),
		},
	} as unknown as Platform;
	await act(async () => {
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={platform}>
					<RestoreShell
						file={new File([bytes as BlobPart], "old.bramble")}
						onBack={() => {}}
						onRestored={onRestored}
					/>
				</PlatformProvider>
			</I18nProvider>,
		);
	});
	return { writeVaultBlob, setMeta, onRestored };
}

const type = (label: string, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
const pick = (text: string) =>
	act(async () => {
		fireEvent.change(screen.getByTestId("key-file-input"), {
			target: { files: [new File([text], "bramble.key")] },
		});
	});
const restore = () =>
	act(async () => {
		fireEvent.click(screen.getByText("Restore vault"));
	});

describe("restoring a backup", () => {
	it("opens with the master password, and unlocks the vault with it", async () => {
		const { writeVaultBlob, onRestored } = await mount(
			[passwordSlot()],
			(i) => i.password === "pw",
		);
		expect(screen.queryByText("Use emergency code instead")).toBeNull();
		type("Backup's master password", "wrong");
		await restore();
		expect(screen.getByText("Incorrect master password for this backup.")).toBeTruthy();
		expect(writeVaultBlob).not.toHaveBeenCalled();
		type("Backup's master password", "pw");
		await restore();
		expect(h.unlock).toHaveBeenCalledWith("pw", "new", undefined);
		expect(onRestored).toHaveBeenCalledWith({ addedNew: false });
	});

	it("opens with the emergency code", async () => {
		const { writeVaultBlob } = await mount([passwordSlot(), code], (i) => i.password === "ABCDE");
		fireEvent.click(screen.getByText("Use emergency code instead"));
		type("Emergency code", "nope");
		await restore();
		expect(screen.getByText("Incorrect emergency code")).toBeTruthy();
		expect(writeVaultBlob).not.toHaveBeenCalled();
		type("Emergency code", "ab-cde");
		await restore();
		expect(h.unlockWithRecoveryCode).toHaveBeenCalledWith("ab-cde", "new");
		expect(h.unlock).not.toHaveBeenCalled();
	});

	it("asks for a second factor, and uses it for the unlock without asking again", async () => {
		const { writeVaultBlob, setMeta } = await mount(
			[keyFile],
			(i) => i.password === "pw" && i.file.twoFactor?.secret === "c2VjcmV0",
		);
		type("Backup's master password", "pw");
		await restore();
		expect(screen.getByText("Choose your key file.")).toBeTruthy();
		await pick("a photo");
		await restore();
		expect(screen.getByText(/isn't a Bramble key file/)).toBeTruthy();
		expect(writeVaultBlob).not.toHaveBeenCalled();
		fireEvent.click(screen.getByLabelText("Remove key file"));
		await pick("the file");
		await restore();
		expect(h.unlock).toHaveBeenCalledWith("pw", "new", {
			kind: "held",
			payloadB64: expect.any(String),
			secretB64: "c2VjcmV0",
		});
		// The slots in it may be the backup's and not the vault's own (backup/restored.ts).
		expect(setMeta.mock.calls.map(([key]) => key)).toEqual(["backup.restored:new"]);
	});

	it("asks for the emergency code at once where nothing else opens it here", async () => {
		await mount([twoFactorSlot(2, fill(16, 0x60)), code], () => true);
		expect(screen.queryByLabelText("Backup's master password")).toBeNull();
		expect(screen.getByLabelText("Emergency code")).toBeTruthy();
		expect(screen.queryByText("Use master password")).toBeNull();
	});

	it("says when nothing that opens it can be given here", async () => {
		await mount([twoFactorSlot(2, fill(16, 0x60))], () => true);
		expect(screen.getByText(/doesn't work here/)).toBeTruthy();
		expect(
			(screen.getByText("Restore vault").closest("button") as HTMLButtonElement).disabled,
		).toBe(true);
	});

	it("refuses a backup with no way in", async () => {
		await mount([{ kind: SLOT_KIND_TWO_FACTOR, payload: fill(30, 9) }], () => true);
		expect(screen.getByText(/has no master password or emergency code/)).toBeTruthy();
	});
});
