/** @vitest-environment happy-dom */
// The vault's unlock methods sit in its file in the clear, so putting an older file back (or
// damaging the live one so its previous copy is restored) would bring back a password the user
// replaced. This device keeps a mark of the ones it last saved, outside the file, and the vault
// refuses any others until the user chooses to open it anyway. See vault/slot-mark.
import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SlotMarkAdapter } from "../adapters/slot-marks";
import type { Platform } from "../context/PlatformContext";
import { mountVault } from "../test/vault-harness";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import {
	encodeVaultBlob,
	LEN_IV,
	LEN_SALT,
	LEN_SLOT_ID,
	LEN_WRAP_IV,
	LEN_WRAPPED_VEK,
	SLOT_KIND_PASSWORD,
} from "../vault-format";

afterEach(cleanup);

const utf8 = new TextEncoder();
const text = new TextDecoder();
const b64 = (s: string) => bytesToBase64(utf8.encode(s));
/** A password's "verifier": the fake crypto opens a slot by comparing it. */
const verifierFor = (password: string) => {
	const out = new Uint8Array(32);
	out.set(utf8.encode(password).slice(0, 32));
	return bytesToBase64(out);
};
const zeros = (n: number) => bytesToBase64(new Uint8Array(n));

const hlc = { wall: 1, counter: 0, node: "n" };
const login = (name: string) =>
	JSON.stringify({ type: "login", name, urls: [], username: "u", password: "p" });

/** A vault file opened by `password`, holding one login. */
function vaultFile(password: string): Uint8Array {
	const payload = JSON.stringify({
		entries: [{ id: "e1", wrappedDek: "w", dekIv: "d", ciphertext: login("First"), iv: "i", hlc }],
		tombstones: [],
	});
	return encodeVaultBlob({
		slots: [
			{
				kind: SLOT_KIND_PASSWORD,
				slotId: new Uint8Array(LEN_SLOT_ID),
				salt: new Uint8Array(LEN_SALT),
				verifier: base64ToBytes(verifierFor(password)),
				wrapIv: new Uint8Array(LEN_WRAP_IV),
				wrappedVek: new Uint8Array(LEN_WRAPPED_VEK),
			},
		],
		entriesIv: new Uint8Array(LEN_IV),
		entriesCiphertext: utf8.encode(payload),
	});
}

function platform({ keepsMarks = true, secondVault = false } = {}) {
	const files = { live: vaultFile("old") as Uint8Array, bak: null as Uint8Array | null };
	const writes: Uint8Array[] = [];
	const hooks: { afterRead?: (read: Uint8Array) => void } = {};
	const marks = new Map<string, string>();
	let locked = true;
	let counter = 0;
	let failNextCheck = false;
	let failChecksAfter: number | null = null;
	const meta = new Map<string, unknown>([
		[
			VAULT_REGISTRY_KEY,
			{
				vaults: [
					{ id: "v1", label: "", createdAt: 1 },
					...(secondVault ? [{ id: "v2", label: "", createdAt: 2 }] : []),
				],
			},
		],
	]);
	const opens = (i: { password: string; verifierB64: string }) =>
		i.verifierB64 === verifierFor(i.password);
	const slotMarks: SlotMarkAdapter = {
		get: async (id) => marks.get(id) ?? null,
		set: async (id, mark) => void marks.set(id, mark),
		remove: async (id) => void marks.delete(id),
	};
	const p = {
		target: "desktop",
		...(keepsMarks ? { slotMarks } : {}),
		storage: {
			getMeta: async (k: string) => meta.get(k),
			setMeta: async (k: string, v: unknown) => void meta.set(k, v),
			removeMeta: async (k: string) => void meta.delete(k),
			hasVaultHandle: async () => true,
			readVaultBlob: async (id?: string) => {
				// The second vault's file can't be read at all.
				if (id === "v2") throw new Error("Couldn't read the second vault.");
				const read = files.live;
				hooks.afterRead?.(read);
				return read;
			},
			writeVaultBlob: async (b: Uint8Array) => {
				writes.push(b);
				files.bak = files.live;
				files.live = b;
			},
			restoreVaultFromBackup: async () => {
				if (!files.bak) return false;
				files.live = files.bak;
				return true;
			},
			readVaultBackup: async () => files.bak,
			readQuarantine: async () => null,
			writeQuarantine: async () => {},
			deleteVaultBlob: async () => {},
		},
		crypto: {
			isLocked: async () => locked,
			onExternalLock: () => () => {},
			onExternalChange: () => () => {},
			unwrapVekPassword: async (i: { password: string; verifierB64: string }) => {
				if (opens(i)) locked = false;
				return opens(i);
			},
			verifyPasswordSlot: async (i: { password: string; verifierB64: string }) => {
				if (failNextCheck) {
					failNextCheck = false;
					return false;
				}
				if (failChecksAfter !== null && writes.length > failChecksAfter) return false;
				return opens(i);
			},
			wrapVekPassword: async (i: { password: string }) => ({
				verifier: verifierFor(i.password),
				wrapIv: zeros(LEN_WRAP_IV),
				wrappedVek: zeros(LEN_WRAPPED_VEK),
			}),
			generateSalt: async () => bytesToBase64(new Uint8Array(LEN_SALT).fill(++counter)),
			generateSlotId: async () => bytesToBase64(new Uint8Array(LEN_SLOT_ID).fill(++counter)),
			encryptWithVek: async (plaintext: string) => ({
				iv: zeros(LEN_IV),
				ciphertext: b64(plaintext),
			}),
			// Stands in for the AEAD: a ciphertext that was tampered with doesn't open.
			decryptWithVek: async (_iv: string, ct: string) => {
				const plaintext = text.decode(base64ToBytes(ct));
				JSON.parse(plaintext);
				return plaintext;
			},
			encryptEntry: async (plaintext: string) => ({
				ciphertext: plaintext,
				iv: "i",
				wrappedDek: "w",
				dekIv: "d",
			}),
			decryptEntries: async (ps: { ciphertext: string }[]) => ps.map((e) => e.ciphertext),
			rotateVek: async () => zeros(32),
			lock: async () => {
				locked = true;
			},
		},
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		shell: {
			setActiveVault: async () => {},
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
		},
		clipboard: {},
	} as unknown as Platform;
	return {
		platform: p,
		files,
		writes,
		hooks,
		marks,
		failNextCheck: () => {
			failNextCheck = true;
		},
		/** Fail every slot check from the next write on: the written file doesn't verify. */
		failChecksAfterWrite: () => {
			failChecksAfter = writes.length;
		},
	};
}

async function opened(options?: { keepsMarks?: boolean; secondVault?: boolean }) {
	const env = platform(options);
	const vault = mountVault(env.platform);
	await waitFor(() => expect(vault.state().ready).toBe(true));
	// With two vaults, none is chosen until the user picks one.
	if (options?.secondVault) act(() => vault.registry().selectVault("v1"));
	await act(() => vault.actions().unlock("old"));
	expect(vault.state().isLocked).toBe(false);
	return { ...env, ...vault };
}

describe("an older vault file", () => {
	it("is refused after the master password changed, until the user opens it anyway", async () => {
		const { actions, state, files, writes } = await opened();
		const before = files.live;
		await act(() => actions().changeMasterPassword("new", "old"));
		await act(() => actions().lock());

		files.live = before; // an older copy goes back
		const wrote = writes.length;
		await expect(actions().unlock("old")).rejects.toThrow();
		expect(state().isLocked).toBe(true);
		await waitFor(() => expect(state().olderVaultFile).toBe("live"));
		expect(state().vaultError).toBeNull();
		expect(writes).toHaveLength(wrote);

		await act(() => actions().openOlderVaultFile());
		expect(state().olderVaultFile).toBeNull();
		expect(state().hasPasswordSlot).toBe(true);
		await act(() => actions().unlock("old"));
		expect(state().isLocked).toBe(false);
	});

	it("isn't restored over a damaged file right after a change, until the user opens it anyway", async () => {
		const { actions, state, files } = await opened();
		const before = files.live;
		await act(() => actions().changeMasterPassword("new", "old"));
		await act(() => actions().lock());

		const damaged = new Uint8Array([0, 1, 2]);
		files.live = damaged; // the copy saved before the change is the one with the old password
		await expect(actions().unlock("new")).rejects.toThrow();
		await waitFor(() => expect(state().olderVaultFile).toBe("snapshot"));
		expect(files.live).toBe(damaged);

		await act(() => actions().openOlderVaultFile());
		expect(files.live).toEqual(before);
		expect(state().restoredCopy).toBe(true);
		await act(() => actions().unlock("old"));
		expect(state().isLocked).toBe(false);
	});

	it("stops saves while open and says so, keeping the vault open", async () => {
		const { actions, state, files } = await opened();
		const before = files.live;
		await act(() => actions().changeMasterPassword("new", "old"));

		files.live = before;
		await expect(
			actions().addEntry({ type: "login", name: "Second", urls: [], username: "", password: "" }),
		).rejects.toThrow("This vault's file is older than the last one saved on this device.");
		await waitFor(() => expect(state().olderVaultFile).toBe("live"));
		expect(state().isLocked).toBe(false);
		expect(files.live).toBe(before);
	});

	it("stops being refused once the right file is back", async () => {
		const { actions, state, files } = await opened();
		const before = files.live;
		await act(() => actions().changeMasterPassword("new", "old"));
		await act(() => actions().lock());
		const current = files.live;

		files.live = before;
		await expect(actions().unlock("new")).rejects.toThrow();
		await waitFor(() => expect(state().olderVaultFile).toBe("live"));
		files.live = current;
		await act(() => actions().unlock("new"));
		expect(state().isLocked).toBe(false);
		expect(state().olderVaultFile).toBeNull();
	});

	it("is refused when it's the copy that would replace entries that won't open", async () => {
		const { actions, state, files, writes } = await opened();
		await act(() => actions().changeMasterPassword("new", "old"));
		await act(() => actions().lock());
		// The live file keeps the new password, but its entries no longer open; the copy saved
		// before it opens them, under the old password.
		const live = files.live;
		files.bak = vaultFile("old");
		files.live = new Uint8Array([...live.slice(0, live.length - 1), 0xff]);
		const wrote = writes.length;
		await expect(actions().unlock("new")).rejects.toThrow();
		await waitFor(() => expect(state().olderVaultFile).toBe("snapshot"));
		expect(writes).toHaveLength(wrote);
		expect(state().restoredCopy).toBe(false);
	});

	it("is found before any unlock, without showing as an error", async () => {
		const env = platform();
		const first = mountVault(env.platform);
		await waitFor(() => expect(first.state().ready).toBe(true));
		await act(() => first.actions().unlock("old"));
		const before = env.files.live;
		await act(() => first.actions().changeMasterPassword("new", "old"));
		await act(() => first.actions().lock());
		cleanup();

		env.files.live = before;
		const again = mountVault(env.platform);
		await waitFor(() => expect(again.state().olderVaultFile).toBe("live"));
		expect(again.state().vaultError).toBeNull();
	});

	it("belongs to its own vault, not the one switched to", async () => {
		const { actions, state, registry, files } = await opened({ secondVault: true });
		const before = files.live;
		await act(() => actions().changeMasterPassword("new", "old"));
		await act(() => actions().lock());
		files.live = before;
		await expect(actions().unlock("old")).rejects.toThrow();
		await waitFor(() => expect(state().olderVaultFile).toBe("live"));

		act(() => registry().selectVault("v2"));
		await waitFor(() => expect(state().vaultError).toBe("Couldn't read the second vault."));
		expect(state().olderVaultFile).toBeNull();
	});

	it("is opened as before where the platform keeps no mark", async () => {
		const { actions, state, files } = await opened({ keepsMarks: false });
		const before = files.live;
		await act(() => actions().changeMasterPassword("new", "old"));
		await act(() => actions().lock());
		files.live = before;
		await act(() => actions().unlock("old"));
		expect(state().isLocked).toBe(false);
		expect(state().olderVaultFile).toBeNull();
	});
});

describe("the copy saved before", () => {
	it("replaces a damaged file holding the same unlock methods, and says so", async () => {
		const { actions, state, files } = await opened();
		await act(() =>
			actions().addEntry({ type: "login", name: "Second", urls: [], username: "", password: "" }),
		);
		await act(() => actions().lock());
		const saved = files.bak;
		files.live = new Uint8Array([0, 1, 2]);
		await act(() => actions().unlock("old"));
		expect(state().isLocked).toBe(false);
		expect(files.live).toBe(saved);
		expect(state().restoredCopy).toBe(true);
		expect(state().olderVaultFile).toBeNull();

		act(() => actions().dismissRestoredCopy());
		expect(state().restoredCopy).toBe(false);
	});

	it("isn't put back over a file another window saved since the damaged read", async () => {
		const { actions, state, files, hooks } = await opened();
		await act(() =>
			actions().addEntry({ type: "login", name: "Second", urls: [], username: "", password: "" }),
		);
		await act(() => actions().lock());
		const damaged = new Uint8Array([0, 1, 2]);
		const newer = vaultFile("old");
		files.live = damaged;
		hooks.afterRead = (read) => {
			if (read === damaged) files.live = newer;
		};
		await act(() => actions().unlock("old"));
		expect(state().isLocked).toBe(false);
		expect(files.live).toBe(newer);
		expect(state().restoredCopy).toBe(false);
	});

	it("is put back for a save that finds the file damaged, without the save waiting on itself", async () => {
		const { actions, state, files } = await opened();
		await act(() =>
			actions().addEntry({ type: "login", name: "Second", urls: [], username: "", password: "" }),
		);
		files.live = new Uint8Array([0, 1, 2]);
		await act(() =>
			actions().addEntry({ type: "login", name: "Third", urls: [], username: "", password: "" }),
		);
		expect(state().restoredCopy).toBe(true);
		expect(text.decode(files.live)).toContain("Third");
	});

	it("waits for a writer in another window before putting it back", async () => {
		const { actions, state, files } = await opened();
		await act(() =>
			actions().addEntry({ type: "login", name: "Second", urls: [], username: "", password: "" }),
		);
		await act(() => actions().lock());
		const saved = files.bak;
		const damaged = new Uint8Array([0, 1, 2]);
		files.live = damaged;
		// Another window's Web Locks: one holder per name, in request order.
		const chains = new Map<string, Promise<unknown>>();
		const request = (name: string, run: () => Promise<unknown>) => {
			const next = (chains.get(name) ?? Promise.resolve()).then(run);
			chains.set(
				name,
				next.catch(() => {}),
			);
			return next;
		};
		Object.defineProperty(navigator, "locks", { value: { request }, configurable: true });
		try {
			let release = () => {};
			const elsewhere = request(
				"bramble:vault-write",
				() => new Promise<void>((resolve) => (release = resolve)),
			);
			const unlocking = act(() => actions().unlock("old"));
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(files.live).toBe(damaged);
			release();
			await elsewhere;
			await unlocking;
		} finally {
			Reflect.deleteProperty(navigator, "locks");
		}
		expect(state().isLocked).toBe(false);
		expect(files.live).toBe(saved);
		expect(state().restoredCopy).toBe(true);
	});

	it("comes back with its unlock methods when a key rotation fails its check", async () => {
		const { actions, state, files, marks, failChecksAfterWrite } = await opened();
		const before = files.live;
		const mark = marks.get("v1");
		failChecksAfterWrite();
		await expect(actions().rotateSecret("old")).rejects.toThrow(/nothing was changed/i);
		expect(files.live).toBe(before);
		expect(marks.get("v1")).toBe(mark);
		await waitFor(() => expect(state().isLocked).toBe(true));
	});

	it("isn't put back when a key rotation was refused over an older file", async () => {
		const { actions, state, files, marks, platform: p } = await opened();
		const mark = marks.get("v1");
		// An older copy where the saved one goes, and another file put live mid-rotation.
		files.bak = vaultFile("replaced");
		const stranger = vaultFile("stranger");
		p.crypto.rotateVek = async () => {
			files.live = stranger;
			return zeros(32);
		};
		await expect(actions().rotateSecret("old")).rejects.toThrow(/nothing was changed/i);
		expect(files.live).toBe(stranger);
		expect(marks.get("v1")).toBe(mark);
		await waitFor(() => expect(state().isLocked).toBe(true));
		await act(() =>
			actions()
				.unlock("replaced")
				.catch(() => {}),
		);
		expect(state().isLocked).toBe(true);
	});

	it("undoes nothing when a key rotation was refused, as it wrote nothing", async () => {
		const { actions, files, platform: p } = await opened();
		files.bak = files.live;
		const stranger = vaultFile("stranger");
		p.crypto.rotateVek = async () => {
			files.live = stranger;
			return zeros(32);
		};
		await expect(actions().rotateSecret("old")).rejects.toThrow(/nothing was changed/i);
		expect(files.live).toBe(stranger);
	});

	it("comes back with its unlock methods when a password change fails its check", async () => {
		const { actions, state, failNextCheck } = await opened();
		failNextCheck();
		await expect(actions().changeMasterPassword("new", "old")).rejects.toThrow();
		await act(() => actions().lock());
		await act(() => actions().unlock("old"));
		expect(state().isLocked).toBe(false);
		expect(state().olderVaultFile).toBeNull();
	});
});
