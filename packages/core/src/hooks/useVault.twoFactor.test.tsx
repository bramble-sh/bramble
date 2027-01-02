/** @vitest-environment happy-dom */
// A vault whose master password opens it only with a second factor, through the hook: what it asks
// for, what an unlock tidies up, and what this version leaves alone. The slots' own crypto is
// tested in clients/cli/src/session/two-factor.integration.test.ts; here a slot is a name.

import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UnlockWaitError } from "../adapters/crypto";
import type { Platform } from "../context/PlatformContext";
import {
	fill,
	passwordSlot,
	personSlot,
	testVaultBlob,
	twoFactorSlot,
} from "../test/vault-fixtures";
import { mountVault } from "../test/vault-harness";
import { bytesToBase64 } from "../util/bytes";
import { SLOT_CHANGES_KEY } from "../vault/erase-vault";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import {
	decodeVaultBlob,
	encodeVaultBlob,
	type OpaqueSlot,
	SLOT_KIND_RECOVERY,
	SLOT_KIND_TWO_FACTOR,
	type Slot,
} from "../vault-format";

afterEach(cleanup);

const PW = "the password";
const NEW_PW = "another password";
const VEK = "vek";
const OLD_VEK = "old vek";

const keyFileSlot = (keyId: string, salt = 0x20) =>
	twoFactorSlot(3, new TextEncoder().encode(keyId), salt);
const recovery: Slot = { ...passwordSlot(), kind: SLOT_KIND_RECOVERY, slotId: fill(16, 0x12) };
const KEY_FILE = keyFileSlot("AAAA");
const factor = (keyId: string) => ({ kind: "key-file" as const, text: keyId });

const hlc = { wall: 1, counter: 0, node: "n" };
const PAYLOAD = JSON.stringify({
	entries: [{ id: "e1", wrappedDek: "w", dekIv: "d", ciphertext: "c1", iv: "i", hlc }],
	tombstones: [],
});

interface Opens {
	password: string;
	vek: string;
}

/** What opens each slot, by payload. The saved copy is the file from before a key change. */
function platform(slots: Slot[], opens: [Slot, Opens][]) {
	const b64 = (slot: Slot) => bytesToBase64((slot as OpaqueSlot).payload);
	const sealed = new Map(opens.map(([slot, o]) => [b64(slot), o]));
	const file = encodeVaultBlob({ ...testVaultBlob(new Uint8Array([1])), slots });
	const files = { live: file, bak: encodeVaultBlob(testVaultBlob(new Uint8Array([9]))) };
	const meta = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: "v1", label: "", createdAt: 1 }], activeId: "v1" }],
	]);
	let vek: string | null = null;
	const crypto = {
		isLocked: async () => vek === null,
		onExternalLock: () => () => {},
		onExternalChange: () => () => {},
		lock: vi.fn(async () => {
			vek = null;
		}),
		readKeyFile: async (text: string) => ({ found: "ok", keyId: text, secret: text }),
		unwrapVekPassword: vi.fn(async () => {
			vek = VEK;
			return true;
		}),
		unwrapVekTwoFactor: vi.fn(async (i: { password: string; payloadB64: string }) => {
			const slot = sealed.get(i.payloadB64);
			if (slot?.password !== i.password) return false;
			vek = slot.vek;
			return true;
		}),
		verifyTwoFactorPassword: vi.fn(async (password: string, payload: string) => {
			const slot = sealed.get(payload);
			return slot?.vek === vek ? slot?.password === password : null;
		}),
		rewrapTwoFactorSlots: vi.fn(async (password: string, payloads: string[]) =>
			payloads.map((p, i) => {
				const slot = sealed.get(p);
				if (!slot || slot.vek !== vek) return null;
				const next = keyFileSlot(`N${i}AA`, 0x77);
				sealed.set(b64(next), { ...slot, password });
				return b64(next);
			}),
		),
		// The old key opens only the copy from before the change.
		decryptWithVek: async (_iv: string, ct: string) => {
			const right = ct === bytesToBase64(new Uint8Array([1])) ? VEK : OLD_VEK;
			if (vek !== right) throw new Error("aes decrypt: aead::Error");
			return PAYLOAD;
		},
		encryptWithVek: async () => ({ iv: "", ciphertext: bytesToBase64(new Uint8Array([1])) }),
		decryptEntries: async (ps: unknown[]) => ps.map(() => '{"type":"login","name":"Kept"}'),
		rotateVek: vi.fn(),
	};
	const restore = vi.fn(async () => {
		files.live = files.bak;
		return true;
	});
	const p = {
		target: "chromium",
		storage: {
			getMeta: async (k: string) => meta.get(k),
			setMeta: async (k: string, v: unknown) => void meta.set(k, v),
			removeMeta: async (k: string) => void meta.delete(k),
			hasVaultHandle: async () => true,
			readVaultBlob: async () => files.live,
			writeVaultBlob: async (b: Uint8Array) => {
				files.bak = files.live;
				files.live = b;
			},
			readVaultBackup: async () => files.bak,
			restoreVaultFromBackup: restore,
			readQuarantine: async () => null,
			writeQuarantine: async () => {},
		},
		crypto,
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		shell: {
			setActiveVault: async () => {},
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
		},
		clipboard: {},
	} as unknown as Platform;
	const slotsNow = () => decodeVaultBlob(files.live).slots;
	/** As another window of the app does. */
	const load = (key: string) => {
		vek = key;
	};
	return { p, crypto, files, file, meta, restore, slotsNow, load };
}

async function mount(d: ReturnType<typeof platform>) {
	const v = mountVault(d.p);
	await waitFor(() => expect(v.state().ready).toBe(true));
	return v;
}

/** The message of the refusal, so a test reads what the user would. */
const refusal = async (run: Promise<unknown>) => {
	let message = "";
	await act(async () => {
		message = await run.then(
			() => "went through",
			(e: Error) => e.message,
		);
	});
	return message;
};

const good = (slot: Slot = KEY_FILE): [Slot, Opens] => [slot, { password: PW, vek: VEK }];

describe("unlocking a vault that also asks for a second factor", () => {
	it("says what it asks for, and opens with both", async () => {
		const d = platform([recovery, KEY_FILE], [good()]);
		const { actions, state } = await mount(d);
		expect(state().hasPasswordSlot).toBe(true);
		expect(state().secondFactors).toEqual({ keyFile: true, securityKey: false });
		await act(() => actions().unlock(PW, undefined, factor("AAAA")));
		expect(state().isLocked).toBe(false);
		expect(state().entries.map((e) => e.name)).toEqual(["Kept"]);
		expect(state().slotChanges).toBeNull();
		expect(d.files.live).toEqual(d.file);
	});

	it("tells a wrong password from a wrong key file and from none", async () => {
		const { actions, state } = await mount(platform([recovery, KEY_FILE], [good()]));
		expect(await refusal(actions().unlock("no", undefined, factor("AAAA")))).toBe(
			"Incorrect master password",
		);
		expect(await refusal(actions().unlock(PW, undefined, factor("BBBB")))).toBe(
			"That key file doesn't open this vault.",
		);
		expect(await refusal(actions().unlock(PW))).toMatch(/second factor/);
		expect(state().isLocked).toBe(true);
	});

	it("says when to try again, where the device counts tries", async () => {
		const d = platform([recovery, KEY_FILE], [good()]);
		d.crypto.unwrapVekTwoFactor.mockRejectedValue(new UnlockWaitError(60_000));
		const { actions } = await mount(d);
		expect(await refusal(actions().unlock(PW, undefined, factor("AAAA")))).toMatch(
			/^Too many tries/,
		);
	});

	it("asks for the password alone where an older version put that back", async () => {
		const { actions, state } = await mount(
			platform([passwordSlot(), recovery, KEY_FILE], [good()]),
		);
		expect(state().secondFactors).toBeNull();
		await act(() => actions().unlock(PW));
		expect(state().isLocked).toBe(false);
	});
});

describe("a slot that holds the key from before a key change", () => {
	const stale: [Slot, Opens] = [KEY_FILE, { password: PW, vek: OLD_VEK }];

	it("doesn't bring the old vault back, and goes once another way in works", async () => {
		const other = keyFileSlot("BBBB");
		const d = platform([recovery, KEY_FILE, other], [stale, good(other)]);
		const { actions, state } = await mount(d);
		vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await refusal(actions().unlock(PW, undefined, factor("AAAA")))).toBe(
			"This unlock method is out of date. Use another one, or your emergency code.",
		);
		expect(d.restore).not.toHaveBeenCalled();
		expect(d.files.live).toEqual(d.file);
		expect(state().isLocked).toBe(true);
		expect(await d.crypto.isLocked()).toBe(true);

		await act(() => actions().unlock(PW, undefined, factor("BBBB")));
		expect(d.slotsNow()).toEqual([recovery, other]);
		expect(state().slotChanges).toEqual(["out-of-date-removed"]);
		// Kept for the window the user looks at next, until it's closed.
		expect(d.meta.get(SLOT_CHANGES_KEY("v1"))).toEqual(["out-of-date-removed"]);
		act(() => actions().dismissSlotChanges());
		expect(state().slotChanges).toBeNull();
		await waitFor(() => expect(d.meta.has(SLOT_CHANGES_KEY("v1"))).toBe(false));
	});

	it("stays while another window is changing the vault's key, when any slot looks like one", async () => {
		const other = keyFileSlot("BBBB");
		const d = platform([recovery, KEY_FILE, other], [stale, good(other)]);
		const { actions, state } = await mount(d);
		vi.spyOn(console, "error").mockImplementation(() => {});
		await refusal(actions().unlock(PW, undefined, factor("AAAA")));
		d.crypto.verifyTwoFactorPassword.mockImplementationOnce(async () => {
			d.load("a new vek");
			return null;
		});
		await act(() => actions().unlock(PW, undefined, factor("BBBB")));
		expect(d.files.live).toEqual(d.file);
		expect(state().slotChanges).toBeNull();
	});

	it("goes after the emergency code opens the vault too", async () => {
		const d = platform([recovery, KEY_FILE], [stale]);
		const { actions, state } = await mount(d);
		vi.spyOn(console, "error").mockImplementation(() => {});
		await refusal(actions().unlock(PW, undefined, factor("AAAA")));
		await act(() => actions().unlockWithRecoveryCode("ABCD-EFGH-JKMN-PQRS"));
		expect(d.slotsNow()).toEqual([recovery]);
		expect(state().hasPasswordSlot).toBe(false);
	});
});

describe("the master password of a two-factor vault", () => {
	const unlocked = async (d: ReturnType<typeof platform>) => {
		const v = await mount(d);
		await act(() => v.actions().unlock(PW, undefined, factor("AAAA")));
		return v;
	};

	it("is asked for again as usual", async () => {
		const { actions } = await unlocked(platform([recovery, KEY_FILE], [good()]));
		expect(await actions().verifyMasterPassword(PW)).toBe(true);
		expect(await actions().verifyMasterPassword("no")).toBe(false);
	});

	it("isn't called wrong when nothing here can tell", async () => {
		const d = platform([recovery, KEY_FILE], [good()]);
		const { actions } = await unlocked(d);
		d.crypto.verifyTwoFactorPassword.mockResolvedValue(null);
		expect(await refusal(actions().verifyMasterPassword(PW))).toMatch(/^This version of Bramble/);
	});

	it("changes in every slot, in one write", async () => {
		const other = keyFileSlot("BBBB");
		const d = platform([recovery, KEY_FILE, other], [good(), good(other)]);
		const { actions } = await unlocked(d);
		await act(async () => void (await actions().changeMasterPassword(NEW_PW, PW)));
		expect(d.slotsNow().map((s) => s.kind)).toEqual([
			SLOT_KIND_RECOVERY,
			SLOT_KIND_TWO_FACTOR,
			SLOT_KIND_TWO_FACTOR,
		]);
		expect(d.files.bak).toEqual(d.file);
		expect(await actions().verifyMasterPassword(NEW_PW)).toBe(true);
		expect(await actions().verifyMasterPassword(PW)).toBe(false);
	});

	it("stays as it was when one slot can't come along", async () => {
		const other = keyFileSlot("BBBB");
		const d = platform([recovery, KEY_FILE, other], [good()]);
		const { actions } = await unlocked(d);
		expect(await refusal(actions().changeMasterPassword(NEW_PW, PW))).toMatch(
			/nothing was changed/,
		);
		expect(d.files.live).toEqual(d.file);
	});

	it("writes nothing when a slot wouldn't take the new one", async () => {
		const d = platform([recovery, KEY_FILE], [good()]);
		const { actions } = await unlocked(d);
		const before = { ...d.files };
		d.crypto.verifyTwoFactorPassword.mockResolvedValue(false);
		expect(await refusal(actions().changeMasterPassword(NEW_PW, PW))).toMatch(/^Not saved/);
		expect(d.files).toEqual(before);
	});

	it("goes back to the old file when the disk doesn't hold what was written", async () => {
		const d = platform([recovery, KEY_FILE], [good()]);
		const { actions } = await unlocked(d);
		const write = d.p.storage.writeVaultBlob;
		d.p.storage.writeVaultBlob = async () => {
			d.p.storage.writeVaultBlob = write;
			await write(encodeVaultBlob(testVaultBlob()) as Uint8Array<ArrayBuffer>);
		};
		expect(await refusal(actions().changeMasterPassword(NEW_PW, PW))).toMatch(/Couldn't save/);
		expect(d.files.live).toEqual(d.file);
	});
});

describe("what this version can't do to a two-factor vault", () => {
	it("is refused, and nothing changes", async () => {
		const d = platform([recovery, KEY_FILE], [good()]);
		const { actions } = await mount(d);
		await act(() => actions().unlock(PW, undefined, factor("AAAA")));
		const auth = { password: PW };
		for (const run of [
			() => actions().rotateSecret(PW),
			() => actions().registerWebauthnKey("Key", "securityKey", auth),
			() => actions().setMasterPassword(NEW_PW, auth),
			() => actions().disableMasterPassword(auth),
		]) {
			expect(await refusal(run())).toMatch(/for a vault with two-factor on/);
		}
		expect(d.crypto.rotateVek).not.toHaveBeenCalled();
		expect(d.files.live).toEqual(d.file);
	});
});

describe("a vault several people's passwords open", () => {
	const SAM = keyFileSlot("AAAA", 0x31);
	const ALEX = keyFileSlot("AAAA", 0x51);
	const robin: Slot = { ...passwordSlot(), slotId: fill(16, 0x91) };
	const kim: Slot = { ...passwordSlot(), slotId: fill(16, 0xb1) };
	const slots = [recovery, personSlot(1, SAM), personSlot(2, ALEX), robin, kim];
	const family = (inFile: Slot[] = slots) => {
		const d = platform(inFile, [
			[SAM, { password: "sam", vek: VEK }],
			[ALEX, { password: "alex", vek: VEK }],
		]);
		const opens = async (i: { password: string; slotIdB64: string }) =>
			i.password === (i.slotIdB64 === bytesToBase64(fill(16, 0x91)) ? "robin" : "kim");
		const load = d.crypto.unwrapVekPassword.getMockImplementation()!;
		d.crypto.unwrapVekPassword.mockImplementation(
			(async (i: never) => (await opens(i)) && load()) as never,
		);
		(d.crypto as unknown as Record<string, unknown>).verifyPasswordSlot = opens;
		return d;
	};
	const sameTries = (d: ReturnType<typeof platform>) =>
		[d.crypto.unwrapVekPassword, d.crypto.unwrapVekTwoFactor].map((f) =>
			(f.mock.calls as unknown as [{ sameTry?: boolean }][]).map(([i]) => i.sameTry ?? false),
		);

	it.each([
		["robin", undefined],
		["kim", undefined],
		["sam", factor("AAAA")],
		["alex", factor("AAAA")],
	])("opens for %s, and leaves everyone's way in", async (password, given) => {
		const d = family();
		const { actions, state } = await mount(d);
		expect(state().secondFactors).toMatchObject({ keyFile: true, notForAll: true });
		await act(() => actions().unlock(password, undefined, given));
		expect(state().isLocked).toBe(false);
		expect(state().slotChanges).toBeNull();
		expect(d.files.live).toEqual(d.file);
		expect(await actions().verifyMasterPassword(password)).toBe(true);
		expect(await actions().verifyMasterPassword("no")).toBe(false);
	});

	it("counts a password as one try, however many slots it's tried on", async () => {
		const d = family();
		const { actions } = await mount(d);
		expect(await refusal(actions().unlock("no", undefined, factor("AAAA")))).toBe(
			"Incorrect master password",
		);
		expect(sameTries(d)).toEqual([
			[false, true],
			[true, true],
		]);
	});

	it("says a second factor may be what's missing", async () => {
		const { actions, state } = await mount(family());
		expect(await refusal(actions().unlock("sam"))).toBe(
			"Incorrect master password, or it also needs your second factor.",
		);
		expect(state().isLocked).toBe(true);
	});

	it.each([
		["with a second factor among them", slots],
		["each alone", [recovery, robin, kim]],
	])("isn't given a new password or secret by this version, %s", async (_, inFile) => {
		const d = family(inFile);
		const { actions } = await mount(d);
		await act(() => actions().unlock("robin"));
		const auth = { password: "robin" };
		for (const run of [
			() => actions().changeMasterPassword(NEW_PW, "robin"),
			() => actions().setMasterPassword(NEW_PW, auth),
			() => actions().disableMasterPassword(auth),
			() => actions().rotateSecret("robin"),
		]) {
			expect(await refusal(run())).toMatch(/opens with more than one master password/);
		}
		expect(d.crypto.rotateVek).not.toHaveBeenCalled();
		expect(d.files.live).toEqual(d.file);
	});
});
