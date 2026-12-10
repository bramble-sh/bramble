import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "./fixtures";
import {
	createVault,
	downloadAttachment,
	expectUnlocked,
	lock,
	openPopup,
	optionsUrl,
	POPOUT_SIZE,
	popupUrl,
	STRONG_PW,
	seedExampleLogin,
} from "./helpers";

const dir = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) =>
	path.join(dir, "../../clients/extension/src/fixtures/imports", name);

// Both KeePass paths, end to end through the real UI. Neither had an e2e despite the fixtures
// existing, which is how issues #78 and #79 both reached users: the parsers are unit-tested, but
// the .kdbx path only really runs when WASM derives the key from a file on disk, and the XML path
// only shows its entity handling once a value round-trips into the vault.
//
// Fixture passwords are "123456" (see the fixtures commit that repassworded them).
const PASSWORD = "123456";

/** Pick a provider card on the import screen and hand it a file: a fixture name or a full path. */
async function chooseProvider(page: import("@playwright/test").Page, label: RegExp, file: string) {
	const card = page.locator("label").filter({ hasText: label }).first();
	await expect(card).toBeVisible();
	await card
		.locator('input[type="file"]')
		.setInputFiles(path.isAbsolute(file) ? file : fixture(file));
	return card;
}

test("imports a KDBX4 database, deriving the key in WASM", async ({ context, extensionId }) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await page.goto(`${optionsUrl(extensionId)}?screen=import`);

	await chooseProvider(page, /KeePass \(\.kdbx\)/, "kdbx4.kdbx");

	// The unlock step: a .kdbx is encrypted, so nothing can be previewed until it opens.
	await page
		.getByLabel(/password/i)
		.first()
		.fill(PASSWORD);
	await page.getByRole("button", { name: /Open database/i }).click();

	const importButton = page.getByRole("button", { name: /Import \d+ items?/i });
	await expect(importButton).toBeVisible({ timeout: 30_000 });
	await importButton.click();
	await expect(page.getByRole("heading", { name: /Imported \d+ items?/i })).toBeVisible();

	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await expect(popup.getByText(/GitHub/i).first()).toBeVisible();
});

test("rejects a wrong master password with a specific message, not the generic one", async ({
	context,
	extensionId,
}) => {
	// Guards the KDBX_* code surviving the whole way out: Rust error -> code string -> the switch
	// in kdbx-error.ts. #78 was undiagnosable precisely because one code had no case there and
	// fell through to "Couldn't open this database."
	const page = await context.newPage();
	await createVault(page, extensionId);
	await page.goto(`${optionsUrl(extensionId)}?screen=import`);

	await chooseProvider(page, /KeePass \(\.kdbx\)/, "kdbx4.kdbx");
	await page
		.getByLabel(/password/i)
		.first()
		.fill("definitely-not-the-password");
	await page.getByRole("button", { name: /Open database/i }).click();

	await expect(page.getByText(/Wrong master password or key file/i)).toBeVisible({
		timeout: 30_000,
	});
	await expect(page.getByText(/Couldn't open this database/i)).toHaveCount(0);
});

test("imports a KDBX4 database that needs a key file as well", async ({ context, extensionId }) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await page.goto(`${optionsUrl(extensionId)}?screen=import`);

	await chooseProvider(page, /KeePass \(\.kdbx\)/, "kdbx4_with_keyfile.kdbx");

	await page
		.getByLabel(/password/i)
		.first()
		.fill(PASSWORD);
	// The key-file input is the second file input on the unlock step.
	await page.locator('input[type="file"]').last().setInputFiles(fixture("kdbx4_with_keyfile.keyx"));
	await page.getByRole("button", { name: /Open database/i }).click();

	const importButton = page.getByRole("button", { name: /Import \d+ items?/i });
	await expect(importButton).toBeVisible({ timeout: 30_000 });
	await importButton.click();
	await expect(page.getByRole("heading", { name: /Imported \d+ items?/i })).toBeVisible();
});

test("imports folders as tags and leaves the Recycle Bin out", async ({ context, extensionId }) => {
	// Written by kdbx.rs's emit_groups_fixture: Work/Servers holds "Build server"; Work holds a
	// closed, empty Recycle Bin and then "Wiki"; the database's own Recycle Bin holds two entries,
	// one in a folder; "Mail" sits at the top with thousands of attributes on one tag.
	const page = await context.newPage();
	await createVault(page, extensionId);
	await page.goto(`${optionsUrl(extensionId)}?screen=import`);

	await chooseProvider(page, /KeePass \(\.kdbx\)/, "kdbx4-groups.kdbx");
	await page
		.getByLabel(/password/i)
		.first()
		.fill(PASSWORD);
	await page.getByRole("button", { name: /Open database/i }).click();

	const importButton = page.getByRole("button", { name: /Import 3 items/i });
	await expect(importButton).toBeVisible({ timeout: 30_000 });
	await importButton.click();
	await expect(page.getByRole("heading", { name: /Imported 3 items/i })).toBeVisible();

	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await expect(popup.getByText("Mail", { exact: true })).toBeVisible();
	await expect(popup.getByText(/Deleted login|Trashed login/)).toHaveCount(0);
	const search = popup.getByLabel(/Search vault/i);
	await search.fill("#work");
	await expect(popup.getByText("2 items", { exact: true })).toBeVisible();
	await search.fill("#servers");
	await expect(popup.getByText("1 item", { exact: true })).toBeVisible();
	await expect(popup.getByText("Build server", { exact: true })).toBeVisible();
});

test("refuses a database that decompresses past 200 MB, and says so", async ({
	context,
	extensionId,
}) => {
	// Written by the WASM's own KdbxWriter: one attachment of zeros just past the ceiling, which
	// gzip packs into a file far under the 50 MB import limit.
	const wasmDir = path.join(dir, "../../clients/extension/public/wasm");
	const wasm = await import(pathToFileURL(path.join(wasmDir, "vault_crypto.js")).href);
	wasm.initSync({ module: readFileSync(path.join(wasmDir, "vault_crypto_bg.wasm")) });
	const writer = new wasm.KdbxWriter(PASSWORD);
	const parts: Uint8Array[] = [writer.take()];
	const mb = new Uint8Array(1024 * 1024);
	writer.begin_binary(201 * mb.length);
	for (let i = 0; i < 201; i++) {
		writer.write_binary(mb);
		parts.push(writer.take());
	}
	parts.push(writer.finish([]));
	const file = path.join(mkdtempSync(path.join(tmpdir(), "bramble-kdbx-")), "inflates.kdbx");
	writeFileSync(file, Buffer.concat(parts));

	const page = await context.newPage();
	await createVault(page, extensionId);
	await page.goto(`${optionsUrl(extensionId)}?screen=import`);
	await chooseProvider(page, /KeePass \(\.kdbx\)/, file);
	await page
		.getByLabel(/password/i)
		.first()
		.fill(PASSWORD);
	await page.getByRole("button", { name: /Open database/i }).click();

	await expect(
		page.getByText("This database decompresses to more than 200 MB, too large to import."),
	).toBeVisible({ timeout: 30_000 });
});

/** `file` with its Argon2 memory and passes set, and its header hash redone to match, so a reader
 * gets as far as the derivation. Nothing opens it: the key it derives isn't the file's. */
function withKdf(file: Buffer, memBytes: number, passes: number): Buffer {
	const out = Buffer.from(file);
	const set = (key: string, value: number) => {
		const tag = Buffer.from([0x05, 1, 0, 0, 0, key.charCodeAt(0), 8, 0, 0, 0]);
		const at = out.indexOf(tag);
		if (at < 0) throw new Error(`no KDF ${key}`);
		out.writeBigUInt64LE(BigInt(value), at + tag.length);
	};
	set("M", memBytes);
	set("I", passes);
	let p = 12;
	for (;;) {
		const id = out[p];
		p += 5 + out.readUInt32LE(p + 1);
		if (id === 0) break;
	}
	createHash("sha256").update(out.subarray(0, p)).digest().copy(out, p);
	return out;
}

test("the vault keeps saving while a database's key derivation runs", async ({
	context,
	extensionId,
}) => {
	// 256 MiB over 80 passes: well inside what the reader allows, and seconds of work.
	const heavy = withKdf(readFileSync(fixture("kdbx4.kdbx")), 256 * 1024 * 1024, 80);
	const file = path.join(mkdtempSync(path.join(tmpdir(), "bramble-kdbx-")), "heavy.kdbx");
	writeFileSync(file, heavy);

	const page = await context.newPage();
	await createVault(page, extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);

	await page.goto(`${optionsUrl(extensionId)}?screen=import`);
	await chooseProvider(page, /KeePass \(\.kdbx\)/, file);
	await page
		.getByLabel(/password/i)
		.first()
		.fill("not-the-password");
	await page.getByRole("button", { name: /Open database/i }).click();

	// A save goes through the crypto host; the database's derivation must not hold it up.
	await seedExampleLogin(popup);
	const wrong = page.getByText(/Wrong master password or key file/i);
	await expect(wrong).toHaveCount(0);
	await expect(wrong).toBeVisible({ timeout: 120_000 });
});

test("decodes XML entities from a KeePass XML export (#79)", async ({ context, extensionId }) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await page.goto(`${optionsUrl(extensionId)}?screen=import`);

	await chooseProvider(page, /KeePass \(XML\)/, "keepass.xml");

	const importButton = page.getByRole("button", { name: /Import \d+ items?/i });
	await expect(importButton).toBeVisible();
	await importButton.click();
	await expect(page.getByRole("heading", { name: /Imported \d+ items?/i })).toBeVisible();

	// The fixture stores this password fully escaped. Reading it back from the vault is the only
	// place that proves the decode survived parse, mapping and write, rather than just the parser.
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await popup.getByLabel(/Search vault/i).fill("Amazon");
	await popup.getByText("Amazon").first().click();

	await popup.getByRole("button", { name: "Show password", exact: true }).click();
	await expect(popup.getByText(`P@ssw&rd<1>"2"'3'&4`)).toBeVisible({ timeout: 10_000 });
});

// KeePassXC passkeys. Both fixtures hold the same credential with a throwaway Ed25519 key, which
// is what KeePassXC actually writes: it prefers EdDSA whenever a site offers it, so an ES256
// fixture would exercise a case few users have.
//
// Fixture provenance, since it is not obvious: `keepassxc-cli import` writes an AES-KDF database,
// which our reader refuses by design, so keepass-passkeys.kdbx was produced by Bramble's own
// KDBX exporter (Argon2id) from the same attributes as the .xml. KeePassXC opens it, which is
// the cross-check that it is a real KDBX4.
const PASSKEY_LABEL = /webauthn\.io \(Passkey\)/;

/** Open the first imported passkey entry in the popup and return its detail view. */
async function openPasskeyEntry(
	context: import("@playwright/test").BrowserContext,
	extensionId: string,
) {
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await popup.getByLabel(/Search vault/i).fill("webauthn");
	// The row's badge keys off entry.passkeys, so seeing it means the credential is really stored.
	await expect(popup.getByRole("img", { name: /Holds a passkey/ })).toBeVisible();
	await popup.getByText(PASSKEY_LABEL).first().click();
	await expect(popup.getByRole("heading", { name: PASSKEY_LABEL })).toBeVisible();
	return popup;
}

for (const [label, file] of [
	["XML export", "keepass-passkeys.xml"],
	[".kdbx", "keepass-passkeys.kdbx"],
] as const) {
	test(`imports a KeePassXC passkey from a ${label}`, async ({ context, extensionId }) => {
		const page = await context.newPage();
		await createVault(page, extensionId);
		await page.goto(`${optionsUrl(extensionId)}?screen=import`);

		const provider = file.endsWith(".xml") ? /KeePass \(XML\)/ : /KeePass \(\.kdbx\)/;
		await chooseProvider(page, provider, file);
		if (!file.endsWith(".xml")) {
			await page
				.getByLabel(/password/i)
				.first()
				.fill(PASSWORD);
			await page.getByRole("button", { name: /Open database/i }).click();
		}

		// The preview counts passkeys generically, so this proves one was converted rather than
		// left as custom fields.
		await expect(page.getByText(/1 passkey/i)).toBeVisible({ timeout: 30_000 });
		await page.getByRole("button", { name: /Import \d+ items?/i }).click();
		await expect(page.getByRole("heading", { name: /Imported \d+ items?/i })).toBeVisible();

		const popup = await openPasskeyEntry(context, extensionId);
		// The raw attributes are gone: leaving them would keep a plaintext copy of the
		// private key in a custom field beside the credential that already holds it.
		await expect(popup.getByText(/KPEX_PASSKEY/)).toHaveCount(0);
	});
}

test("recognises the same passkey imported from the other container", async ({
	context,
	extensionId,
}) => {
	// De-duplication hashes the whole entry including its passkey, so this fails the moment the
	// XML and .kdbx paths stop producing identical bytes for one credential.
	const page = await context.newPage();
	await createVault(page, extensionId);

	await page.goto(`${optionsUrl(extensionId)}?screen=import`);
	await chooseProvider(page, /KeePass \(XML\)/, "keepass-passkeys.xml");
	await page.getByRole("button", { name: /Import \d+ items?/i }).click();
	await expect(page.getByRole("heading", { name: /Imported \d+ items?/i })).toBeVisible();

	await page.goto(`${optionsUrl(extensionId)}?screen=import`);
	await chooseProvider(page, /KeePass \(\.kdbx\)/, "keepass-passkeys.kdbx");
	await page
		.getByLabel(/password/i)
		.first()
		.fill(PASSWORD);
	await page.getByRole("button", { name: /Open database/i }).click();
	await expect(page.getByText(/already in your vault/i)).toBeVisible({ timeout: 30_000 });
});

test("imports a passkey from a database KeePassXC itself wrote", async ({
	context,
	extensionId,
}) => {
	// The fixtures above were written by Bramble's own KDBX exporter, so alone they cannot show
	// that we read a real KeePassXC file rather than one shaped the way we happen to write them.
	// This one is genuine KeePassXC 2.7.12 output: stock Argon2d benchmark settings (64 MiB, 106
	// rounds, which the pre-#78 ceiling rejected), a Recycle Bin copy that must be skipped, and an
	// Ed25519 passkey. See the README in the fixtures directory for why it is safe to commit.
	const page = await context.newPage();
	await createVault(page, extensionId);
	await page.goto(`${optionsUrl(extensionId)}?screen=import`);

	await chooseProvider(page, /KeePass \(\.kdbx\)/, "keepass-passkeys-real.kdbx");
	await page
		.getByLabel(/password/i)
		.first()
		.fill("qwerty");
	await page.getByRole("button", { name: /Open database/i }).click();

	// One entry, not two: the Recycle Bin holds a second copy that must not be imported.
	await expect(page.getByRole("button", { name: /Import 1 item/i })).toBeVisible({
		timeout: 30_000,
	});
	await expect(page.getByText(/1 passkey/i)).toBeVisible();
	await page.getByRole("button", { name: /Import 1 item/i }).click();
	await expect(page.getByRole("heading", { name: /Imported 1 item/i })).toBeVisible();

	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await popup.getByLabel(/Search vault/i).fill("webauthn");
	await popup
		.getByText(/webauthn\.io \(Passkey\)/)
		.first()
		.click();
	await expect(popup.getByRole("heading", { name: /webauthn\.io \(Passkey\)/ })).toBeVisible();
	await expect(popup.getByText(/KPEX_PASSKEY/)).toHaveCount(0);
});

// Attachments. A KeePass user's files are theirs as much as their passwords, so an import that
// left them behind would lose them without a word. The database is made by KeePassXC (see the
// fixture's note in core-rust/src/kdbx.rs): Passport holds scan.bin and note.txt, Deed holds
// copy.txt, which is note.txt's content stored once and shared.
const kdbxFixture = (name: string) =>
	path.join(dir, "../../packages/core-rust/tests/fixtures", name);
const ATTACH_PASSWORD = "attach-pass";

/** Open a .kdbx on the import screen, up to its preview. */
async function openDatabase(
	page: import("@playwright/test").Page,
	extensionId: string,
	file: string,
) {
	await page.goto(`${optionsUrl(extensionId)}?screen=import`);
	const card = page
		.locator("label")
		.filter({ hasText: /KeePass \(\.kdbx\)/ })
		.first();
	await card.locator('input[type="file"]').setInputFiles(kdbxFixture(file));
	await page
		.getByLabel(/password/i)
		.first()
		.fill(ATTACH_PASSWORD);
	await page.getByRole("button", { name: /Open database/i }).click();
}

test("imports a database's attachments onto the entries that hold them", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openDatabase(page, extensionId, "attachments.kdbx");
	await expect(page.getByText(/· 3 attachments$/)).toBeVisible({ timeout: 30_000 });
	await page.getByRole("button", { name: /Import 2 items/i }).click();
	await expect(page.getByText(/3 attachments came with them/i)).toBeVisible();

	const popup = await context.newPage();
	await popup.setViewportSize(POPOUT_SIZE);
	await popup.goto(`${popupUrl(extensionId)}?detached=1`);
	await expectUnlocked(popup);
	const scan = readFileSync(kdbxFixture("attachments-scan.bin"));
	const note = readFileSync(kdbxFixture("attachments-note.txt"));
	expect((await downloadAttachment(popup, "Passport", "scan.bin")).equals(scan)).toBe(true);
	expect((await downloadAttachment(popup, "Passport", "note.txt")).equals(note)).toBe(true);
	expect((await downloadAttachment(popup, "Deed", "copy.txt")).equals(note)).toBe(true);
});

// Another app's names may be ones an attach refuses, and a file may be past what a vault holds
// (MAX_ATTACHMENT_BYTES, 90 MiB): neither keeps the rest of the database out.
test("odd attachment names come in made safe, and one too large is left out, not the import", async ({
	context,
	extensionId,
}) => {
	const wasmDir = path.join(dir, "../../clients/extension/public/wasm");
	const wasm = await import(pathToFileURL(path.join(wasmDir, "vault_crypto.js")).href);
	wasm.initSync({ module: readFileSync(path.join(wasmDir, "vault_crypto_bg.wasm")) });
	const writer = new wasm.KdbxWriter(PASSWORD);
	const parts: Uint8Array[] = [writer.take()];
	const files: [string, Buffer][] = [
		["fine.txt", Buffer.from("hello")],
		[`Q3 report ${"x".repeat(300)}.pdf`, Buffer.from("%PDF-1.4 tiny")],
		["invoice\u202efdp.txt", Buffer.from("bidi")],
		["tab\there.txt", Buffer.from("tab")],
	];
	const binaries = files.map(([name, bytes]) => {
		const index = writer.begin_binary(bytes.length);
		writer.write_binary(bytes);
		parts.push(writer.take());
		return { name, index };
	});
	// Zeros one byte past the limit, which gzip packs small.
	const mb = new Uint8Array(1024 * 1024);
	binaries.push({ name: "huge.bin", index: writer.begin_binary(90 * mb.length + 1) });
	for (let i = 0; i < 90; i++) {
		writer.write_binary(mb);
		parts.push(writer.take());
	}
	writer.write_binary(new Uint8Array(1));
	parts.push(writer.take());
	parts.push(
		writer.finish([
			{
				strings: [
					{ key: "Title", value: "Files", protected: false },
					{ key: "Password", value: "pw", protected: true },
				],
				binaries,
			},
		]),
	);
	const file = path.join(mkdtempSync(path.join(tmpdir(), "bramble-kdbx-")), "names.kdbx");
	writeFileSync(file, Buffer.concat(parts));

	const page = await context.newPage();
	await createVault(page, extensionId);
	await page.goto(`${optionsUrl(extensionId)}?screen=import`);
	await chooseProvider(page, /KeePass \(\.kdbx\)/, file);
	await page
		.getByLabel(/password/i)
		.first()
		.fill(PASSWORD);
	await page.getByRole("button", { name: /Open database/i }).click();
	await expect(
		page.getByText("1 attachment in this file is over 90 MB, so it's left out."),
	).toBeVisible({ timeout: 30_000 });
	await expect(page.getByText(/· 4 attachments$/)).toBeVisible();
	await page.getByRole("button", { name: /Import 1 item/i }).click();
	await expect(page.getByText(/4 attachments came with them/i)).toBeVisible();

	const popup = await context.newPage();
	await popup.setViewportSize(POPOUT_SIZE);
	await popup.goto(`${popupUrl(extensionId)}?detached=1`);
	await expectUnlocked(popup);
	const named: [string, Buffer][] = [
		["fine.txt", files[0][1]],
		[`Q3 report ${"x".repeat(241)}.pdf`, files[1][1]],
		["invoicefdp.txt", files[2][1]],
		["tab here.txt", files[3][1]],
	];
	for (const [name, bytes] of named) {
		expect((await downloadAttachment(popup, "Files", name)).equals(bytes)).toBe(true);
	}
});

// A lock clears what an import unpacked (the desktop app and the phones sweep it), so a preview
// that outlived one would offer files that are gone. It starts over instead, and says why.
test("a lock drops a preview that holds attachments, and says why", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openDatabase(page, extensionId, "attachments.kdbx");
	await expect(page.getByText(/· 3 attachments$/)).toBeVisible({ timeout: 30_000 });

	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await lock(popup);
	await page.locator('input[type="password"]').first().fill(STRONG_PW);
	await page.getByRole("button", { name: "Unlock", exact: true }).click();

	await expect(page.getByText(/the attachments read from that file were cleared/i)).toBeVisible();
	await expect(page.getByRole("button", { name: /Import 2 items/i })).toHaveCount(0);
});

// Someone who imported before attachments came over gets them by importing the same database
// again: the entries are already here, so their files are added to them, once.
test("re-importing brings the attachments an earlier import lacked, and only once", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	// The same two entries, with no attachments: what an import used to leave.
	await openDatabase(page, extensionId, "attachments-base.kdbx");
	await page.getByRole("button", { name: /Import 2 items/i }).click();
	await expect(page.getByRole("heading", { name: /Imported 2 items/i })).toBeVisible();

	await openDatabase(page, extensionId, "attachments.kdbx");
	await expect(
		page.getByText(/3 attachments will be added to entries you already have/i),
	).toBeVisible({
		timeout: 30_000,
	});
	await page.getByRole("button", { name: /Add 3 attachments/i }).click();
	await expect(page.getByRole("heading", { name: /Added 3 attachments/i })).toBeVisible();

	const popup = await context.newPage();
	await popup.setViewportSize(POPOUT_SIZE);
	await popup.goto(`${popupUrl(extensionId)}?detached=1`);
	await expectUnlocked(popup);
	const scan = readFileSync(kdbxFixture("attachments-scan.bin"));
	expect((await downloadAttachment(popup, "Passport", "scan.bin")).equals(scan)).toBe(true);

	// A third time there is nothing left to bring.
	await openDatabase(page, extensionId, "attachments.kdbx");
	await expect(page.getByText(/already in your vault, so there is nothing to import/i)).toBeVisible(
		{
			timeout: 30_000,
		},
	);
});
