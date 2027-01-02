import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DESKTOP_PW, desk, expect, test } from "./fixtures";
import { desktopCreateAnotherVault, desktopUseLocalRelay } from "./steps";

// The .bramble round trip in the desktop app alone: entries with passkeys go out through Export
// selection and come back into another vault. The desktop's crypto adapter is its own, so the
// extension's version of this (e2e/extension/bramble-export.spec.ts) says nothing about it: it
// once had no sealPortableVault, and Export selection failed with "Exporting a .bramble isn't
// available here."

const dir = path.dirname(fileURLToPath(import.meta.url));
const PASSKEY_FIXTURE = path.resolve(
	dir,
	"../../clients/extension/src/fixtures/imports/bitwarden-passkeys.json",
);
// Two more vaults on the relay are not what link.spec.ts expects to find.
test.use({ ownApp: "bramble-file" });

/** Not DESKTOP_PW, so a file sealed under the master password can't pass. */
const FILE_PW = "Br8-dsk-p0rt-Qk3-vT9";

/** Settings > Backups > Import, and `bytes` picked on the card titled `provider`. A .bramble has
 * its own row, "Import a backup"; every other format is under "Import from another manager". The
 * card's input is hidden and opens the system panel, so the file is set on it as a pick would set
 * it. */
async function desktopPickImportFile(provider: string, name: string, bytes: Buffer) {
	const row = provider === "Bramble (.bramble)" ? "Import a backup" : "Import from another manager";
	await desk(`
		await front();
		await click(/^Settings$/);
		await click(/^Backups$/);
		await click(new RegExp("^" + ${JSON.stringify(row)} + "$"));
		const card = await waitFor(() =>
			[...document.querySelectorAll("label")].find(
				(l) => l.querySelector("p")?.textContent === ${JSON.stringify(provider)},
			),
		).catch(missing(${JSON.stringify(provider)}));
		const input = card.querySelector('input[type="file"]');
		const picked = new DataTransfer();
		const bytes = Uint8Array.from(atob(${JSON.stringify(bytes.toString("base64"))}), (c) => c.charCodeAt(0));
		picked.items.add(new File([bytes], ${JSON.stringify(name)}));
		input.files = picked.files;
		input.dispatchEvent(new Event("change", { bubbles: true }));
	`);
}

/** Finish an import of `count` items and return to the list, with the passkey marker of each row
 * that has one. */
async function desktopFinishImport(count: number): Promise<string[]> {
	return desk<string[]>(`
		await click(/Import ${count} items/);
		await waitFor(() => /Imported ${count} items/.test(text()), 20000);
		await click(/^Done$/);
		await waitFor(() => /\\b${count} items\\b/.test(text()));
		return [...document.querySelectorAll('[aria-label^="Holds "]')]
			.map((el) => el.getAttribute("aria-label"))
			.sort();
	`);
}

test("Export selection writes a .bramble that another vault opens, passkeys included", async ({
	desktop,
}) => {
	test.skip(process.platform !== "darwin", "macOS only");
	const id = Date.now().toString(36);
	// The debug build saves an export under the scratch HOME rather than asking (fixtures.ts).
	const saves = path.join(desktop.home, "Saves");
	await desktopCreateAnotherVault(`Export from ${id}`);
	await desktopUseLocalRelay();
	await desktopPickImportFile("Bitwarden", "bitwarden.json", readFileSync(PASSKEY_FIXTURE));
	const passkeys = await desktopFinishImport(7);
	expect(passkeys.length).toBeGreaterThan(0);

	const left = await desk<string | null>(`
		await front();
		await click(/^Select items$/);
		await click(/^Select all$/);
		await click(/^Actions$/);
		await click(/^Export selection$/, "[role=menuitem]");
		const dialog = await waitFor(() => document.querySelector("[role=dialog]"));
		// The master password first, then the file's own password and its confirmation.
		const [master, ...file] = dialog.querySelectorAll('input[type="password"]');
		setValue(master, ${JSON.stringify(DESKTOP_PW)});
		for (const el of file) setValue(el, ${JSON.stringify(FILE_PW)});
		[...dialog.querySelectorAll("button")].find((b) => b.textContent.trim() === "Export").click();
		// Once the file is written it asks for it to be deleted when done with, and stays open
		// saying why when it can't be written.
		const saved = await waitFor(() => /File saved. Delete it once/.test(dialog.textContent), 20000).catch(() => false);
		if (!saved) return document.querySelector("[role=dialog]")?.textContent ?? "closed without the reminder";
		[...dialog.querySelectorAll("button")].find((b) => b.textContent.trim() === "Done").click();
		const closed = await waitFor(() => !document.querySelector("[role=dialog]"), 5000).catch(() => false);
		return closed ? null : document.querySelector("[role=dialog]").textContent;
	`);
	expect(left, "the export dialog stayed open").toBeNull();
	const saved = readdirSync(saves).filter((f) => /^bramble-selection-.*\.bramble$/.test(f));
	expect(saved).toHaveLength(1);
	const out = path.join(saves, saved[0] as string);
	expect(readFileSync(out).subarray(0, 4).toString("ascii")).toBe("VLT1");

	// Into an empty vault: the source vault would hold these back as entries it already has.
	await desktopCreateAnotherVault(`Import into ${id}`);
	await desktopUseLocalRelay();
	await desktopPickImportFile("Bramble (.bramble)", "selection.bramble", readFileSync(out));
	// The file has its own password, and a wrong one is an answer, not an error.
	await desk(`
		await fillPasswords(${JSON.stringify(DESKTOP_PW)});
		await click(/^Open file$/);
		await waitFor(() => /didn't open the file/.test(text()), 20000);
		await fillPasswords(${JSON.stringify(FILE_PW)});
		await click(/^Open file$/);
		await waitFor(() => find(/Import 7 items/), 20000);
	`);
	expect(await desktopFinishImport(7)).toEqual(passkeys);
});

// The shell writes only where its own save dialog was answered, and seals only a file its own
// picker chose: a path the window names is refused, and nothing is written there.
test("a file the window names is neither written nor sealed", async ({ desktop }) => {
	test.skip(process.platform !== "darwin", "macOS only");
	const named = path.join(desktop.home, "named-by-the-window");
	const answers = await desk<string[]>(`
		const invoke = window.__TAURI_INTERNALS__.invoke;
		const target = ${JSON.stringify(named)};
		return Promise.all([
			invoke("shell_export_bytes", { target, bytes: [1] }),
			invoke("shell_export_open", { target, size: 1 }),
			invoke("files_export_kdbx", { src: target, target }),
			invoke("files_seal", { vaultId: "v", token: "t", source: target, metaJson: "{}", scrub: false }),
		].map((p) => p.then(() => "allowed", (e) => String(e))));
	`);
	expect(answers).toEqual(Array(4).fill("that file is no longer available; choose it again"));
	expect(existsSync(named)).toBe(false);
});
