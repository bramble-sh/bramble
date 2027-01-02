/** @vitest-environment happy-dom */
// Picking a file to import: what the user is told when its parse fails, a parse that is no
// longer wanted (another file picked, or the screen left) ends and has no say, and a file's
// attachments a vault can't take as they are don't keep the rest of it out.
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "../../../backup/archive";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import { ParseCrashed } from "../../../import/parse-off-thread";
import type { ImportAttachment, ImportResult, PlacedAttachment } from "../../../import/types";
import { loginEntry } from "../../../test/vault-fixtures";
import { AttachmentEntryGoneError } from "../../../vault/file-mutations";
import { ImportShell } from "./ImportShell";

const { parseOffThread, vault } = vi.hoisted(() => ({
	parseOffThread: vi.fn(),
	vault: {
		isLocked: false,
		entries: [] as unknown[],
		importEntries: (() => {}) as (...args: unknown[]) => Promise<unknown>,
	},
}));
vi.mock("../../../import/parse-off-thread", async (importOriginal) => ({
	...(await importOriginal<object>()),
	parseOffThread,
}));
vi.mock("../../../hooks/useVault", async (importOriginal) => ({
	...(await importOriginal<object>()),
	useVault: () => ({
		ready: true,
		hasVault: true,
		isLocked: vault.isLocked,
		vaultOpen: true,
		unlock: vi.fn(),
		switchVault: vi.fn(),
		importEntries: (...args: unknown[]) => vault.importEntries(...args),
		openBrambleFile: vi.fn(),
		entries: vault.entries,
		files: [],
		describeFile: vi.fn(),
	}),
}));
vi.mock("../../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		activeId: "A",
		selectVault: () => {},
		vaults: [{ id: "A", label: "Personal", createdAt: 1, number: 1 }],
	}),
}));

const setupFinished = vi.fn();
const openKdbx = vi.fn(async (_input: unknown) => {
	throw new Error("KDBX_WRONG_CREDENTIAL");
});
const platform = {
	target: "chromium",
	shell: { appName: "Bramble", setupFinished },
	storage: { getMeta: async () => undefined },
	crypto: { openKdbx },
} as unknown as Platform;

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => {
	parseOffThread.mockReset();
	setupFinished.mockReset();
	openKdbx.mockClear();
	vault.isLocked = false;
	vault.entries = [];
	vault.importEntries = vi.fn(async () => []);
});
afterEach(cleanup);

const shellTree = () => (
	<I18nProvider i18n={i18n}>
		<PlatformProvider platform={platform}>
			<ImportShell onClose={() => {}} />
		</PlatformProvider>
	</I18nProvider>
);
const renderShell = () => render(shellTree());

/** Picks a Google Password Manager CSV, as large as `size` says when given. */
function pick(view: ReturnType<typeof render>, size?: number) {
	const row = [...view.container.querySelectorAll("label")].find((l) =>
		l.textContent?.includes("Google Password Manager"),
	);
	const input = row?.querySelector("input[type=file]") as HTMLInputElement;
	const file = new File(["name,url,username,password,note\n"], "export.csv", { type: "text/csv" });
	if (size !== undefined) Object.defineProperty(file, "size", { value: size });
	fireEvent.change(input, { target: { files: [file] } });
}

/** A parse held open: its signal, and a way to end it. */
function held() {
	let fail!: (err: unknown) => void;
	let signal!: AbortSignal;
	parseOffThread.mockImplementationOnce(
		(_p: unknown, _raw: unknown, _ctx: unknown, s: AbortSignal) =>
			new Promise<ImportResult>((_resolve, reject) => {
				signal = s;
				fail = reject;
			}),
	);
	return { fail: (err: unknown) => act(async () => fail(err)), signal: () => signal };
}

it("says only that the file couldn't be read when its parse broke down", async () => {
	parseOffThread.mockRejectedValueOnce(new ParseCrashed("the import worker stopped"));
	pick(renderShell());
	expect(await screen.findByText("Couldn't read this file.")).toBeTruthy();
	expect(screen.queryByText("the import worker stopped")).toBeNull();
});

// #320: a 1Password export with its documents ran past the old 50 MB.
it("reads a file of 125 MB", async () => {
	parseOffThread.mockRejectedValueOnce(new Error("Read it."));
	pick(renderShell(), 125 * 1024 * 1024);
	expect(await screen.findByText("Read it.")).toBeTruthy();
});

it("refuses a file over 200 MB without reading it", async () => {
	pick(renderShell(), 201 * 1024 * 1024);
	expect(
		await screen.findByText("This file is too large to import (201.0 MB; max 200 MB)."),
	).toBeTruthy();
	expect(parseOffThread).not.toHaveBeenCalled();
});

/** Opens a .kdbx with a password and this key file, up to its Open button. */
async function openWithKeyFile(keyFile: File) {
	const view = renderShell();
	const row = [...view.container.querySelectorAll("label")].find((l) =>
		l.textContent?.includes(".kdbx"),
	);
	fireEvent.change(row?.querySelector("input[type=file]") as HTMLInputElement, {
		target: { files: [new File(["db"], "vault.kdbx")] },
	});
	fireEvent.change(await screen.findByLabelText("KeePass master password"), {
		target: { value: "pw" },
	});
	fireEvent.change(view.container.querySelector("input[type=file]") as HTMLInputElement, {
		target: { files: [keyFile] },
	});
	await act(async () => void fireEvent.click(screen.getByText("Open database")));
}

// KeePass takes any file as a key file, a photo or a song as well as one it made.
it("opens a KeePass database with a key file of any kind, byte for byte", async () => {
	const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 31) & 0xff);
	const photo = new File([bytes], "holiday.jpg");
	Object.defineProperty(photo, "size", { value: 60 * 1024 * 1024 });
	await openWithKeyFile(photo);
	expect(openKdbx).toHaveBeenCalledTimes(1);
	expect(openKdbx.mock.calls[0]?.[0]).toEqual({
		file: new TextEncoder().encode("db"),
		password: "pw",
		keyfile: bytes,
	});
});

it("refuses a key file over 200 MB without reading it", async () => {
	const film = new File(["film"], "film.mov");
	Object.defineProperty(film, "size", { value: 201 * 1024 * 1024 });
	const read = vi.spyOn(film, "arrayBuffer");
	await openWithKeyFile(film);
	expect(screen.getByText("This key file is too large (201.0 MB; max 200 MB).")).toBeTruthy();
	expect(read).not.toHaveBeenCalled();
	expect(openKdbx).not.toHaveBeenCalled();
});

it("shows a parser's refusal as it is", async () => {
	parseOffThread.mockRejectedValueOnce(new Error("That isn't a Google Password Manager CSV."));
	pick(renderShell());
	expect(await screen.findByText("That isn't a Google Password Manager CSV.")).toBeTruthy();
});

it("ends the first file's parse when a second is picked, and lets only the second speak", async () => {
	const view = renderShell();
	const first = held();
	pick(view);
	await vi.waitFor(() => expect(parseOffThread).toHaveBeenCalledTimes(1));
	const second = held();
	pick(view);
	await vi.waitFor(() => expect(parseOffThread).toHaveBeenCalledTimes(2));
	expect(first.signal().aborted).toBe(true);
	expect(second.signal().aborted).toBe(false);

	await first.fail(new Error("from the first file"));
	expect(screen.queryByText("from the first file")).toBeNull();
	expect(screen.getByText("Reading file…")).toBeTruthy();

	await second.fail(new Error("from the second file"));
	expect(screen.getByText("from the second file")).toBeTruthy();
	expect(screen.queryByText("Reading file…")).toBeNull();
});

it("ends the parse when the screen is left", async () => {
	const view = renderShell();
	const parse = held();
	pick(view);
	await vi.waitFor(() => expect(parseOffThread).toHaveBeenCalledTimes(1));
	view.unmount();
	expect(parse.signal().aborted).toBe(true);
});

/** A KeePass-like file: one login holding these attachments. */
function withFiles(
	files: { name: string; size: number }[],
	item = loginEntry("Files"),
): ImportResult {
	const attachments: ImportAttachment[] = files.map(({ name, size }) => ({
		entry: item,
		name,
		mime: "application/octet-stream",
		source: { kind: "blob", blob: { size } as Blob },
		size,
	}));
	return { imported: [item], byType: { login: 1 }, skipped: 0, warnings: [], attachments };
}

it("leaves out an attachment over the limit, says so, and imports the rest under names a vault takes", async () => {
	parseOffThread.mockResolvedValueOnce(
		withFiles([
			{ name: "fine.txt", size: 5 },
			{ name: "huge.bin", size: MAX_ATTACHMENT_BYTES + 1 },
			{ name: `Q3 report ${"x".repeat(300)}.pdf`, size: 9 },
			{ name: "invoice\u202efdp.exe", size: 2 },
		]),
	);
	pick(renderShell());
	expect(
		await screen.findByText("1 attachment in this file is over 90 MB, so it's left out."),
	).toBeTruthy();
	expect(screen.getByText(/· 3 attachments$/)).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: /Import 1 item/ }));
	await vi.waitFor(() => expect(vault.importEntries).toHaveBeenCalledTimes(1));
	const [[, placed]] = (vault.importEntries as ReturnType<typeof vi.fn>).mock.calls as [
		[unknown, PlacedAttachment[]],
	];
	expect(placed.map((p) => p.name)).toEqual([
		"fine.txt",
		`Q3 report ${"x".repeat(241)}.pdf`,
		"invoicefdp.exe",
	]);
});

it("says so when the only new things are attachments over the limit", async () => {
	const item = loginEntry("Files");
	vault.entries = [{ ...item, id: "e1" }];
	parseOffThread.mockResolvedValueOnce(
		withFiles([{ name: "huge.bin", size: MAX_ATTACHMENT_BYTES + 1 }], item),
	);
	pick(renderShell());
	expect(
		await screen.findByText(
			"The only new things in this file are attachments over 90 MB, which a vault can't hold.",
		),
	).toBeTruthy();
});

it("says a sync took an entry the attachments go on, rather than the internal error", async () => {
	vault.importEntries = vi.fn(async () => {
		throw new AttachmentEntryGoneError();
	});
	parseOffThread.mockResolvedValueOnce(withFiles([{ name: "fine.txt", size: 5 }]));
	pick(renderShell());
	fireEvent.click(await screen.findByRole("button", { name: /Import 1 item/ }));
	expect(
		await screen.findByText(
			"An entry these attachments go on was deleted on another device, so nothing was imported. Choose the file again.",
		),
	).toBeTruthy();
});

it("keeps a backup's attachment whatever its size: it comes sealed, from a vault that took it", async () => {
	const item = loginEntry("Files");
	const size = MAX_ATTACHMENT_BYTES + 1;
	const sealed = { kind: "sealed", sealed: {}, archive: {}, at: {} } as ImportAttachment["source"];
	parseOffThread.mockResolvedValueOnce({
		imported: [item],
		byType: { login: 1 },
		skipped: 0,
		warnings: [],
		attachments: [{ entry: item, name: "film.mov", mime: "video/quicktime", source: sealed, size }],
	} satisfies ImportResult);
	pick(renderShell());
	expect(await screen.findByText(/· 1 attachment$/)).toBeTruthy();
	expect(screen.queryByText(/over 90 MB/)).toBeNull();
});

it("tells the host once the import is done, and a lock leaves its summary up", async () => {
	parseOffThread.mockResolvedValueOnce(withFiles([]));
	const view = renderShell();
	pick(view);
	const button = await screen.findByRole("button", { name: /Import 1 item/ });
	expect(setupFinished).not.toHaveBeenCalled();
	fireEvent.click(button);
	expect(await screen.findByText("Imported 1 items")).toBeTruthy();
	// The host hears from an effect, which can run a tick after the summary is on screen.
	await vi.waitFor(() => expect(setupFinished).toHaveBeenCalledTimes(1));

	vault.isLocked = true;
	view.rerender(shellTree());
	expect(screen.getByText("Imported 1 items")).toBeTruthy();
});
