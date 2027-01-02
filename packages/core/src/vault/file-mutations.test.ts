import { describe, expect, it } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "../backup/archive";
import { liveFiles } from "../sync/vault-merge";
import { emptyEntries as empty, fileRecord, loginEntry as login } from "../test/vault-fixtures";
import {
	changeKey,
	harness as entryHarness,
	fileOpens,
	twoWindows,
	type VaultDisk,
} from "./entry-mutations.harness";
import {
	AttachmentEntryGoneError,
	createFileMutations,
	decodeFileMeta,
	encodeFileMeta,
	FILE_CHUNK_LEN,
	type FileSealer,
	type FileSource,
	importedFileName,
	overAttachmentLimit,
	plaintextSize,
	type ScrubOutcome,
	sealAttachment,
} from "./file-mutations";

const te = new TextEncoder();
const _td = new TextDecoder();

const bytes = (s: string): FileSource => ({ kind: "bytes", bytes: te.encode(s) });

/** Deterministic stand-in for the platform sealer: hashes by content so distinct files get
 * distinct addresses, and keeps metadata in a lookup rather than really encrypting it. */
function fakeSealer(outcome: ScrubOutcome | null = null) {
	const meta = new Map<string, { name: string; mime: string; plaintextSize: number }>();
	const asked: ({ scrub?: boolean } | undefined)[] = [];
	let seq = 0;
	const hashFor = (n: number) => n.toString(16).padStart(64, "0");
	const sealer: FileSealer & { asked: typeof asked } = {
		asked,
		seal: async (source, m, opts) => {
			asked.push(opts);
			const hash = hashFor(++seq);
			const size = source.kind === "bytes" ? source.bytes.length + 16 : 16;
			meta.set(hash, { ...m, plaintextSize: size - 16 });
			return {
				file: {
					hash,
					size,
					wrappedFek: `wf-${seq}`,
					fekIv: `fi-${seq}`,
					noncePrefix: `np-${seq}`,
					metaBlob: `mb-${seq}`,
					metaIv: `mi-${seq}`,
				},
				scrub: opts?.scrub ? outcome : null,
			};
		},
		resealMeta: async (record, m) => {
			const prev = meta.get(record.hash);
			meta.set(record.hash, { ...m, plaintextSize: prev?.plaintextSize ?? 0 });
			return { metaBlob: `mb2-${m.name}`, metaIv: "mi2" };
		},
		describe: async (record) => {
			const found = meta.get(record.hash);
			if (!found) throw new Error(`no metadata for ${record.hash}`);
			return found;
		},
	};
	return sealer;
}

function harness(now: () => number = () => 1000, outcome: ScrubOutcome | null = null) {
	const { mutations: entries, clock, writes } = entryHarness(now);
	const sealer = fakeSealer(outcome);
	const files = createFileMutations({
		sealer,
		persist: entries.persist,
		clock: async () => clock,
	});
	return { entries, files, writes, sealer };
}

/** What actually reached the disk, so nothing here can pass on in-memory state alone. */
async function onDisk(h: ReturnType<typeof harness>) {
	const payload = await h.entries.readEntriesPayload();
	return {
		files: payload.files ?? [],
		tombstones: payload.fileTombstones ?? [],
		cascades: payload.fileCascades ?? [],
		shown: liveFiles(payload),
	};
}

describe("createFileMutations: scrubbing", () => {
	it("attach passes scrub to the sealer and returns its outcome", async () => {
		const h = harness(undefined, "kept-signed");
		const { scrub } = await h.files.attach(empty(), {
			source: bytes("contract"),
			name: "contract.pdf",
			mime: "application/pdf",
			scrub: true,
		});
		expect(h.sealer.asked).toEqual([{ scrub: true }]);
		expect(scrub).toBe("kept-signed");
	});

	it("the outcome never reaches the record", async () => {
		const h = harness(undefined, "scrubbed");
		const { entries } = await h.files.attach(empty(), {
			source: bytes("photo"),
			name: "photo.jpg",
			mime: "image/jpeg",
			scrub: true,
		});
		const [record] = entries.manifest?.files ?? [];
		expect(Object.keys(record ?? {}).sort()).toEqual(
			[
				"fekIv",
				"hash",
				"hlc",
				"id",
				"metaBlob",
				"metaIv",
				"noncePrefix",
				"size",
				"wrappedFek",
			].sort(),
		);
		expect((await onDisk(h)).files[0]).not.toHaveProperty("scrub");
	});

	// Imports reach the sealer only through sealAttachment, with no scrub field to set.
	it("sealAttachment without scrub never asks the sealer to scrub", async () => {
		const sealer = fakeSealer("scrubbed");
		const result = await sealAttachment(sealer, {
			source: bytes("a"),
			name: "a.txt",
			mime: "text/plain",
		});
		await sealAttachment(sealer, { source: bytes("b"), name: "b.txt", mime: "text/plain" });
		expect(sealer.asked.every((o) => !o?.scrub)).toBe(true);
		expect(result.scrub).toBeNull();
	});
});

describe("createFileMutations: attach", () => {
	// A sync can take the entry while its page is open; a file attached to it would show nowhere.
	it("refuses an entry the vault no longer holds, and writes nothing", async () => {
		const h = harness();
		const state = await h.entries.add(empty(), login("airline"));
		const before = h.writes();
		await expect(
			h.files.attach(state, {
				source: bytes("passport"),
				name: "passport.pdf",
				mime: "application/pdf",
				entryId: "gone",
			}),
		).rejects.toThrow(/no longer in the vault/);
		expect(h.writes()).toBe(before);
	});

	it("stamps a record, writes it, and links it to an entry", async () => {
		const h = harness();
		const withEntry = await h.entries.add(empty(), login("airline"));
		const entryId = withEntry.entries[0]?.id as string;
		const next = (
			await h.files.attach(withEntry, {
				source: bytes("passport"),
				name: "passport.pdf",
				mime: "application/pdf",
				entryId,
			})
		).entries;

		const record = next.manifest?.files?.[0];
		expect(record?.entryId).toBe(entryId);
		expect(record?.hash).toMatch(/^[0-9a-f]{64}$/);
		expect(record?.size).toBe(24);
		expect(record?.hlc.node).toBe("device-a");
		expect((await onDisk(h)).files).toEqual(next.manifest?.files);
	});

	it("omits entryId for a standalone Files item", async () => {
		const h = harness();
		const next = (
			await h.files.attach(empty(), {
				source: bytes("deed"),
				name: "house-deed.pdf",
				mime: "application/pdf",
			})
		).entries;
		expect(next.manifest?.files?.[0]).not.toHaveProperty("entryId");
	});

	it("leaves entries and settings untouched", async () => {
		const h = harness();
		const start = await h.entries.add(empty(), login("a"));
		const withSetting = await h.entries.setSetting(start, "pref.theme", "dark");
		const next = (
			await h.files.attach(withSetting, {
				source: bytes("x"),
				name: "x.txt",
				mime: "text/plain",
			})
		).entries;
		const payload = await h.entries.readEntriesPayload();
		expect(payload.entries).toHaveLength(1);
		expect(payload.settings?.["pref.theme"]?.value).toBe("dark");
		expect(next.entries).toHaveLength(1);
	});

	it("accumulates several attachments", async () => {
		const h = harness();
		let state = empty();
		for (const name of ["a.pdf", "b.pdf", "c.pdf"]) {
			state = (await h.files.attach(state, { source: bytes(name), name, mime: "application/pdf" }))
				.entries;
		}
		expect((await onDisk(h)).files).toHaveLength(3);
		// Distinct content gets distinct addresses: no dedup, by design.
		expect(new Set(state.manifest?.files?.map((f) => f.hash)).size).toBe(3);
	});

	it("rejects an empty, overlong, control-character or bidi-override name", async () => {
		const h = harness();
		const bad = [
			"",
			"   ",
			"a".repeat(256),
			"re\u0000port.pdf",
			"in\nvoice.pdf",
			"ab\u202epdf.exe",
		];
		for (const name of bad) {
			await expect(
				h.files.attach(empty(), { source: bytes("x"), name, mime: "text/plain" }),
			).rejects.toThrow();
		}
		expect(h.writes()).toBe(0);
	});
});

describe("createFileMutations: detach and rename", () => {
	it("detach drops the record and keeps a stamped tombstone", async () => {
		const h = harness();
		const attached = (
			await h.files.attach(empty(), {
				source: bytes("x"),
				name: "x.pdf",
				mime: "application/pdf",
			})
		).entries;
		const fileId = attached.manifest?.files?.[0]?.id as string;
		const next = await h.files.detach(attached, fileId);

		expect(next.manifest?.files ?? []).toEqual([]);
		const disk = await onDisk(h);
		expect(disk.files).toEqual([]);
		// The graveyard is what stops a stale peer re-adding it on the next gossip round.
		expect(disk.tombstones.map((t) => t.id)).toEqual([fileId]);
	});

	it("detaching an unknown id does not rewrite the vault", async () => {
		const h = harness();
		const attached = (
			await h.files.attach(empty(), {
				source: bytes("x"),
				name: "x.pdf",
				mime: "application/pdf",
			})
		).entries;
		const before = h.writes();
		expect(await h.files.detach(attached, "nope")).toBe(attached);
		expect(h.writes()).toBe(before);
	});

	it("rename reseals the metadata and restamps, without moving bytes", async () => {
		const h = harness(() => 2000);
		const attached = (
			await h.files.attach(empty(), {
				source: bytes("x"),
				name: "old.pdf",
				mime: "application/pdf",
			})
		).entries;
		const before = attached.manifest?.files?.[0];
		const next = await h.files.rename(attached, before?.id as string, "new.pdf");
		const after = next.manifest?.files?.[0];

		expect(after?.hash).toBe(before?.hash); // same blob
		expect(after?.size).toBe(before?.size);
		expect(after?.metaBlob).not.toBe(before?.metaBlob); // resealed
		expect(after?.hlc.counter).toBeGreaterThan(before?.hlc.counter as number);
	});

	// A no-op rename must not rewrite: every write re-encrypts every entry in the vault.
	it("renaming to the same name does not rewrite the vault", async () => {
		const h = harness();
		const attached = (
			await h.files.attach(empty(), {
				source: bytes("x"),
				name: "same.pdf",
				mime: "application/pdf",
			})
		).entries;
		const before = h.writes();
		const result = await h.files.rename(
			attached,
			attached.manifest?.files?.[0]?.id as string,
			"same.pdf",
		);
		expect(result).toBe(attached);
		expect(h.writes()).toBe(before);
	});

	it("renaming an unknown id is a no-op", async () => {
		const h = harness();
		const state = (
			await h.files.attach(empty(), {
				source: bytes("x"),
				name: "x.pdf",
				mime: "application/pdf",
			})
		).entries;
		expect(await h.files.rename(state, "nope", "y.pdf")).toBe(state);
	});
});

describe("deleting an entry takes its attachments", () => {
	it("marks the deleted entry's files, hides them, and spares everything else", async () => {
		const h = harness();
		let state = await h.entries.add(empty(), login("airline"));
		state = await h.entries.add(state, login("bank"));
		const [airline, bank] = state.entries.map((e) => e.id) as [string, string];

		state = (
			await h.files.attach(state, {
				source: bytes("boarding"),
				name: "boarding.pdf",
				mime: "application/pdf",
				entryId: airline,
			})
		).entries;
		state = (
			await h.files.attach(state, {
				source: bytes("statement"),
				name: "statement.pdf",
				mime: "application/pdf",
				entryId: bank,
			})
		).entries;
		state = (
			await h.files.attach(state, {
				source: bytes("deed"),
				name: "deed.pdf",
				mime: "application/pdf",
			})
		).entries;
		const doomedFile = state.manifest?.files?.find((f) => f.entryId === airline)?.id;

		const after = await h.entries.remove(state, airline);
		const disk = await onDisk(h);
		expect(disk.cascades.map((t) => t.id)).toEqual([doomedFile]);
		expect(disk.tombstones).toEqual([]);
		// The record stays, for an entry kept from a delete conflict; only the others show.
		expect(disk.files.map((f) => f.entryId)).toEqual([airline, bank, undefined]);
		expect(disk.shown.map((f) => f.entryId)).toEqual([bank, undefined]);
		expect(after.entries.map((e) => e.id)).toEqual([bank]);
	});

	it("leaves the manifest alone when the deleted entry had no attachments", async () => {
		const h = harness();
		let state = await h.entries.add(empty(), login("a"));
		state = (
			await h.files.attach(state, {
				source: bytes("deed"),
				name: "deed.pdf",
				mime: "application/pdf",
			})
		).entries;
		const manifestBefore = state.manifest;
		const after = await h.entries.remove(state, state.entries[0]?.id as string);
		expect(after.manifest).toEqual(manifestBefore);
		expect((await onDisk(h)).cascades).toEqual([]);
	});

	it("a vault with no files is unaffected by a delete", async () => {
		const h = harness();
		const state = await h.entries.add(empty(), login("a"));
		const after = await h.entries.remove(state, state.entries[0]?.id as string);
		expect(after.manifest).toBeUndefined();
		const payload = await h.entries.readEntriesPayload();
		expect(payload).not.toHaveProperty("files");
		expect(payload).not.toHaveProperty("fileTombstones");
		expect(payload).not.toHaveProperty("fileCascades");
	});
});

describe("createFileMutations: the attachment size limit", () => {
	// Refused before anything is sealed: an attachment no backup could carry would be listed
	// forever and left out of every one.
	it("refuses a file over the limit, before sealing or writing anything", async () => {
		const { AttachmentTooLargeError } = await import("./file-mutations");
		const { MAX_ATTACHMENT_BYTES } = await import("../backup/archive");
		const h = harness();
		const big = { size: MAX_ATTACHMENT_BYTES + 1 } as Blob;
		await expect(
			h.files.attach(empty(), {
				source: { kind: "blob", blob: big },
				name: "huge.mov",
				mime: "video/quicktime",
			}),
		).rejects.toBeInstanceOf(AttachmentTooLargeError);
		expect(h.writes()).toBe(0);
	});

	it("refuses a desktop grant over the limit by the size the shell read", async () => {
		const { AttachmentTooLargeError } = await import("./file-mutations");
		const { MAX_ATTACHMENT_BYTES } = await import("../backup/archive");
		const h = harness();
		await expect(
			h.files.attach(empty(), {
				source: { kind: "granted", token: "g", size: MAX_ATTACHMENT_BYTES + 1 },
				name: "huge.mov",
				mime: "video/quicktime",
			}),
		).rejects.toBeInstanceOf(AttachmentTooLargeError);
		expect(h.writes()).toBe(0);
	});

	it("accepts a file exactly at the limit", async () => {
		const { MAX_ATTACHMENT_BYTES } = await import("../backup/archive");
		const h = harness();
		const edge = { size: MAX_ATTACHMENT_BYTES } as Blob;
		const next = (
			await h.files.attach(empty(), {
				source: { kind: "blob", blob: edge },
				name: "edge.bin",
				mime: "application/octet-stream",
			})
		).entries;
		expect(next.manifest?.files).toHaveLength(1);
	});
});

describe("file metadata", () => {
	it("round-trips name and type, and nothing else", () => {
		const meta = { name: "passport.pdf", mime: "application/pdf" };
		expect(decodeFileMeta(encodeFileMeta({ ...meta, extra: 1 } as typeof meta))).toEqual(meta);
		expect(JSON.parse(encodeFileMeta(meta))).toEqual(meta);
	});

	it("refuses metadata that is not what it writes", () => {
		expect(() => decodeFileMeta(JSON.stringify({ name: "x" }))).toThrow(/malformed/);
		expect(() => decodeFileMeta(JSON.stringify({ name: 1, mime: "a/b" }))).toThrow(/malformed/);
	});

	// Another device or an import sealed this name, so validateName never saw it.
	it("shows a name as the type it is, whatever was sealed into it", () => {
		const name = (sealed: string) =>
			decodeFileMeta(encodeFileMeta({ name: sealed, mime: "application/pdf" })).name;
		expect(name("Invoice 2026\u202Efdp.exe")).toBe("Invoice 2026fdp.exe");
		expect(name("a\u2067b\u2069\u200F.exe")).toBe("ab.exe");
		expect(name("report\n.pdf\u0085")).toBe("report .pdf");
		// Joiners stay: scripts and emoji need them.
		expect(name("می\u200Cخواهم.txt")).toBe("می\u200Cخواهم.txt");
		expect(name("x".repeat(300))).toHaveLength(255);
		expect(name(`${"x".repeat(254)}😀`)).toHaveLength(254);
	});
});

describe("plaintextSize", () => {
	it("takes one tag per chunk off, at every boundary", () => {
		const tag = 16;
		for (const plain of [
			0,
			1,
			FILE_CHUNK_LEN - 1,
			FILE_CHUNK_LEN,
			FILE_CHUNK_LEN + 1,
			3 * FILE_CHUNK_LEN,
		]) {
			const chunks = Math.max(1, Math.ceil(plain / FILE_CHUNK_LEN));
			expect(plaintextSize(plain + chunks * tag)).toBe(plain);
		}
	});
});

// A KeePass import brings files with its entries. One write for all of it, so the import lands
// whole or not at all, and a re-import can hang files on entries the vault already has.
describe("importing entries with their files", () => {
	it("writes the entries and their files in one write, onto new and existing entries", async () => {
		const h = harness();
		const start = await h.entries.add(empty(), login("already here"));
		const existingId = start.entries[0]?.id as string;
		const sealer = fakeSealer();
		const forNew = (
			await sealAttachment(sealer, {
				source: bytes("scan"),
				name: "scan.pdf",
				mime: "x/y",
			})
		).file;
		const forOld = (
			await sealAttachment(sealer, {
				source: bytes("note"),
				name: "note.txt",
				mime: "x/y",
			})
		).file;
		const writes = h.writes();

		const next = await h.entries.importMany(
			start,
			[login("new one")],
			[
				{ sealed: forNew, item: 0 },
				{ sealed: forOld, entryId: existingId },
			],
		);

		expect(h.writes()).toBe(writes + 1);
		const added = next.entries.find((e) => e.name === "new one")?.id;
		expect(next.manifest?.files?.map((f) => f.entryId)).toEqual([added, existingId]);
		expect((await onDisk(h)).files.map((f) => f.hash)).toEqual([forNew.hash, forOld.hash]);
	});

	it("refuses a batch with a file that has nowhere to go, and writes nothing", async () => {
		const h = harness();
		const { file: sealed } = await sealAttachment(fakeSealer(), {
			source: bytes("x"),
			name: "x.pdf",
			mime: "x/y",
		});
		await expect(
			h.entries.importMany(empty(), [login("x")], [{ sealed, entryId: "not-in-the-vault" }]),
		).rejects.toBeInstanceOf(AttachmentEntryGoneError);
		expect(h.writes()).toBe(0);
	});
});

// Rotate secret and Pair again wrap each attachment's key again under the vault's new key. One
// sealed, or read, before that is still under the old one when its save gets its turn.
describe("attachments and a change of the vault's key", () => {
	/** A window's attachments, each record naming the vault key its own key is wrapped under. */
	function filesOf(w: ReturnType<typeof twoWindows>["first"], disk: VaultDisk) {
		const sealer = fakeSealer();
		const opened = (f: { wrappedFek: string }) => {
			if (!fileOpens(disk)(f)) throw new Error("wrong key");
		};
		const during: { save: (() => Promise<void>) | null } = { save: null };
		const beforeSave = async () => {
			const run = during.save;
			during.save = null;
			await run?.();
		};
		const files = createFileMutations({
			sealer: {
				seal: async (...args) => {
					const { file, scrub } = await sealer.seal(...args);
					const sealed = { ...file, wrappedFek: `${disk.key}:${file.wrappedFek}` };
					await beforeSave();
					return { file: sealed, scrub };
				},
				resealMeta: async (record, meta) => {
					opened(record);
					const resealed = await sealer.resealMeta(record, meta);
					await beforeSave();
					return resealed;
				},
				describe: async (record) => {
					opened(record);
					return record.id === "f1" ? { name: "old.pdf", mime: "x/y" } : sealer.describe(record);
				},
			},
			persist: w.mutations.persist,
			clock: async () => w.clock,
		});
		return { files, during, sealer };
	}

	/** Two windows on a vault with an attachment, and what the second read before the change. */
	async function vault() {
		const { first, second, disk } = twoWindows();
		const { entries } = await first.mutations.add(await first.load(), login("Mail"));
		const entryId = entries[0]?.id as string;
		await first.mutations.writeEntriesBlob({
			...(await first.mutations.readEntriesPayload()),
			files: [fileRecord({ id: "f1", entryId, wrappedFek: "ct:f1" })],
		});
		return {
			second,
			disk,
			entryId,
			held: await second.load(),
			...filesOf(second, disk),
			stored: async () => (await second.mutations.readEntriesPayload()).files ?? [],
		};
	}
	const pdf = { source: bytes("scan"), name: "scan.pdf", mime: "x/y" };

	it("doesn't save a file sealed before it, which the new key would never open", async () => {
		const v = await vault();
		v.during.save = () => changeKey(v.disk);
		await expect(v.files.attach(v.held, { ...pdf, entryId: v.entryId })).rejects.toThrow("busy");
		expect((await v.stored()).map((f) => f.id)).toEqual(["f1"]);

		// Attached again, it is sealed under the key there is now.
		await v.files.attach(v.held, { ...pdf, entryId: v.entryId });
		expect(await v.stored()).toHaveLength(2);
		expect((await v.stored()).every(fileOpens(v.disk))).toBe(true);
	});

	it("saves one sealed after it, from a copy read before", async () => {
		const v = await vault();
		await changeKey(v.disk);
		const { entries } = await v.files.attach(v.held, { ...pdf, entryId: v.entryId });
		expect(await v.stored()).toHaveLength(2);
		expect((await v.stored()).every(fileOpens(v.disk))).toBe(true);
		expect(entries.manifest?.files).toEqual(await v.stored());
	});

	it("keeps a renamed file opening", async () => {
		const v = await vault();
		v.during.save = () => changeKey(v.disk);
		await v.files.rename(v.held, "f1", "new.pdf");
		const [file] = await v.stored();
		expect(file?.metaBlob).toBe("mb2-new.pdf");
		expect(fileOpens(v.disk)(file!)).toBe(true);
	});

	it("keeps the others opening when one is removed", async () => {
		const v = await vault();
		const { entries: held } = await v.files.attach(v.held, { ...pdf, entryId: v.entryId });
		await changeKey(v.disk);
		await v.files.detach(held, "f1");
		expect(await v.stored()).toHaveLength(1);
		expect((await v.stored()).every(fileOpens(v.disk))).toBe(true);
	});

	it("refuses an import whose files were sealed before it, whole", async () => {
		const v = await vault();
		const { file } = await sealAttachment(v.sealer, pdf);
		const sealed = { ...file, wrappedFek: `ct:${file.wrappedFek}` };
		await changeKey(v.disk);
		await expect(
			v.second.mutations.importMany(v.held, [login("new")], [{ sealed, item: 0 }]),
		).rejects.toThrow("busy");
		const now = await v.second.load();
		expect(now.entries.map((e) => e.name)).toEqual(["Mail"]);
		expect(now.manifest?.files?.map((f) => f.id)).toEqual(["f1"]);
	});
});

describe("an imported file's name and size", () => {
	// An export's names are another app's: one an attach would refuse is made one it takes, so a
	// single odd name can't keep the rest of the file out.
	const seals = async (name: string) =>
		(await sealAttachment(fakeSealer(), { source: bytes("x"), name, mime: "x/y" })).file;

	it("keeps a name an attach takes as it is", () => {
		expect(importedFileName("Passport scan.pdf")).toBe("Passport scan.pdf");
		expect(importedFileName("  padded.txt ")).toBe("padded.txt");
	});

	it("shortens a long name to the limit, keeping its extension", async () => {
		const name = importedFileName(`Q3 report ${"x".repeat(300)}.pdf`);
		expect(name).toHaveLength(255);
		expect(name).toBe(`Q3 report ${"x".repeat(241)}.pdf`);
		await expect(seals(name)).resolves.toBeDefined();
	});

	it("shortens a long name with no extension from its end", () => {
		expect(importedFileName("y".repeat(300))).toBe("y".repeat(255));
	});

	it("never splits a character when it shortens", () => {
		const name = importedFileName(`${"a".repeat(249)}${"😀".repeat(10)}.jpeg`);
		expect(name.length).toBeLessThanOrEqual(255);
		expect(name.endsWith(".jpeg")).toBe(true);
		expect(name).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
	});

	it("drops bidi and invisible characters, and makes controls spaces", async () => {
		expect(importedFileName("invoice\u202efdp.exe")).toBe("invoicefdp.exe");
		expect(importedFileName("tab\there.txt")).toBe("tab here.txt");
		expect(importedFileName("two\nlines.txt")).toBe("two lines.txt");
		await expect(seals(importedFileName("a\u2066b\u0000c.txt"))).resolves.toBeDefined();
	});

	it("names a file whose name was nothing but those", () => {
		expect(importedFileName("")).toBe("attachment");
		expect(importedFileName("\u202e\u0001 ")).toBe("attachment");
	});

	it("is over the limit by the source's own size, else the one declared", () => {
		const blob = (size: number): FileSource => ({ kind: "blob", blob: { size } as Blob });
		expect(overAttachmentLimit(blob(MAX_ATTACHMENT_BYTES))).toBe(false);
		expect(overAttachmentLimit(blob(MAX_ATTACHMENT_BYTES + 1))).toBe(true);
		// The bytes held win over what the file claimed.
		expect(overAttachmentLimit(blob(1), MAX_ATTACHMENT_BYTES + 1)).toBe(false);
		const staged: FileSource = { kind: "staged", key: "k" };
		expect(overAttachmentLimit(staged, MAX_ATTACHMENT_BYTES + 1)).toBe(true);
		expect(overAttachmentLimit(staged)).toBe(false);
	});
});
