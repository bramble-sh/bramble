import type { Entry } from "@core/hooks/useVault";
import {
	decodeEntriesPayload,
	decodeRoster,
	emptyEntriesPayload,
	encodeRoster,
	type Hlc,
	nextCausal,
} from "@core/sync";
import { testVaultBytes } from "@core/test/vault-fixtures";
import { bytesToBase64 } from "@core/util/bytes";
import { withPartStamps } from "@core/vault/parts";
import {
	addVault,
	EMPTY_REGISTRY,
	VAULT_REGISTRY_KEY,
	type VaultRegistry,
} from "@core/vault/vault-registry";
import { type EncryptedEntry, encodeVaultBlob, SLOT_KIND_PASSWORD } from "@core/vault-format";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVE_VAULT_SESSION_KEY } from "../session-keys";
import { memoryStorageArea } from "../test/test-harness";

// Capture what the background hands the offscreen host. The rest of the background wiring is
// stubbed so importing ./sync doesn't drag in the router/offscreen machinery.
const { sendToOffscreen } = vi.hoisted(() => ({
	// Typed with the message param so `.mock.calls[i][0]` is the sent message, not an empty tuple.
	sendToOffscreen: vi.fn((_message: { type?: string; payload?: Record<string, unknown> }) =>
		Promise.resolve({ ok: true }),
	),
}));
vi.mock("./offscreen-client", () => ({
	sendToOffscreen,
	setInProcessSyncBridge: vi.fn(),
	useOffscreenDoc: false,
	ensureOffscreen: vi.fn(async () => {}),
	markOffscreenKey: vi.fn(),
}));
const { extensionOnlyHandlers } = vi.hoisted(() => ({ extensionOnlyHandlers: new Set<unknown>() }));
vi.mock("./router", () => ({
	on: vi.fn(),
	onPrefix: vi.fn(),
	extensionOnly: (fn: unknown) => {
		extensionOnlyHandlers.add(fn);
		return fn;
	},
	setReady: vi.fn(),
}));
const keepalive = vi.hoisted(() => ({
	keepEventPageAlive: vi.fn(),
	releaseEventPage: vi.fn(),
	eventPageKeptAlive: vi.fn(() => false),
}));
vi.mock("./event-page-keepalive", () => keepalive);
vi.mock("../offscreen-core", () => ({ setSyncBridge: vi.fn() }));
vi.mock("./sync-clock", () => ({ witnessStamp: vi.fn(async () => {}), witnessStamps: vi.fn() }));

// chrome stub with local + session storage, alarms, and runtime (./sync adds a status listener at
// import). No `offscreen` key -> the code treats the host as suspend-y and arms the keepalive alarm.
//
// `runtime` also has to carry getURL, id and onConnect: ./sync imports ./desktop-link, which
// registers a port listener at import and resolves the extension origin through ../sender. An
// https stand-in for getURL, because Node gives chrome-extension:// an opaque origin.
function stubChrome(
	localSeed: Record<string, unknown> = {},
	sessionSeed: Record<string, unknown> = {},
) {
	const local = { ...localSeed };
	const session = { ...sessionSeed };
	const sendMessage = vi.fn(async (_message: unknown) => {});
	vi.stubGlobal("chrome", {
		storage: { local: memoryStorageArea(local), session: memoryStorageArea(session) },
		alarms: { create: vi.fn(), clear: vi.fn(async () => {}) },
		runtime: {
			onMessage: { addListener: vi.fn() },
			onConnect: { addListener: vi.fn() },
			id: "bramble-test",
			getURL: (p: string) => `https://bramble-test.example/${p}`,
			sendMessage,
		},
	});
	return { local, session, sendMessage };
}

async function loadSync() {
	vi.resetModules();
	return import("./sync");
}

const roster = (label: string) => ({
	devices: [
		{ id: label, publicKey: label, label, addedAt: 0, hlc: { wall: 0, counter: 0, node: label } },
	],
	revoked: [],
});
const two: VaultRegistry = addVault(
	addVault(EMPTY_REGISTRY, { id: "a", label: "", createdAt: 1 }),
	{
		id: "b",
		label: "",
		createdAt: 2,
	},
);

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

type Handler = (m: unknown) => Promise<{ ok: boolean; data?: unknown; error?: string }>;
/** The handler ./sync registers for `type`, from a fresh import. */
async function handler(type: string): Promise<Handler> {
	await loadSync();
	const { on } = await import("./router");
	const call = vi.mocked(on).mock.calls.find((c) => c[0] === type);
	if (!call) throw new Error(`no ${type} handler`);
	return call[1] as unknown as Handler;
}

describe("maybeStartSync (per-vault)", () => {
	it("syncs the active vault's group, not the primary's", async () => {
		// Primary "a" (flat keys) and active "b" (namespaced) each have their own group + keypair.
		stubChrome(
			{
				[VAULT_REGISTRY_KEY]: two,
				"sync.group": { groupKey: "GROUP_A", roster: roster("a") },
				"sync.deviceKeypair": { privateKey: "apriv", publicKey: "apub" },
				"sync.group:b": { groupKey: "GROUP_B", roster: roster("b") },
				"sync.deviceKeypair:b": { privateKey: "bpriv", publicKey: "bpub" },
			},
			{ [ACTIVE_VAULT_SESSION_KEY]: "b", "sync.openedVault": "b" },
		);
		const { maybeStartSync } = await loadSync();
		await maybeStartSync();

		const rosterSync = sendToOffscreen.mock.calls
			.map((c) => c[0])
			.find((m) => m.type === "SYNC_ROSTER_SYNC");
		expect(rosterSync).toBeDefined();
		expect(rosterSync?.payload?.groupKeyB64).toBe("GROUP_B");
		expect(rosterSync?.payload?.devicePrivB64).toBe("bpriv");
		expect(rosterSync?.payload?.devicePubB64).toBe("bpub");
	});

	it("does not start sync when the active vault has no group (even if the primary does)", async () => {
		stubChrome(
			{
				[VAULT_REGISTRY_KEY]: two,
				"sync.group": { groupKey: "GROUP_A", roster: roster("a") },
				"sync.deviceKeypair": { privateKey: "apriv", publicKey: "apub" },
			},
			{ [ACTIVE_VAULT_SESSION_KEY]: "b", "sync.openedVault": "b" },
		);
		const { maybeStartSync } = await loadSync();
		await maybeStartSync();

		const started = sendToOffscreen.mock.calls.some((c) => c[0].type === "SYNC_ROSTER_SYNC");
		expect(started).toBe(false);
	});

	it("records why sync didn't start for the Devices page, and clears it once it does", async () => {
		stubChrome(
			{
				[VAULT_REGISTRY_KEY]: two,
				"sync.group:b": { groupKey: "GROUP_B", roster: roster("b") },
				"sync.deviceKeypair:b": { privateKey: "bpriv", publicKey: "bpub" },
				"sync.relay": "relay.example.com",
			},
			{ [ACTIVE_VAULT_SESSION_KEY]: "b", "sync.openedVault": "b" },
		);
		const stopped = async () =>
			(await chrome.storage.local.get("sync.stopped:b"))["sync.stopped:b"];
		sendToOffscreen.mockImplementation(async (m) =>
			m.type === "SYNC_ROSTER_SYNC"
				? { ok: false, error: "Error: the relay URL isn't valid" }
				: { ok: true },
		);
		const { maybeStartSync, stopSync } = await loadSync();
		await maybeStartSync();
		expect(await stopped()).toBe("relay");

		sendToOffscreen.mockImplementation(async () => ({ ok: true }));
		await stopSync();
		await maybeStartSync();
		expect(await stopped()).toBeUndefined();
	});

	it("does not resume a held sync start after stopSync wins", async () => {
		stubChrome(
			{
				[VAULT_REGISTRY_KEY]: two,
				"sync.group:b": { groupKey: "GROUP_B", roster: roster("b") },
				"sync.deviceKeypair:b": { privateKey: "bpriv", publicKey: "bpub" },
			},
			{ [ACTIVE_VAULT_SESSION_KEY]: "b", "sync.openedVault": "b" },
		);
		const chrome = globalThis.chrome as any;
		const originalGet = chrome.storage.local.get;
		let releaseGroup: ((value: unknown) => void) | undefined;
		chrome.storage.local.get = vi.fn((key: string) => {
			if (key === "sync.group:b") {
				return new Promise((resolve) => {
					releaseGroup = resolve;
				});
			}
			return originalGet(key);
		});
		const { maybeStartSync, stopSync } = await loadSync();
		const starting = maybeStartSync();
		await vi.waitFor(() => expect(releaseGroup).toBeTypeOf("function"));
		await stopSync();
		releaseGroup?.({ "sync.group:b": { groupKey: "GROUP_B", roster: roster("b") } });
		await starting;
		expect(sendToOffscreen.mock.calls.some((c) => c[0].type === "SYNC_ROSTER_SYNC")).toBe(false);
	});
});

// Issue #230: what an unlock does, without having to lock first.
describe("restartSync", () => {
	/** Load ./sync with vault `vaultId` active, opened, and (unless `locked`) holding its key. */
	async function load(vaultId: string, { locked = false } = {}) {
		stubChrome(seedTwoVaults(), {
			[ACTIVE_VAULT_SESSION_KEY]: vaultId,
			"sync.openedVault": vaultId,
			...(locked ? {} : { [`vault.vek:${vaultId}`]: "vek" }),
		});
		const sync = await loadSync();
		await (await import("./vek-store")).vekStoreHydration;
		return sync;
	}
	const sent = () =>
		sendToOffscreen.mock.calls.map((c) => c[0]).filter((m) => m.type?.startsWith("SYNC_"));

	it("stops this vault's sessions and starts them again, leaving a pairing alone", async () => {
		const sync = await load("a");
		await sync.maybeStartSync();
		sendToOffscreen.mockClear();

		await sync.restartSync();

		expect(sent().map((m) => m.type)).toEqual(["SYNC_ROSTER_STOP", "SYNC_ROSTER_SYNC"]);
		expect(sent()[0]?.payload).toEqual({ keepVaultId: null });
		expect(sent()[1]?.payload?.vaultId).toBe("a");
	});

	it("touches nothing while the vault is locked", async () => {
		const sync = await load("a", { locked: true });

		await expect(sync.restartSync()).rejects.toThrow("the vault is locked");
		expect(sent()).toEqual([]);
	});
});

// A view tearing sync down (Disconnect, a key rotation, pairing again) must leave the background
// free to start it again: a vault that then joins a new group in the same unlock has to sync in it.
describe("a disconnect from a view", () => {
	it("lets the vault's next group start syncing", async () => {
		stubChrome(seedTwoVaults(), { [ACTIVE_VAULT_SESSION_KEY]: "a", "sync.openedVault": "a" });
		const sync = await loadSync();
		const { on } = await import("./router");
		await sync.maybeStartSync();
		const disconnect = (
			on as unknown as { mock: { calls: [string, (m: unknown) => unknown][] } }
		).mock.calls.find(([type]) => type === "SYNC_DISCONNECT")?.[1];
		await disconnect?.({ type: "SYNC_DISCONNECT" });
		expect(types()).toContain("SYNC_DISCONNECT");
		sendToOffscreen.mockClear();

		await chrome.storage.local.set({
			"sync.group:a": { groupKey: "NEW_GROUP", roster: roster("a") },
		});
		await sync.maybeStartSync();

		const start = sendToOffscreen.mock.calls.find((c) => c[0].type === "SYNC_ROSTER_SYNC");
		expect(start?.[0].payload?.groupKeyB64).toBe("NEW_GROUP");
	});
});

/** Two vaults, each in its own sync group with its own device keypair. */
const seedTwoVaults = () => ({
	[VAULT_REGISTRY_KEY]: two,
	"sync.group:a": { groupKey: "GROUP_A", roster: roster("a") },
	"sync.deviceKeypair:a": { privateKey: "apriv", publicKey: "apub" },
	"sync.group:b": { groupKey: "GROUP_B", roster: roster("b") },
	"sync.deviceKeypair:b": { privateKey: "bpriv", publicKey: "bpub" },
});

const types = () => sendToOffscreen.mock.calls.map((c) => c[0].type);

describe("sync is pinned to one vault", () => {
	it("hands the host the vault id it starts for", async () => {
		stubChrome(seedTwoVaults(), { [ACTIVE_VAULT_SESSION_KEY]: "a", "sync.openedVault": "a" });
		const sync = await loadSync();
		await sync.maybeStartSync();
		const start = sendToOffscreen.mock.calls.find((c) => c[0].type === "SYNC_ROSTER_SYNC");
		expect(start?.[0].payload?.vaultId).toBe("a");
	});

	it("a session for a vault that isn't active does nothing", async () => {
		stubChrome(seedTwoVaults(), { [ACTIVE_VAULT_SESSION_KEY]: "b" });
		const sync = await loadSync();
		expect(await sync.syncApplyRemote("a", JSON.stringify(emptyEntriesPayload()))).toBe(false);
		expect(types()).not.toContain("CRYPTO_DECRYPT_OUTER");
		// An empty device list, not "", so the host's gate can't fall back to its start-time list.
		expect(decodeRoster(await sync.syncLocalRoster("a")).devices).toEqual([]);
	});

	it.each([
		["its vault's seal", "a", { "vault.vek:a": "VEK" }, "01".repeat(16)],
		["none while that is locked", "a", {}, null],
		["none once another is open", "b", { "vault.vek:a": "VEK" }, null],
	])("gives a session %s", async (_what, active, keys, seal) => {
		const blob = { "vault-blob-b64:a": btoa("\x01".repeat(32)) };
		stubChrome({ ...seedTwoVaults(), ...blob }, { [ACTIVE_VAULT_SESSION_KEY]: active, ...keys });
		const asked = await handler("SYNC_LOCAL_SEAL");
		await (await import("./vek-store")).vekStoreHydration;
		expect(await asked({ payload: { vaultId: "a" } })).toEqual({ ok: true, data: seal });
		const { setInProcessSyncBridge } = await import("./offscreen-client");
		const [inProcess] = vi.mocked(setInProcessSyncBridge).mock.calls.at(-1)!;
		expect(await inProcess.fetchLocalSeal?.("a")).toBe(seal);
	});

	it("restarts for the new vault when running for another", async () => {
		stubChrome(seedTwoVaults(), { [ACTIVE_VAULT_SESSION_KEY]: "a", "sync.openedVault": "a" });
		const sync = await loadSync();
		await sync.maybeStartSync();
		await chrome.storage.session.set({ [ACTIVE_VAULT_SESSION_KEY]: "b", "sync.openedVault": "b" });
		await sync.maybeStartSync();
		const stop = sendToOffscreen.mock.calls.find((c) => c[0].type === "SYNC_ROSTER_STOP");
		expect(stop?.[0].payload).toEqual({ keepVaultId: "b" });
		const starts = sendToOffscreen.mock.calls.filter((c) => c[0].type === "SYNC_ROSTER_SYNC");
		expect(starts.at(-1)?.[0].payload?.vaultId).toBe("b");
	});

	it("a vault switch sends a roster stop, never a full disconnect", async () => {
		stubChrome(seedTwoVaults(), { [ACTIVE_VAULT_SESSION_KEY]: "a", "sync.openedVault": "a" });
		const sync = await loadSync();
		await sync.maybeStartSync();
		sync.retargetSync("b");
		await vi.waitFor(() => expect(types()).toContain("SYNC_ROSTER_STOP"));
		expect(types()).not.toContain("SYNC_DISCONNECT");
	});

	it("runs one vault's merges one at a time", async () => {
		const blob = encodeVaultBlob({
			slots: [
				{
					kind: SLOT_KIND_PASSWORD,
					slotId: new Uint8Array(16),
					salt: new Uint8Array(16),
					verifier: new Uint8Array(32),
					wrapIv: new Uint8Array(12),
					wrappedVek: new Uint8Array(48),
				},
			],
			entriesIv: new Uint8Array(12),
			entriesCiphertext: new Uint8Array([1]),
		});
		stubChrome(
			{ ...seedTwoVaults(), "vault-blob-b64:a": btoa(String.fromCharCode(...blob)) },
			{ [ACTIVE_VAULT_SESSION_KEY]: "a" },
		);
		let releaseFirst!: () => void;
		const firstRead = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let reads = 0;
		sendToOffscreen.mockImplementation(async (m) => {
			if (m.type === "CRYPTO_DECRYPT_OUTER") {
				if (reads++ === 0) await firstRead;
				return { ok: true, data: JSON.stringify(emptyEntriesPayload()) } as never;
			}
			if (m.type === "CRYPTO_ENCRYPT_OUTER") {
				return { ok: true, data: { iv: "AAAAAAAAAAAAAAAA", ciphertext: "AA==" } } as never;
			}
			// The merge's admission check: every entry opens here.
			if (m.type === "CRYPTO_CHECK_ENTRIES") {
				return {
					ok: true,
					data: ((m.payload?.entries ?? []) as unknown[]).map(() => true),
				} as never;
			}
			return { ok: true };
		});
		const sync = await loadSync();
		const remote = JSON.stringify({
			entries: [
				{
					id: "n",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 1, counter: 0, node: "p" },
				},
			],
			tombstones: [],
		});
		const first = sync.syncApplyRemote("a", remote);
		const second = sync.syncApplyRemote("a", remote);
		await vi.waitFor(() => expect(reads).toBe(1));
		releaseFirst();
		await Promise.all([first, second]);
		const outer = types().filter((t) => t?.endsWith("_OUTER"));
		// The first merge reads, re-reads just before writing, seals and looks at the key again; only
		// then the second reads.
		expect(outer.slice(0, 5)).toEqual([
			"CRYPTO_DECRYPT_OUTER",
			"CRYPTO_DECRYPT_OUTER",
			"CRYPTO_ENCRYPT_OUTER",
			"CRYPTO_DECRYPT_OUTER",
			"CRYPTO_DECRYPT_OUTER",
		]);
	});

	// A corner-prompt or passkey save writes the same blob without waiting for a merge.
	it("a background write that lands during a merge is kept", async () => {
		const blob = encodeVaultBlob({
			slots: [
				{
					kind: SLOT_KIND_PASSWORD,
					slotId: new Uint8Array(16),
					salt: new Uint8Array(16),
					verifier: new Uint8Array(32),
					wrapIv: new Uint8Array(12),
					wrappedVek: new Uint8Array(48),
				},
			],
			entriesIv: new Uint8Array(12),
			entriesCiphertext: new Uint8Array([1]),
		});
		const { sendMessage } = stubChrome(
			{ ...seedTwoVaults(), "vault-blob-b64:a": btoa(String.fromCharCode(...blob)) },
			{ [ACTIVE_VAULT_SESSION_KEY]: "a" },
		);
		const saved = {
			id: "bg",
			wrappedDek: "w",
			dekIv: "d",
			ciphertext: "c",
			iv: "i",
			hlc: { wall: 5, counter: 0, node: "me#bg" },
		};
		let reads = 0;
		let written: string | undefined;
		sendToOffscreen.mockImplementation(async (m) => {
			if (m.type === "CRYPTO_DECRYPT_OUTER") {
				const entries = reads++ === 0 ? [] : [saved];
				return { ok: true, data: JSON.stringify({ entries, tombstones: [] }) } as never;
			}
			if (m.type === "CRYPTO_CHECK_ENTRIES") {
				return {
					ok: true,
					data: ((m.payload?.entries ?? []) as unknown[]).map(() => true),
				} as never;
			}
			if (m.type === "CRYPTO_ENCRYPT_OUTER") {
				written = m.payload?.plaintext as string;
				return { ok: true, data: { iv: "AAAAAAAAAAAAAAAA", ciphertext: "AA==" } } as never;
			}
			return { ok: true };
		});
		const sync = await loadSync();
		const remote = JSON.stringify({
			entries: [
				{
					id: "n",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 1, counter: 0, node: "p" },
				},
			],
			tombstones: [],
		});
		expect(await sync.syncApplyRemote("a", remote)).toBe(true);
		expect(
			decodeEntriesPayload(written!)
				.entries.map((e) => e.id)
				.sort(),
		).toEqual(["bg", "n"]);
		// Only windows on this vault have anything to read again.
		expect(sendMessage).toHaveBeenCalledWith({ type: "VAULT_CHANGED_EXTERNAL", vaultId: "a" });
	});

	it("a merge writes nothing when another key is loaded before it seals", async () => {
		const blob = encodeVaultBlob({
			slots: [
				{
					kind: SLOT_KIND_PASSWORD,
					slotId: new Uint8Array(16),
					salt: new Uint8Array(16),
					verifier: new Uint8Array(32),
					wrapIv: new Uint8Array(12),
					wrappedVek: new Uint8Array(48),
				},
			],
			entriesIv: new Uint8Array(12),
			entriesCiphertext: new Uint8Array([1]),
		});
		const before = btoa(String.fromCharCode(...blob));
		const { local } = stubChrome(
			{ ...seedTwoVaults(), "vault-blob-b64:a": before },
			{ [ACTIVE_VAULT_SESSION_KEY]: "a" },
		);
		sendToOffscreen.mockImplementation(async (m) => {
			if (m.type === "CRYPTO_DECRYPT_OUTER") {
				if (types().includes("CRYPTO_ENCRYPT_OUTER")) {
					return { ok: false, error: "aes decrypt: aead::Error" };
				}
				return { ok: true, data: JSON.stringify(emptyEntriesPayload()) } as never;
			}
			if (m.type === "CRYPTO_ENCRYPT_OUTER") {
				return { ok: true, data: { iv: "AAAAAAAAAAAAAAAA", ciphertext: "AA==" } } as never;
			}
			if (m.type === "CRYPTO_CHECK_ENTRIES") {
				return {
					ok: true,
					data: ((m.payload?.entries ?? []) as unknown[]).map(() => true),
				} as never;
			}
			return { ok: true };
		});
		const sync = await loadSync();
		const remote = JSON.stringify({
			entries: [
				{
					id: "n",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 1, counter: 0, node: "p" },
				},
			],
			tombstones: [],
		});
		await expect(sync.syncApplyRemote("a", remote)).rejects.toThrow(/^Refusing to write/);
		expect(local["vault-blob-b64:a"]).toBe(before);
	});

	it("does not merge a peer's entry that doesn't decrypt in this vault", async () => {
		const blob = encodeVaultBlob({
			slots: [
				{
					kind: SLOT_KIND_PASSWORD,
					slotId: new Uint8Array(16),
					salt: new Uint8Array(16),
					verifier: new Uint8Array(32),
					wrapIv: new Uint8Array(12),
					wrappedVek: new Uint8Array(48),
				},
			],
			entriesIv: new Uint8Array(12),
			entriesCiphertext: new Uint8Array([1]),
		});
		stubChrome(
			{ ...seedTwoVaults(), "vault-blob-b64:a": btoa(String.fromCharCode(...blob)) },
			{ [ACTIVE_VAULT_SESSION_KEY]: "a" },
		);
		sendToOffscreen.mockImplementation(async (m) => {
			if (m.type === "CRYPTO_DECRYPT_OUTER") {
				return { ok: true, data: JSON.stringify(emptyEntriesPayload()) } as never;
			}
			if (m.type === "CRYPTO_CHECK_ENTRIES") {
				return {
					ok: true,
					data: ((m.payload?.entries ?? []) as unknown[]).map(() => false),
				} as never;
			}
			return { ok: true };
		});
		const sync = await loadSync();
		const stray = JSON.stringify({
			entries: [
				{
					id: "stray",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 1, counter: 0, node: "p" },
				},
			],
			tombstones: [],
		});
		expect(await sync.syncApplyRemote("a", stray)).toBe(false);
		expect(types()).not.toContain("CRYPTO_ENCRYPT_OUTER");
	});

	// Refused while the vault's key was changing, it may open once the other device has the new key.
	it("tries a refused entry again once sync has stopped", async () => {
		const blob = encodeVaultBlob({
			slots: [
				{
					kind: SLOT_KIND_PASSWORD,
					slotId: new Uint8Array(16),
					salt: new Uint8Array(16),
					verifier: new Uint8Array(32),
					wrapIv: new Uint8Array(12),
					wrappedVek: new Uint8Array(48),
				},
			],
			entriesIv: new Uint8Array(12),
			entriesCiphertext: new Uint8Array([1]),
		});
		stubChrome(
			{ ...seedTwoVaults(), "vault-blob-b64:a": btoa(String.fromCharCode(...blob)) },
			{ [ACTIVE_VAULT_SESSION_KEY]: "a" },
		);
		let opens = false;
		sendToOffscreen.mockImplementation(async (m) => {
			if (m.type === "CRYPTO_DECRYPT_OUTER") {
				return { ok: true, data: JSON.stringify(emptyEntriesPayload()) } as never;
			}
			if (m.type === "CRYPTO_CHECK_ENTRIES") {
				return {
					ok: true,
					data: ((m.payload?.entries ?? []) as unknown[]).map(() => opens),
				} as never;
			}
			if (m.type === "CRYPTO_ENCRYPT_OUTER") {
				return { ok: true, data: { iv: "AAAAAAAAAAAAAAAA", ciphertext: "AA==" } } as never;
			}
			return { ok: true };
		});
		const sync = await loadSync();
		const remote = JSON.stringify({
			entries: [
				{
					id: "n",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 1, counter: 0, node: "p" },
				},
			],
			tombstones: [],
		});
		expect(await sync.syncApplyRemote("a", remote)).toBe(false);
		opens = true;
		// Still the same session: a peer's rebroadcast isn't checked again.
		expect(await sync.syncApplyRemote("a", remote)).toBe(false);
		await sync.stopSync();
		expect(await sync.syncApplyRemote("a", remote)).toBe(true);
	});

	// The one cross-vault leak the merge's admission check can't stop: device lists.
	it("a stale session's roster gossip never touches either vault's device list", async () => {
		stubChrome(seedTwoVaults(), { [ACTIVE_VAULT_SESSION_KEY]: "b" });
		await loadSync();
		const { on } = await import("./router");
		const applyRoster = vi
			.mocked(on)
			.mock.calls.find(([type]) => type === "SYNC_APPLY_ROSTER")?.[1] as
			| ((message: unknown) => Promise<unknown>)
			| undefined;
		const groups = () => chrome.storage.local.get(["sync.group:a", "sync.group:b"]);
		const before = JSON.stringify(await groups());
		await applyRoster?.({
			type: "SYNC_APPLY_ROSTER",
			payload: { vaultId: "a", rosterJson: encodeRoster(roster("intruder")) },
		});
		expect(applyRoster).toBeDefined();
		expect(JSON.stringify(await groups())).toBe(before);
	});

	it("a peer's roster that changes nothing isn't written, so nothing watching the group wakes", async () => {
		stubChrome(seedTwoVaults(), { [ACTIVE_VAULT_SESSION_KEY]: "b" });
		Object.assign(chrome.runtime, { sendMessage: vi.fn(async () => {}) });
		const sync = await loadSync();
		const set = vi.spyOn(chrome.storage.local, "set");
		const groupWritten = () =>
			set.mock.calls.some(([items]) => "sync.group:b" in (items as Record<string, unknown>));
		await sync.syncApplyRoster("b", encodeRoster(roster("b")));
		expect(groupWritten()).toBe(false);
		await sync.syncApplyRoster("b", encodeRoster(roster("tablet")));
		expect(groupWritten()).toBe(true);
	});

	it("a stale session's hearing keeps nothing, and declines are each vault's own", async () => {
		const seed = {
			...seedTwoVaults(),
			"sync.introduced:a": { devices: [], declined: [{ key: "pk-x", at: 1 }] },
		};
		stubChrome(seed, { [ACTIVE_VAULT_SESSION_KEY]: "b" });
		const sync = await loadSync();
		expect(await sync.syncIsDeclined("a", "pk-x")).toBe(true);
		expect(await sync.syncIsDeclined("b", "pk-x")).toBe(false);
		const phone = {
			entry: {
				id: "phone",
				publicKey: "pk-phone",
				label: "Phone",
				addedAt: 1,
				hlc: { wall: 1, counter: 0, node: "phone" },
			},
			records: [],
			at: Date.now(),
			introduced: true,
		};
		const before = JSON.stringify(await chrome.storage.local.get(null));
		expect(await sync.sessionPushWaiting("a", JSON.stringify([phone]))).toEqual({
			kept: [],
			full: [],
		});
		expect(JSON.stringify(await chrome.storage.local.get(null))).toBe(before);
	});

	it("keeps when each device it heard out may be heard again, in that vault's own place", async () => {
		stubChrome(seedTwoVaults(), { [ACTIVE_VAULT_SESSION_KEY]: "a" });
		const sync = await loadSync();
		const log = { v: 1, after: [{ key: "pk-x", until: 5, failures: 0 }] };
		await sync.syncSaveHearings("a", log);
		expect(await sync.syncLoadHearings("a")).toEqual(log);
		expect(await sync.syncLoadHearings("b")).toBeUndefined();
	});

	it("does not sync when no vault is active", async () => {
		stubChrome(seedTwoVaults(), {});
		const sync = await loadSync();
		await sync.maybeStartSync();
		expect(types()).not.toContain("SYNC_ROSTER_SYNC");
	});
});

describe("combining siblings in the background (release B2)", () => {
	const at = (wall: number, node: string): Hlc => ({ wall, counter: 0, node });
	/** A sealed version whose ciphertext is its plaintext, part-stamped like a real write. */
	function version(
		data: Record<string, unknown>,
		stamp: Hlc,
		prev?: { data: Record<string, unknown>; envelope: EncryptedEntry },
	) {
		const held = prev ? [prev.envelope] : [];
		const causal = nextCausal({ hlc: stamp, bases: held, held });
		const { id: _id, ...stamped } = withPartStamps(
			{ id: "e", ...data } as Entry,
			prev && { data: prev.data as never, version: prev.envelope },
			stamp,
		);
		const envelope: EncryptedEntry = {
			id: "e",
			wrappedDek: "w",
			dekIv: "d",
			ciphertext: `ct:${JSON.stringify(stamped)}`,
			iv: "i",
			hlc: stamp,
			...causal,
		};
		return { data: stamped as Record<string, unknown>, envelope };
	}

	it("the background port combines through the offscreen crypto", async () => {
		const base = version(
			{ type: "login", name: "A", urls: [], username: "u", password: "p", notes: "n0" },
			at(10, "laptop"),
		);
		const password = version({ ...base.data, password: "px" }, at(20, "laptop"), base);
		const notes = version({ ...base.data, notes: "ny" }, at(30, "phone"), base);
		const blob = encodeVaultBlob({
			slots: [
				{
					kind: SLOT_KIND_PASSWORD,
					slotId: new Uint8Array(16),
					salt: new Uint8Array(16),
					verifier: new Uint8Array(32),
					wrapIv: new Uint8Array(12),
					wrappedVek: new Uint8Array(48),
				},
			],
			entriesIv: new Uint8Array(12),
			entriesCiphertext: new Uint8Array([1]),
		});
		stubChrome(
			{ ...seedTwoVaults(), "vault-blob-b64:a": btoa(String.fromCharCode(...blob)) },
			{ [ACTIVE_VAULT_SESSION_KEY]: "a" },
		);
		let written: string | undefined;
		sendToOffscreen.mockImplementation(async (m) => {
			const p = m.payload ?? {};
			switch (m.type) {
				case "CRYPTO_DECRYPT_OUTER":
					return {
						ok: true,
						data: JSON.stringify({ entries: [notes.envelope], tombstones: [] }),
					} as never;
				case "CRYPTO_CHECK_ENTRIES":
					return { ok: true, data: (p.entries as unknown[]).map(() => true) } as never;
				case "CRYPTO_DECRYPT_BATCH":
					return {
						ok: true,
						data: (p.entries as { ciphertext: string }[]).map((e) => e.ciphertext.slice(3)),
					} as never;
				case "CRYPTO_ENCRYPT":
					return {
						ok: true,
						data: { ciphertext: `ct:${p.plaintextJson}`, iv: "i", wrappedDek: "w", dekIv: "d" },
					} as never;
				case "CRYPTO_ENCRYPT_OUTER":
					written = p.plaintext as string;
					return { ok: true, data: { iv: "AAAAAAAAAAAAAAAA", ciphertext: "AA==" } } as never;
			}
			return { ok: true };
		});
		const sync = await loadSync();
		const remote = JSON.stringify({ entries: [password.envelope], tombstones: [] });
		expect(await sync.syncApplyRemote("a", remote)).toBe(true);
		const merged = decodeEntriesPayload(written!);
		expect(merged.conflicts).toBeUndefined();
		expect(merged.entries[0]!.hlc.node.startsWith("~merge:")).toBe(true);
		expect(JSON.parse(merged.entries[0]!.ciphertext.slice(3))).toMatchObject({
			password: "px",
			notes: "ny",
		});
	});
});

describe("one merge at a time per vault", () => {
	it("queueApply runs one apply per vault at a time, as P2P's does", async () => {
		stubChrome();
		const { queueApply } = await loadSync();
		const order: string[] = [];
		let release = () => {};
		const first = queueApply("v", async () => {
			order.push("first:start");
			await new Promise<void>((r) => {
				release = r;
			});
			order.push("first:end");
		});
		const second = queueApply("v", async () => {
			order.push("second");
		});
		await queueApply("w", async () => {
			order.push("other");
		});
		expect(order).toEqual(["first:start", "other"]);
		release();
		await Promise.all([first, second]);
		expect(order).toEqual(["first:start", "other", "first:end", "second"]);
	});

	// Rotate secret and Pair again stop sync before they change the vault's key.
	it("a merge still waiting when sync stops never runs, and says so, to be asked for again", async () => {
		stubChrome(
			{ ...seedTwoVaults(), "vault-blob-b64:a": bytesToBase64(testVaultBytes()) },
			{ [ACTIVE_VAULT_SESSION_KEY]: "a" },
		);
		const sync = await loadSync();
		let release = () => {};
		const first = sync.queueApply("a", () => new Promise<void>((r) => (release = r)));
		const waiting = sync.syncApplyRemote("a", JSON.stringify(emptyEntriesPayload()));
		const refused = expect(waiting).rejects.toThrow("sync stopped");
		await sync.stopSync();
		release();
		await Promise.all([first, refused]);
	});
});

// A device in a sync group must never mint a new identity: a fresh key would make it a stranger to
// every peer, with no way back short of re-pairing.
describe("sync identity for a vault in a group", () => {
	const one = addVault(EMPTY_REGISTRY, { id: "a", label: "", createdAt: 1 });
	const own = (sigKey?: string) => ({
		devices: [
			{
				id: "me",
				publicKey: "ME",
				label: "me",
				addedAt: 0,
				hlc: { wall: 0, counter: 0, node: "me" },
				...(sigKey ? { sigKey, sig: "s" } : {}),
			},
		],
		revoked: [],
	});
	const generated = () =>
		sendToOffscreen.mock.calls.filter((c) => c[0].type?.startsWith("SYNC_GENERATE_"));
	function mint() {
		sendToOffscreen.mockImplementation(async (m) => {
			if (m.type === "SYNC_GENERATE_KEYPAIR")
				return { ok: true, data: { privateKey: "p", publicKey: "NEW" } } as never;
			if (m.type === "SYNC_GENERATE_SIGNING_KEY")
				return { ok: true, data: { secretKey: "s", publicKey: "NEWSIG" } } as never;
			return { ok: true };
		});
	}

	it("creates the device key for a vault in no group", async () => {
		stubChrome({ [VAULT_REGISTRY_KEY]: one }, { [ACTIVE_VAULT_SESSION_KEY]: "a" });
		mint();
		expect(await (await handler("SYNC_DEVICE_PUBKEY"))({})).toEqual({ ok: true, data: "NEW" });
	});

	it("never replaces the device key of a vault in a group", async () => {
		stubChrome(
			{ [VAULT_REGISTRY_KEY]: one, "sync.group:a": { groupKey: "g", roster: own() } },
			{ [ACTIVE_VAULT_SESSION_KEY]: "a" },
		);
		mint();
		const res = await (await handler("SYNC_DEVICE_PUBKEY"))({});
		expect(res.ok).toBe(false);
		expect(generated()).toHaveLength(0);
	});

	it("creates a signing key for an entry that predates signing, so it can be backfilled", async () => {
		stubChrome(
			{
				[VAULT_REGISTRY_KEY]: one,
				"sync.group:a": { groupKey: "g", roster: own() },
				"sync.deviceKeypair:a": { privateKey: "p", publicKey: "ME" },
			},
			{ [ACTIVE_VAULT_SESSION_KEY]: "a" },
		);
		mint();
		expect(await (await handler("SYNC_SIGNING_PUBKEY"))({})).toEqual({ ok: true, data: "NEWSIG" });
	});

	it("never replaces the signing key once this device's entry is signed", async () => {
		stubChrome(
			{
				[VAULT_REGISTRY_KEY]: one,
				"sync.group:a": { groupKey: "g", roster: own("my-sig") },
				"sync.deviceKeypair:a": { privateKey: "p", publicKey: "ME" },
			},
			{ [ACTIVE_VAULT_SESSION_KEY]: "a" },
		);
		mint();
		const res = await (await handler("SYNC_SIGNING_PUBKEY"))({});
		expect(res.ok).toBe(false);
		expect(generated()).toHaveLength(0);
	});
});

// The private halves are sealed under the vault's key: opened while it's unlocked, never stored plain.
describe("sync keys at rest", () => {
	const one = addVault(EMPTY_REGISTRY, { id: "a", label: "", createdAt: 1 });
	const vek = (fill: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));
	const DEVICE = { privateKey: "DEVICE-SECRET", publicKey: "DEVICE-PUB" };
	const SIGNING = { secretKey: "SIGNING-SECRET", publicKey: "SIGNING-PUB" };
	const GROUP = { "sync.group:a": { groupKey: "G", roster: roster("a") } };

	async function load(local: Record<string, unknown>, vekB64: string | null = vek(7)) {
		const stores = stubChrome(
			{ [VAULT_REGISTRY_KEY]: one, ...local },
			{
				[ACTIVE_VAULT_SESSION_KEY]: "a",
				"sync.openedVault": "a",
				...(vekB64 ? { "vault.vek:a": vekB64 } : {}),
			},
		);
		const sync = await loadSync();
		await (await import("./vek-store")).vekStoreHydration;
		const { on } = await import("./router");
		// The router mock outlives resetModules: the latest registration is this load's.
		const handle = (type: string) =>
			vi
				.mocked(on)
				.mock.calls.filter((c) => c[0] === type)
				.at(-1)?.[1] as unknown as Handler;
		sendToOffscreen.mockImplementation(async (m) => {
			if (m.type === "SYNC_GENERATE_KEYPAIR") return { ok: true, data: DEVICE } as never;
			if (m.type === "SYNC_GENERATE_SIGNING_KEY") return { ok: true, data: SIGNING } as never;
			return { ok: true };
		});
		return { ...stores, sync, handle };
	}
	/** Storage holding both keys, made and sealed under `vek(7)`. */
	async function sealedKeys() {
		const { local, handle } = await load({});
		await handle("SYNC_DEVICE_PUBKEY")({});
		await handle("SYNC_SIGNING_PUBKEY")({});
		sendToOffscreen.mockClear();
		return local;
	}
	const sent = (type: string) =>
		sendToOffscreen.mock.calls.map((c) => c[0]).filter((m) => m.type === type);

	it("stores new keys sealed, never plain", async () => {
		const local = await sealedKeys();
		expect(local["sync.deviceKeypair:a"]).toEqual({
			publicKey: DEVICE.publicKey,
			sealed: [expect.any(String)],
		});
		expect(local["sync.signingKey:a"]).toEqual({
			publicKey: SIGNING.publicKey,
			sealed: [expect.any(String)],
		});
		expect(JSON.stringify(local)).not.toMatch(/DEVICE-SECRET|SIGNING-SECRET/);
	});

	it("opens them to start sync and to sign", async () => {
		const { sync, handle } = await load({ ...(await sealedKeys()), ...GROUP });
		await sync.maybeStartSync();
		expect(sent("SYNC_ROSTER_SYNC")[0]?.payload).toMatchObject({
			devicePrivB64: DEVICE.privateKey,
			devicePubB64: DEVICE.publicKey,
		});
		await handle("SYNC_SIGN_ENTRY")({ payload: { canonical: "entry" } });
		expect(sent("SYNC_ROSTER_SIGN")[0]?.payload).toEqual({
			secretB64: SIGNING.secretKey,
			message: "entry",
		});
	});

	it("give their public keys while the vault is locked, and nothing else", async () => {
		const { sync, handle } = await load({ ...(await sealedKeys()), ...GROUP }, null);
		expect(await handle("SYNC_DEVICE_PUBKEY")({})).toEqual({ ok: true, data: DEVICE.publicKey });
		expect(await handle("SYNC_SIGN_ENTRY")({ payload: { canonical: "entry" } })).toEqual({
			ok: false,
			error: "unlock this vault first",
		});
		await sync.maybeStartSync();
		expect(sent("SYNC_ROSTER_SYNC")).toEqual([]);
		expect(sent("SYNC_ROSTER_SIGN")).toEqual([]);
	});

	it("can't be read under another vault key, and aren't replaced in a group that knows them", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const signed = {
			"sync.group:a": {
				groupKey: "G",
				roster: {
					...roster("a"),
					devices: [{ ...roster("a").devices[0], publicKey: DEVICE.publicKey, sigKey: "S" }],
				},
			},
		};
		const { sync, handle } = await load({ ...(await sealedKeys()), ...signed }, vek(8));
		expect(await handle("SYNC_DEVICE_PUBKEY")({})).toEqual({
			ok: false,
			error: "this device's sync key can't be read",
		});
		expect(await handle("SYNC_SIGNING_PUBKEY")({})).toEqual({
			ok: false,
			error: "this device's signing key can't be read",
		});
		await sync.maybeStartSync();
		expect(sent("SYNC_ROSTER_SYNC")).toEqual([]);
		expect(sendToOffscreen.mock.calls.some((c) => c[0].type?.startsWith("SYNC_GENERATE_"))).toBe(
			false,
		);
		warn.mockRestore();
	});

	it("are made again out of a group when they can't be read", async () => {
		const { local, handle } = await load(await sealedKeys(), vek(8));
		sendToOffscreen.mockImplementation(async (m) => {
			if (m.type === "SYNC_GENERATE_KEYPAIR") {
				return { ok: true, data: { privateKey: "NEW-SECRET", publicKey: "NEW-PUB" } } as never;
			}
			if (m.type === "SYNC_GENERATE_SIGNING_KEY") {
				return {
					ok: true,
					data: { secretKey: "NEW-SIGNING", publicKey: "NEW-SIGNING-PUB" },
				} as never;
			}
			return { ok: true };
		});
		expect(await handle("SYNC_DEVICE_PUBKEY")({})).toEqual({ ok: true, data: "NEW-PUB" });
		expect(await handle("SYNC_SIGNING_PUBKEY")({})).toEqual({ ok: true, data: "NEW-SIGNING-PUB" });
		expect(local["sync.deviceKeypair:a"]).toEqual({
			publicKey: "NEW-PUB",
			sealed: [expect.any(String)],
		});
		await handle("SYNC_SIGN_ENTRY")({ payload: { canonical: "entry" } });
		expect(sent("SYNC_ROSTER_SIGN")[0]?.payload).toEqual({
			secretB64: "NEW-SIGNING",
			message: "entry",
		});
	});

	it("aren't given out, or kept, when a new one can't be stored", async () => {
		const { local, session, handle } = await load({});
		Object.assign(chrome.storage.local, {
			set: vi.fn(async () => {
				throw new Error("QUOTA_BYTES quota exceeded");
			}),
		});
		expect(await handle("SYNC_DEVICE_PUBKEY")({})).toEqual({
			ok: false,
			error: "QUOTA_BYTES quota exceeded",
		});
		expect(local).not.toHaveProperty("sync.deviceKeypair:a");
		expect(JSON.stringify(session)).not.toContain(DEVICE.privateKey);
	});

	it("seals an older version's plain key the first time sync opens it", async () => {
		const { local, sync } = await load({ "sync.deviceKeypair:a": DEVICE, ...GROUP });
		await sync.maybeStartSync();
		expect(sent("SYNC_ROSTER_SYNC")[0]?.payload?.devicePrivB64).toBe(DEVICE.privateKey);
		expect(local["sync.deviceKeypair:a"]).toEqual({
			publicKey: DEVICE.publicKey,
			sealed: [expect.any(String)],
		});
	});
});

describe("a short-code claim", () => {
	const claim = {
		type: "SYNC_SHORT_CODE_CLAIM",
		payload: { room: "4821", secret: "73914562830", relayUrl: null },
	};

	it("is taken only from the extension's own pages", async () => {
		stubChrome();
		expect(extensionOnlyHandlers.has(await handler("SYNC_SHORT_CODE_CLAIM"))).toBe(true);
	});

	it("goes to the sync host, keeping the event page awake until it answers", async () => {
		stubChrome();
		sendToOffscreen.mockImplementation(async () => {
			expect(keepalive.keepEventPageAlive).toHaveBeenCalled();
			expect(keepalive.releaseEventPage).not.toHaveBeenCalled();
			return { ok: true, data: "bramble-pair-1.e30=" } as never;
		});
		const res = await (await handler("SYNC_SHORT_CODE_CLAIM"))(claim);
		expect(res).toEqual({ ok: true, data: "bramble-pair-1.e30=" });
		expect(sendToOffscreen).toHaveBeenCalledWith(claim);
		expect(keepalive.releaseEventPage).toHaveBeenCalledOnce();
	});

	it("lets the event page sleep again when the claim fails", async () => {
		stubChrome();
		sendToOffscreen.mockImplementation(async () => {
			throw new Error("offscreen gone");
		});
		await expect((await handler("SYNC_SHORT_CODE_CLAIM"))(claim)).rejects.toThrow("offscreen gone");
		expect(keepalive.releaseEventPage).toHaveBeenCalledOnce();
	});

	it("leaves the event page awake for whatever kept it awake before", async () => {
		stubChrome();
		keepalive.eventPageKeptAlive.mockReturnValueOnce(true);
		sendToOffscreen.mockResolvedValue({ ok: true, data: "bramble-pair-1.e30=" } as never);
		await (await handler("SYNC_SHORT_CODE_CLAIM"))(claim);
		expect(keepalive.releaseEventPage).not.toHaveBeenCalled();
	});
});
