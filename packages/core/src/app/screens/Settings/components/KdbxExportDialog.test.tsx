/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { UnexportablePasskeyError } from "../../../../export/kdbx";
import type { EntryConflict } from "../../../../sync";
import type { VaultReauth } from "../../../../vault/reauth";
import { KdbxExportDialog } from "./KdbxExportDialog";

const h = vi.hoisted(() => ({
	conflicts: new Map<string, EntryConflict>(),
	exportKdbx: async (_password: string, _auth: VaultReauth) => true,
	hasPasswordSlot: true,
}));

vi.mock("../../../../hooks/useVault", () => ({
	useVault: () => ({
		exportKdbx: h.exportKdbx,
		conflicts: h.conflicts,
		hasPasswordSlot: h.hasPasswordSlot,
		hasRecoveryCode: true,
		unlockedWithRecoveryCode: false,
	}),
}));
vi.mock("../../../hooks/useWebauthnHandoff", () => ({
	useWebauthnHandoff: () => ({ mustHandOff: false, handOff: () => {}, openWindow: () => {} }),
}));

afterEach(() => {
	cleanup();
	h.hasPasswordSlot = true;
});

const STRONG = "kX7#pQz!2vLm9wRt";
const fill = (label: string, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

function show() {
	render(
		<I18nProvider i18n={i18n}>
			<KdbxExportDialog open onClose={() => {}} />
		</I18nProvider>,
	);
}

describe("the KeePass export dialog", () => {
	it("counts the vault's entries with other versions", () => {
		h.conflicts = new Map([
			["1", { versions: 1, deleted: false }],
			["2", { versions: 1, deleted: false }],
			["3", { versions: 0, deleted: true }],
		]);
		show();
		expect(
			screen.getByText(/2 entries have a sync conflict\. Only the version you see is exported\./),
		).toBeTruthy();
	});

	it("says nothing when no entry has another version", () => {
		h.conflicts = new Map([["3", { versions: 0, deleted: true }]]);
		show();
		expect(screen.queryByText(/sync conflict/)).toBeNull();
	});

	it("says the file carries passkeys as well as attachments", () => {
		h.conflicts = new Map();
		show();
		expect(screen.getByText(/Attachments and passkeys are included\./)).toBeTruthy();
	});

	it("names the entry whose damaged passkey stopped the export", async () => {
		h.conflicts = new Map();
		h.exportKdbx = async () => {
			throw new UnexportablePasskeyError("GitHub");
		};
		show();
		fill("Master password", "my-master");
		fill("Password for the file", STRONG);
		fill("Confirm password", STRONG);
		fireEvent.click(screen.getByRole("button", { name: "Export" }));
		expect(await screen.findByText(/A passkey on "GitHub" is damaged/)).toBeTruthy();
	});

	// The file opens anywhere under a password of the holder's choosing, so an unlocked device left
	// alone must not be enough to write it.
	it("asks for the master password and exports with it", async () => {
		h.conflicts = new Map();
		const exportKdbx = vi.fn(async (_password: string, _auth: VaultReauth) => true);
		h.exportKdbx = exportKdbx;
		show();
		fill("Master password", "my-master");
		fill("Password for the file", STRONG);
		fill("Confirm password", STRONG);
		fireEvent.click(screen.getByRole("button", { name: "Export" }));
		await waitFor(() => expect(exportKdbx).toHaveBeenCalledWith(STRONG, { password: "my-master" }));
	});

	it("asks a vault with no master password for one of its keys instead", async () => {
		h.conflicts = new Map();
		h.hasPasswordSlot = false;
		const exportKdbx = vi.fn(async (_password: string, _auth: VaultReauth) => true);
		h.exportKdbx = exportKdbx;
		show();
		expect(screen.queryByLabelText("Master password")).toBeNull();
		expect(screen.getByText(/You'll confirm it's you with one of your keys first\./)).toBeTruthy();
		fill("Password for the file", STRONG);
		fill("Confirm password", STRONG);
		fireEvent.click(screen.getByRole("button", { name: "Export" }));
		await waitFor(() => expect(exportKdbx).toHaveBeenCalledWith(STRONG, { webauthnKey: true }));
	});
});
