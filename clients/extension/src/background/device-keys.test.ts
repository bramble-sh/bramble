import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryStorageArea } from "../test/test-harness";

const host = vi.hoisted(() => ({
	vaultOpens: true,
	sendToOffscreen: vi.fn(),
	readAndDecodeVault: vi.fn(),
}));
vi.mock("./offscreen-client", () => ({ sendToOffscreen: host.sendToOffscreen }));
vi.mock("./vault-io", () => ({ readAndDecodeVault: host.readAndDecodeVault }));

const b64 = (fill: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));
const VEK_A = b64(0xa1);
const VEK_B = b64(0xb2);
const VEK_C = b64(0xc3);
const DEVICE = { publicKey: b64(1), secret: b64(2) };
const SIGNING = { publicKey: b64(3), secret: b64(4) };

let local: Record<string, unknown>;
let session: Record<string, unknown>;

function stubChrome(localSeed: Record<string, unknown> = {}, vek?: string) {
	local = { ...localSeed };
	session = vek ? { "vault.vek:v1": vek } : {};
	vi.stubGlobal("chrome", {
		storage: { local: memoryStorageArea(local), session: memoryStorageArea(session) },
	});
}

async function load() {
	vi.resetModules();
	const keys = await import("./device-keys");
	const vekStore = await import("./vek-store");
	await vekStore.vekStoreHydration;
	// The module's own copy, so a lock held here is the one it waits on.
	const { withVaultWriteLock } = await import("@core/vault/write-lock");
	return { ...keys, vekStore, withVaultWriteLock };
}

/** Install a VEK the way offscreen-client does. */
function install(
	m: Awaited<ReturnType<typeof load>>,
	vek: string,
	previous = m.vekStore.getVek("v1"),
) {
	return m.installVekWithSyncKeys("v1", previous, vek, () => m.vekStore.setVek("v1", vek));
}

const sealedCount = (key: string) => (local[key] as { sealed: string[] }).sealed.length;

beforeEach(() => {
	host.vaultOpens = true;
	host.readAndDecodeVault.mockImplementation(async () => ({
		slots: [],
		entriesIv: new Uint8Array(12),
		entriesCiphertext: new Uint8Array([1, 2, 3]),
	}));
	host.sendToOffscreen.mockImplementation(async (m: { type: string }) =>
		m.type === "CRYPTO_DECRYPT_OUTER" && host.vaultOpens
			? { ok: true, data: "{}" }
			: { ok: false, error: "aead::Error" },
	);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe("a sync key made on this device", () => {
	it("is stored sealed while the vault is unlocked", async () => {
		stubChrome({}, VEK_A);
		const m = await load();
		const state = await m.ensureSyncKey("device", "v1", async () => DEVICE);
		expect(state).toEqual({ status: "open", ...DEVICE });
		expect(local["sync.deviceKeypair:v1"]).toEqual({
			publicKey: DEVICE.publicKey,
			sealed: [expect.any(String)],
		});
		expect(JSON.stringify(local)).not.toContain(DEVICE.secret);
		expect(await m.openSyncKey("device", "v1")).toEqual({ status: "open", ...DEVICE });
	});

	it("is made once when asked for twice at the same time", async () => {
		stubChrome({}, VEK_A);
		const m = await load();
		const make = vi.fn(async () => DEVICE);
		const [a, b] = await Promise.all([
			m.ensureSyncKey("device", "v1", make),
			m.ensureSyncKey("device", "v1", make),
		]);
		expect(make).toHaveBeenCalledTimes(1);
		expect(a).toEqual(b);
	});

	it("stays only in memory until the vault it was made for has a key, then is sealed", async () => {
		stubChrome();
		const m = await load();
		await m.ensureSyncKey("signing", "v1", async () => SIGNING);
		expect(local).toEqual({});
		expect(await m.openSyncKey("signing", "v1")).toEqual({ status: "open", ...SIGNING });

		await install(m, VEK_A);
		expect(local["sync.signingKey:v1"]).toEqual({
			publicKey: SIGNING.publicKey,
			sealed: [expect.any(String)],
		});
		expect(JSON.stringify(local)).not.toContain(SIGNING.secret);
		expect(JSON.stringify(session)).not.toContain(SIGNING.secret);
		expect(await m.openSyncKey("signing", "v1")).toEqual({ status: "open", ...SIGNING });
	});

	it("is kept per vault", async () => {
		stubChrome({}, VEK_A);
		const m = await load();
		await m.ensureSyncKey("device", "v1", async () => DEVICE);
		expect(Object.keys(local)).toEqual(["sync.deviceKeypair:v1"]);
		expect(await m.openSyncKey("device", "v2")).toEqual({ status: "none" });
		expect(await m.syncPublicKey("device", "v2")).toBeNull();
	});

	it("isn't made when the caller says it mustn't be", async () => {
		stubChrome({}, VEK_A);
		const m = await load();
		expect(await m.ensureSyncKey("device", "v1", async () => null)).toEqual({ status: "none" });
		expect(local).toEqual({});
	});
});

describe("a key no copy opens", () => {
	const NEW = { publicKey: b64(5), secret: b64(6) };
	async function unreadable() {
		stubChrome({}, VEK_A);
		const sealed = await load();
		await sealed.ensureSyncKey("device", "v1", async () => DEVICE);
		stubChrome(local, VEK_B);
		return load();
	}

	it("gives way to a new one where one may be made", async () => {
		const m = await unreadable();
		expect(await m.ensureSyncKey("device", "v1", async () => NEW)).toEqual({
			status: "open",
			...NEW,
		});
		expect(local["sync.deviceKeypair:v1"]).toEqual({
			publicKey: NEW.publicKey,
			sealed: [expect.any(String)],
		});
		expect(await m.openSyncKey("device", "v1")).toEqual({ status: "open", ...NEW });
	});

	it("stays where none may be made", async () => {
		const m = await unreadable();
		const before = structuredClone(local);
		expect(await m.ensureSyncKey("device", "v1", async () => null)).toEqual({
			status: "unreadable",
			publicKey: DEVICE.publicKey,
		});
		expect(local).toEqual(before);
	});

	it("goes when its replacement can only be kept in memory", async () => {
		const m = await unreadable();
		// Locked while the new one was being made.
		await m.ensureSyncKey("device", "v1", async () => {
			await m.vekStore.removeVek("v1");
			return NEW;
		});
		expect(local["sync.deviceKeypair:v1"]).toBeUndefined();
		expect(await m.openSyncKey("device", "v1")).toEqual({ status: "open", ...NEW });
	});

	it("stays, and its replacement isn't kept, when that can't be stored while unlocked", async () => {
		const m = await unreadable();
		const before = structuredClone(local);
		Object.assign(chrome.storage.local, {
			set: vi.fn(async () => {
				throw new Error("QUOTA_BYTES quota exceeded");
			}),
		});
		await expect(m.ensureSyncKey("device", "v1", async () => NEW)).rejects.toThrow(/QUOTA/);
		expect(local).toEqual(before);
		expect(JSON.stringify(session)).not.toContain(NEW.secret);
		expect(await m.openSyncKey("device", "v1")).toEqual({
			status: "unreadable",
			publicKey: DEVICE.publicKey,
		});
	});
});

describe("a key stored plain by an older version", () => {
	const plain = {
		"sync.deviceKeypair:v1": { privateKey: DEVICE.secret, publicKey: DEVICE.publicKey },
		"sync.signingKey:v1": { secretKey: SIGNING.secret, publicKey: SIGNING.publicKey },
	};

	it("is sealed when the vault unlocks", async () => {
		stubChrome(plain);
		const m = await load();
		await install(m, VEK_A);
		expect(JSON.stringify(local)).not.toContain(DEVICE.secret);
		expect(JSON.stringify(local)).not.toContain(SIGNING.secret);
		expect(await m.openSyncKey("device", "v1")).toEqual({ status: "open", ...DEVICE });
		expect(await m.openSyncKey("signing", "v1")).toEqual({ status: "open", ...SIGNING });
	});

	it("stays as it was rather than kept as a copy that doesn't open", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.doMock("@core/util/aead", async (original) => ({
			...(await original<typeof import("@core/util/aead")>()),
			sealAesGcm: async () => new Uint8Array(40),
		}));
		try {
			stubChrome(plain);
			const m = await load();
			await install(m, VEK_A);
			expect(local).toEqual(plain);
			expect(await m.openSyncKey("device", "v1")).toEqual({ status: "open", ...DEVICE });
		} finally {
			vi.doUnmock("@core/util/aead");
			warn.mockRestore();
		}
	});

	it("is still used, and kept as it was, when it can't be sealed", async () => {
		stubChrome(plain, "VEK_EXPORTED");
		const m = await load();
		expect(await m.openSyncKey("device", "v1")).toEqual({ status: "open", ...DEVICE });
		expect(local["sync.deviceKeypair:v1"]).toEqual(plain["sync.deviceKeypair:v1"]);
	});
});

describe("the keys of a vault no longer on this device", () => {
	const record = (id: string) => ({ id, label: "", createdAt: 0 });
	const REGISTRY = {
		vaults: [record("v1"), { ...record("v2"), hidden: { at: 0, blobHash: "h", into: "v1" } }],
	};
	const plainDevice = { privateKey: DEVICE.secret, publicKey: DEVICE.publicKey };
	const plainSigning = { secretKey: SIGNING.secret, publicKey: SIGNING.publicKey };
	const kept = {
		"sync.deviceKeypair:v1": plainDevice,
		"sync.signingKey:v2": plainSigning,
		"sync.group:gone": "group",
		"sync.relay": "wss://relay.example",
	};
	const seed = (registry: unknown) => ({
		...kept,
		...(registry === null ? {} : { "vault.registry": registry }),
		// Left by a join that failed on an older version.
		"sync.deviceKeypair:gone": plainDevice,
		"sync.signingKey:gone": { publicKey: SIGNING.publicKey, sealed: ["AQ=="] },
	});
	const localArea = () =>
		(globalThis as unknown as { chrome: { storage: { local: Record<string, unknown> } } }).chrome
			.storage.local;

	it("are deleted, plain or sealed, and nothing else is", async () => {
		stubChrome(seed(REGISTRY));
		const m = await load();
		await m.dropOrphanedSyncKeys();
		expect(local).toEqual({ ...kept, "vault.registry": REGISTRY });
	});

	it("are found with getKeys where the browser has it, without reading every value", async () => {
		stubChrome(seed(REGISTRY));
		const area = localArea();
		const get = area.get as (keys?: unknown) => Promise<Record<string, unknown>>;
		area.getKeys = async () => Object.keys(local);
		area.get = (keys?: unknown) =>
			keys == null ? Promise.reject(new Error("read every value")) : get(keys);
		const m = await load();
		await m.dropOrphanedSyncKeys();
		expect(local).toEqual({ ...kept, "vault.registry": REGISTRY });
	});

	it.each([
		["there is no registry", null],
		["the registry doesn't read", { vaults: [{ id: "v1" }] }],
	])(
		"are left alone when %s, which tells nothing of which vaults are here",
		async (_, registry) => {
			stubChrome(seed(registry));
			const m = await load();
			await m.dropOrphanedSyncKeys();
			expect(local).toEqual(seed(registry));
		},
	);

	// A vault whose record is that new may still be getting its keys: the first storage migration
	// writes them before the registry, and two pages can both publish one.
	it("are left alone while a vault's record is new", async () => {
		const young = {
			vaults: [...REGISTRY.vaults, { ...record("v3"), createdAt: Date.now() - 1_000 }],
		};
		stubChrome(seed(young));
		const m = await load();
		await m.dropOrphanedSyncKeys();
		expect(local).toEqual(seed(young));
	});

	it("aren't confused with those of a vault added meanwhile", async () => {
		stubChrome(seed(REGISTRY));
		const area = localArea();
		const get = area.get as (keys?: unknown) => Promise<Record<string, unknown>>;
		let joined = false;
		area.get = async (keys?: unknown) => {
			const out = await get(keys);
			if (keys === "vault.registry" && !joined) {
				joined = true;
				// A join in another view: the vault's record first, then its keys.
				local["vault.registry"] = { vaults: [...REGISTRY.vaults, record("v3")] };
				local["sync.deviceKeypair:v3"] = plainDevice;
			}
			return out;
		};
		const m = await load();
		await m.dropOrphanedSyncKeys();
		expect(local["sync.deviceKeypair:v3"]).toEqual(plainDevice);
		expect(local).not.toHaveProperty("sync.deviceKeypair:gone");
	});
});

describe("a sealed key", () => {
	it("gives its public key while the vault is locked, and nothing else", async () => {
		stubChrome({}, VEK_A);
		const sealed = await load();
		await sealed.ensureSyncKey("device", "v1", async () => DEVICE);
		stubChrome(local);
		const m = await load();
		expect(await m.openSyncKey("device", "v1")).toEqual({
			status: "locked",
			publicKey: DEVICE.publicKey,
		});
		expect(await m.syncPublicKey("device", "v1")).toBe(DEVICE.publicKey);
	});

	it("doesn't open under another vault key", async () => {
		stubChrome({}, VEK_A);
		const sealed = await load();
		await sealed.ensureSyncKey("device", "v1", async () => DEVICE);
		stubChrome(local, VEK_B);
		expect(await (await load()).openSyncKey("device", "v1")).toEqual({
			status: "unreadable",
			publicKey: DEVICE.publicKey,
		});
	});

	it("doesn't open as another kind, for another vault or under another public key", async () => {
		stubChrome({}, VEK_A);
		const sealed = await load();
		await sealed.ensureSyncKey("device", "v1", async () => DEVICE);
		const record = local["sync.deviceKeypair:v1"] as { publicKey: string; sealed: string[] };
		stubChrome(
			{
				"sync.signingKey:v1": record,
				"sync.deviceKeypair:v2": record,
				"sync.deviceKeypair:v1": { ...record, publicKey: b64(9) },
			},
			VEK_A,
		);
		session["vault.vek:v2"] = VEK_A;
		const m = await load();
		expect((await m.openSyncKey("signing", "v1")).status).toBe("unreadable");
		expect((await m.openSyncKey("device", "v2")).status).toBe("unreadable");
		expect((await m.openSyncKey("device", "v1")).status).toBe("unreadable");
	});
});

describe("a vault key change", () => {
	async function sealedUnder(vek: string) {
		stubChrome({}, vek);
		const m = await load();
		await m.ensureSyncKey("device", "v1", async () => DEVICE);
		await m.ensureSyncKey("signing", "v1", async () => SIGNING);
		return m;
	}

	it("keeps the old copy and adds one under the new key", async () => {
		host.vaultOpens = false;
		const m = await sealedUnder(VEK_A);
		await install(m, VEK_B);
		expect(sealedCount("sync.deviceKeypair:v1")).toBe(2);
		expect(sealedCount("sync.signingKey:v1")).toBe(2);
		expect(await m.openSyncKey("device", "v1")).toEqual({ status: "open", ...DEVICE });

		// Undone, as a failed rotation is: the old key opens them still.
		await m.vekStore.clearAllVeks();
		await m.vekStore.setVek("v1", VEK_A);
		expect(await m.openSyncKey("signing", "v1")).toEqual({ status: "open", ...SIGNING });
	});

	it("seals a plain key under both keys", async () => {
		stubChrome(
			{ "sync.deviceKeypair:v1": { privateKey: DEVICE.secret, publicKey: DEVICE.publicKey } },
			VEK_A,
		);
		const m = await load();
		host.vaultOpens = false;
		await install(m, VEK_B);
		expect(sealedCount("sync.deviceKeypair:v1")).toBe(2);
		expect(JSON.stringify(local)).not.toContain(DEVICE.secret);
		await m.vekStore.clearAllVeks();
		await m.vekStore.setVek("v1", VEK_A);
		expect(await m.openSyncKey("device", "v1")).toEqual({ status: "open", ...DEVICE });
	});

	it("seals a key kept in memory under both keys", async () => {
		stubChrome();
		const m = await load();
		await m.ensureSyncKey("signing", "v1", async () => SIGNING);
		await m.vekStore.setVek("v1", VEK_A);
		host.vaultOpens = false;
		await install(m, VEK_B);
		expect(sealedCount("sync.signingKey:v1")).toBe(2);
		expect(JSON.stringify(session)).not.toContain(SIGNING.secret);
		await m.vekStore.clearAllVeks();
		await m.vekStore.setVek("v1", VEK_A);
		expect(await m.openSyncKey("signing", "v1")).toEqual({ status: "open", ...SIGNING });
	});

	it("is refused, installing nothing, when the copy can't be written", async () => {
		const m = await sealedUnder(VEK_A);
		const before = structuredClone(local);
		Object.assign(chrome.storage.local, {
			set: vi.fn(async () => {
				throw new Error("QUOTA_BYTES quota exceeded");
			}),
		});
		await expect(install(m, VEK_B)).rejects.toThrow(/^vek_persistence_failed/);
		expect(local).toEqual(before);
		expect(m.vekStore.getVek("v1")).toBe(VEK_A);
	});

	it("leaves a key the old vault key didn't open alone", async () => {
		const m = await sealedUnder(VEK_C);
		const before = structuredClone(local);
		await install(m, VEK_B, VEK_A);
		expect(local).toEqual(before);
	});

	it("holds off other work on the keys until the new key is in", async () => {
		stubChrome({}, VEK_A);
		const m = await load();
		await m.ensureSyncKey("device", "v1", async () => DEVICE);
		let letIn!: () => void;
		const gate = new Promise<void>((r) => (letIn = r));
		const replacing = m.installVekWithSyncKeys("v1", VEK_A, VEK_B, async () => {
			await gate;
			return m.vekStore.setVek("v1", VEK_B);
		});
		// Carried, so the install is waiting to set the new key.
		await vi.waitFor(() => expect(sealedCount("sync.deviceKeypair:v1")).toBe(2));
		const made = m.ensureSyncKey("signing", "v1", async () => SIGNING);
		await new Promise((r) => setTimeout(r, 10));
		expect(local["sync.signingKey:v1"]).toBeUndefined();
		letIn();
		expect(await replacing).toBe(true);
		await made;
		expect(await m.openSyncKey("signing", "v1")).toEqual({ status: "open", ...SIGNING });
	});

	it("still seals the other key, and stands, when sealing one fails", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		stubChrome({
			"sync.deviceKeypair:v1": { privateKey: DEVICE.secret, publicKey: DEVICE.publicKey },
			"sync.signingKey:v1": { secretKey: SIGNING.secret, publicKey: SIGNING.publicKey },
		});
		const m = await load();
		const get = chrome.storage.session.get.bind(chrome.storage.session);
		Object.assign(chrome.storage.session, {
			get: vi.fn(async (keys: string) => {
				if (String(keys).startsWith("sync.deviceKeypair")) throw new Error("session gone");
				return get(keys);
			}),
		});
		expect(await install(m, VEK_A)).toBe(true);
		expect(local["sync.signingKey:v1"]).toEqual({
			publicKey: SIGNING.publicKey,
			sealed: [expect.any(String)],
		});
		expect(m.vekStore.getVek("v1")).toBe(VEK_A);
		expect(warn).toHaveBeenCalled();
		warn.mockRestore();
	});

	it("opens a key whose copy in memory can't be cleared", async () => {
		stubChrome();
		const m = await load();
		await m.ensureSyncKey("signing", "v1", async () => SIGNING);
		Object.assign(chrome.storage.session, {
			remove: vi.fn(async () => {
				throw new Error("session gone");
			}),
		});
		await install(m, VEK_A);
		expect(await m.openSyncKey("signing", "v1")).toEqual({ status: "open", ...SIGNING });
	});
});

describe("the old copies", () => {
	async function sealedUnderA() {
		stubChrome({}, VEK_A);
		const m = await load();
		await m.ensureSyncKey("device", "v1", async () => DEVICE);
		return m;
	}
	/** Locked, then unlocked with `vek`. */
	async function unlockWith(m: Awaited<ReturnType<typeof load>>, vek: string) {
		await m.vekStore.clearAllVeks();
		await install(m, vek);
	}
	const settled = () => new Promise((r) => setTimeout(r, 10));

	it("go once the key change that added them lets go of the vault", async () => {
		const m = await sealedUnderA();
		let release!: () => void;
		const held = m.withVaultWriteLock(() => new Promise<void>((r) => (release = r)));
		await install(m, VEK_B);
		await settled();
		expect(sealedCount("sync.deviceKeypair:v1")).toBe(2);
		release();
		await held;
		await vi.waitFor(() => expect(sealedCount("sync.deviceKeypair:v1")).toBe(1));
		await m.vekStore.clearAllVeks();
		await m.vekStore.setVek("v1", VEK_A);
		expect((await m.openSyncKey("device", "v1")).status).toBe("unreadable");
	});

	it("stay while the vault on disk doesn't open under the loaded key, and opening them leaves it be", async () => {
		const m = await sealedUnderA();
		host.vaultOpens = false;
		await install(m, VEK_B);
		await settled();
		host.sendToOffscreen.mockClear();
		expect((await m.openSyncKey("device", "v1")).status).toBe("open");
		await settled();
		expect(sealedCount("sync.deviceKeypair:v1")).toBe(2);
		expect(host.sendToOffscreen).not.toHaveBeenCalled();
	});

	it("go at the next unlock after a key change is undone, taking the new key's", async () => {
		const m = await sealedUnderA();
		host.vaultOpens = false;
		await install(m, VEK_B);
		await settled();
		host.vaultOpens = true;
		await unlockWith(m, VEK_A);
		await vi.waitFor(() => expect(sealedCount("sync.deviceKeypair:v1")).toBe(1));
		expect(await m.openSyncKey("device", "v1")).toEqual({ status: "open", ...DEVICE });
	});

	it("never take the last copy that opens", async () => {
		const m = await sealedUnderA();
		host.vaultOpens = false;
		await install(m, VEK_B);
		host.vaultOpens = true;
		await unlockWith(m, VEK_C);
		await settled();
		expect(sealedCount("sync.deviceKeypair:v1")).toBe(2);
	});

	it("stay when the vault key changes again while the vault is being checked", async () => {
		const m = await sealedUnderA();
		let answer!: () => void;
		host.sendToOffscreen.mockImplementationOnce(
			() => new Promise((r) => (answer = () => r({ ok: true, data: "{}" }))),
		);
		await install(m, VEK_B);
		await vi.waitFor(() => expect(host.sendToOffscreen).toHaveBeenCalled());
		await install(m, VEK_C);
		answer();
		await settled();
		expect(await m.openSyncKey("device", "v1")).toEqual({ status: "open", ...DEVICE });
	});
});
