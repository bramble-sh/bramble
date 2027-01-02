/** @vitest-environment happy-dom */
// Several vaults open at once: a slow read or write for one can finish after another took its place
// on screen, with its key still working. Neither vault may show, publish or save the other's
// entries. See docs/multiple-vaults.md "Keeping several vaults open".
import { act, cleanup, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ToastProvider } from "../app/components/ui/toast";
import type { Platform } from "../context/PlatformContext";
import type { EntriesPayload } from "../sync";
import { mountVault } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { usePendingHandoffs } from "./usePendingHandoffs";
import type { LoginEntryData, PasskeyCredential } from "./useVault";

afterEach(cleanup);

// A file is its entries section alone, whose bytes say which vault's key sealed it.
vi.mock("../vault-format", async (importOriginal) => ({
	...(await importOriginal<typeof import("../vault-format")>()),
	decodeVaultBlob: (bytes: Uint8Array) => ({
		slots: [
			{
				kind: 0x01,
				slotId: new Uint8Array(16),
				salt: new Uint8Array(16),
				verifier: new Uint8Array(32),
				wrapIv: new Uint8Array(12),
				wrappedVek: new Uint8Array(32),
			},
		],
		entriesIv: new Uint8Array(12),
		entriesCiphertext: bytes,
	}),
	encodeVaultBlob: (blob: { entriesCiphertext: Uint8Array }) => blob.entriesCiphertext,
}));

const login = (name: string): LoginEntryData =>
	({ type: "login", name, urls: [], username: "u", password: "p" }) as LoginEntryData;
const seal = (id: string, text: string) => btoa(`${id}|${text}`);
const unseal = (id: string, sealed: string) => {
	const text = atob(sealed);
	if (!text.startsWith(`${id}|`)) throw new Error(`sealed for another vault than ${id}`);
	return text.slice(id.length + 1);
};
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

function makePlatform({ conflict = false } = {}) {
	const version = (id: string, name: string, node: string) => {
		const hlc = { wall: 1, counter: 0, node };
		return {
			id: `${id}-entry`,
			ciphertext: seal(id, JSON.stringify(login(name))),
			iv: "i",
			wrappedDek: "w",
			dekIv: "d",
			hlc,
			vv: { [node]: hlc },
		};
	};
	const payload = (id: string, name: string): EntriesPayload => ({
		entries: [version(id, name, "n")],
		tombstones: [],
		...(conflict ? { conflicts: [version(id, `${name}, elsewhere`, "m")] } : {}),
	});
	const disk = new Map<string, Uint8Array>([
		["vault-1", bytes(seal("vault-1", JSON.stringify(payload("vault-1", "Mine"))))],
		["vault-2", bytes(seal("vault-2", JSON.stringify(payload("vault-2", "Theirs"))))],
	]);
	const meta = new Map<string, unknown>([
		[
			VAULT_REGISTRY_KEY,
			{
				vaults: [
					{ id: "vault-1", label: "One", createdAt: 1 },
					{ id: "vault-2", label: "Two", createdAt: 2 },
				],
			},
		],
	]);
	const gates = new Map<string, { reached: () => void; until: Promise<void> }>();
	/** Parks the next call of `step`, until released. */
	const hold = (step: string) => {
		let release!: () => void;
		let reached!: () => void;
		const parked = new Promise<void>((r) => {
			reached = r;
		});
		gates.set(step, { reached, until: new Promise<void>((r) => (release = r)) });
		return { parked, release };
	};
	const pass = async (step: string) => {
		const gate = gates.get(step);
		gates.delete(step);
		gate?.reached();
		await gate?.until;
	};
	const cryptoOf = (id: string) => ({
		isLocked: async () => false,
		onExternalLock: () => () => {},
		onExternalChange: () => () => {},
		closeVault: async () => {},
		lock: async () => {},
		encryptEntry: async (json: string) => ({
			ciphertext: seal(id, json),
			iv: "i",
			wrappedDek: "w",
			dekIv: "d",
		}),
		encryptWithVek: async (text: string) => ({
			iv: "AAAAAAAAAAAAAAAA",
			ciphertext: seal(id, text),
		}),
		decryptWithVek: async (_iv: string, sealed: string) => {
			await pass(`read ${id}`);
			return unseal(id, sealed);
		},
		decryptEntries: async (arr: { ciphertext: string }[]) =>
			arr.map((e) => unseal(id, e.ciphertext)),
	});
	const published = new Map<string, string[]>();
	const autofillOf = (id: string) => ({
		clearIndex: async () => {},
		beginIndexUpdate: async () => {
			await pass(`lease ${id}`);
			return undefined;
		},
		setIndex: async (entries: { name?: string }[]) => {
			published.set(
				id,
				entries.map((e) => JSON.stringify(e)),
			);
		},
	});
	let onProviderEnabled: (() => void) | undefined;
	/** Passkeys the credential provider left, by the vault they were made in. */
	const queued = new Map<string, PasskeyCredential[]>();
	const onScreen: (string | null)[] = [];
	const platform = {
		target: "chromium",
		storage: {
			getMeta: async (k: string) => meta.get(k),
			setMeta: async (k: string, v: unknown) => void meta.set(k, v),
			removeMeta: async (k: string) => void meta.delete(k),
			hasVaultHandle: async () => true,
			readVaultBlob: async (id: string) => disk.get(id),
			writeVaultBlob: async (b: Uint8Array, id: string) => {
				await pass(`write ${id}`);
				disk.set(id, b);
			},
			restoreVaultFromBackup: async () => false,
			readQuarantine: async () => null,
			writeQuarantine: async () => {},
		},
		crypto: { ...cryptoOf("vault-1"), withVault: cryptoOf },
		autofill: {
			...autofillOf("vault-1"),
			withVault: autofillOf,
			onProviderEnabled: (cb: () => void) => {
				onProviderEnabled = cb;
				return () => {};
			},
		},
		shell: {
			setActiveVault: async () => {},
			getActiveVault: async () => "vault-1",
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
			setVaultOnScreen: (id: string | null) => onScreen.push(id),
			consumePendingPasskeys: async (id: string) => queued.get(id)?.splice(0) ?? [],
			returnPendingPasskeys: async (id: string, back: PasskeyCredential[]) =>
				void queued.set(id, [...back, ...(queued.get(id) ?? [])]),
		},
		clipboard: {},
	} as unknown as Platform;
	const namesOnDisk = (id: string): string[] => {
		const sealed = btoa(String.fromCharCode(...disk.get(id)!));
		const { entries } = JSON.parse(unseal(id, sealed)) as EntriesPayload;
		return entries.map((e) => JSON.parse(unseal(id, e.ciphertext)).name).sort();
	};
	return {
		platform,
		hold,
		namesOnDisk,
		published,
		queued,
		onScreen,
		providerEnabled: () => onProviderEnabled?.(),
	};
}

async function onVault1(opts?: Parameters<typeof makePlatform>[0], beside?: ReactNode) {
	const p = makePlatform(opts);
	const m = mountVault(p.platform, beside);
	const shows = (...names: string[]) =>
		waitFor(() => {
			expect(m.state().vaultOpen).toBe(true);
			expect(
				m
					.state()
					.entries.map((e) => ("name" in e ? e.name : ""))
					.sort(),
			).toEqual(names);
		});
	await shows("Mine");
	return { ...p, ...m, shows };
}

it("a save finishing after a switch lands in its own vault, and never shows in the other", async () => {
	const v = await onVault1();
	const write = v.hold("write vault-1");
	const saved = v.actions().addEntry(login("Late"));
	await write.parked;
	await act(() => v.actions().switchVault("vault-2"));
	await v.shows("Theirs");

	await act(async () => {
		write.release();
		await saved;
	});
	await v.shows("Theirs");
	expect(v.namesOnDisk("vault-1")).toEqual(["Late", "Mine"]);

	await act(() => v.actions().addEntry(login("Next")));
	expect(v.namesOnDisk("vault-2")).toEqual(["Next", "Theirs"]);
	await act(() => v.actions().switchVault("vault-1"));
	await v.shows("Late", "Mine");
});

it("refuses a save from the vault left, rather than write the other's entries into its file", async () => {
	const v = await onVault1();
	const left = v.actions();
	await act(() => left.switchVault("vault-2"));
	await v.shows("Theirs");

	await expect(left.addEntry(login("Stray"))).rejects.toThrow();
	await expect(left.deleteEntries(["vault-2-entry"])).rejects.toThrow();
	expect(v.namesOnDisk("vault-1")).toEqual(["Mine"]);
	expect(v.namesOnDisk("vault-2")).toEqual(["Theirs"]);
	await v.shows("Theirs");
});

it("a reload after a save in the vault left can't take the place of the one on screen", async () => {
	const v = await onVault1({ conflict: true });
	const left = v.actions();
	const write = v.hold("write vault-1");
	const read = v.hold("read vault-2");
	const saved = left.updateEntry("vault-1-entry", login("Mine"));
	await write.parked;
	await act(() => left.switchVault("vault-2"));
	await read.parked;

	// The entry is in conflict, so this save reads its vault again.
	await act(async () => {
		write.release();
		await saved;
	});
	await act(async () => read.release());
	await v.shows("Theirs");
});

it("never publishes one vault's logins as another's suggestions", async () => {
	const v = await onVault1();
	const lease = v.hold("lease vault-1");
	v.providerEnabled();
	await lease.parked;
	await act(() => v.actions().switchVault("vault-2"));
	await v.shows("Theirs");
	await act(async () => lease.release());

	expect(v.published.get("vault-1")?.join()).not.toContain("Theirs");
	expect(v.published.get("vault-2")?.join()).toContain("Theirs");
});

const passkey = (site: string): PasskeyCredential => ({
	credentialId: btoa(site),
	rpId: site,
	rpName: site,
	userHandle: btoa("user"),
	userName: "ama@example.com",
	alg: -7,
	publicKeyCose: btoa("public"),
	privateKey: btoa("private"),
	signCount: 0,
	createdAt: 1,
});

function Handoffs() {
	usePendingHandoffs();
	return null;
}
const handoffs = (
	<ToastProvider>
		<Handoffs />
	</ToastProvider>
);

it("a passkey waiting for one vault is never saved in the one switched to", async () => {
	const v = await onVault1(undefined, handoffs);
	const write = v.hold("write vault-1");
	v.queued.set("vault-1", [passkey("first.example"), passkey("second.example")]);
	v.queued.set("vault-2", [passkey("theirs.example")]);
	act(() => void document.dispatchEvent(new Event("visibilitychange")));
	await write.parked;
	await act(() => v.actions().switchVault("vault-2"));
	await v.shows("Theirs");

	await act(async () => write.release());
	await waitFor(() => expect(v.namesOnDisk("vault-2")).toEqual(["Theirs", "theirs.example"]));
	expect(v.namesOnDisk("vault-1")).toEqual(["Mine", "first.example"]);
	expect(v.queued.get("vault-1")?.map((p) => p.rpId)).toEqual(["second.example"]);

	await act(() => v.actions().switchVault("vault-1"));
	await waitFor(() =>
		expect(v.namesOnDisk("vault-1")).toEqual(["Mine", "first.example", "second.example"]),
	);
});

it("a passkey whose save fails waits for the next try, and the others are saved", async () => {
	const v = await onVault1(undefined, handoffs);
	const { storage } = v.platform;
	const write = storage.writeVaultBlob;
	const failed = vi.fn().mockRejectedValueOnce(new Error("disk full"));
	storage.writeVaultBlob = async (...args) => {
		await failed();
		return write(...args);
	};
	v.queued.set("vault-1", [passkey("first.example"), passkey("second.example")]);
	const back = () => act(() => void document.dispatchEvent(new Event("visibilitychange")));
	back();
	await waitFor(() => expect(v.namesOnDisk("vault-1")).toEqual(["Mine", "second.example"]));
	await waitFor(() =>
		expect(v.queued.get("vault-1")?.map((p) => p.rpId)).toEqual(["first.example"]),
	);

	back();
	await waitFor(() =>
		expect(v.namesOnDisk("vault-1")).toEqual(["Mine", "first.example", "second.example"]),
	);
	expect(v.queued.get("vault-1")).toEqual([]);
});

it("tells the app which vault is on screen, and not of a lock screen a switch never shows", async () => {
	const v = await onVault1();
	await act(() => v.actions().switchVault("vault-2"));
	await v.shows("Theirs");
	expect(v.onScreen).toEqual(["vault-1", "vault-2"]);
	await act(() => v.actions().lock());
	expect(v.onScreen).toEqual(["vault-1", "vault-2", null]);
});
