/** @vitest-environment happy-dom */
// Two windows of one app on one vault, one of them changing its key. The key loaded is the app's, so
// it changes under both at once, while the other still holds what it read under the old one.

import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type UnwrapPasswordSlotInput, VAULT_OPEN_FAILED } from "../adapters/crypto";
import { type BackupTargetConfig, backupTargetsKeyFor, sealedSecrets } from "../backup/config";
import type { Platform } from "../context/PlatformContext";
import type { EntriesPayload } from "../sync";
import { encodePairingCode } from "../sync/enrollment";
import { groupFingerprint } from "../sync/former-groups";
import { fakeVaultCrypto } from "../test/fake-vault-crypto";
import { fileRecord } from "../test/vault-fixtures";
import { mountVault } from "../test/vault-harness";
import { bytesToBase64 } from "../util/bytes";
import { buildVaultBytes, wrapPasswordSlot, wrapRecoverySlot } from "../vault/build-vault";
import { createEntriesBlobStore } from "../vault/entries-blob";
import { normalizeRecoveryCode } from "../vault/recovery-code";
import { UNLOCK_RP_ID } from "../vault/reserved-rp";
import { upsertPasswordSlot, upsertRecoverySlot } from "../vault/slot-policy";
import { browserBackend, setWebauthnBackend, setWebauthnRpId } from "../vault/webauthn-ceremony";
import {
	decodeVaultBlob,
	encodeVaultBlob,
	findPasswordSlot,
	findWebauthnSlots,
	type VaultBlob,
	verifierPrefix,
} from "../vault-format";
import type { EntryData, VaultActions } from "./useVault";

afterEach(() => {
	cleanup();
	setWebauthnBackend(browserBackend);
	setWebauthnRpId(undefined);
});

const PW = "the password";
const NEW_PW = "a new password";
const ROTATED_PW = "the password after rotating";
const OLD_GROUP = "b2xkLWdyb3Vw";
const NEW_GROUP = "bmV3LWdyb3Vw";
const note = (name: string): EntryData => ({ type: "note", name });
const PHOTO = {
	source: { kind: "bytes" as const, bytes: new Uint8Array(1) },
	name: "photo.jpg",
	mime: "image/jpeg",
	entryId: "mail",
};

const DAV = { provider: "webdav" as const, serverUrl: "https://dav.example" };

/** Holds one call until let go, and says when it is waiting. */
function gate() {
	let reached = () => {};
	let open = () => {};
	const waiting = new Promise<void>((resolve) => {
		reached = resolve;
	});
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return {
		waiting,
		open,
		pass: async () => {
			reached();
			await opened;
		},
	};
}

/** A vault with a conflict and an attachment, in a sync group, open in two windows. */
async function twoWindows() {
	const crypto = fakeVaultCrypto();
	// The group's vault, whose key another device changed: what Pair again brings.
	await crypto.generateVek();
	let theirs = await buildVaultBytes(crypto, [await wrapPasswordSlot(crypto, PW)], {
		entries: [],
		tombstones: [],
	});

	const meta = new Map<string, unknown>();
	let file: Uint8Array | null = null;
	let saved: Uint8Array | null = null;
	let quarantine: string | null = null;
	const storage = {
		getMeta: async (k: string) => meta.get(k),
		setMeta: async (k: string, v: unknown) => void meta.set(k, structuredClone(v)),
		removeMeta: async (k: string) => void meta.delete(k),
		hasVaultHandle: async () => file !== null,
		readVaultBlob: async () => file!,
		writeVaultBlob: async (bytes: Uint8Array) => {
			saved = file;
			file = bytes;
		},
		readVaultBackup: async () => saved,
		restoreVaultFromBackup: async () => {
			if (!saved) return false;
			file = saved;
			return true;
		},
		readQuarantine: async () => quarantine,
		writeQuarantine: async (json: string) => {
			quarantine = json;
		},
	};
	const listeners = new Set<(e: unknown) => void>();
	const shell = {
		resetSyncState: async () => {},
		setActiveVault: async () => {},
		getActiveVault: async () => null,
		onSyncStatus: () => () => {},
		flushPendingCornerCapture: async () => false,
		stopSyncSpike: async () => {},
		syncNow: async () => {},
		syncDevicePublicKey: async () => "cHVi",
		onSyncEvent: (cb: (e: unknown) => void) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		startEnrollJoin: async () => {
			queueMicrotask(() => {
				for (const cb of [...listeners])
					cb({
						kind: "joined",
						vaultBlobB64: bytesToBase64(theirs),
						roster: { devices: [], revoked: [] },
					});
			});
		},
	};

	/** A window: its own memory, and what happens right before it opens entries, wraps a slot, seals a
	 * payload, hears what this device is called, stops syncing, checks what a slot opens or lets go of
	 * the group it left, or right after it wraps a slot, writes the vault or seals a file. */
	const open = () => {
		const hold: {
			[at in
				| "entries"
				| "wrap"
				| "wrapped"
				| "payload"
				| "name"
				| "stop"
				| "check"
				| "written"
				| "letGo"
				| "file"]?: () => Promise<void>;
		} = {};
		const once = async (at: keyof typeof hold) => {
			const run = hold[at];
			delete hold[at];
			await run?.();
		};
		let changedElsewhere = () => {};
		const platform = {
			target: "chromium",
			storage: {
				...storage,
				removeMeta: async (k: string) => {
					if (k.startsWith("sync.held")) await once("letGo");
					await storage.removeMeta(k);
				},
				writeVaultBlob: async (bytes: Uint8Array) => {
					await storage.writeVaultBlob(bytes);
					await once("written");
				},
			},
			shell: {
				...shell,
				deviceLabel: async () => {
					await once("name");
					return "Chrome on Mac";
				},
				stopSyncSpike: () => once("stop"),
			},
			crypto: {
				...crypto,
				onExternalChange: (cb: () => void) => {
					changedElsewhere = cb;
					return () => {};
				},
				decryptEntries: async (ps: Parameters<typeof crypto.decryptEntries>[0]) => {
					await once("entries");
					return crypto.decryptEntries(ps);
				},
				wrapVekPassword: async (input: Parameters<typeof crypto.wrapVekPassword>[0]) => {
					await once("wrap");
					const slot = await crypto.wrapVekPassword(input);
					await once("wrapped");
					return slot;
				},
				wrapVekWebauthn: async (input: Parameters<typeof crypto.wrapVekWebauthn>[0]) => {
					await once("wrap");
					const slot = await crypto.wrapVekWebauthn(input);
					await once("wrapped");
					return slot;
				},
				openPortableVault: async (
					input: Parameters<NonNullable<typeof crypto.openPortableVault>>[0],
				) => {
					await once("check");
					return crypto.openPortableVault!(input);
				},
				encryptWithVek: async (plaintext: string) => {
					await once("payload");
					return crypto.encryptWithVek(plaintext);
				},
			},
			files: {
				forVault: () => ({
					blobs: { has: async () => true },
					sealer: {
						...crypto.sealer,
						seal: async (...args: Parameters<typeof crypto.sealer.seal>) => {
							const sealed = await crypto.sealer.seal(...args);
							await once("file");
							return sealed;
						},
					},
				}),
			},
			autofill: { clearIndex: async () => {}, setIndex: async () => {} },
			clipboard: {},
		} as unknown as Platform;
		return { ...mountVault(platform), hold, reload: () => changedElsewhere() };
	};

	const first = open();
	await waitFor(() => expect(first.state().ready).toBe(true));
	let code = "";
	await act(async () => {
		code = (await first.actions().createVault(PW)).recoveryCode;
	});
	const groupKey = `sync.group:${first.registry().activeId!}`;
	meta.set(groupKey, { groupKey: OLD_GROUP, roster: { devices: [], revoked: [] } });

	const store = createEntriesBlobStore({
		crypto,
		storage,
		readDecodedBlob: async () => ({ blob: decodeVaultBlob(file!) }),
	});
	const at = (wall: number, node: string) => ({ wall, counter: 0, node });
	const version = async (entry: string, name: string, node: string) => ({
		id: entry,
		...(await crypto.encryptEntry(JSON.stringify(note(name)))),
		hlc: at(1, node),
		vv: { [node]: at(1, node) },
	});
	const scan = await crypto.sealer.seal(
		{ kind: "bytes", bytes: new Uint8Array(1) },
		{ name: "scan.pdf", mime: "application/pdf" },
	);
	await store.writeEntriesBlob({
		entries: [await version("bank", "Bank", "x"), await version("mail", "Mail", "x")],
		conflicts: [await version("bank", "Bank, elsewhere", "w")],
		tombstones: [],
		files: [fileRecord({ id: "scan", entryId: "mail", ...scan.file })],
	});
	const second = open();
	await act(async () => first.reload());
	for (const w of [first, second])
		await waitFor(() => expect(w.state().entries.map((e) => e.name)).toEqual(["Bank", "Mail"]));

	const backups = backupTargetsKeyFor(first.registry().activeId!);
	return {
		first,
		second,
		crypto,
		/** Add a backup target whose login is sealed under the key loaded now. */
		addBackup: async () => {
			const login = sealedSecrets({ username: "me", password: "app password" }, DAV);
			meta.set(backups, [
				{
					id: "nas",
					providerId: "custom",
					...DAV,
					frequency: "daily",
					keep: 30,
					creds: await crypto.encryptWithVek(login),
				} satisfies BackupTargetConfig,
			]);
		},
		/** Whether the key loaded now opens that login. */
		backupOpens: async () => {
			const [target] = meta.get(backups) as BackupTargetConfig[];
			const { iv, ciphertext } = target!.creds as { iv: string; ciphertext: string };
			return crypto.decryptWithVek(iv, ciphertext).then(
				(login) => login.includes("app password"),
				() => false,
			);
		},
		/** Storage that refuses to write the backup targets. */
		refuseBackupWrites: () => {
			const set = meta.set.bind(meta);
			meta.set = (k, v) => {
				if (k === backups) throw new Error("storage is full");
				return set(k, v);
			};
		},
		/** Its emergency code. */
		code,
		/** The file and its saved copy, as they are now. */
		onDisk: () => ({ file, saved }),
		leaveGroup: () => void meta.delete(groupKey),
		inGroup: () => meta.has(groupKey),
		/** The group goes on with the vault as this device has it now: what Pair again brings later. */
		groupKeepsThis: () => {
			theirs = file!;
		},
		/** This device as one that kept `before`, and its group, while the group's vault is the one here. */
		leftBehindWith: (before: Uint8Array) => {
			theirs = file!;
			file = before;
			saved = null;
			meta.set(groupKey, { groupKey: OLD_GROUP, roster: { devices: [], revoked: [] } });
		},
		/** How many security keys the file has. */
		keysInFile: () => findWebauthnSlots(decodeVaultBlob(file!)).length,
		/** What a lock and an unlock in some other window do to the key: the file's own is loaded. */
		unlockElsewhere: async () => {
			const slot = findPasswordSlot(decodeVaultBlob(file!))!;
			const slotIdB64 = bytesToBase64(slot.slotId);
			await crypto.unwrapVekPassword({ password: PW, slotIdB64 } as UnwrapPasswordSlotInput);
		},
		/** The copy a failed write is undone from. */
		loseBackup: () => {
			saved = null;
		},
		/** Change the file's slots and nothing else, whatever they open. */
		writeSlots: (change: (blob: VaultBlob) => VaultBlob) =>
			storage.writeVaultBlob(encodeVaultBlob(change(decodeVaultBlob(file!)))),
		/** The file's versions and attachments by name, null for one the key loaded now can't open. */
		stored: async () => {
			const p: EntriesPayload = await store.readEntriesPayload();
			const versions = await crypto.decryptEntries([...p.entries, ...(p.conflicts ?? [])]);
			const names = (p.files ?? []).map((f) =>
				crypto.sealer.describe(f).then(
					(m) => m.name,
					() => null,
				),
			);
			return {
				versions: versions.map((json) => (json === null ? null : JSON.parse(json).name)).sort(),
				files: (await Promise.all(names)).sort(),
			};
		},
		setAside: () => JSON.parse(quarantine ?? "[]") as unknown[],
		/** The entries the second window shows after a lock and this unlock. */
		opensWith: async (unlock: () => Promise<void>) => {
			await act(() => second.actions().lock());
			await act(unlock);
			return second.state().entries.map((e) => e.name);
		},
	};
}

const pairAgain = async (actions: () => VaultActions, password = PW) =>
	actions().pairAgain(
		encodePairingCode({
			v: 1,
			groupKey: NEW_GROUP,
			inviterPub: "cHVi",
			psk: "cHNr",
			relay: "wss://relay.example",
			was: [await groupFingerprint(OLD_GROUP)],
		}),
		password,
	);

/** Each with the master password that opens the vault after it. */
const CHANGES: [string, (actions: () => VaultActions) => Promise<unknown>, string][] = [
	["Rotate secret", (actions) => actions().rotateSecret(PW), PW],
	[
		"Rotate secret with a new master password",
		(actions) => actions().rotateSecret(PW, ROTATED_PW),
		ROTATED_PW,
	],
	["Pair again", (actions) => pairAgain(actions), PW],
];

/** Adds a way in, and gives back how it unlocks. */
type AddWayIn = (actions: () => VaultActions) => Promise<() => Promise<void>>;

const changePassword: AddWayIn = async (actions) => {
	await actions().changeMasterPassword(NEW_PW, PW);
	return () => actions().unlock(NEW_PW);
};

const addEmergencyCode: AddWayIn = async (actions) => {
	const code = await actions().generateRecoveryCode();
	return () => actions().unlockWithRecoveryCode(code);
};

const KEY_SECRET = new Uint8Array(32).fill(1);
const KEY_ANSWER = {
	rawId: new Uint8Array([9]),
	prfFirst: KEY_SECRET,
	uv: true,
	synced: false,
	attachment: "cross-platform",
};

/** One that travels to the vault's other devices. */
const addSecurityKey: AddWayIn = async (actions) => {
	setWebauthnRpId(UNLOCK_RP_ID);
	setWebauthnBackend({ create: async () => KEY_ANSWER, get: async () => KEY_ANSWER });
	await actions().registerWebauthnKey("Key", "securityKey", { password: PW });
	return () => actions().unlockWithWebauthnKey();
};

const VERSIONS = ["Bank", "Bank, elsewhere", "Mail"];

describe.each(CHANGES)("%s in one window", (_name, changeKey, after) => {
	/** The other window adds a way in while the key is being changed: that gets as far as it can
	 * before its turn to write. */
	async function meanwhile<T>(add: (actions: () => VaultActions) => Promise<T>) {
		const v = await twoWindows();
		const changing = gate();
		v.first.hold.entries = changing.pass;
		const change = changeKey(v.first.actions);
		await changing.waiting;
		const done = add(v.second.actions);
		await new Promise((r) => setTimeout(r));
		await act(async () => {
			changing.open();
			await change;
			await done.catch(() => {});
		});
		return { ...v, done };
	}

	it("shows another that was reading the vault all of it, and sets nothing aside", async () => {
		const v = await twoWindows();
		const reading = gate();
		v.second.hold.entries = reading.pass;
		v.second.reload();
		await reading.waiting;
		await act(async () => void (await changeKey(v.first.actions)));
		await act(async () => reading.open());

		await waitFor(() =>
			expect(v.second.state().entries.map((e) => e.name)).toEqual(["Bank", "Mail"]),
		);
		expect(v.setAside()).toEqual([]);
		expect(await v.stored()).toEqual({ versions: VERSIONS, files: ["scan.pdf"] });
	});

	it("keeps this device's backup logins working", async () => {
		const v = await twoWindows();
		await v.addBackup();
		await act(async () => void (await changeKey(v.first.actions)));
		expect(await v.backupOpens()).toBe(true);
	});

	it.each(["written", "check"] as const)(
		"leaves the backup logins as they were when it is undone (%s)",
		async (at) => {
			const v = await twoWindows();
			await v.addBackup();
			v.first.hold[at] = async () => {
				throw new Error("the disk is gone");
			};
			await act(async () => expect(changeKey(v.first.actions)).rejects.toThrow());
			expect(await v.opensWith(() => v.second.actions().unlock(PW))).toEqual(["Bank", "Mail"]);
			expect(await v.backupOpens()).toBe(true);
		},
	);

	it("stands when the backup logins can't be written", async () => {
		const v = await twoWindows();
		await v.addBackup();
		v.refuseBackupWrites();
		await act(async () => void (await changeKey(v.first.actions)));
		expect(await v.opensWith(() => v.second.actions().unlock(after))).toEqual(["Bank", "Mail"]);
	});

	it("loses nothing to a save another makes from what it read before", async () => {
		const v = await twoWindows();
		await act(async () => void (await changeKey(v.first.actions)));
		await act(() => v.second.actions().touchEntry("mail"));
		expect(await v.stored()).toEqual({ versions: VERSIONS, files: ["scan.pdf"] });

		await act(() => v.second.actions().renameFile("scan", "renamed.pdf"));
		await act(() => v.second.actions().updateEntry("mail", note("Mail, edited")));
		expect(await v.stored()).toEqual({
			versions: ["Bank", "Bank, elsewhere", "Mail, edited"],
			files: ["renamed.pdf"],
		});
		expect(await v.second.actions().readConflictVersions("bank")).toHaveLength(1);
	});

	it("turns down a file another was attaching, which can be attached again", async () => {
		const v = await twoWindows();
		const sealing = gate();
		v.second.hold.file = sealing.pass;
		const attaching = v.second.actions().attachFile(PHOTO);
		const refused = vi.fn();
		attaching.catch(refused);
		await sealing.waiting;
		await act(async () => void (await changeKey(v.first.actions)));
		await act(async () => {
			sealing.open();
			await attaching.catch(() => {});
		});
		expect(refused.mock.calls[0]?.[0]?.message).toMatch(/^Not saved\./);
		expect(await v.stored()).toEqual({ versions: VERSIONS, files: ["scan.pdf"] });

		await act(async () => void (await v.second.actions().attachFile(PHOTO)));
		expect(await v.stored()).toEqual({ versions: VERSIONS, files: ["photo.jpg", "scan.pdf"] });
	});

	it.each([
		["emergency code", addEmergencyCode],
		["security key", addSecurityKey],
	])("leaves a new %s another is adding one that opens the vault", async (_way, add) => {
		const v = await meanwhile(add);
		expect(await v.opensWith(await v.done)).toEqual(["Bank", "Mail"]);
	});

	/** No window lists a security key, and the file has none. */
	const listsNoKey = async (v: Awaited<ReturnType<typeof twoWindows>>) => {
		await act(async () => {
			v.first.reload();
			v.second.reload();
		});
		// A key that is listed again would be by now.
		await act(() => new Promise((r) => setTimeout(r, 20)));
		expect(v.first.state().webauthnKeys).toEqual([]);
		expect(v.second.state().webauthnKeys).toEqual([]);
		expect(v.keysInFile()).toBe(0);
	};

	it.each([
		["is about to write", "name"],
		["is writing", "payload"],
	] as const)("lists no security key it dropped whose record another %s", async (_when, at) => {
		const v = await twoWindows();
		const recording = gate();
		v.second.hold[at] = recording.pass;
		await addSecurityKey(v.second.actions);
		await recording.waiting;
		await act(async () => {
			const change = changeKey(v.first.actions);
			// Done by then, unless it waits its turn.
			await Promise.race([change, new Promise((r) => setTimeout(r, 50))]);
			recording.open();
			await change;
		});
		await listsNoKey(v);
	});

	it("lets no save another makes put back a security key it dropped", async () => {
		const v = await twoWindows();
		await act(async () => void (await addSecurityKey(v.first.actions)));
		await act(async () => v.second.reload());
		for (const w of [v.first, v.second])
			await waitFor(() => expect(w.state().webauthnKeys[0]?.travels).toBe(true));
		await act(async () => void (await changeKey(v.first.actions)));
		await act(() => v.second.actions().touchEntry("mail"));
		await listsNoKey(v);
	});

	it("stays when a security key is tapped later, for an unlock another had begun", async () => {
		const v = await twoWindows();
		await act(() => addSecurityKey(v.second.actions));
		await act(() => v.second.actions().lock());
		await act(() => v.first.actions().unlock(PW));
		const tapping = gate();
		setWebauthnBackend({
			create: async () => KEY_ANSWER,
			get: () => tapping.pass().then(() => KEY_ANSWER),
		});
		const unlocking = v.second.actions().unlockWithWebauthnKey();
		const refused = vi.fn();
		unlocking.catch(refused);
		await tapping.waiting;
		await act(async () => void (await changeKey(v.first.actions)));
		const { file } = v.onDisk();
		await act(async () => {
			tapping.open();
			await unlocking.catch(() => {});
		});
		expect(refused.mock.calls[0]?.[0]?.message).toMatch(/out of date/);
		expect(v.onDisk().file).toEqual(file);
		expect(await v.opensWith(() => v.second.actions().unlock(after))).toEqual(["Bank", "Mail"]);
	});

	it("makes a master password another is changing wait its turn, and that one opens the vault", async () => {
		const v = await meanwhile((actions) => actions().changeMasterPassword(NEW_PW, PW));
		await v.done;
		await act(() => v.second.actions().lock());
		await expect(act(() => v.second.actions().unlock(after))).rejects.toThrow(
			"Incorrect master password",
		);
		expect(await v.opensWith(() => v.second.actions().unlock(NEW_PW))).toEqual(["Bank", "Mail"]);
		expect(await v.stored()).toEqual({ versions: VERSIONS, files: ["scan.pdf"] });
	});

	it("writes nothing when an unlock elsewhere puts the key from before back in the middle", async () => {
		const v = await twoWindows();
		const before = v.onDisk();
		v.first.hold.payload = v.unlockElsewhere;
		await act(async () => void (await changeKey(v.first.actions).catch(() => {})));
		expect(v.onDisk()).toEqual(before);

		expect(await v.opensWith(() => v.second.actions().unlock(PW))).toEqual(["Bank", "Mail"]);
		expect(v.setAside()).toEqual([]);
		expect(await v.stored()).toEqual({ versions: VERSIONS, files: ["scan.pdf"] });
	});
});

// This device changed the key of its own copy, and later pairs again with devices that kept the one
// before it, and the security key with it.
it("a security key the group kept opens the vault again, whatever another window saves", async () => {
	const v = await twoWindows();
	const unlock = await act(() => addSecurityKey(v.second.actions));
	await waitFor(() => expect(v.second.state().webauthnKeys[0]?.travels).toBe(true));
	v.groupKeepsThis();
	await act(async () => void (await v.first.actions().rotateSecret(PW)));
	await act(async () => v.second.reload());
	await waitFor(() => expect(v.second.state().webauthnKeys).toEqual([]));

	await act(async () => void (await pairAgain(v.first.actions)));
	await act(() => v.second.actions().touchEntry("mail"));
	await act(async () => {
		v.first.reload();
		v.second.reload();
	});
	for (const w of [v.first, v.second])
		await waitFor(() => expect(w.state().webauthnKeys[0]?.travels).toBe(true));
	expect(await v.opensWith(unlock)).toEqual(["Bank", "Mail"]);
});

it("what another window saves right after Rotate secret stays, whatever is saved next", async () => {
	const v = await twoWindows();
	const letGo = gate();
	v.first.hold.letGo = letGo.pass;
	const change = v.first.actions().rotateSecret(PW);
	await letGo.waiting;
	await act(async () => v.second.reload());
	await act(async () => void (await v.second.actions().addEntry(note("Shop"))));
	await act(async () => void (await v.second.actions().attachFile(PHOTO)));
	await act(async () => v.first.reload());
	await waitFor(() => expect(v.first.state().files).toHaveLength(2));

	const reading = gate();
	v.first.hold.entries = reading.pass;
	letGo.open();
	await reading.waiting;
	await act(() => v.first.actions().touchEntry("mail"));
	await act(async () => {
		reading.open();
		await change;
	});
	expect(await v.stored()).toEqual({
		versions: [...VERSIONS, "Shop"],
		files: ["photo.jpg", "scan.pdf"],
	});
});

it("Rotate secret waits for Pair again in another window, and leaves the group that one joined", async () => {
	const v = await twoWindows();
	const writing = gate();
	const written = gate();
	v.first.hold.payload = writing.pass;
	v.first.hold.letGo = written.pass;
	const pairing = pairAgain(v.first.actions);
	await writing.waiting;
	const rotating = v.second.actions().rotateSecret(PW);
	await new Promise((r) => setTimeout(r));
	await act(async () => {
		writing.open();
		await written.waiting;
		// Done by then, unless it waits its turn.
		await Promise.race([rotating, new Promise((r) => setTimeout(r, 50))]);
		written.open();
		await Promise.all([pairing, rotating]);
	});
	expect(v.inGroup()).toBe(false);
	expect(await v.opensWith(() => v.second.actions().unlock(PW))).toEqual(["Bank", "Mail"]);
	expect(await v.stored()).toEqual({ versions: VERSIONS, files: ["scan.pdf"] });
});

describe("Rotate secret with a new master password", () => {
	type Windows = Awaited<ReturnType<typeof twoWindows>>;
	/** The vault doesn't open with `password`, and is left locked. */
	const staysShut = async (v: Windows, password: string) => {
		await act(() => v.second.actions().lock());
		await expect(act(() => v.second.actions().unlock(password))).rejects.toThrow(
			"Incorrect master password",
		);
	};
	const opens = async (v: Windows, unlock: () => Promise<void>) => {
		expect(await v.opensWith(unlock)).toEqual(["Bank", "Mail"]);
		expect(await v.stored()).toEqual({ versions: VERSIONS, files: ["scan.pdf"] });
	};

	it("opens with the new one and the new emergency code, and no more with the old ones", async () => {
		const v = await twoWindows();
		const before = v.onDisk().file;
		let code = "";
		await act(async () => {
			code = await v.first.actions().rotateSecret(PW, ROTATED_PW);
		});
		// The one write: what it replaced is the vault as it was.
		expect(v.onDisk().saved).toEqual(before);
		await staysShut(v, PW);
		await opens(v, () => v.second.actions().unlock(ROTATED_PW));
		await opens(v, () => v.second.actions().unlockWithRecoveryCode(code));
		await act(() => v.second.actions().lock());
		await expect(act(() => v.second.actions().unlockWithRecoveryCode(v.code))).rejects.toThrow();
	});

	it.each([
		["none", undefined],
		["an empty one", ""],
	])("keeps the old one when given %s", async (_what, skipped) => {
		const v = await twoWindows();
		await act(async () => void (await v.first.actions().rotateSecret(PW, skipped)));
		await staysShut(v, "");
		await opens(v, () => v.second.actions().unlock(PW));
	});

	it.each([
		["the write", "written"],
		["the check after it", "check"],
	] as const)("leaves the old one and the old key when %s fails", async (_what, at) => {
		const v = await twoWindows();
		const { file } = v.onDisk();
		v.first.hold[at] = async () => {
			// Not before the write it is there to undo.
			expect(v.onDisk().file).not.toEqual(file);
			throw new Error("disk trouble");
		};
		await act(async () => {
			await expect(v.first.actions().rotateSecret(PW, ROTATED_PW)).rejects.toThrow(
				/nothing was changed/,
			);
		});
		expect(v.first.hold[at]).toBeUndefined();
		expect(v.onDisk().file).toEqual(file);
		expect(v.inGroup()).toBe(true);
		await staysShut(v, ROTATED_PW);
		await opens(v, () => v.second.actions().unlock(PW));
		await opens(v, () => v.second.actions().unlockWithRecoveryCode(v.code));
	});

	it.each([
		["the new one", ROTATED_PW, ROTATED_PW, /may already be in place.* new master password/],
		["the current one", undefined, PW, /may already be in place\. Unlock, then/],
	])(
		"says so when it may be in place all the same, opening with %s",
		async (_w, next, opening, says) => {
			const v = await twoWindows();
			v.first.hold.check = async () => {
				v.loseBackup();
				throw new Error("disk trouble");
			};
			await act(async () => {
				await expect(v.first.actions().rotateSecret(PW, next)).rejects.toThrow(says);
			});
			await opens(v, () => v.second.actions().unlock(opening));
		},
	);

	it("makes a password change begun meanwhile in another window wait, then go ahead", async () => {
		const v = await twoWindows();
		let done = false;
		let changing: Promise<unknown> = Promise.resolve();
		v.first.hold.stop = async () => {
			changing = v.second
				.actions()
				.changeMasterPassword(NEW_PW, PW)
				.then(() => {
					done = true;
				});
			await new Promise((r) => setTimeout(r, 20));
		};
		v.first.hold.check = async () => expect(done).toBe(false);
		await act(async () => {
			await v.first.actions().rotateSecret(PW, ROTATED_PW);
			await changing;
		});
		await staysShut(v, ROTATED_PW);
		await opens(v, () => v.second.actions().unlock(NEW_PW));
	});

	it("changes nothing when the current one is wrong", async () => {
		const v = await twoWindows();
		const before = v.onDisk();
		await act(async () => {
			await expect(v.first.actions().rotateSecret(NEW_PW, ROTATED_PW)).rejects.toThrow(
				"That password is incorrect.",
			);
		});
		expect(v.onDisk()).toEqual(before);
		expect(v.first.state().isLocked).toBe(false);
		await opens(v, () => v.second.actions().unlock(PW));
	});

	it.each([
		["with", ROTATED_PW],
		["without", undefined],
	])("doesn't undo a password change that got in first, %s one of its own", async (_w, next) => {
		const v = await twoWindows();
		await act(() => v.second.actions().detachFile("scan"));
		await act(async () => v.first.reload());
		// Written without waiting its turn, as another app on the same files may.
		v.first.hold.stop = () => v.second.actions().setMasterPassword(NEW_PW, { password: PW });
		await act(async () => {
			await expect(v.first.actions().rotateSecret(PW, next)).rejects.toThrow(/^Not saved\./);
		});
		expect(v.inGroup()).toBe(true);
		expect(v.first.state().isLocked).toBe(false);
		await staysShut(v, ROTATED_PW);
		expect(await v.opensWith(() => v.second.actions().unlock(NEW_PW))).toEqual(["Bank", "Mail"]);
	});

	it("keeps what another window saves meanwhile", async () => {
		const v = await twoWindows();
		v.first.hold.stop = async () => void (await v.second.actions().addEntry(note("Shop")));
		await act(async () => void (await v.first.actions().rotateSecret(PW, ROTATED_PW)));
		expect(await v.opensWith(() => v.second.actions().unlock(ROTATED_PW))).toEqual([
			"Bank",
			"Mail",
			"Shop",
		]);
	});

	it("lets another device pair again once it has the new one too, with its own changes", async () => {
		const v = await twoWindows();
		const kept = v.onDisk().file!;
		await act(async () => void (await v.first.actions().rotateSecret(PW, ROTATED_PW)));
		v.leftBehindWith(kept);
		expect(await v.opensWith(() => v.second.actions().unlock(PW))).toEqual(["Bank", "Mail"]);
		await act(async () => void (await v.second.actions().addEntry(note("Shop"))));

		// Neither password is both this device's and the group's.
		await act(async () => {
			await expect(pairAgain(v.second.actions, ROTATED_PW)).rejects.toThrow(
				"That password is incorrect.",
			);
			await expect(pairAgain(v.second.actions, PW)).rejects.toThrow(/nothing was changed/);
		});
		expect(v.inGroup()).toBe(true);
		await act(() => v.second.actions().unlock(PW));

		await act(async () => {
			await v.second.actions().changeMasterPassword(ROTATED_PW, PW);
			await pairAgain(v.second.actions, ROTATED_PW);
		});
		expect(await v.opensWith(() => v.second.actions().unlock(ROTATED_PW))).toEqual([
			"Bank",
			"Mail",
			"Shop",
		]);
		expect(await v.stored()).toEqual({ versions: [...VERSIONS, "Shop"], files: ["scan.pdf"] });
	});
});

it("Rotate secret writes nothing when the vault locks elsewhere right before", async () => {
	const v = await twoWindows();
	const before = v.onDisk();
	// The second slot it makes is the last thing it does with the key.
	v.first.hold.wrapped = async () => {
		v.first.hold.wrapped = () => v.crypto.lock();
	};
	await act(async () => {
		await expect(v.first.actions().rotateSecret(PW)).rejects.toThrow(/nothing was changed/);
	});
	expect(v.onDisk()).toEqual(before);
	expect(await v.opensWith(() => v.second.actions().unlock(PW))).toEqual(["Bank", "Mail"]);
});

describe("with a key loaded that isn't the file's", () => {
	// What a window that closed in the middle of Rotate secret leaves: its new key, and the file as it
	// was.
	it.each([
		["master password", changePassword],
		["emergency code", addEmergencyCode],
		["security key", addSecurityKey],
	])("adds no %s, and locks so that the next unlock loads the right one", async (_way, add) => {
		const v = await twoWindows();
		await v.crypto.rotateVek();
		await act(async () => {
			await expect(add(v.second.actions)).rejects.toThrow(/^Unlock the vault before /);
		});
		expect(v.second.state().isLocked).toBe(true);
		expect(await v.opensWith(() => v.second.actions().unlock(PW))).toEqual(["Bank", "Mail"]);
		// Nothing is wrong with the vault: it can be added now.
		const unlock = await act(() => add(v.second.actions));
		expect(await v.opensWith(unlock)).toEqual(["Bank", "Mail"]);
	});

	it.each([
		["until an unlock puts the file's own back", true],
		["from right before", false],
	])("adds no security key that wraps it, loaded %s", async (_when, unlocked) => {
		const v = await twoWindows();
		const before = v.onDisk();
		if (unlocked) {
			await v.crypto.rotateVek();
			v.second.hold.wrapped = v.unlockElsewhere;
		} else {
			v.second.hold.wrap = () => v.crypto.rotateVek();
		}
		await act(async () => {
			await expect(addSecurityKey(v.second.actions)).rejects.toThrow(/^Unlock the vault before /);
		});
		expect(v.onDisk()).toEqual(before);
	});

	it("sets no master password in a vault without one", async () => {
		const v = await twoWindows();
		v.leaveGroup();
		const withKey = await act(() => addSecurityKey(v.second.actions));
		await act(() => v.second.actions().disableMasterPassword({ password: PW }));
		await v.crypto.rotateVek();
		await act(async () => {
			await expect(
				v.second.actions().setMasterPassword(NEW_PW, { webauthnKey: true }),
			).rejects.toThrow(/^Unlock the vault before /);
		});
		expect(await v.opensWith(withKey)).toEqual(["Bank", "Mail"]);
		expect(v.second.state().hasPasswordSlot).toBe(false);
	});

	it.each([
		["master password", changePassword],
		["emergency code", addEmergencyCode],
	])("writes no %s made before the file's own was back", async (_way, add) => {
		const v = await twoWindows();
		v.second.hold.wrap = () => v.crypto.rotateVek();
		v.second.hold.wrapped = v.unlockElsewhere;
		await act(async () => {
			await expect(add(v.second.actions)).rejects.toThrow(/^Not saved\./);
		});
		expect(await v.opensWith(() => v.second.actions().unlock(PW))).toEqual(["Bank", "Mail"]);
		expect(await v.opensWith(() => v.second.actions().unlockWithRecoveryCode(v.code))).toEqual([
			"Bank",
			"Mail",
		]);
	});
});

it("a save writes nothing when a key change cut short loads its key in the middle", async () => {
	const v = await twoWindows();
	const before = v.onDisk();
	v.second.hold.payload = () => v.crypto.rotateVek();
	await act(async () => {
		await expect(v.second.actions().touchEntry("mail")).rejects.toThrow(/^Refusing to write/);
	});
	expect(v.onDisk()).toEqual(before);
	expect(await v.opensWith(() => v.second.actions().unlock(PW))).toEqual(["Bank", "Mail"]);
});

it("a save writes nothing it sealed under that key, though an unlock puts the file's own back", async () => {
	const v = await twoWindows();
	const before = v.onDisk();
	await v.crypto.rotateVek();
	v.second.hold.payload = v.unlockElsewhere;
	await act(async () => {
		await expect(v.second.actions().touchEntry("mail")).rejects.toThrow(/^Refusing to write/);
	});
	expect(v.onDisk()).toEqual(before);
	expect(await v.stored()).toEqual({ versions: VERSIONS, files: ["scan.pdf"] });
});

it("a file sealed under the key of a key change cut short isn't attached", async () => {
	const v = await twoWindows();
	await v.crypto.rotateVek();
	v.second.hold.file = v.unlockElsewhere;
	await act(async () => {
		await expect(v.second.actions().attachFile(PHOTO)).rejects.toThrow(/^Not saved\./);
	});
	expect(await v.stored()).toEqual({ versions: VERSIONS, files: ["scan.pdf"] });
});

// As a version before these checks could leave a vault.
describe("a vault whose last change put in a way in that opens nothing", () => {
	it("opens with the master password from before, once the new one has been tried", async () => {
		const v = await twoWindows();
		await v.crypto.rotateVek();
		const dead = await wrapPasswordSlot(v.crypto, NEW_PW);
		await v.writeSlots((blob) => upsertPasswordSlot(blob, dead));
		await act(() => v.second.actions().lock());
		await expect(act(() => v.second.actions().unlock(PW))).rejects.toThrow(
			"Incorrect master password",
		);
		await expect(act(() => v.second.actions().unlock(NEW_PW))).rejects.toThrow(/out of date/);

		expect(await v.opensWith(() => v.second.actions().unlock(PW))).toEqual(["Bank", "Mail"]);
		expect(v.second.state().restoredCopy).toBe(true);
		expect(await v.stored()).toEqual({ versions: VERSIONS, files: ["scan.pdf"] });
	});

	it("opens with the emergency code from before, once the new one has been tried", async () => {
		const v = await twoWindows();
		await v.crypto.rotateVek();
		const dead = await wrapRecoverySlot(v.crypto, normalizeRecoveryCode("new-code"));
		await v.writeSlots((blob) => upsertRecoverySlot(blob, dead));
		await act(() => v.second.actions().lock());
		await expect(act(() => v.second.actions().unlockWithRecoveryCode("new-code"))).rejects.toThrow(
			/out of date/,
		);
		expect(await v.opensWith(() => v.second.actions().unlockWithRecoveryCode(v.code))).toEqual([
			"Bank",
			"Mail",
		]);
	});

	it("says of a security key that it is out of date, and opens with the master password", async () => {
		const v = await twoWindows();
		const unlock = await act(() => addSecurityKey(v.second.actions));
		const [slot] = findWebauthnSlots(decodeVaultBlob(v.onDisk().file!));
		await v.crypto.rotateVek();
		await v.crypto.wrapVekWebauthn({
			hmacSecretB64: bytesToBase64(KEY_SECRET),
			slotIdB64: bytesToBase64(slot!.slotId),
			magicVersion: verifierPrefix(),
		});
		await act(() => v.second.actions().lock());
		await expect(act(unlock)).rejects.toThrow(/out of date/);
		expect(await v.opensWith(() => v.second.actions().unlock(PW))).toEqual(["Bank", "Mail"]);
	});

	it("is left alone when anything else was written since", async () => {
		const v = await twoWindows();
		await v.crypto.rotateVek();
		const dead = await wrapPasswordSlot(v.crypto, NEW_PW);
		await v.writeSlots((blob) => upsertPasswordSlot(blob, dead));
		await v.writeSlots((blob) => ({ ...blob, slots: [...blob.slots].reverse() }));
		await act(() => v.second.actions().lock());
		await expect(act(() => v.second.actions().unlock(NEW_PW))).rejects.toThrow(VAULT_OPEN_FAILED);
		expect(await v.opensWith(() => v.second.actions().unlockWithRecoveryCode(v.code))).toEqual([
			"Bank",
			"Mail",
		]);
	});
});
