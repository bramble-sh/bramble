/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import type { Entry } from "../../hooks/useVault";
import type { EntryConflict, FileRecord } from "../../sync";
import { fileRecord } from "../../test/vault-fixtures";
import { ReauthFailedError, type VaultReauth } from "../../vault/reauth";
import { exportAction } from "./export";

const h = vi.hoisted(() => ({
	conflicts: new Map<string, EntryConflict>(),
	files: [] as FileRecord[],
	exportSelection: async (_entries: unknown[], _password: string, _auth: VaultReauth) => true,
}));

vi.mock("../../hooks/useVault", () => ({
	useVaultState: () => ({ conflicts: h.conflicts, files: h.files }),
	useVaultActions: () => ({ exportSelection: h.exportSelection }),
	useVault: () => ({
		hasPasswordSlot: true,
		hasRecoveryCode: true,
		unlockedWithRecoveryCode: false,
	}),
}));
vi.mock("../hooks/useWebauthnHandoff", () => ({
	useWebauthnHandoff: () => ({ mustHandOff: false, handOff: () => {}, openWindow: () => {} }),
}));

afterEach(cleanup);

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

const platform = { shell: { exportBytes: async () => true }, crypto: {} } as unknown as Platform;
const entry = (id: string) => ({ id, type: "note", name: id }) as unknown as Entry;

function show(ids: string[], onDone = () => {}) {
	const Dialog = exportAction.Dialog;
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<Dialog
					open
					onClose={() => {}}
					onDone={onDone}
					ids={ids}
					entries={ids.map(entry)}
					hiddenCount={0}
					context={{ vaultCount: 1 }}
				/>
			</PlatformProvider>
		</I18nProvider>,
	);
}

describe("the selection export dialog", () => {
	it("counts entries with other versions", () => {
		h.conflicts = new Map([
			["1", { versions: 1, deleted: false }],
			["2", { versions: 2, deleted: false }],
			["3", { versions: 0, deleted: true }],
		]);
		show(["1", "2", "3"]);
		expect(
			screen.getByText(
				/2 of these entries have a sync conflict\. Only the version you see is exported\./,
			),
		).toBeTruthy();
	});

	it("says nothing when no exported entry has another version", () => {
		h.conflicts = new Map([
			["3", { versions: 0, deleted: true }],
			["9", { versions: 1, deleted: false }],
		]);
		show(["1", "3"]);
		expect(screen.queryByText(/sync conflict/)).toBeNull();
	});

	it("says how many files on the selected entries stay behind", () => {
		h.conflicts = new Map();
		h.files = [
			fileRecord({ id: "f1", entryId: "1" }),
			fileRecord({ id: "f2", entryId: "1" }),
			fileRecord({ id: "f3", entryId: "9" }),
			fileRecord({ id: "f4" }),
		];
		show(["1", "2"]);
		expect(
			screen.getByText(/Attachments aren't transferred: 2 files on these entries won't be in/),
		).toBeTruthy();
	});
});

it("leaves the selection only once the user has read the reminder to delete the file", async () => {
	h.conflicts = new Map();
	h.files = [];
	const onDone = vi.fn();
	const exportSelection = vi.fn(async (_e: unknown[], _p: string, _a: VaultReauth) => true);
	h.exportSelection = exportSelection;
	show(["1"], onDone);
	fireEvent.change(screen.getByLabelText("Master password"), { target: { value: "my-master" } });
	for (const label of ["Password for the file", "Confirm password"]) {
		fireEvent.change(screen.getByLabelText(label), { target: { value: "kX7#pQz!2vLm9wRt" } });
	}
	fireEvent.click(screen.getByRole("button", { name: "Export" }));
	expect(await screen.findByText(/^File saved\. Delete it once you're done with it/)).toBeTruthy();
	expect(exportSelection).toHaveBeenCalledWith([entry("1")], "kX7#pQz!2vLm9wRt", {
		password: "my-master",
	});
	expect(onDone).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole("button", { name: "Done" }));
	await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
});

// Closing the save dialog or the share sheet writes nothing: the dialog stays for another try,
// and the selection with it.
it("keeps the selection when the user backs out of saving the file", async () => {
	h.conflicts = new Map();
	h.files = [];
	const onDone = vi.fn();
	const exportSelection = vi.fn(async (_e: unknown[], _p: string, _a: VaultReauth) => false);
	h.exportSelection = exportSelection;
	show(["1"], onDone);
	fireEvent.change(screen.getByLabelText("Master password"), { target: { value: "my-master" } });
	for (const label of ["Password for the file", "Confirm password"]) {
		fireEvent.change(screen.getByLabelText(label), { target: { value: "kX7#pQz!2vLm9wRt" } });
	}
	fireEvent.click(screen.getByRole("button", { name: "Export" }));
	await waitFor(() => expect(exportSelection).toHaveBeenCalledOnce());
	expect(await screen.findByRole("button", { name: "Export" })).toBeTruthy();
	expect(screen.queryByText(/^File saved/)).toBeNull();
	expect(onDone).not.toHaveBeenCalled();
});

// The file opens in any Bramble under a password of the holder's choosing, so an unlocked vault
// left alone must not be enough to write it.
it("asks for the master password, and a wrong one writes nothing", async () => {
	h.conflicts = new Map();
	h.files = [];
	h.exportSelection = async () => {
		throw new ReauthFailedError("Incorrect master password");
	};
	show(["1"]);
	const exportButton = screen.getByRole("button", { name: "Export" }) as HTMLButtonElement;
	for (const label of ["Password for the file", "Confirm password"]) {
		fireEvent.change(screen.getByLabelText(label), { target: { value: "kX7#pQz!2vLm9wRt" } });
	}
	expect(exportButton.disabled).toBe(true);
	fireEvent.change(screen.getByLabelText("Master password"), { target: { value: "guess" } });
	fireEvent.click(exportButton);
	expect(await screen.findByText("Incorrect master password")).toBeTruthy();
	expect(screen.queryByText(/^File saved/)).toBeNull();
});
